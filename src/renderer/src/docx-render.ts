// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * Word（.docx）渲染页：把 Word 文档排版成一叠「纸页」，交给 printToPDF 变成 PDF。
 *
 * ── 为什么绕一圈先变 PDF ──────────────────────────────────────
 *   阅读器的整套能力（缩放、双栏、批注、选中改字、扫描页 OCR、导出、
 *   页面结构编辑）全部建立在 PDF 之上。把 Word 文档在这里「印刷」成
 *   真正的 PDF，下游一行都不用改，功能自然完全一致；
 *   反过来给 docx 单独做一套批注/导出，等于把整个应用重写一遍。
 *
 *   而且 printToPDF 产出的是**带真实文字层**的 PDF，不是截图 ——
 *   所以「选中改字」「复制文字」「全文搜索」在 Word 文档上同样可用。
 *
 * ── 与主进程的约定 ────────────────────────────────────────────
 *   入参 query: ?docx=<pdf-file:/// 编码后的地址>
 *   完成：window.__docxInfo = { pages, widthPx, heightPx } 且 window.__docxReady = true
 *   失败：window.__docxError = '原因'
 */

import { renderAsync } from 'docx-preview'

declare global {
  interface Window {
    __docxReady?: boolean
    __docxInfo?: { pages: number; widthPx: number; heightPx: number }
    __docxError?: string
  }
}

/** 页数上限：超过这个量级渲染窗口会吃掉太多内存，也说明文件不正常 */
const MAX_PAGES = 800

function fail(message: string): void {
  window.__docxError = message
  const status = document.getElementById('status')
  if (status) status.textContent = `Word 渲染失败：${message}`
}

/**
 * 把 CSS 长度解析成像素。
 *
 * ★ 这里必须认单位：docx-preview 0.4 把页宽写成 `595.3pt`（PDF 点），
 *   而不是 px。早先直接 parseFloat 当成 px 用，`@page` 就变成
 *   `595px × 842px`，Chromium 再按 1px = 0.75pt 折算，纸型整体缩到
 *   原来的 3/4 —— 表现为「A4 文档打印出来是 A5，而且每页都被撑成两页」。
 */
function parseLength(raw: string): number {
  const m = /^\s*(-?[\d.]+)\s*(px|pt|pc|cm|mm|in|q)?\s*$/i.exec(raw ?? '')
  if (!m) return 0
  const value = Number.parseFloat(m[1])
  if (!Number.isFinite(value) || value <= 0) return 0
  switch ((m[2] ?? 'px').toLowerCase()) {
    case 'pt':
      return (value * 96) / 72
    case 'pc':
      return value * 16
    case 'cm':
      return (value * 96) / 2.54
    case 'mm':
      return (value * 96) / 25.4
    case 'q':
      return (value * 96) / 101.6
    case 'in':
      return value * 96
    default:
      return value
  }
}

/** 从内联样式里取像素值（页宽 / 页高） */
function pxOf(style: CSSStyleDeclaration, prop: 'width' | 'minHeight' | 'height'): number {
  const name = prop === 'minHeight' ? 'min-height' : prop
  return parseLength(style.getPropertyValue(name))
}

/**
 * 等图片解码完成。
 *
 * docx 里的图片被 docx-preview 转成了 data URL（useBase64URL），
 * 不 await 的话打印出来可能是空白框 —— 排版已经结束但像素还没解出来。
 */
async function waitForImages(root: HTMLElement): Promise<void> {
  const images = Array.from(root.querySelectorAll('img'))
  await Promise.all(
    images.map(async (img) => {
      if (img.complete && img.naturalWidth > 0) return
      try {
        await img.decode()
      } catch {
        /* 单张图坏了不该拦住整篇文档 */
      }
    })
  )
}

