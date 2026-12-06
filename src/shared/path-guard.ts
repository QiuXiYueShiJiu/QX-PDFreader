// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * 路径包含关系与「可执行后缀」判定 —— 纯函数，不依赖 electron，可在 node 下直接单测。
 *
 * ── 为什么要单独一个文件 ──────────────────────────────────────
 *   这套判定原先在三个地方各写了一遍：
 *     · src/main/index.ts  isPathAllowed（pdf-file:// 协议允许集）
 *     · src/main/index.ts  isInsideUserWritable（open-external 等）
 *     · src/main/pdf-advanced.ts  saveBinary 的目录校验
 *   三份实现里有两份把分隔符写死成 `'\\'`，在非 Windows 平台上恒为 false；
 *   而 Windows 上 `base + '\\'` 遇到 base 本身以分隔符结尾时又会拼出双分隔符。
 *   统一到这里之后，规则只有一份，并且有 tests/unit/path-guard.test.ts 锁住。
 */

import { isAbsolute, normalize, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 比较用的归一化：绝对化 + 折叠 `.`/`..`。
 *
 * Windows 的文件系统大小写不敏感，比较前统一小写；POSIX 大小写敏感，不能小写，
 * 否则 `/Home/a` 与 `/home/a` 会被误判为同一路径（安全判定里「误判为同一路径」
 * 等于放行，所以不能这么做）。
 */
export function normalizeForCompare(p: string): string {
  const full = normalize(resolve(p))
  return process.platform === 'win32' ? full.toLowerCase() : full
}

/**
 * target 是否等于 base 或位于 base 之下。
 *
 * 用 path.relative 而不是字符串前缀：`/a/bc` 不能被判成在 `/a/b` 之内。
 * base 与 target 相同时也算「在里面」（调用方通常先把根目录本身作为合法值）。
 */
export function isPathInside(base: string, target: string): boolean {
  if (!base || !target) return false
  const b = normalizeForCompare(base)
  const t = normalizeForCompare(target)
  if (b === t) return true
  const rel = relative(b, t)
  if (!rel) return true
  return !rel.startsWith('..') && !isAbsolute(rel)
}

/**
 * 会被系统当成程序执行的后缀。
 *
 * 导出类工具只写文档，写这些格式没有正当用途；一旦能写，就能和
 * `app:update-install`（接受 .exe 并 shell.openPath）串成「写文件 → 执行」。
 */
export const EXECUTABLE_EXTS: ReadonlySet<string> = new Set([
  '.exe', '.com', '.bat', '.cmd', '.msi', '.msix', '.ps1', '.psm1',
  '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh', '.hta', '.scr',
  '.pif', '.cpl', '.jar', '.lnk', '.reg', '.dll'
])

/** 判断后缀（`.exe` 或不带点的 `exe` 均可）是否可执行 */
export function isExecutableExt(ext: string): boolean {
  if (!ext) return false
  const normalized = (ext.startsWith('.') ? ext : `.${ext}`).toLowerCase()
  return EXECUTABLE_EXTS.has(normalized)
}

/* ============================================================
 * IPC 调用方来源判定（与上面的路径包含判定同属「路径边界」，放同一个纯函数文件）
 * ============================================================ */

export interface IpcTrustOptions {
  /** app.getAppPath()，打包后指向 resources/app.asar */
  appRoot: string
  /**
   * 额外的合法载荷根：`--app-root=<dir>`（自动化 / 缩略图模式会把渲染层
   * 指到另一个已构建目录）。它由启动命令行显式给出，不是渲染层可篡改的值。
   */
  extraRoots?: string[]
  /** 开发态渲染服务器 origin，例如 http://localhost:5173；未设置则禁止 http(s) */
  devOrigin?: string
}

/**
 * 判断 IPC 事件的来源 frame URL 是否属于本应用。
 *
 * 规则：
 *   · 生产态只认本应用目录下的 .html 页面（file://，含 asar 内路径）
 *   · 开发态额外放行 ELECTRON_RENDERER_URL 的 localhost 来源
 *   · 其它一律拒绝：data:、about:blank、任意外部 http(s)、畸形 URL
 *
 * 放在本文件而不单开模块：node 的 --experimental-strip-types 直接跑测试时
 * 不解析无扩展名的相对导入，单开模块会迫使改 tsconfig 或复制一份路径判定。
 */
export function isTrustedFrameUrl(rawUrl: string, opts: IpcTrustOptions): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return false
  }

  if (url.protocol === 'file:') {
    let filePath: string
    try {
      filePath = fileURLToPath(url)
    } catch {
      return false
    }
    if (!/\.html?$/i.test(filePath)) return false
    return [opts.appRoot, ...(opts.extraRoots ?? [])].some(
      (root) => root && isPathInside(root, filePath)
    )
  }

  if (url.protocol === 'http:' || url.protocol === 'https:') {
    if (!opts.devOrigin) return false
    let dev: URL
    try {
      dev = new URL(opts.devOrigin)
    } catch {
      return false
    }
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]'
    return local && url.origin === dev.origin
  }

  return false
}
