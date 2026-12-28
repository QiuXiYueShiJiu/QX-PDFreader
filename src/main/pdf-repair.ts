// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * 损坏 PDF 的自动修复（26B1V12）。
 *
 * 典型个案：文件下载中断 / 传输截断 —— 正文对象都在，但文件尾的
 * xref 表、trailer 与 %%EOF 全没了，pdf.js 直接报 "Invalid PDF structure"。
 * 也有文件带了垃圾前缀、或者 xref 偏移写错。
 *
 * 修法：扫描所有 `N G obj` 重新建立经典的 xref 表，
 * 从 /Type /Catalog 找到根对象，补上 trailer、startxref 与 %%EOF。
 * 修复结果另存一份副本，不覆盖用户原文件。
 *
 * 调用链（26B1V12 / 26B1V14）：
 *   渲染层 useDocument 判定「结构类错误」→ 弹修复提示 →
 *   preload repairPdf → 主进程 `pdf:repair` IPC → repairPdfFile →
 *   userData/repaired/<文件名>-已修复.pdf → 副本路径加入 pdf-file 协议白名单 →
 *   用副本重新 getDocument。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, extname, join } from 'node:path'

export interface RepairResult {
  ok: boolean
  /** 修复后副本的绝对路径 */
  path?: string
  /** 修复方式的人类可读说明 */
  action?: string
  error?: string
}

/**
 * 判断错误信息是否属于「也许能修」的 PDF 结构错误。
 *
 * 排除两类「不该修」的异常：
 *   · PasswordException：加密文档，应走密码框，重建 xref 也解不开；
 *   · AbortException：用户主动取消加载，不是损坏。
 * 其余命中结构类关键词（xref / format error / corrupt / empty 等）即视为可尝试修复。
 * 注意这里只是主进程侧的辅助判定；渲染层 useDocument 里另有一份等价的正则，
 * 用来决定是否弹出修复提示。
 */
export function isRepairablePdfError(name: string | undefined, message: string): boolean {
  if (name === 'PasswordException' || name === 'AbortException') return false
  return /invalid pdf|invalid pdf structure|missing pdf|bad xref|xref|format ?error|unexpected response|empty|could not|corrupt|no pdf/i.test(
    /* 把异常名和消息拼起来一起匹配，有些错误只把关键字写在 name 里 */
    `${name ?? ''} ${message}`
  )
}

/**
 * 扫描对象、重建 xref，返回修好的完整字节。
 * 失败抛 Error（带中文原因）。
 *
 * 经典 xref 表格式：每行固定 20 字节 `nnnnnnnnnn ggggg n/f \r\n`，
 * 首行是 0 号自由对象；`startxref` 给出 xref 表相对文件头的字节偏移，
 * trailer 的 /Root 指向根对象编号，pdf.js 从这三处重新组装文档。
 */
/** 可修复文件的体积上限（256 MB）：超过就放弃，避免低配机器解码时 OOM */
const MAX_REPAIR_BYTES = 256 * 1024 * 1024
/** xref 对象号上限（20 万）：恶意/损坏文件里写一个 999999999 号对象会让循环分配上亿行 */
const MAX_OBJECT_NUMBER = 200_000

