// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * 工具箱与「Acrobat 级」各分区共用的小件。
 *
 * 从 ToolsPanel.tsx 里抽出来的原因：
 *   这些操作（选文件、列文件、跑任务并回填结果）在合并/表单/签名/导出等
 *   十几个分区里长得一模一样。留在 ToolsPanel 里会导致
 *   「ToolsPanel 引用高级分区、高级分区又回头引用 ToolsPanel」的循环依赖。
 */

import { FilePlus2, Trash2, X } from 'lucide-react'

/** 一次操作的结果提示 */
export interface Feedback {
  kind: 'ok' | 'error' | 'info'
  text: string
  /** 可以直接「在文件夹中显示」的产物路径 */
  path?: string
}

/** 各分区共用的运行状态（由面板统一持有，切换分区不丢进度显示） */
export interface TaskApi {
  busy: boolean
  setBusy: (text: string | null) => void
  setProgress: (value: number | null) => void
  setFeedback: (value: Feedback | null) => void
}

/** 把 info 表拼成一行「页数：3 · 文件数：2」 */
export function describeInfo(info: Record<string, string | number> | undefined): string {
  if (!info) return ''
  return Object.entries(info)
    .map(([key, value]) => {
      const text =
        key === '原大小' || key === '新大小' || key === '大小'
          ? formatSize(value)
          : String(value)
      return `${key}：${text}`
    })
    .join(' · ')
}

