// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * 渲染层入口 —— 仅做启动模式路由。
 *
 * 三种模式各自按需加载，互不拖累：
 *   · ?mode=installer|uninstall   HTML 安装 / 卸载界面（只加载 React 与 InstallerUI）
 *   · ?page=onboarding            首次设置向导（只加载向导与其样式）
 *   · 其它                        阅读器主体（reader-entry.tsx：pdf.js、App、主题）
 *
 * 之前三套都在同一个入口里静态 import，安装器窗口也要先解析并执行
 * 整个阅读器（pdf.js 等），点开安装包后窗口出现明显更慢。
 */

const params = new URLSearchParams(window.location.search)
const uiMode = params.get('mode')
const onboardingMode = params.get('page') === 'onboarding'

function requireRoot(): HTMLElement {
  const container = document.getElementById('root')
  if (!container) throw new Error('找不到 #root 容器')
  return container
}

async function boot(): Promise<void> {
  if (uiMode === 'installer' || uiMode === 'uninstall') {
    const [{ StrictMode }, { createRoot }, { InstallerUI }] = await Promise.all([
      import('react'),
      import('react-dom/client'),
      import('./InstallerUI'),
      import('./styles/installer.css')
    ])
    createRoot(requireRoot()).render(
      <StrictMode>
        <InstallerUI mode={uiMode} />
      </StrictMode>
    )
    return
  }

  if (onboardingMode) {
    const [{ StrictMode }, { createRoot }, { OnboardingWindow }] = await Promise.all([
      import('react'),
      import('react-dom/client'),
      import('./OnboardingWindow'),
      import('./styles/base.css'),
      import('./styles/first-run.css')
    ])
    createRoot(requireRoot()).render(
      <StrictMode>
        <OnboardingWindow />
      </StrictMode>
    )
    return
  }

  /* 阅读器主体：模块自身即执行初始化、测试挂钩与挂载逻辑 */
  await import('./reader-entry')
}

void boot()
