// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * 新建空白 PDF。
 *
 * 设计取舍：
 *   · 只给"马上要写字/投影白板"的老师用，所以默认值就是最常用的一叠 A4：
 *     1 页、纵向、纯白，点开直接回车也能建；
 *   · 纸张与方向用分段按钮而不是下拉框 —— 一体机上点一下就行，不弹列表；
 *   · 底色三项（白 / 米黄 / 浅灰）是为打印与投影场景准备的：
 *     米黄纸打印省墨、浅灰适合投影时不刺眼；
 *   · 真实页数上限 200，与主进程的 normalizeBlankSpec 保持一致，改一边要改另一边。
 */

import { useEffect, useRef, useState } from 'react'
import { FilePlus2, X } from 'lucide-react'

/** 最大页数（与主进程 normalizeBlankSpec 的上限一致）。 */
const MAX_PAGES = 200
/** 可选纸张尺寸与底色色板 */
const PAPER_SIZES = ['A4', 'A3', 'Letter'] as const
const BACKGROUNDS = [
  { value: '#ffffff', label: '纯白' },
  { value: '#fdf9f0', label: '米黄纸' },
  { value: '#f2f4f7', label: '浅灰' }
] as const

type PaperSize = (typeof PAPER_SIZES)[number]

interface NewPdfDialogProps {
  onClose: () => void
  /** 创建成功后回调，交给上层刷新最近列表 / 提示 */
  onCreated?: (path: string, pages: number) => void
}

/**
 * 新建空白 PDF 对话框。
 * 校验页数范围后在本地保存用户选择的纸张/方向/底色，
 * 点击「创建并打开」调用主进程 create.blank 生成并打开。
 */
