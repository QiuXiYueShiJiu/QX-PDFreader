// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * IPC 调用方来源判定 —— 纯函数，不依赖 electron，可在 node 下直接单测。
 *
 * 允许：
 *   · file:// —— 应用自身页面（打包产物、--app-root 自动化载荷）；
 *   · http(s)://localhost[:port]/ 与 http(s)://127.0.0.1[:port]/ —— 开发态 dev server。
 * 拒绝：其他任意来源，包括 http(s) 远程域名、data:、javascript:、空串。
 */

const DEV_ORIGIN = /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?\//i

export function isTrustedIpcOrigin(url: unknown): boolean {
  if (typeof url !== 'string' || !url) return false
  /* file://host/share 在 Windows 上是 UNC（远程 SMB），不能当本地页面放行 */
  if (url.startsWith('file:///') || url.startsWith('file://localhost/')) return true
  if (url.startsWith('file://')) return false
  return DEV_ORIGIN.test(url)
}
