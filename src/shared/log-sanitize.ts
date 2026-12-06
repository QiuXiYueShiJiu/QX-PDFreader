// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * 日志脱敏 —— 纯函数，不依赖 electron，可在 node 下直接单测。
 *
 * crash.log 的定位是「用户愿意直接发给开发者」的小文件，因此任何可能带
 * 学生姓名、班级目录、访问令牌的内容都不能原样落盘。原来的实现只在启动头
 * 做了路径压缩，crashLog(kind, detail) 的 detail 却原样写入 —— 被拒绝的
 * 导出/打开路径、被拦截的 URL、渲染层堆栈都会把绝对路径带进日志。
 *
 * 规则（全部是行为本身，不依赖调用方的意图）：
 *   · 带走行符的绝对/UNC 路径 → 只留末段文件名；
 *   · 任何 URL → 只留 scheme + host，userinfo / path / query / fragment 全部丢弃；
 *   · 令牌形态（ghp_ / github_pat_ / sk- / Bearer / key=value）→ <REDACTED>；
 *   · 单条详情上限 4096 字符，避免异常循环把日志写爆。
 */

const MAX_DETAIL_CHARS = 4096

/** 取路径末段；没有分隔符时原样返回 */
function leaf(path: string): string {
  const parts = path.split(/[\\/]/)
  return parts[parts.length - 1] || path
}

/** 把任意 detail 变成可写文本 */
function stringify(detail: unknown): string {
  if (detail === undefined) return ''
  if (typeof detail === 'string') return detail
  if (detail instanceof Error) return `${detail.name}: ${detail.message}\n${detail.stack ?? ''}`
  try {
    return JSON.stringify(detail) ?? String(detail)
  } catch {
    return String(detail)
  }
}

/**
 * 对一条日志记录做脱敏。输入可以是字符串、Error 或任意可序列化对象。
 * 返回值为可直接追加到日志的文本。
 */
export function sanitizeLogDetail(detail: unknown): string {
  let text = stringify(detail)

  // 令牌形态：独立 token 与 key=value 两种写法都盖掉。
  text = text.replace(
    /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9]{24,})\b/g,
    '<REDACTED>'
  )
  text = text.replace(/\b(Bearer\s+)[A-Za-z0-9._~-]{12,}/gi, '$1<REDACTED>')
  text = text.replace(
    /\b((?:api[_-]?key|access[_-]?token|token|password|passwd|secret)\s*[:=]\s*)(["']?)[^"'\s,;)}\]]{4,}\2/gi,
    '$1<REDACTED>'
  )

  // URL：只留 scheme + host。必须放在路径规则之前，否则 URL 里的 / 会被当路径。
  text = text.replace(
    /\b([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^\s/?#]+@)?([^\s/?#:]+(?::\d+)?)([^\s?#]*)?(\?[^\s#]*)?(#[^\s]*)?/g,
    (_match, scheme: string, _userinfo: string | undefined, host: string) => `${scheme}${host}`
  )

  // Windows 绝对路径（含盘符）与 UNC；引号/括号等分隔符作为边界保留。
  text = text.replace(/[A-Za-z]:\\[^\s'"()<>|,;\]}]+/g, (match) => leaf(match))
  text = text.replace(/\\\\[^\s'"()<>|,;\]}]+/g, (match) => leaf(match))

  // POSIX 绝对路径。前置字符保留，避免吃掉行首缩进以外的结构。
  text = text.replace(/(^|[\s'"(=:])\/(?!\/)[^\s'"()<>|,;\]}]+/g, (match: string, prefix: string) => `${prefix}${leaf(match.slice(prefix.length))}`)

  if (text.length > MAX_DETAIL_CHARS) return `${text.slice(0, MAX_DETAIL_CHARS)}…[truncated]`
  return text
}