async function main(): Promise<void> {
  const params = new URLSearchParams(window.location.search)
  const url = params.get('docx') ?? ''
  if (!url) {
    fail('缺少 docx 参数')
    return
  }

  const container = document.getElementById('doc')
  if (!container) {
    fail('页面容器缺失')
    return
  }

  const status = document.getElementById('status')
  if (status) status.textContent = '正在排版 Word 文档…'

  const response = await fetch(url)
  if (!response.ok) {
    fail(`读取文件失败（HTTP ${response.status}）`)
    return
  }
  const data = await response.arrayBuffer()
  if (data.byteLength === 0) {
    fail('文件是空的')
    return
  }

  await renderAsync(data, container, document.head, {
    className: 'docx',
    inWrapper: true,
    /* 按原文档的分页符分页；忽略它会退化成一条无限长的纸带 */
    breakPages: true,
    ignoreLastRenderedPageBreak: false,
    /* 页眉页脚、脚注尾注都画出来，否则打印件和 Word 里看到的不一样 */
    renderHeaders: true,
    renderFooters: true,
    renderFootnotes: true,
    renderEndnotes: true,
    /* 图片转 data URL：打印时不需要再去取 blob，路径问题归零 */
    useBase64URL: true,
    experimental: true,
    ignoreWidth: false,
    ignoreHeight: false,
    ignoreFonts: false
  })

  await waitForImages(container)
  /* 字体没就绪就打印，中文会先按 fallback 字体排一遍，行宽全错 */
  try {
    await document.fonts?.ready
  } catch {
    /* 老内核没有 FontFaceSet，忽略 */
  }

  const sections = Array.from(container.querySelectorAll<HTMLElement>('section.docx'))
  if (sections.length === 0) {
    fail('这份文档里没有可显示的正文（可能是空文档或加密文档）')
    return
  }
  if (sections.length > MAX_PAGES) {
    fail(`页数过多（${sections.length} 页，上限 ${MAX_PAGES} 页）`)
    return
  }

  /*
   * 纸张尺寸取第一页的「标称」宽高（docx-preview 把 sectPr 里的
   * 页面尺寸写成了内联 width / min-height），而不是实测高度 ——
   * 实测高度会被内容撑开，用它当纸型会导致整篇缩放错位。
   */
  const first = sections[0]
  const rect = first.getBoundingClientRect()
  const nominalW = pxOf(first.style, 'width') || rect.width
  const nominalH =
    pxOf(first.style, 'minHeight') || pxOf(first.style, 'height') || rect.height
  const widthPx = Math.round(nominalW)
  const heightPx = Math.round(nominalH)

  /*
   * 分页收口。
   *
   * docx-preview 是按原文档里的分页符切的页，个别段落可能比纸面高出几像素，
   * 那样 Chromium 会把它挤出一张几乎空白的纸。差得不多就按纸高裁掉；
   * 差得多的（长表格、大图）宁可让它溢出成新的一页，也不能把内容裁没了。
   */
  for (const section of sections) {
    const natural = section.scrollHeight
    if (natural > heightPx + 4 && natural <= heightPx * 1.06) {
      section.style.height = `${heightPx}px`
      section.style.overflow = 'hidden'
    }
  }

  /* 真正决定纸型的是 @page —— printToPDF 打开 preferCSSPageSize 后按它出页 */
  const pageStyle = document.createElement('style')
  pageStyle.textContent = `
    @page {
      size: ${widthPx}px ${heightPx}px;
      margin: 0;
    }
    html, body {
      margin: 0;
      padding: 0;
      background: #ffffff;
    }
    .docx-wrapper {
      padding: 0 !important;
      background: #ffffff !important;
    }
    .docx-wrapper > section.docx {
      margin: 0 !important;
      box-shadow: none !important;
      page-break-after: always;
      break-after: page;
    }
    .docx-wrapper > section.docx:last-child {
      page-break-after: auto;
      break-after: auto;
    }
  `
  document.head.appendChild(pageStyle)

  if (status) status.textContent = ''

  window.__docxInfo = { pages: sections.length, widthPx, heightPx }
  window.__docxReady = true
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error)
  /*
   * 最常见的两种真实原因单独给话术：
   *   · 老式 .doc（OLE 复合文档）根本不是 zip，docx-preview 一读就抛；
   *   · 加密文档的 OOXML 也是 zip，但里面只有 EncryptionInfo，正文读不出来。
   */
  if (/central directory|end of data|not a zip|invalid signature/i.test(message)) {
    fail('这不是标准的 .docx 文件（老式 .doc 请先用 Word/WPS 另存为 .docx）')
    return
  }
  fail(message)
})
