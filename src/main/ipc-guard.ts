// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * IPC 调用方校验的安装器（主进程侧）。
 *
 * 为什么要在「注册期」统一包装：仓库里有 107 个 ipcMain.handle 和 3 个
 * ipcMain.on，散落在 index.ts / pdf-advanced.ts / pdf-tools.ts /
 * image-tools.ts / plugins.ts。逐个 handler 加判断既容易漏，也会把安全
 * 规则复制成 110 份。这里在**模块加载期**（index.ts 尾部还有一批顶层
 * ipcMain.handle，必须比它们更早）替换 ipcMain.handle / ipcMain.on，
 * 之后注册的每个通道都会自动经过同一个来源校验；新增通道默认受保护，
 * 不需要作者记得加判断。
 *
 * 插件宿主（utilityProcess + parentPort）和打印窗口都走自己的通道或
 * 本应用的 file:// 页面，不受影响。
 */
import { app, ipcMain } from 'electron'
import { resolve } from 'node:path'
import { isTrustedFrameUrl } from '@shared/path-guard'

type FrameEvent = { senderFrame?: { url: string } | null }

let installed = false

/**
 * 安装 IPC 来源守卫：替换 ipcMain.handle / ipcMain.on，
 * 让后续注册的所有通道自动校验 senderFrame.url 是否属于可信页面。
 * 仅生效一次（重复调用直接返回）；必须在其它模块注册 IPC 之前调用。
 */
export function installIpcSenderGuard(): void {
  if (installed) return
  installed = true

  /*
   * 选项延迟到第一次 IPC 调用时才取：安装器本身在模块加载期执行
   * （index.ts 尾部还有若干顶层的 ipcMain.handle），那时 app 还没 ready。
   * 缓存一份即可，调用发生在窗口创建之后，app.getAppPath() 已经可用。
   */
  let cached: { appRoot: string; devOrigin?: string; extraRoots?: string[] } | null = null
  const options = (): { appRoot: string; devOrigin?: string; extraRoots?: string[] } => {
    if (cached) return cached
    let devOrigin: string | undefined
    try {
      const raw = process.env['ELECTRON_RENDERER_URL']
      if (raw) devOrigin = new URL(raw).origin
    } catch {
      devOrigin = undefined
    }
    /*
     * --app-root 是自动化/缩略图模式显式指定的载荷根，页面在那个目录下，
     * 不在 app.getAppPath() 之下。不放行会让 thumb:task / thumb:done 以及
     * verify-native-dialogs 的全部 IPC 被守卫误拒。
     */
    const extraRoots = process.argv
      .filter((arg) => arg.startsWith('--app-root='))
      .map((arg) => resolve(arg.slice('--app-root='.length)))
    cached = { appRoot: app.getAppPath(), devOrigin, extraRoots }
    return cached
  }

  const trusted = (event: FrameEvent): boolean =>
    isTrustedFrameUrl(event?.senderFrame?.url ?? '', options())

  const originalHandle = ipcMain.handle.bind(ipcMain)
  ipcMain.handle = ((channel: string, listener: (...args: any[]) => any) =>
    originalHandle(channel, (event: any, ...args: any[]) => {
      if (!trusted(event)) {
        console.warn('[ipc-guard] 拒绝非本应用来源的 IPC 调用：', channel)
        throw new Error('IPC 调用方不在允许来源内')
      }
      return listener(event, ...args)
    })) as unknown as typeof ipcMain.handle

  const originalOn = ipcMain.on.bind(ipcMain)
  ipcMain.on = ((channel: string, listener: (...args: any[]) => void) =>
    originalOn(channel, (event: any, ...args: any[]) => {
      if (!trusted(event)) {
        console.warn('[ipc-guard] 忽略非本应用来源的 IPC 消息：', channel)
        return
      }
      listener(event, ...args)
    })) as unknown as typeof ipcMain.on
}
