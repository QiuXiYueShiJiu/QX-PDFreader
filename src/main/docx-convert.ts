// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * Word（.docx）→ PDF 转换。
 *
 * ── 设计：Word 文档一律先「印刷」成 PDF，再交给阅读器 ──────────
 *   阅读器的能力全建在 PDF 上：缩放、双栏、批注、选中改字、扫描页 OCR、
 *   导出、页面结构编辑、缩略图、最近文件……如果给 docx 单独做一套，
 *   等于把整个应用再写一遍，而且功能一定会和 PDF 那套渐行渐远。
 *
 *   所以这里做的是「格式入口」而不是「第二套阅读器」：
 *     隐藏窗口加载 docx.html（docx-preview 排版）→ printToPDF
 *     → 得到一个**带真实文字层**的 PDF → 后续流程一行都不用改。
 *
 *   和图片的处理方式（imageToPdfFile）刻意保持同构，包括缓存、去重、串行链，
 *   因为踩过的坑是同一批：连开两个文件时的竞态、缓存文件被截断、大文件拖慢首屏。
 *
 * ── 为什么用 printToPDF 而不是把每页画成图片 ──────────────────
 *   printToPDF 产出的是矢量 + 文字层，放大不糊、能选中、能搜索；
 *   画成图片就只是截图，选中改字和 OCR 全部退化。
 */

import { app, BrowserWindow } from 'electron'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { basename, extname, join, resolve } from 'node:path'

/**
 * 认哪些后缀。
 *
 * 只放 OOXML 家族：.docx 正文、.docm 带宏、.dotx 模板。
 * 老式二进制 .doc **不支持** —— 它不是 zip，任何纯 JS 解析器都读不了；
 * 直接放进来只会让用户看到「文件已损坏」。这类文件在打开时会被
 * 明确挡下来并提示「另存为 .docx」（见 index.ts 的 openFileInWindow）。
 */
export const DOCX_EXTS: readonly string[] = ['.docx', '.docm', '.dotx']

/** 对话框里的后缀写法（不带点） */
export const DOCX_DIALOG_EXTS: readonly string[] = DOCX_EXTS.map((ext) => ext.slice(1))

export function isDocxFile(filePath: string): boolean {
  return DOCX_EXTS.includes(extname(filePath).toLowerCase())
}

/* ============================================================
 * 打开元数据：临时 PDF ↔ 原 Word 文档
 * ============================================================ */

export interface DocxOpenMeta {
  /** 原 .docx 绝对路径 */
  sourcePath: string
  /** 原文件名（标签页、最近文件、导出默认名都用它） */
  originalName: string
  /** 实际打开的 PDF 路径 */
  tempPath: string
  /** 渲染层/主进程据此判断「这是 Word 文档」 */
  isDocx: true
  /** 页数（转换时已知，省得再解析一遍） */
  pages: number
  openedAt: number
}

const MAX_META = 64
const metaByTempPath = new Map<string, DocxOpenMeta>()

function metaSidecarPath(tempPath: string): string {
  return `${tempPath}.json`
}

function rememberDocxMeta(meta: DocxOpenMeta): void {
  const key = resolve(meta.tempPath)
  metaByTempPath.delete(key)
  metaByTempPath.set(key, meta)
  while (metaByTempPath.size > MAX_META) {
    const oldest = metaByTempPath.keys().next().value
    if (oldest === undefined) break
    metaByTempPath.delete(oldest)
  }
}

function writeDocxMetaSidecar(meta: DocxOpenMeta): void {
  try {
    writeFileSync(metaSidecarPath(meta.tempPath), JSON.stringify(meta), 'utf8')
  } catch {
    /* 旁车只是加速信息，写不进去不影响打开 */
  }
}

/**
 * 按临时 PDF 路径取原 Word 文档信息；不是 Word 文档返回 null。
 *
 * 为什么要有旁车：缓存目录跨进程重启保留，而内存里的 Map 没有。
 * 重启后从「最近文件」点开同一个文件，没有旁车就只能显示
 * `报告-3f9a1c0d.pdf` 这种名字。
 */
export function getDocxMeta(tempPath: string): DocxOpenMeta | null {
  if (!tempPath) return null
  const key = resolve(tempPath)
  const cached = metaByTempPath.get(key)
  if (cached) return cached
  try {
    const parsed = JSON.parse(readFileSync(metaSidecarPath(key), 'utf8')) as Partial<DocxOpenMeta>
    if (!parsed || parsed.isDocx !== true) return null
    if (!parsed.sourcePath || !parsed.originalName) return null
    const meta = { ...(parsed as DocxOpenMeta), tempPath: key }
    rememberDocxMeta(meta)
    return meta
  } catch {
    return null
  }
}

/* ============================================================
 * 缓存与并发
 * ============================================================ */

function cacheDir(): string {
  return join(app.getPath('userData'), 'docx-cache')
}

