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
 *
 * 26B1V11 起 index.html 在 #root 内先放一屏纯静态启动页，窗口创建即可见；
 * 26B1V14 起主进程根据「这次要打开的文件」把格式写进 ?splash=pdf|png|...，
 * 这里在 React 挂载前把静态启动页的图标换成对应类型的 SVG。
 */

/* 启动模式全部从 URL 查询参数读（渲染层 contextIsolation 下拿不到 process.argv） */
const params = new URLSearchParams(window.location.search)
const uiMode = params.get('mode')
const onboardingMode = params.get('page') === 'onboarding'

/*
 * 26B1V15：非阅读器模式（安装 / 卸载 / 首启向导）不需要「正在启动…」占位屏，
 * 在 React 挂载前同步移除，避免安装窗口先闪一下阅读器启动页。
 */
if (uiMode === 'installer' || uiMode === 'uninstall' || onboardingMode) {
  document.getElementById('root')?.replaceChildren()
}

/**
 * 按 ?splash= 参数替换静态启动页图标（pdf 用默认橙色书本，图片用蓝色风景画）。
 *
 * 用内联 SVG 字符串而不再引一张图片：启动页要的是「零网络/零打包资源请求」，
 * 主进程把窗口 show 出来时这一段 HTML 已经跟着 index.html 一起解析完。
 */
function applySplashIcon(): void {
  try {
    /* 主进程已把 jpeg 归一成 jpg、tif 归一成 tiff（见 src/main/index.ts） */
    const ext = params.get('splash') || 'pdf'
    const isImage = /^(png|jpg|webp|bmp|gif|ico|tiff)$/.test(ext)
    /* PDF 或未知格式直接用 index.html 里的默认图标，无需改动 */
    if (!isImage) return
    const box = document.getElementById('qx-splash-logo')
    if (!box) return
    box.innerHTML =
      '<svg viewBox="0 0 96 96" width="100%" height="100%" data-kind="image">' +
      '<rect x="4" y="10" width="88" height="76" rx="18" fill="#3b82f6"/>' +
      '<rect x="18" y="26" width="60" height="44" rx="6" fill="#fffdf8"/>' +
      '<circle cx="34" cy="40" r="5" fill="#3b82f6"/>' +
      '<path d="M22 64l16-14 10 9 8-7 16 12z" fill="#3b82f6"/>' +
      '</svg>'
  } catch {
    /* 启动页只是装饰，失败不影响流程 */
  }
}

/** 取 #root 容器；createRoot 会整体替换掉里面的静态启动页 */
function requireRoot(): HTMLElement {
  const container = document.getElementById('root')
  if (!container) throw new Error('找不到 #root 容器')
  return container
}

/** 按启动模式并行拉起对应那一套渲染层，互不加载对方的重依赖 */
async function boot(): Promise<void> {
  if (uiMode === 'installer' || uiMode === 'uninstall') {
    /* 安装 / 卸载界面：只加载 React + InstallerUI + 安装器样式，不碰阅读器 */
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
    /* 首次设置向导：只加载向导与其样式 */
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

/* 先换启动页图标（同步、无依赖），再异步路由到对应模式 */
applySplashIcon()
void boot()