export function rebuildPdf(buffer: Buffer): { data: Buffer; action: string } {
  /* 太短的文件连 PDF 头 + 一个对象都放不下，直接拒绝 */
  if (buffer.length < 64) throw new Error('文件太小，几乎没有内容')
  if (buffer.length > MAX_REPAIR_BYTES) throw new Error('文件超过 256 MB，暂不支持自动修复')
  let work = buffer
  const notes: string[] = []

  // 1) 去掉 %PDF- 之前的垃圾前缀（有些下载器/邮件网关会在前面插字节）
  const headerAt = work.indexOf('%PDF-')
  if (headerAt < 0) throw new Error('找不到 %PDF- 文件头，不是 PDF 文件')
  if (headerAt > 0) {
    /* 用 subarray 保留后续偏移与 buffer 共享内存，不复制整份文件 */
    work = work.subarray(headerAt)
    notes.push('去掉文件头前的多余字节')
  }

  /*
   * 2) 扫描所有顶层对象 `N G obj`。
   * 用 latin1 解码而不是 utf8：latin1 是单字节一一映射，字符下标 === 字节偏移，
   * 否则二进制流里的非 UTF-8 字节会让偏移错位，xref 全指错地方。
   */
  const text = work.toString('latin1')
  /* 要求对象定义位于行首（或紧跟换行），避免命中流数据里的同名文本 */
  const re = /(?:^|[\r\n])(\d+)\s+(\d+)\s+obj\b/g
  /* 对象号 → 字节偏移；同一个对象号重复出现时保留第一次（生成号递增的旧版本不改） */
  const offsets = new Map<number, number>()
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    const num = Number(m[1])
    /* 正则吞掉了行首的 \r 或 \n，算偏移时要把它加回来 */
    const start = m.index + (m[0].startsWith('\r') || m[0].startsWith('\n') ? 1 : 0)
    if (!offsets.has(num)) offsets.set(num, start)
  }
  if (offsets.size === 0) throw new Error('没有找到任何 PDF 对象，内容损坏过重')

  // 3) 找 Catalog（根对象）与 Info —— 按每个对象的代码块边界检查，
  //    不能跨对象去搜 /Type /Catalog，否则会把排在前面的任意对象误当根。
  /* 按偏移排序，这样相邻两个偏移之间就是前一个对象的完整文本块 */
  const sorted = [...offsets.entries()].sort((a, b) => a[1] - b[1])
  let rootObj: number | null = null
  let infoObj: number | null = null
  for (let i = 0; i < sorted.length; i++) {
    const [num, start] = sorted[i]
    const end = i + 1 < sorted.length ? sorted[i + 1][1] : text.length
    /* 字典一般在对象开头，截取前 4000 字节足够，避免超长图片流拖慢正则 */
    const block = text.slice(start, Math.min(end, start + 4000))
    if (rootObj === null && /\/Type\s*\/Catalog\b/.test(block)) rootObj = num
    if (infoObj === null && /\/Type\s*\/Info\b/.test(block)) infoObj = num
  }
  if (rootObj === null) {
    throw new Error('找不到文档根对象（Catalog），无法自动修复')
  }

  // 4) 重建 xref：按对象号从 0 到 maxObj 逐行写出，缺失的编号标记为 f（free）
  const maxObj = Math.max(...offsets.keys())
  /* 安全护栏：对象号过大时直接拒绝，防止构造出的畸形 PDF 把内存打爆 */
  if (maxObj > MAX_OBJECT_NUMBER) throw new Error('对象编号异常（超过 20 万），无法安全修复')
  const lines: string[] = ['xref', `0 ${maxObj + 1}`]
  /* 0 号对象永远是自由链表头，生成号 65535 */
  lines.push('0000000000 65535 f ')
  for (let i = 1; i <= maxObj; i++) {
    const off = offsets.get(i)
    /* 10 位十进制左补零 + 5 位生成号 + n/f，符合 PDF 规范固定宽度 */
    lines.push(off === undefined ? '0000000000 65535 f ' : `${String(off).padStart(10, '0')} 00000 n `)
  }
  /* /Size 为对象总数，/Root 指向 Catalog；有 /Info 再补上文档信息对象 */
  let trailer = `<< /Size ${maxObj + 1} /Root ${rootObj} 0 R`
  if (infoObj !== null) trailer += ` /Info ${infoObj} 0 R`
  trailer += ' >>'

  // 5) 去掉残留的尾部 %%EOF（如果有）再拼新的
  let base = work
  const eofTail = base.lastIndexOf('%%EOF')
  if (eofTail >= 0) base = base.subarray(0, eofTail)
  /* 确保 xref 从新的一行开始（0x0a = '\n'） */
  if (base.length > 0 && base[base.length - 1] !== 0x0a) base = Buffer.concat([base, Buffer.from('\n')])

  /* startxref 必须等于「正文末尾」的字节偏移，也就是新 xref 表起始位置 */
  const xrefOffset = base.length
  const tail = Buffer.from(`${lines.join('\n')}\ntrailer\n${trailer}\nstartxref\n${xrefOffset}\n%%EOF\n`, 'latin1')
  notes.push('重建 xref 表与 trailer')
  return { data: Buffer.concat([base, tail]), action: notes.join('，') }
}

/** 读取磁盘上的 PDF，修好后写到输出目录（不覆盖原文件） */
export function repairPdfFile(inputPath: string, outDir: string): RepairResult {
  try {
    /* 整份读入内存：重建 xref 需要扫描全文字节偏移 */
    const raw = readFileSync(inputPath)
    const { data, action } = rebuildPdf(raw)
    mkdirSync(outDir, { recursive: true })
    const stem = basename(inputPath, extname(inputPath)) || 'document'
    /* Windows 文件名非法字符统一替换成下划线，避免 writeFileSync 抛 EINVAL */
    const safeStem = stem.replace(/[\\/:*?"<>|]/g, '_')
    const outPath = join(outDir, `${safeStem}-已修复.pdf`)
    writeFileSync(outPath, data)
    return { ok: true, path: outPath, action }
  } catch (error) {
    /* 任何异常都转成结构化结果，IPC 层不需要 try/catch */
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}
