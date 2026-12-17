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
 */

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
