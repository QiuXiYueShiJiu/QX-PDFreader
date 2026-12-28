// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * 主进程最外层入口（26B1V02 重发版）。
 *
 * 只判断启动模式，再决定加载哪一套主进程模块：
 *   · `--installer-mode` / `--uninstall` / `--uninstall-elevated`
 *       → 只加载 installer-mode（窗口、复制、快捷方式、注册表），
 *         不加载 pdf-lib、插件、更新器等阅读器依赖；
 *   · 其它
 *       → 动态加载 index（完整阅读器主进程）。
 *
 * 之前 index.ts 虽然用 if 包了 installer 分支，但顶部的静态 import
 * 仍然会先把整套阅读器主进程依赖解析执行一遍，导致点开安装包要多等一截。
 *
 * 26B1V15：在 app ready 之前统一设置 Chromium 启动参数，针对低配一体机、
 * 集显与国产 CPU / GPU（兆芯、海光、龙芯、摩尔线程等）减少启动探测与无效初始化：
 *   · 关 Vulkan：老驱动/国产显卡上 Vulkan 初始化常卡顿或失败，回退 D3D11 更快；
 *   · 关 CalculateNativeWinOcclusion：Windows 窗口遮挡检测在低配/远程桌面会拖慢首帧；
 *   · 关后台网络与默认应用/扩展探测：阅读器不需要这些，省掉启动时的额外进程与 IO。
 * 这些开关对安装器与阅读器同样生效，且不关闭硬件加速本身（PDF 渲染仍可用 GPU）。
 */

import { app } from 'electron'

const disabledFeatures = ['Vulkan']
if (process.platform === 'win32') disabledFeatures.push('CalculateNativeWinOcclusion')
app.commandLine.appendSwitch('disable-features', disabledFeatures.join(','))
app.commandLine.appendSwitch('disable-background-networking')
app.commandLine.appendSwitch('disable-default-apps')
app.commandLine.appendSwitch('disable-extensions')

const argv = process.argv
const installerMode = argv.includes('--installer-mode')
const uninstallMode = argv.includes('--uninstall') || argv.includes('--uninstall-elevated')

if (installerMode || uninstallMode) {
  const sourceArg = argv.find((arg) => arg.startsWith('--source='))
  void import('./installer-mode').then((mod) =>
    mod.runInstallerMode({
      uninstall: uninstallMode,
      uninstallElevated: argv.includes('--uninstall-elevated'),
      source: sourceArg ? sourceArg.slice('--source='.length) : ''
    })
  )
} else {
  void import('./index')
}
