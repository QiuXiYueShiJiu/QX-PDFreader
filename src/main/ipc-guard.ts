// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * IPC 调用方校验（主进程，app ready 后、任何 IPC 注册前安装）。
 *
 * 背景：仓库里共有 108 个 ipcMain.handle 与 3 个 ipcMain.on，原先没有任何一处
 * 检查 event.sender 的来源。will-navigate 只拦主框架导航，不是授权边界：
 * 只要渲染层里能执行脚本（页面 XSS、恶意插件、正式包被开调试器），
 * 就能直接调用「写文件 / 安装插件 / 打开安装包 / 改市场源」这些特权通道。
 *
 * 方案：在任何 register*Ipc() 之前包装 ipcMain.handle / ipcMain.on。
 * 只放行三类来源：
 *   · 应用自身的 file:// 页面（打包产物、--app-root 自动化载荷）；
 *   · 开发态 localhost / 127.0.0.1（electron-vite dev server）；
 *   · 其余一律拒绝，并写一条脱敏后的拦截日志。
 *
 * 包装发生在第一个通道注册之前，因此新增的通道默认受保护，不需要每个调用点自己记得校验。
 */

import { ipcMain, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents } from 'electron'
import { isTrustedIpcOrigin } from '@shared/ipc-origin'
import { crashLog } from './crash-log'

let installed = false

function isTrustedSender(sender: WebContents | undefined): boolean {
  try {
    if (!sender || sender.isDestroyed()) return false
    return isTrustedIpcOrigin(sender.getURL())
  } catch {
    return false
  }
}

/** 安装包装。重复调用是幂等的。 */
export function installIpcGuard(): void {
  if (installed) return
  installed = true

  const rawHandle = ipcMain.handle.bind(ipcMain)
  const rawOn = ipcMain.on.bind(ipcMain)

  ipcMain.handle = ((channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) =>
    rawHandle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      if (!isTrustedSender(event.sender)) {
        crashLog('ipc-untrusted-sender', { channel, url: event.sender?.getURL?.() ?? '' })
        throw new Error('IPC 调用方不受信任')
      }
      return listener(event, ...args)
    })) as typeof ipcMain.handle

  ipcMain.on = ((channel: string, listener: (event: IpcMainEvent, ...args: unknown[]) => void) =>
    rawOn(channel, (event: IpcMainEvent, ...args: unknown[]) => {
      if (!isTrustedSender(event.sender)) {
        crashLog('ipc-untrusted-sender', { channel, url: event.sender?.getURL?.() ?? '' })
        return
      }
      listener(event, ...args)
    })) as typeof ipcMain.on
}