export function NewPdfDialog({ onClose, onCreated }: NewPdfDialogProps): JSX.Element {
  // 表单状态：页数、纸张、方向（landscape=true 横向）、底色
  const [pages, setPages] = useState(1)
  const [size, setSize] = useState<PaperSize>('A4')
  const [landscape, setLandscape] = useState(false)
  const [background, setBackground] = useState<string>('#ffffff')
  // busy 防重入；notice 展示创建失败原因
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const cardRef = useRef<HTMLDivElement | null>(null)

  /* 关闭后把焦点还给打开对话框的控件，避免键盘用户丢失位置 */
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    return () => previous?.focus?.()
  }, [])

  useEffect(() => {
    inputRef.current?.select()
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        onClose()
        return
      }
      /* 焦点陷阱：aria-modal=true 要求键盘焦点始终留在对话框内 */
      if (event.key !== 'Tab' || !cardRef.current) return
      const focusables = Array.from(
        cardRef.current.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )
      )
      if (focusables.length === 0) return
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  /** 调用主进程创建空白 PDF：成功则回调 onCreated 并关闭对话框。 */
  async function create(): Promise<void> {
    const api = window.pdfApp
    if (!api) {
      setNotice('无法调用系统接口，请重启应用')
      return
    }
    setBusy(true)
    setNotice(null)
    try {
      // pages 先夹紧到 1~200，防止手输越界
      const result = await api.create.blank({
        pages: clampPages(pages),
        size,
        landscape,
        background
      })
      if (!result.ok || !result.path) {
        setNotice(result.error ?? '新建失败，请重试')
        return
      }
      onCreated?.(result.path, clampPages(pages))
      onClose()
    } catch (error) {
      /* 详情只进脱敏后的 crash.log，界面给可行动的中文提示，不展示原文路径 */
      void window.pdfApp?.app?.reportError?.({
        kind: 'new-pdf-dialog',
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined
      })
      setNotice('新建失败，请检查磁盘空间后重试；若仍失败请重启应用')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="newpdf" role="dialog" aria-modal="true" aria-label="新建空白 PDF" data-newpdf="1">
      <div className="newpdf__card" ref={cardRef}>
        <header className="newpdf__head">
          <div>
            <h2 className="newpdf__title">
              <FilePlus2 size={17} /> 新建空白 PDF
            </h2>
            <p className="newpdf__sub">建好后可以直接在上面写批注、贴图、导出；要留档就点「导出 PDF」另存为。</p>
          </div>
          <button type="button" className="newpdf__ghost" onClick={onClose} title="关闭（Esc）" aria-label="关闭新建 PDF 对话框">
            <X size={16} />
          </button>
        </header>

        <div className="newpdf__row">
          <label className="newpdf__label" htmlFor="newpdf-pages">页数</label>
          <div className="newpdf__pages">
            <button
              type="button"
              className="newpdf__step"
              data-tb-id="newpdf-pages-down"
              onClick={() => setPages((value) => clampPages(value - 1))}
              disabled={pages <= 1}
              title="少一页"
            >
              −
            </button>
            <input
              ref={inputRef}
              id="newpdf-pages"
              className="newpdf__input"
              data-tb-id="newpdf-pages"
              aria-label="页数，1 至 200 页"
              aria-describedby="newpdf-pages-hint"
              value={pages}
              inputMode="numeric"
              onChange={(event) => {
                const next = Number(event.target.value.replace(/[^\d]/g, ''))
                setPages(Number.isFinite(next) ? clampPages(next) : 1)
              }}
            />
            <button
              type="button"
              className="newpdf__step"
              data-tb-id="newpdf-pages-up"
              onClick={() => setPages((value) => clampPages(value + 1))}
              disabled={pages >= MAX_PAGES}
              title="多一页"
            >
              +
            </button>
            <span className="newpdf__hint" id="newpdf-pages-hint">1 ~ {MAX_PAGES} 页</span>
          </div>
        </div>

        <div className="newpdf__row">
          <span className="newpdf__label">纸张</span>
          <div className="newpdf__seg" role="group" aria-label="纸张">
            {PAPER_SIZES.map((item) => (
              <button
                key={item}
                type="button"
                className={`newpdf__seg-btn${size === item ? ' is-on' : ''}`}
                data-tb-id={`newpdf-size-${item}`}
                aria-pressed={size === item}
                onClick={() => setSize(item)}
              >
                {item}
              </button>
            ))}
          </div>
        </div>

        <div className="newpdf__row">
          <span className="newpdf__label">方向</span>
          <div className="newpdf__seg" role="group" aria-label="方向">
            <button
              type="button"
              className={`newpdf__seg-btn${!landscape ? ' is-on' : ''}`}
              data-tb-id="newpdf-portrait"
              aria-pressed={!landscape}
              onClick={() => setLandscape(false)}
            >
              纵向
            </button>
            <button
              type="button"
              className={`newpdf__seg-btn${landscape ? ' is-on' : ''}`}
              data-tb-id="newpdf-landscape"
              aria-pressed={landscape}
              onClick={() => setLandscape(true)}
            >
              横向
            </button>
          </div>
        </div>

        <div className="newpdf__row">
          <span className="newpdf__label">底色</span>
          <div className="newpdf__seg" role="group" aria-label="底色">
            {BACKGROUNDS.map((item) => (
              <button
                key={item.value}
                type="button"
                className={`newpdf__seg-btn${background === item.value ? ' is-on' : ''}`}
                data-tb-id={`newpdf-bg-${item.value.slice(1)}`}
                aria-pressed={background === item.value}
                onClick={() => setBackground(item.value)}
              >
                <span className="newpdf__swatch" style={{ background: item.value }} />
                {item.label}
              </button>
            ))}
          </div>
        </div>

        {notice && <p className="newpdf__notice" role="alert">{notice}</p>}

        <footer className="newpdf__foot">
          <button type="button" className="newpdf__ghost newpdf__ghost--text" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="newpdf__ok"
            data-tb-id="newpdf-create"
            onClick={() => void create()}
            disabled={busy}
          >
            {busy ? '正在创建…' : '创建并打开'}
          </button>
        </footer>
      </div>
    </div>
  )
}

/** 页数夹紧：非有限数按 1，四舍五入并限制在 [1, MAX_PAGES]。 */
function clampPages(value: number): number {
  if (!Number.isFinite(value)) return 1
  return Math.min(MAX_PAGES, Math.max(1, Math.round(value)))
}