/** 文件大小显示：非法/非正数返回 "—"，按 B / KB / MB 自动换算 */
export function formatSize(bytes: number | string | undefined): string {
  const value = Number(bytes)
  if (!Number.isFinite(value) || value <= 0) return '—'
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${(value / 1024 / 1024).toFixed(2)} MB`
}

/** 去掉目录与扩展名的文件名（用作导出文件的默认前缀）。 */
export function baseName(filePath: string): string {
  const name = filePath.split(/[\\/]/).pop() ?? filePath
  return name.replace(/\.[^.]+$/, '')
}

/** 只取路径最后一段（含扩展名），用于界面展示。 */
export function fileName(filePath: string): string {
  return filePath.split(/[\\/]/).pop() ?? filePath
}

/** 源文件选择：默认取当前打开的文档 */
export function SourcePicker({
  value,
  onChange,
  label = '源 PDF',
  disabled
}: {
  value: string
  onChange: (path: string) => void
  label?: string
  disabled?: boolean
}): JSX.Element {
  /** 弹出系统文件选择框，取第一份 PDF 作为新的源文件 */
  const pick = async (): Promise<void> => {
    const picked = await window.pdfApp.tools.pickPdfs()
    if (picked.length > 0) onChange(picked[0])
  }
  return (
    <div className="sb-field">
      <div className="sb-field-text">
        <span className="sb-field-label">{label}</span>
        {/* 只显示文件名，完整路径放在 title 里供悬停查看 */}
        <span className="sb-field-hint" title={value || undefined}>
          {value ? fileName(value) : '还没选择文件（不选也可以直接执行，会弹选择框）'}
        </span>
      </div>
      <div className="sb-field-control tools-inline">
        <button type="button" className="sb-btn" onClick={() => void pick()} disabled={disabled}>
          <FilePlus2 size={15} />
          选择 PDF
        </button>
        {value ? (
          <button
            type="button"
            className="sb-btn sb-btn-icon"
            title="清除（改用执行时弹出选择框）"
            onClick={() => onChange('')}
            disabled={disabled}
          >
            <X size={15} />
          </button>
        ) : null}
      </div>
    </div>
  )
}

/** 多文件列表（合并 / 图片→PDF / Office / 附件用） */
export function FileList({
  files,
  onChange,
  disabled,
  showOrder
}: {
  files: string[]
  onChange: (files: string[]) => void
  disabled?: boolean
  showOrder?: boolean
}): JSX.Element {
  /** 把第 index 项与相邻项交换（上移 delta=-1 / 下移 delta=1），越界直接忽略 */
  const move = (index: number, delta: number): void => {
    const target = index + delta
    if (target < 0 || target >= files.length) return
    const next = [...files]
    // 先摘出再插入，保持不可变更新以触发 React 重渲染
    const [item] = next.splice(index, 1)
    next.splice(target, 0, item)
    onChange(next)
  }

  // 空列表占位文案
  if (files.length === 0) return <p className="tools-empty">还没选择文件</p>

  return (
    <ul className="tools-filelist">
      {files.map((file, index) => (
        <li key={`${file}-${index}`} className="tools-filelist__item">
          {/* showOrder 时显示序号与上下移按钮（合并/多文件拼接依赖顺序） */}
          {showOrder ? <span className="tools-filelist__index">{index + 1}</span> : null}
          <span className="tools-filelist__name" title={file}>
            {fileName(file)}
          </span>
          {showOrder ? (
            <>
              <button
                type="button"
                className="sb-btn sb-btn-icon"
                title="上移"
                disabled={disabled || index === 0}
                onClick={() => move(index, -1)}
              >
                ↑
              </button>
              <button
                type="button"
                className="sb-btn sb-btn-icon"
                title="下移"
                disabled={disabled || index === files.length - 1}
                onClick={() => move(index, 1)}
              >
                ↓
              </button>
            </>
          ) : null}
          {/* 从列表中移除当前文件 */}
          <button
            type="button"
            className="sb-btn sb-btn-icon"
            title="移除"
            disabled={disabled}
            onClick={() => onChange(files.filter((_, i) => i !== index))}
          >
            <Trash2 size={14} />
          </button>
        </li>
      ))}
    </ul>
  )
}

/** 统一处理「执行 → 反馈」的样板 */
export async function runTask(
  task: TaskApi,
  busyLabel: string,
  action: () => Promise<{
    ok: boolean
    canceled?: boolean
    error?: string
    path?: string
    paths?: string[]
    info?: Record<string, string | number>
  }>,
  successLabel: string
): Promise<void> {
  // 同一时间只允许一个任务在跑，避免重复点击并发写文件
  if (task.busy) return
  // 先清掉上一条反馈并进入忙碌态
  task.setFeedback(null)
  task.setBusy(busyLabel)
  try {
    const result = await action()
    if (result.ok) {
      // 成功：拼接产物路径数量、统计信息（info）与附加说明
      const info = describeInfo(result.info)
      const paths = result.paths ?? (result.path ? [result.path] : [])
      const suffix =
        paths.length > 1 ? `（共 ${paths.length} 个文件）` : paths[0] ? `：${paths[0]}` : ''
      task.setFeedback({
        kind: 'ok',
        text: `${successLabel}${suffix}${info ? ` · ${info}` : ''}${result.error ? `；${result.error}` : ''}`,
        path: paths[0]
      })
    } else if (result.canceled) {
      // 用户主动取消（如保存对话框点了取消）不算错误
      task.setFeedback({ kind: 'info', text: '已取消' })
    } else {
      task.setFeedback({ kind: 'error', text: result.error ?? '操作失败' })
    }
  } catch (error) {
    // 异常统一转成红色错误反馈，不向上抛以免打断面板
    task.setFeedback({
      kind: 'error',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    // 无论结果如何都解除忙碌态
    task.setBusy(null)
  }
}

/** 开关（与设置面板同款外观）：外层 label 让点击轨道也能切换隐藏的 checkbox */
export function Switch({
  checked,
  onChange,
  label,
  disabled
}: {
  checked: boolean
  onChange: (value: boolean) => void
  label: string
  disabled?: boolean
}): JSX.Element {
  return (
    <label className="sb-switch">
      <input
        type="checkbox"
        className="sb-switch-input"
        role="switch"
        aria-label={label}
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span className="sb-switch-track" aria-hidden="true" />
    </label>
  )
}