/** Windows 文件名里不允许的字符统一换成下划线 */
function safeBaseName(source: string): string {
  const raw = basename(source, extname(source))
  const cleaned = raw
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/[\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned.slice(0, 80) || 'document'
}

/** 指纹含 mtime + size：源文件一改就换缓存名，绝不会拿旧排版当新文档 */
function docxHash8(source: string): string {
  let stamp = ''
  try {
    const st = statSync(source)
    stamp = `${st.mtimeMs}:${st.size}`
  } catch {
    stamp = String(Date.now())
  }
  return createHash('sha1').update(`${resolve(source)}|${stamp}`).digest('hex').slice(0, 8)
}

function cachePathOf(source: string): string {
  return join(cacheDir(), `${safeBaseName(source)}-${docxHash8(source)}.pdf`)
}

/*
 * 三道保险，和 imageToPdfFile 完全同构：
 *   1. 同一个文件同时只跑一次（inFlight 去重），重复请求共享同一个 Promise；
 *   2. 全局串行链，保证缓存文件的读写不交错；
 *   3. 命中缓存不进链 —— 命中等价于一次 utimes，排队只会让连开多篇时白等。
 */
const docxInFlight = new Map<string, Promise<string>>()
let docxChain: Promise<unknown> = Promise.resolve()

/** 转换进度回调：首次转换一份大文档可能要几秒，界面需要知道「在忙」 */
export type DocxProgress = (stage: 'render' | 'print' | 'done') => void

export function docxToPdfFile(
  source: string,
  allowPath: (p: string) => void,
  onProgress?: DocxProgress
): Promise<string> {
  const abs = resolve(source)
  const cached = cachePathOf(abs)
  const key = cached

  const running = docxInFlight.get(key)
  if (running) return running

  if (existsSync(cached)) {
    return docxToPdfFileOnce(abs, cached, allowPath, onProgress)
  }

  const job = docxChain.then(() => docxToPdfFileOnce(abs, cached, allowPath, onProgress))
  docxInFlight.set(key, job)
  docxChain = job.then(
    () => undefined,
    () => undefined
  )
  return job.finally(() => {
    docxInFlight.delete(key)
  })
}

/** 清掉过期缓存：保留最近 32 个，且删掉 7 天没被碰过的 */
function pruneDocxCache(dir: string): void {
  try {
    const files = readdirSync(dir)
      .filter((name) => name.endsWith('.pdf'))
      .map((name) => {
        const full = join(dir, name)
        let at = 0
        try {
          at = statSync(full).mtimeMs
        } catch {
          at = 0
        }
        return { full, at }
      })
      .sort((a, b) => b.at - a.at)

    const cutoff = Date.now() - 7 * 24 * 3600 * 1000
    files.forEach((item, index) => {
      if (index < 32 && item.at >= cutoff) return
      try {
        rmSync(item.full, { force: true })
        rmSync(`${item.full}.json`, { force: true })
      } catch {
        /* 删不掉就留着，下次再说 */
      }
    })
  } catch {
    /* 缓存清理失败不影响打开 */
  }
}

/* ============================================================
 * 隐藏窗口 → PDF
 * ============================================================ */

/** 把本机路径编成 pdf-file:// 地址（与 print.html 用的编法一致） */
function encodeDocxFileUrl(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/')
  const encoded = normalized
    .split('/')
    .map((seg) => encodeURIComponent(seg).replace(/%3A/gi, ':'))
    .join('/')
  return `pdf-file:///${encoded}`
}

/** 1 CSS 像素 = 1/96 英寸；Electron 的 pageSize 用微米 */
function pxToMicrons(px: number): number {
  return Math.round((px * 25400) / 96)
}

interface DocxRenderInfo {
  pages: number
  widthPx: number
  heightPx: number
}

/** 渲染超时：一份 300 页的文档在慢机器上排版要十几秒，给足两分钟 */
const RENDER_TIMEOUT_MS = 120_000

async function renderDocxToPdf(
  abs: string,
  allowPath: (p: string) => void,
  onProgress?: DocxProgress
): Promise<Buffer> {
  /* 渲染页要经 pdf-file:// 取原始 docx，必须先登记进协议允许集 */
  allowPath(abs)

  const devUrl = process.env['ELECTRON_RENDERER_URL']
  const win = new BrowserWindow({
    show: false,
    width: 1200,
    height: 1600,
    backgroundColor: '#ffffff',
    webPreferences: {
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
      /* 隐藏窗口默认会被降频，排版需要正常速度 */
      backgroundThrottling: false
    }
  })

  const consoleLines: string[] = []
  win.webContents.on('console-message', (_event, _level, message) => {
    if (message) consoleLines.push(message)
  })

  try {
    const search = `docx=${encodeURIComponent(encodeDocxFileUrl(abs))}`
    if (devUrl) {
      await win.loadURL(`${devUrl}/docx.html?${search}`)
    } else {
      await win.loadFile(join(__dirname, '../renderer/docx.html'), { search })
    }

    onProgress?.('render')

    /* 轮询渲染完成标志：排版是异步的，没有可等的事件 */
    const started = Date.now()
    let info: DocxRenderInfo | null = null
    while (Date.now() - started < RENDER_TIMEOUT_MS) {
      let state: { ready: boolean; info: DocxRenderInfo | null; error: string | null } | null = null
      try {
        state = (await win.webContents.executeJavaScript(
          '({ ready: !!window.__docxReady, info: window.__docxInfo || null, error: window.__docxError || null })',
          true
        )) as { ready: boolean; info: DocxRenderInfo | null; error: string | null }
      } catch {
        /*
         * 页面还没加载完时 executeJavaScript 会抛「context 不存在」，
         * 这是正常现象，继续等即可 —— 真正的失败由渲染页写进 __docxError。
         */
        state = null
      }

      if (state?.error) {
        throw new Error(state.error)
      }
      if (state?.ready && state.info && state.info.pages > 0) {
        info = state.info
        break
      }
      await new Promise((r) => setTimeout(r, 200))
    }

    if (!info) {
      const detail = consoleLines.slice(-3).join(' | ')
      throw new Error(`Word 文档排版超时${detail ? `：${detail}` : ''}`)
    }

    onProgress?.('print')

    const pdf = await win.webContents.printToPDF({
      printBackground: true,
      /* 纸型由渲染页注入的 @page 决定（不同文档的纸张大小不一样） */
      preferCSSPageSize: true,
      pageSize: {
        width: pxToMicrons(info.widthPx),
        height: pxToMicrons(info.heightPx)
      },
      margins: { top: 0, bottom: 0, left: 0, right: 0 },
      scale: 1,
      displayHeaderFooter: false
    })

    /*
     * 校验产物：printToPDF 在渲染页崩溃时也可能「成功」返回一个空壳。
     * PDF 必须以 %PDF 开头，而且一页文档不可能只有几百字节。
     */
    if (pdf.length < 512 || pdf.subarray(0, 4).toString('latin1') !== '%PDF') {
      throw new Error('转换出的 PDF 无效（文档可能已损坏）')
    }
    return pdf
  } finally {
    if (!win.isDestroyed()) win.destroy()
  }
}

async function docxToPdfFileOnce(
  abs: string,
  cached: string,
  allowPath: (p: string) => void,
  onProgress?: DocxProgress
): Promise<string> {
  const dir = cacheDir()
  mkdirSync(dir, { recursive: true })

  if (existsSync(cached)) {
    /* 命中就刷新 mtime，让它排在「最近使用」里，不被滚动清理掉 */
    try {
      const now = new Date()
      utimesSync(cached, now, now)
    } catch {
      /* 忽略 */
    }
    onProgress?.('done')
    return cached
  }

  let pages = 0
  const pdf = await renderDocxToPdf(abs, allowPath, onProgress).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    /*
     * 渲染页给的话术本身就是完整的句子（「这不是标准的 .docx 文件…」），
     * 再套一层「这份 Word 文档打不开：」会变成「打不开：这不是…」这种车轱辘话。
     */
    if (/^(这不是|这份|读取|缺少|页数|Word 文档)/.test(message)) throw new Error(message)
    throw new Error(`这份 Word 文档打不开：${message}`)
  })

  /* 页数从 PDF 里数一遍：渲染页给的页数在极端情况下会与实际出页不一致 */
  pages = countPdfPages(pdf)

  /*
   * 先写临时文件再改名：中途崩溃/断电不会留下一个半截的缓存文件，
   * 否则下次命中缓存会直接打开一个坏 PDF（图片那边踩过同样的坑）。
   */
  const tmp = `${cached}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, pdf)
  try {
    renameSync(tmp, cached)
  } catch (error) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      /* 忽略 */
    }
    throw new Error(`写入转换结果失败：${String(error)}`)
  }

  const meta: DocxOpenMeta = {
    sourcePath: abs,
    originalName: basename(abs),
    tempPath: cached,
    isDocx: true,
    pages,
    openedAt: Date.now()
  }
  rememberDocxMeta(meta)
  writeDocxMetaSidecar(meta)
  pruneDocxCache(dir)

  onProgress?.('done')
  return cached
}

/**
 * 数一份 PDF 有多少页。
 *
 * 不引 pdf-lib 到这条链路上（主进程里已经有一份，但这里只需要页数，
 * 用最省的方式：找 `/Type /Page` 的出现次数，再退回 `/Count`）。
 * 数错也只是元数据里的页数不准，不影响打开 —— 渲染层会自己解析真实页数。
 */
function countPdfPages(pdf: Buffer): number {
  const text = pdf.toString('latin1')
  const matches = text.match(/\/Type\s*\/Page[^s]/g)
  if (matches && matches.length > 0) return matches.length
  const counts = Array.from(text.matchAll(/\/Count\s+(\d+)/g))
  let max = 0
  for (const m of counts) {
    const n = Number.parseInt(m[1], 10)
    if (Number.isFinite(n) && n > max) max = n
  }
  return max
}
