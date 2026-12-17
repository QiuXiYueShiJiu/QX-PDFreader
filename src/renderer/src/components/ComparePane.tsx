// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * 分屏对比（2.0.0，需求清单 B12）。
 *
 * ── 为什么单独写一个渲染器 ────────────────────────────────────
 *   主阅读区 `<DocumentView>` 与 zustand store 深度耦合（页码、缩放、
 *   批注、编辑工具、OCR 全在一份状态里）。要让它出第二份实例，
 *   就得把 store 改成「按窗格分片」，那是把整个渲染层重构一遍，
 *   风险远大于收益。
 *
 *   对比阅读的真实诉求是「左边教材、右边习题，两边各滚各的」——
 *   不需要在参考窗里批注。所以这里做一个**独立的轻量渲染器**：
 *   自己拿 pdf.js 文档、自己算缩放、自己滚、自己记页码，
 *   与主窗格零共享状态，互不干扰。
 *
 * ── 明确的边界 ───────────────────────────────────────────────
 *   · 参考窗只读：不画批注、不选中编辑，标题栏写明「参考窗」；
 *   · 主窗格能力完全不变（导出的批注、OCR、编辑都仍作用在左侧）；
 *   · 关掉分屏不丢状态：主窗格页码/缩放不受影响（本来就分开存）。
 */

import { useEffect, useRef, useState, type DragEvent as ReactDragEvent } from 'react'
import * as pdfjsLib from 'pdfjs-dist'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import { ChevronLeft, ChevronRight, ChevronsLeftRight, FilePlus2, Minus, Plus, X } from 'lucide-react'
import { useViewer } from '../store'

/** 把本地绝对路径转成 pdf-file:// URL（保留盘符冒号，其余分段编码）。 */
function toPdfUrl(filePath: string): string {
  /* 去掉开头斜杠：POSIX 绝对路径拼成 pdf-file:////home/... 时会被浏览器当成主机名并小写化 */
  const normalized = filePath.replace(/\\/g, '/').replace(/^\/+/, '')
  const encoded = normalized
    .split('/')
    .map((seg) => encodeURIComponent(seg).replace(/%3A/gi, ':'))
    .join('/')
  return `pdf-file:///${encoded}`
}

/** 取路径最后一段作为参考窗标题。 */
function baseName(filePath: string): string {
  const parts = filePath.split(/[\\/]/)
  return parts[parts.length - 1] || filePath
}

/**
 * 右侧分屏对比参考窗（只读、独立于主渲染器）。
 * 自行管理 pdf.js 文档、缩放、每页画布渲染与滚动页码计算，不与主文档状态共享。
 */
