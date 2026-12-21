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

/** 判断错误信息是否属于「也许能修」的 PDF 结构错误 */
export function isRepairablePdfError(name: string | undefined, message: string): boolean {
  if (name === 'PasswordException' || name === 'AbortException') return false
  return /invalid pdf|invalid pdf structure|missing pdf|bad xref|xref|format ?error|unexpected response|empty|could not|corrupt|no pdf/i.test(
    `${name ?? ''} ${message}`
  )
}

/**
 * 扫描对象、重建 xref，返回修好的完整字节。
 * 失败抛 Error（带中文原因）。
 */
export function rebuildPdf(buffer: Buffer): { data: Buffer; action: string } {
  if (buffer.length < 64) throw new Error('文件太小，几乎没有内容')
  let work = buffer
  const notes: string[] = []

  // 1) 去掉 %PDF- 之前的垃圾前缀
  const headerAt = work.indexOf('%PDF-')
  if (headerAt < 0) throw new Error('找不到 %PDF- 文件头，不是 PDF 文件')
  if (headerAt > 0) {
    work = work.subarray(headerAt)
    notes.push('去掉文件头前的多余字节')
  }

  // 2) 扫描所有顶层对象
  const text = work.toString('latin1')
  const re = /(?:^|[\r\n])(\d+)\s+(\d+)\s+obj\b/g
  const offsets = new Map<number, number>()
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    const num = Number(m[1])
    const start = m.index + (m[0].startsWith('\r') || m[0].startsWith('\n') ? 1 : 0)
    if (!offsets.has(num)) offsets.set(num, start)
  }
  if (offsets.size === 0) throw new Error('没有找到任何 PDF 对象，内容损坏过重')

  // 3) 找 Catalog（根对象）与 Info —— 按每个对象的代码块边界检查，
  //    不能跨对象去搜 /Type /Catalog，否则会把排在前面的任意对象误当根。
  const sorted = [...offsets.entries()].sort((a, b) => a[1] - b[1])
  let rootObj: number | null = null
  let infoObj: number | null = null
  for (let i = 0; i < sorted.length; i++) {
    const [num, start] = sorted[i]
    const end = i + 1 < sorted.length ? sorted[i + 1][1] : text.length
    const block = text.slice(start, Math.min(end, start + 4000))
    if (rootObj === null && /\/Type\s*\/Catalog\b/.test(block)) rootObj = num
    if (infoObj === null && /\/Type\s*\/Info\b/.test(block)) infoObj = num
  }
  if (rootObj === null) {
    throw new Error('找不到文档根对象（Catalog），无法自动修复')
  }

  // 5) 重建 xref
  const maxObj = Math.max(...offsets.keys())
  const lines: string[] = ['xref', `0 ${maxObj + 1}`]
  lines.push('0000000000 65535 f ')
  for (let i = 1; i <= maxObj; i++) {
    const off = offsets.get(i)
    lines.push(off === undefined ? '0000000000 65535 f ' : `${String(off).padStart(10, '0')} 00000 n `)
  }
  let trailer = `<< /Size ${maxObj + 1} /Root ${rootObj} 0 R`
  if (infoObj !== null) trailer += ` /Info ${infoObj} 0 R`
  trailer += ' >>'

  // 6) 去掉残留的尾部 %%EOF（如果有）再拼新的
  let base = work
  const eofTail = base.lastIndexOf('%%EOF')
  if (eofTail >= 0) base = base.subarray(0, eofTail)
  if (base.length > 0 && base[base.length - 1] !== 0x0a) base = Buffer.concat([base, Buffer.from('\n')])

  const xrefOffset = base.length
  const tail = Buffer.from(`${lines.join('\n')}\ntrailer\n${trailer}\nstartxref\n${xrefOffset}\n%%EOF\n`, 'latin1')
  notes.push('重建 xref 表与 trailer')
  return { data: Buffer.concat([base, tail]), action: notes.join('，') }
}

/** 读取磁盘上的 PDF，修好后写到输出目录 */
export function repairPdfFile(inputPath: string, outDir: string): RepairResult {
  try {
    const raw = readFileSync(inputPath)
    const { data, action } = rebuildPdf(raw)
    mkdirSync(outDir, { recursive: true })
    const stem = basename(inputPath, extname(inputPath)) || 'document'
    const safeStem = stem.replace(/[\\/:*?"<>|]/g, '_')
    const outPath = join(outDir, `${safeStem}-已修复.pdf`)
    writeFileSync(outPath, data)
    return { ok: true, path: outPath, action }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}