export function ComparePane(): JSX.Element | null {
  const open = useViewer((s) => s.compareOpen)
  const path = useViewer((s) => s.comparePath)
  const close = useViewer((s) => s.closeComparePane)
  const openCompare = useViewer((s) => s.openComparePane)

  const hostRef = useRef<HTMLDivElement | null>(null)
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [page, setPage] = useState(1)
  const [width, setWidth] = useState(0)
  const [zoom, setZoom] = useState(1)
  /** 每一页的包裹节点（用 getBoundingClientRect 计算当前页码，比 offsetTop 稳定） */
  const pageElsRef = useRef<HTMLElement[]>([])
  /** 渲染代数：缩放/换文档时让上一轮异步渲染立刻作废，避免旧画布插进新列表 */
  const renderSeqRef = useRef(0)
  /** 右侧参考窗是否可滚动 */
  const [ready, setReady] = useState(false)

  /* 面板宽度 —— 缩放基准，宽度变了要重排 */
  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? 0
      setWidth(Math.max(0, Math.round(w)))
    })
    ro.observe(host)
    return () => ro.disconnect()
  }, [open])

  /* 加载文档 */
  useEffect(() => {
    if (!open || !path) {
      setDoc(null)
      return
    }
    let cancelled = false
    setLoading(true)
    setError('')
    setPage(1)
    const task = (async () => {
      /*
       * 对比文件是渲染层直接喂给 pdf.js 的，主进程的 pdf-file:// 白名单
       * 默认只放行主阅读区打开过的文档；这里先登记路径，否则会 403 打不开。
       */
      const allowed = await window.pdfApp.compare.allow(path).catch(() => false)
      if (cancelled) return null
      if (!allowed) {
        setLoading(false)
        setError('这个文件无法读取（只支持本地 PDF）')
        return null
      }
      return pdfjsLib.getDocument({ url: toPdfUrl(path), disableAutoFetch: false, verbosity: 0 })
    })()
    void task
      .then((pending) => {
        if (!pending) return
        return pending.promise.then((loaded) => {
          if (cancelled) {
            void loaded.destroy()
            return
          }
          setDoc(loaded)
          setLoading(false)
        })
      })
      .catch((e: unknown) => {
        if (cancelled) return
        setDoc(null)
        setLoading(false)
        setError(e instanceof Error ? e.message : String(e))
      })
    return () => {
      cancelled = true
      void task.then((pending) => pending?.destroy()).catch(() => {})
    }
  }, [open, path])

  /* 渲染全部页面（对比用；渲染期间若缩放/换文档则旧任务立即作废） */
  useEffect(() => {
    const scroller = hostRef.current
    if (!scroller) return
    const mySeq = ++renderSeqRef.current
    setReady(false)
    if (!doc || width <= 0) {
      scroller.innerHTML = ''
      pageElsRef.current = []
      return
    }
    let cancelled = false

    const render = async (): Promise<void> => {
      scroller.innerHTML = ''
      pageElsRef.current = []
      const usable = Math.max(160, width - 28)
      const nodes: HTMLElement[] = []

      for (let n = 1; n <= doc.numPages; n += 1) {
        if (cancelled || mySeq !== renderSeqRef.current) return
        // eslint-disable-next-line no-await-in-loop
        const pdfPage = await doc.getPage(n)
        if (cancelled || mySeq !== renderSeqRef.current) return
        const base = pdfPage.getViewport({ scale: 1 })
        const scale = (usable / base.width) * zoom
        const viewport = pdfPage.getViewport({ scale })
        const canvas = document.createElement('canvas')
        canvas.width = Math.max(1, Math.floor(viewport.width))
        canvas.height = Math.max(1, Math.floor(viewport.height))
        canvas.className = 'compare-pane__canvas'
        canvas.dataset.page = String(n)
        const ctx = canvas.getContext('2d')
        if (!ctx) continue
        /* PDF 页面透明，先铺白底再绘制，否则深色主题下会透出背景显得发灰 */
        ctx.fillStyle = '#ffffff'
        ctx.fillRect(0, 0, canvas.width, canvas.height)
        const box = document.createElement('div')
        box.className = 'compare-pane__page'
        box.dataset.page = String(n)
        box.appendChild(canvas)
        const tag = document.createElement('span')
        tag.className = 'compare-pane__tag'
        tag.textContent = String(n)
        box.appendChild(tag)
        scroller.appendChild(box)
        nodes.push(box)
        // eslint-disable-next-line no-await-in-loop
        await pdfPage.render({ canvasContext: ctx, viewport }).promise
        if (cancelled || mySeq !== renderSeqRef.current) return
        pdfPage.cleanup()
      }

      if (cancelled || mySeq !== renderSeqRef.current) return
      pageElsRef.current = nodes
      setReady(true)
    }

    void render()
    return () => {
      cancelled = true
    }
  }, [doc, width, zoom])

  /* 滚动时更新「当前第几页」—— 取最靠近顶部且已在视口内的页 */
  useEffect(() => {
    const scroller = hostRef.current
    if (!scroller) return
    const onScroll = (): void => {
      const top = scroller.getBoundingClientRect().top + 12
      const nodes = pageElsRef.current
      let current = 1
      for (let i = 0; i < nodes.length; i += 1) {
        const rect = nodes[i].getBoundingClientRect()
        if (rect.top <= top) current = i + 1
        else break
      }
      setPage(current)
    }
    scroller.addEventListener('scroll', onScroll, { passive: true })
    return () => scroller.removeEventListener('scroll', onScroll)
  }, [doc, width, zoom, open, ready])

  /** 跳到参考窗的指定页（钳制到有效范围并滚动到该页顶部） */
  const goPage = (target: number): void => {
    const nodes = pageElsRef.current
    if (nodes.length === 0) return
    const n = Math.min(Math.max(1, target), nodes.length)
    nodes[n - 1].scrollIntoView({ block: 'start' })
    setPage(n)
  }

  if (!open) return null

  /** 重新选择对比文件（专用对话框，取到路径后只切换右侧参考窗，不往主阅读区开新标签）。 */
  const pick = async (): Promise<void> => {
    const picked = await window.pdfApp.compare.pick()
    if (picked?.ok && picked.path) openCompare(picked.path)
  }

  /** 把 PDF 拖到右半区：只开参考窗，不触发全局拖放的「新标签打开」。 */
  const onDropZone = (event: ReactDragEvent<HTMLElement>): void => {
    if (!event.dataTransfer?.types.includes('Files')) return
    event.preventDefault()
    event.stopPropagation()
    for (const file of Array.from(event.dataTransfer.files)) {
      const p = window.pdfApp?.files?.pathForFile(file) ?? ''
      if (p && p.toLowerCase().endsWith('.pdf')) {
        openCompare(p)
        break
      }
    }
  }

  return (
    <aside
      className="compare-pane"
      data-compare-pane="1"
      aria-label="对比参考窗"
      onDragOver={(e) => {
        if (e.dataTransfer?.types.includes('Files')) {
          e.preventDefault()
          e.stopPropagation()
          e.dataTransfer.dropEffect = 'copy'
        }
      }}
      onDrop={onDropZone}
    >
      <header className="compare-pane__head">
        <ChevronsLeftRight size={15} aria-hidden="true" />
        <span className="compare-pane__title" title={path || '参考窗'}>
          {path ? baseName(path) : '对比参考窗'}
        </span>
        <span className="compare-pane__tagline">参考窗 · 只读</span>
        <div className="compare-pane__tools">
          <button
            type="button"
            className="compare-pane__btn"
            data-tb-id="compare-prev"
            onClick={() => goPage(page - 1)}
            disabled={!doc || page <= 1}
            title="参考窗上一页"
            aria-label="参考窗上一页"
          >
            <ChevronLeft size={14} />
          </button>
          <button
            type="button"
            className="compare-pane__btn"
            data-tb-id="compare-next"
            onClick={() => goPage(page + 1)}
            disabled={!doc || page >= doc.numPages}
            title="参考窗下一页"
            aria-label="参考窗下一页"
          >
            <ChevronRight size={14} />
          </button>
          <button
            type="button"
            className="compare-pane__btn"
            data-tb-id="compare-pick"
            onClick={() => void pick()}
            title="换一个文件来做对比"
          >
            <FilePlus2 size={14} />
          </button>
          <button
            type="button"
            className="compare-pane__btn"
            data-tb-id="compare-zoom-out"
            onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.1).toFixed(2))))}
            title="缩小"
          >
            <Minus size={14} />
          </button>
          <span className="compare-pane__page" data-compare-page={page}>
            {doc ? `${page} / ${doc.numPages}` : '—'}
          </span>
          <button
            type="button"
            className="compare-pane__btn"
            data-tb-id="compare-zoom-in"
            onClick={() => setZoom((z) => Math.min(3, Number((z + 0.1).toFixed(2))))}
            title="放大"
          >
            <Plus size={14} />
          </button>
          <button
            type="button"
            className="compare-pane__btn"
            data-tb-id="compare-close"
            aria-label="关闭对比"
            onClick={close}
            title="关闭对比"
          >
            <X size={14} />
          </button>
        </div>
      </header>

      {!path ? (
        <div className="compare-pane__empty">
          <p>选一个 PDF 放在右边，和左边的文件对照着看。</p>
          <p className="compare-pane__hint">也可以把文件直接拖到右半区。</p>
          <button
            type="button"
            className="compare-pane__pick"
            data-tb-id="compare-pick-empty"
            onClick={() => void pick()}
          >
            <FilePlus2 size={15} /> 选择对比文件
          </button>
        </div>
      ) : null}

      {loading ? <p className="compare-pane__note">正在加载…</p> : null}
      {error ? (
        <p className="compare-pane__note compare-pane__note--bad" data-compare-error="1">
          打不开这个文件：{error}
        </p>
      ) : null}

      <div className="compare-pane__scroll" data-compare-scroll="1" ref={hostRef}>
        {/* 画布由上面的 effect 直接挂进这个容器 */}
      </div>
    </aside>
  )
}
