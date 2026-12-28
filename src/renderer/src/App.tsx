// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * 应用主体。
 *
 * 布局（参考鸿合 π6 的双栏阅读器）：
 *   ┌──────────────── 标题栏 ────────────────┐
 *   │ 工具栏                                  │
 *   ├──────┬──────────────────────┬──────────┤
 *   │ 左栏 │      正文（可滚动）   │  右栏    │
 *   │缩略图│                      │ 文档信息 │
 *   │目录  │                      │ 批注     │
 *   │搜索  │                      │          │
 *   ├──────┴──────────────────────┴──────────┤
 *   │ 状态栏（文件名 / 页码 / 缩放 / 模式）    │
 *   └────────────────────────────────────────┘
 *
 * 键盘快捷键集中在这里注册（而不是散落各组件），
 * 便于统一判断「是否正在输入框里打字」而决定要不要拦截按键。
 */

import { useCallback, useEffect, useLayoutEffect, useRef, Suspense, lazy, useState } from 'react'
import { useViewer } from './store'
import { useDocument } from './use-document'
import { TitleBar } from './components/TitleBar'
import { TabBar } from './components/TabBar'
import { StatusBar, Toolbar } from './components/Toolbar'
import { RecentFiles } from './components/RecentFiles'
import { LeftRail } from './components/LeftRail'
import { RightRail } from './components/RightRail'
import { DrawToolbar } from './components/DrawToolbar'
import { BottomDock } from './components/BottomDock'
import { PasswordPrompt } from './components/PasswordPrompt'
import { ScreenMask } from './components/ScreenMask'
import { UpdateDialog } from './components/UpdateDialog'
import { DisclaimerToast } from './components/DisclaimerToast'
import { PluginOverlay } from './components/PluginOverlay'
import { useDropZone } from './hooks/useDropZone'
import { exportNow, guardUnsaved, installCloseGuard, registerExporter } from './close-guard'

/*
 * 首屏瘦身（26B1V11）：下面这些组件体积大（DocumentView 还带 pdf.js），
 * 但首屏空状态并不需要它们。改为按需加载：
 * 窗口先画出标题栏 / 工具栏 / 最近文件，用户真打开文档或点开面板时再拉对应分块。
 * 每个 lazy 都用 Suspense 包裹，分块未到位时按位置显示 null 或「正在准备页面…」。
 */
const DocumentView = lazy(() => import('./components/DocumentView').then((m) => ({ default: m.DocumentView })))
const Sidebar = lazy(() => import('./components/Sidebar').then((m) => ({ default: m.Sidebar })))
const ToolsPanel = lazy(() => import('./components/ToolsPanel').then((m) => ({ default: m.ToolsPanel })))
const SettingsPanel = lazy(() => import('./components/SettingsPanel').then((m) => ({ default: m.SettingsPanel })))
const MarketPanel = lazy(() => import('./components/MarketPanel').then((m) => ({ default: m.MarketPanel })))
const PluginStore = lazy(() => import('./components/PluginStore').then((m) => ({ default: m.PluginStore })))
const FeatureTour = lazy(() => import('./components/FeatureTour').then((m) => ({ default: m.FeatureTour })))
const ImageToolsPanel = lazy(() => import('./components/ImageToolsPanel').then((m) => ({ default: m.ImageToolsPanel })))
const ComparePane = lazy(() => import('./components/ComparePane').then((m) => ({ default: m.ComparePane })))

/**
 * 应用主界面根组件：组合顶部功能区、左右栏、底部悬浮画笔条、各面板浮层，
 * 并负责初始化 store、加载文档批注、注册关闭守卫与文件拖放。
 */
export default function App(): JSX.Element {
  const init = useViewer((s) => s.init)
  const settings = useViewer((s) => s.settings)
  const filePath = useViewer((s) => s.filePath)
  const fileName = useViewer((s) => s.fileName)
  const page = useViewer((s) => s.page)
  const pageCount = useViewer((s) => s.pageCount)
  const showSidebar = useViewer((s) => s.showSidebar)
const closeActiveTab = useViewer((s) => s.closeActiveTab)
  const showSettings = useViewer((s) => s.showSettings)
  const showTools = useViewer((s) => s.showTools)
  const toast = useViewer((s) => s.toast)
  const error = useViewer((s) => s.error)
  const loading = useViewer((s) => s.loading)
  const recent = useViewer((s) => s.recent)

  const setShowSettings = useViewer((s) => s.setShowSettings)
  const setShowTools = useViewer((s) => s.setShowTools)
  const setError = useViewer((s) => s.setError)
  const openFile = useViewer((s) => s.openFile)
  const patchSettings = useViewer((s) => s.patchSettings)
  /* ---------- 分屏对比 ---------- */
  const compareOpen = useViewer((s) => s.compareOpen)


  /* ---------- 沉浸模式（放映 / 阅读） ---------- */
  const immersive = useViewer((s) => s.immersive)
  const exitImmersive = useViewer((s) => s.exitImmersive)

  /*
   * 主进程发来的「全屏状态变化」：用户用系统方式（F11 / Esc / 手势）退出全屏时，
   * 同步退出放映模式，避免界面层还停在只保留下方批注栏的状态。
   */
  useEffect(() => {
    return window.pdfApp.win.onFullscreenChange((full) => {
      const state = useViewer.getState()
      if (!full && state.immersive === 'presentation') state.exitImmersive()
    })
  }, [])

  /* 独立新窗口启动参数：?open=<路径>&page=N（拖标签拆窗时由主进程拼进 URL） */
  const detachedReady = useViewer((s) => s.settingsReady)
  useEffect(() => {
    if (!detachedReady) return
    const params = new URLSearchParams(window.location.search)
    const open = params.get('open')
    if (!open) return
    const pageNo = Number(params.get('page')) || undefined
    /* 清掉查询参数，避免刷新/重载时再次打开 */
    try {
      window.history.replaceState(null, '', window.location.pathname)
    } catch {
      /* 忽略 */
    }
    void useViewer.getState().openFile(open, pageNo)
  }, [detachedReady])

  /* ---------- 批注 ---------- */
  const annotations = useViewer((s) => s.annotations)
  const loadAnnotations = useViewer((s) => s.loadAnnotations)
  const addAnnotation = useViewer((s) => s.addAnnotation)
  /** 橡皮擦除（局部切段，不是整条删除） */
  const eraseAt = useViewer((s) => s.eraseAt)

  /* ---------- 打开文档时加载其批注 ---------- */
  useEffect(() => {
    void loadAnnotations(filePath)
  }, [filePath, loadAnnotations])

  /* ---------- 初始化 ---------- */
  useEffect(() => {
    void init()
    /* 启动后即加载已装插件与命令表，不必等用户打开插件商店才出现在工具栏 */
    void useViewer.getState().loadPlugins()
  }, [init])

  /**
   * 主进程送来的打开请求（文件关联 / 命令行 / 第二次启动）。
   *
   * ★ 依赖必须是空数组。
   *   踩坑记录：这里原先依赖 [openFile]，而 zustand 的 store 在每次
   *   setState 后引用不变、但组件重渲染时会重新取到新的函数引用的情况
   *   会让 effect 反复重建监听器；配合主进程的 send，形成
   *   「打开 → setState → 重渲染 → 重订阅 → 再次打开」的无限循环，
   *   实测把同一份文件打开了上百次，最终把窗口拖垮退出。
   *   改用 store.getState() 取值，effect 只订阅一次，彻底断开这条链。
   */
  /* 有未导出的批注就同步给主进程：静默更新靠这个判断「现在能不能装」 */
  const exportDirty = useViewer((s) => s.exportDirty)
  useEffect(() => {
    void window.pdfApp.update.dirty(exportDirty)
  }, [exportDirty])

  /*
   * 插件宿主的 ui.toast：插件跑在独立进程，提示得由主进程中转到这里。
   * ★ 2026-11-09 插件隔离改造要求接入，否则插件提示静默丢失。
   */
  useEffect(() => {
    const off = window.pdfApp.onPluginToast((payload) => {
      useViewer.getState().showToast(payload.message, 3200)
    })
    return () => {
      off()
    }
  }, [])

  useEffect(() => {
    const off = window.pdfApp.onOpen((payload) => {
      void useViewer.getState().openFile(payload.path, payload.page, payload.name)
    })
    /*
     * ★ 挂好监听后立刻向主进程报到（「不丢文件」握手）。
     *
     *   为什么要这一步：主进程 `webContents.send('pdf:open', …)` 在
     *   没有监听者时**不报错、消息直接丢**。冷启动带文件、或者刚启动
     *   就双击另一个 PDF 时，主进程可能比这里先执行 —— 丢没丢取决于
     *   首屏加载快慢，所以表现为「有概率打不开」。
     *   报到之后主进程才把排队的文件送过来，顺序也就确定了。
     *
     *   放在同一个 effect 里、紧跟订阅之后调用：这两件事必须原子地
     *   成对，分开写会出现「报了到但还没订阅」的窗口。
     */
    void window.pdfApp.app.rendererReady()
    return off
  }, [])

  /* ---------- 拖放打开 ---------- */
  const { dragging } = useDropZone((path) => void openFile(path))

  /* ---------- 任务栏/Alt+Tab 的窗口标题跟着当前标签走 ----------
   *  多标签下一个窗口承载多份文档，主进程不知道自己现在显示的是哪一份，
   *  所以由渲染层在激活文档变化时报一声（切标签、关标签都算）。 */
  useEffect(() => {
    if (filePath) window.pdfApp?.doc?.setActive?.(filePath)
  }, [filePath])

  /**
   * 关窗 / 退出：有没导出的编辑就先问用户。
   *
   * 三条路径都要拦：标题栏的关闭按钮（主进程转发 win:close-request）、
   * 右键任务栏关闭（同一条）、以及侧栏的「退出应用」（app:quit →
   * 主进程发现有脏数据也会转发过来）。
   * 依赖空数组：监听器只订一次，回调里一律用 store.getState() 取最新值。
   */
  useEffect(() => {
    const offDirty = installCloseGuard()

    const offClose = window.pdfApp.win.onCloseRequest(() => {
      void (async () => {
        if (await guardUnsaved('关闭窗口')) await window.pdfApp.win.forceClose()
      })()
    })

    const offQuit = window.pdfApp.app.onQuitRequest(() => {
      void (async () => {
        if (await guardUnsaved('退出应用')) await window.pdfApp.app.quitNow()
      })()
    })

    return () => {
      offDirty()
      offClose()
      offQuit()
    }
  }, [])

  /*
   * ---------- 文档加载 ----------
   * useDocument 负责 pdf.js 动态加载、密码重试与 26B1V12 的损坏修复流程；
   * repairable / repairing / repairError / repair / dismissRepair 直接喂给下方的修复弹框。
   */
  const {
    doc,
    error: docError,
    needPassword,
    wrongPassword,
    submitPassword,
    repairable,
    repairing,
    repairError,
    repair,
    dismissRepair
  } = useDocument(filePath)

  /*
   * 26B1V03：把当前文档/当前页文本真正推给插件宿主（api.document / api.events）。
   * 旧实现渲染层从未调用 plugins.setDocument，插件的 document.getText() 永远拿到空串。
   * 依赖 doc / 页码 / 总页数：翻页或换文档时重新提取当前页文本。
   */
  useEffect(() => {
    const api = window.pdfApp?.plugins
    if (!api) return
    let alive = true
    const path = filePath || ''
    if (!doc) {
      void api.setDocument(path, '', page, pageCount)
      return
    }
    void (async () => {
      try {
        const pdfPage = await doc.getPage(page)
        const content = await pdfPage.getTextContent()
        if (!alive) return
        const text = content.items
          .map((item) => ('str' in item && typeof item.str === 'string' ? item.str : ''))
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim()
        void api.setDocument(path, text, page, pageCount)
      } catch {
        if (alive) void api.setDocument(path, '', page, pageCount)
      }
    })()
    return () => {
      alive = false
    }
  }, [doc, filePath, page, pageCount])

  /*
   * 密码框的「取消」要做两件事：关掉这个打不开的标签页，并且立刻把框收起来。
   *
   * useDocument 现在会在空路径时分复位 needPassword，但那只是兜底；这里再加一层本地开关，
   * 保证「点了取消框一定消失」不依赖下游状态是否及时更新（大屏触控用户对这种事特别敏感）。
   */
  const [passwordDismissed, setPasswordDismissed] = useState(false)
  useEffect(() => {
    setPasswordDismissed(false)
  }, [filePath])

  /**
   * 把导出实现注册给 close-guard。
   *
   * 关闭标签 / 关闭窗口 / 退出应用时如果还有没导出的编辑，
   * close-guard 会问用户「保存为 PDF / 不保存 / 取消」，选保存就走这里。
   * 为什么用动态 import：导出这条链会带上 pdf-lib 和整页位图，
   * 只在真的要保存时才需要，不必压在首屏包里。
   * 依赖 [doc]：换文档（切标签）时重新注册，保证导出的是当前这份。
   */
  useEffect(() => {
    if (!doc) {
      registerExporter(null)
      return
    }
    let alive = true
    void import('./anno-export').then((mod) => {
      if (!alive) return
      registerExporter(async () => {
        const state = useViewer.getState()
        const result = await mod.exportAnnotatedPdf({
          doc,
          filePath: state.filePath,
          annotations: state.annotations,
          fileName: state.fileName
        })
        if (result.ok) {
          // 导出成功才算「干净」；取消或失败都保留脏标记，避免误以为已保存
          useViewer.getState().markExported()
          useViewer.getState().showToast(`已导出：${result.path ?? ''}`, 3000)
        } else if (!result.canceled) {
          useViewer.getState().showToast(`导出失败：${result.error ?? '未知错误'}`, 3000)
        }
        return { ok: result.ok, canceled: result.canceled, error: result.error }
        // 第二个参数是这份导出实现对应的文档路径：守卫在切标签后会等它重新注册，
        // 避免把上一份文档的内容导出到新文件里（见 close-guard.ts）
      }, useViewer.getState().filePath)
    })
    return () => {
      alive = false
      registerExporter(null)
    }
  }, [doc])

  /* ---------- 恢复上次阅读位置 ---------- */
  useEffect(() => {
    if (!filePath || !doc || !settings.restoreLastPosition) return
    let cancelled = false
    void window.pdfApp.position.get(filePath).then((page) => {
      if (cancelled || !page || page <= 1) return
      useViewer.getState().setPage(page)
    })
    return () => {
      cancelled = true
    }
  }, [filePath, doc, settings.restoreLastPosition])

  /**
   * 加入最近打开。
   *
   * ★ 用 ref 做幂等守卫，并且依赖只放 [filePath, doc]。
   *   踩坑记录：原先依赖里带 refreshRecent，而刷新最近列表会 setState
   *   触发重渲染，进而可能再次进入本 effect，形成无限写入循环。
   *   这里用「已记录的路径」判断，同一份文件只写一次。
   */
  const recentRecordedRef = useRef<string>('')
  useEffect(() => {
    if (!filePath || !doc) return
    if (recentRecordedRef.current === filePath) return
    recentRecordedRef.current = filePath

    void window.pdfApp.recent
      .push({ path: filePath, name: fileName, page: useViewer.getState().page })
      .then(() => useViewer.getState().refreshRecent())
  }, [filePath, doc, fileName])

  /* ---------- 阅读区尺寸（用于计算自适应缩放） ---------- */
  const viewerRef = useRef<HTMLDivElement>(null)
  /*
   * 开分屏对比时，主窗格只占左半区，缩放要按**主窗格**的宽高算，
   * 不能再用整个 app__viewer 的尺寸 —— 否则页面按全宽排版，
   * 右边参考窗一开就被挤掉一半内容。
   */
  const mainRef = useRef<HTMLDivElement>(null)
  const [viewSize, setViewSize] = useState({ width: 0, height: 0 })

  useLayoutEffect(() => {
    const el = compareOpen ? mainRef.current : viewerRef.current
    if (!el) return
    const update = (): void => {
      const rect = el.getBoundingClientRect()
      setViewSize({ width: rect.width, height: rect.height })
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(el)
    return () => observer.disconnect()
  }, [showSidebar, compareOpen])

  /* ---------- 键盘快捷键 ---------- */
  useEffect(() => {
    if (!settings.enableShortcuts) return

    const onKey = (e: KeyboardEvent): void => {
      const target = e.target as HTMLElement | null
      // 正在输入框/文本域里打字时不拦截，否则打不出字
      const typing =
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)

      const s = useViewer.getState()

      // Esc 优先：关掉任何浮层或回到漫游（画笔 / 橡皮 / 漫游 三选一）
      if (e.key === 'Escape') {
        /* 沉浸模式（放映 / 阅读）最优先退出，再处理普通浮层 */
        if (s.immersive !== 'none') {
          s.exitImmersive()
          e.preventDefault()
          return
        }
        /*
         * 遮罩排在最前：黑屏/聚光灯是「全屏覆盖」状态，
         * 用户最想先退出的就是它（屏幕全黑时按 Esc 是本能反应）。
         */
        if (s.maskMode !== 'off') {
          s.setMaskMode('off')
          e.preventDefault()
          return
        }
        /*
         * ★ 用 setRoam 而不是 setDrawMode(false)：
         *   Esc 是「停止批注、回到可以拖页面」的出口，
         *   画笔与橡皮两种状态都要清掉，否则留在橡皮态
         *   而工具栏三个按钮全灭（用户看不出当前是哪个工具）。
         */
        if (s.drawMode || s.eraserMode) {
          s.setRoam()
          e.preventDefault()
          return
        }
        if (s.showTools) {
          s.setShowTools(false)
          e.preventDefault()
          return
        }
        if (s.showSettings) {
          s.setShowSettings(false)
          e.preventDefault()
          return
        }
        if (s.showSearch) {
          s.setShowSearch(false)
          e.preventDefault()
          return
        }
      }

      if (typing) return

      const ctrl = e.ctrlKey || e.metaKey

      if (ctrl) {
        switch (e.key.toLowerCase()) {
          case 'o':
            e.preventDefault()
            void s.pickFile()
            return
          /*
           * 撤销 / 重做。
           *   Ctrl+Z 撤销、Ctrl+Y 重做是 Windows 通行的组合；
           *   Ctrl+Shift+Z 也接受（很多设计类软件的习惯），
           *   两种都支持可以少一次「按错了」的摩擦。
           */
          case 'z':
            e.preventDefault()
            if (e.shiftKey) s.redo()
            else s.undo()
            return
          case 'y':
            e.preventDefault()
            s.redo()
            return
          case 'f':
            e.preventDefault()
            s.setShowSearch(true)
            return
          /* Ctrl+, 打开设置（原来的 Ctrl+S 让位给「导出」） */
          case ',':
            e.preventDefault()
            s.setShowSettings(true)
            return
          case '=':
          case '+':
            e.preventDefault()
            s.zoomIn()
            return
          case '-':
            e.preventDefault()
            s.zoomOut()
            return
          case '0':
            e.preventDefault()
            s.setZoom('fit-width')
            return
          /*
           * 视图与旋转，对齐 SumatraPDF 的官方快捷键表。
           *
           * ★ 旋转从 Ctrl+R 改走 Ctrl+Shift+减号 / 加号。
           *   原因：Ctrl+R 在 Electron 里是**重新加载当前页**，
           *   虽然 preventDefault 能拦下，但只要哪天漏了拦截，
           *   用户就会把正在看的文档整篇刷掉 —— 代价太大，不值得省一个键。
           *   SumatraPDF 自己用 `[` / `]` 旋转，
           *   这里选 Ctrl+Shift+加减号：与「缩放」的 Ctrl+加减号成对，
           *   记忆成本最低（同一个键加个 Shift 就是「转」）。
           */
          case '6':
            e.preventDefault()
            s.setViewMode('single')
            return
          case '7':
            e.preventDefault()
            s.setViewMode('facing')
            return
          case '8':
            e.preventDefault()
            s.setViewMode('facing-continuous')
            return
          case '_':
            e.preventDefault()
            s.rotate(-90)
            return
          case '*':
            e.preventDefault()
            s.rotate(90)
            return
          case 'r':
            /*
             * ★ 审计 P3：Ctrl+R 原来会走 Electron 的重新加载，等于把没导出的
             *   批注全丢掉（重载后渲染层内存里的东西就没了，磁盘上只有已保存的）。
             *   现在：Shift+Ctrl+R 仍是旋转（原有约定），Ctrl+R 直接拦下并提示。
             */
            if (!e.shiftKey) {
              e.preventDefault()
              useViewer.getState().showToast('Ctrl+R 会丢掉未导出的批注，已拦下', 2600)
              return
            }
            e.preventDefault()
            s.rotate(90)
            return

          case 's':
            /*
             * ★ 审计 P3：Ctrl+S 原来是打开「设置」。用户按保存，弹出的是设置，
             *   手一抖就把主题改了。改为走「导出 PDF」。
             */
            e.preventDefault()
            void exportNow()
            return

          case 'p':
            return
          case 'home':
            e.preventDefault()
            s.setPage(1)
            return
          case 'end':
            e.preventDefault()
            s.setPage(s.pageCount)
            return
          case 'c':
            // Ctrl+C 交给浏览器默认行为（复制选中的文字）
            return
          default:
            return
        }
      }

      switch (e.key) {
        case 'ArrowRight':
        case 'PageDown':
          e.preventDefault()
          s.nextPage()
          break
        case 'ArrowLeft':
        case 'PageUp':
          e.preventDefault()
          s.prevPage()
          break
        case 'Home':
          e.preventDefault()
          s.setPage(1)
          break
        case 'End':
          e.preventDefault()
          s.setPage(s.pageCount)
          break
        case ' ':
          // 空格翻页是阅读器的通用习惯，但按住 Shift 反向
          e.preventDefault()
          if (e.shiftKey) s.prevPage()
          else s.nextPage()
          break
        default:
          break
      }
    }

    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [settings.enableShortcuts])

  /* ---------- 设置变更回调 ---------- */
  const onSettingsChange = useCallback(
    (patch: Parameters<typeof patchSettings>[0]) => {
      void patchSettings(patch)
    },
    [patchSettings]
  )

  /*
   * 功能介绍：只在设置里没标记「看过」时弹一次。
   *
   * ★ 不能再用 useState(settings.tourSeen === false) 初始化：
   *   首帧时 store 里的 settings 还是 DEFAULT_SETTINGS（tourSeen=false），
   *   init() 异步读回真正的设置后也不会重算 state —— 结果不管用户是否
   *   勾过「以后不再显示」，每次启动都会弹。改成等 settingsReady 后再决定一次。
   *   依赖故意只有 settingsReady：本次会话里关掉后（含未勾选记忆）不会再次弹。
   */
  const settingsReady = useViewer((s) => s.settingsReady)
  const [tourOpen, setTourOpen] = useState(false)
  useEffect(() => {
    if (!settingsReady) return
    if (!useViewer.getState().settings.tourSeen) setTourOpen(true)
  }, [settingsReady])

  /*
   * 自动检查更新：主进程查完通过 app:update-available 推送结果，这里必须
   * 接上并写进 store，否则「启动时自动检查更新」永远静默（UpdateDialog 收不到）。
   * 用户选过「不再通知 / 跳过此版本 / 七天内不提醒」时按设置过滤。
   */
  useEffect(() => {
    return window.pdfApp.update.onAvailable((info) => {
      if (!info?.ok || !info.newer) return
      const cfg = useViewer.getState().settings
      if (cfg.updateNotify === 'never') return
      if (cfg.updateSkipVersion && cfg.updateSkipVersion === info.latest) return
      if (cfg.updateSnoozeUntil && cfg.updateSnoozeUntil > Date.now()) return
      useViewer.getState().setUpdateInfo(info)
    })
  }, [])

  const closeTour = useCallback(
    (remember: boolean) => {
      setTourOpen(false)
      if (remember) void onSettingsChange({ tourSeen: true })
    },
    [onSettingsChange]
  )


  const hasDoc = filePath !== ''
  const viewMode = useViewer((s) => s.viewMode)

  /*
   * 视图模式 → 版面参数（这是「工具条按钮按了没反应」的正解）。
   *
   * 历史：这一行以前写死成
   *     const singlePage = false
   *     const facing = false
   * 于是「单页 / 双页并排 / 双页连续」三个按钮点了只换图标，
   * 版面纹丝不动 —— 用户报的「左四个按钮功能没完整实现」就是它。
   * 现在按 viewMode 真实切换：
   *     single             单页：只留当前页，不滚动
   *     continuous         连续滚动：所有页纵向铺开（默认）
   *     facing             双页并排：左右成对，只留当前一对
   *     facing-continuous  双栏滚动：左右成对 + 纵向铺开
   */
  const singlePage = viewMode === 'single'
  const facing = viewMode === 'facing' || viewMode === 'facing-continuous'

  return (
    <div
      className={`app ${dragging ? 'is-dragging' : ''}${
        immersive === 'presentation' ? ' is-presenting' : immersive === 'reading' ? ' is-reading' : ''
      }`}
    >
      <TitleBar subtitle={fileName || undefined} dirty={exportDirty} />
      <TabBar />
      {/*
        工具条挂载顺序（2026-10-27 定稿）：
          · <Toolbar /> 是空占位（返回 null），只为兼容旧调用；
          · <DrawToolbar /> 是**上栏**：Office 式功能区，position: static、宽 100%，
            只放文档级操作（漫游 / 插入 / 页面结构 / 撤销重做）；
          · <BottomDock /> 是**下栏**：底部悬浮画笔条，放手上正在用的东西
            （画笔 / 橡皮 / 调色盘 / 粗细 / 滑动清屏）。
        用户明确要求过「画笔类在下栏悬浮、其余在上栏」，两条各司其职、不是重复。
      */}
      <Toolbar />
      <DrawToolbar />

      <div className="app__body">
        {/* 左侧竖排工具条：批注工具 */}
        <LeftRail />

        {/* 页面导航栏（缩略图/目录/搜索），可由左侧条开关；分块未到时先占位 */}
        {showSidebar ? (
          <Suspense fallback={null}>
            <Sidebar doc={doc} width={210} />
          </Suspense>
        ) : null}

        <div className="app__viewer" ref={viewerRef}>
          {/*
            分屏对比（2026-10-28，B12）：主窗格 + 右侧参考窗并排。
            `.app__split` 只承担布局，DocumentView 拿到的宽高仍来自
            viewSize（ResizeObserver 测的是 app__viewer），所以主窗格的
            滚动与缩放行为一点没变。
          */}
          <div className="app__split" data-compare={compareOpen ? '1' : '0'}>
          <div className="app__main" ref={mainRef}>
          {/* 手绘模式下的 PPT 式墨迹工具条，悬浮在阅读区底部 */}
          {doc && viewSize.width > 0 ? (
            /* DocumentView 分块含 pdf.js 渲染链路，加载时给一个明确的等待提示 */
            <Suspense
              fallback={
                <div className="empty" data-doc-loading="1">
                  <h2 className="empty__title">正在准备页面…</h2>
                </div>
              }
            >
              <DocumentView
                doc={doc}
                viewWidth={viewSize.width}
                viewHeight={viewSize.height}
                singlePage={singlePage}
                facing={facing}
                annotations={annotations}
                onCreateAnnotation={(input) => void addAnnotation(input)}
                onEraseAt={(page, x, y, radius) => void eraseAt(page, x, y, radius)}
              />
            </Suspense>
          ) : (
            <EmptyState
              hasDoc={hasDoc}
              loading={loading}
              error={docError ?? error}
              recent={recent}
              onOpenRecent={(path) => void openFile(path)}
              onPick={() => void useViewer.getState().pickFile()}
            />
          )}
          </div>
            {compareOpen ? (
              <Suspense fallback={null}>
                <ComparePane />
              </Suspense>
            ) : null}
          </div>
        </div>

        {/* 右侧竖排工具条：视图与页面控制 */}
        <RightRail />
      </div>

      <StatusBar />

      {/* 下栏：底部悬浮画笔条（画笔 / 橡皮 / 调色盘 / 粗细 / 清屏） */}
      <BottomDock />

      {/* 加密 PDF 的密码框：useDocument 抛 PasswordException 时出现 */}
      <PasswordPrompt
        open={needPassword && !passwordDismissed}
        wrong={wrongPassword}
        onSubmit={submitPassword}
        onCancel={() => {
          setPasswordDismissed(true)
          closeActiveTab()
        }}
      />

      {/*
       * 26B1V12：文件格式错误 / 损坏 —— 询问是否自动修复。
       * 与密码框互斥（!needPassword），避免加密 PDF 同时弹两个对话框；
       * 复用更新弹窗的 upd-mask / upd-card 样式，data-repair-dialog 供测试定位。
       * 修复成功后 useDocument 会把 repairedPath 设为当前路径并重新加载，本弹框自动消失。
       */}
      {repairable && !needPassword && (
        <div className="upd-mask" role="dialog" aria-modal="true" aria-labelledby="repair-title">
          <div className="upd-card" data-repair-dialog="1">
            <h2 className="upd-title" id="repair-title">Ohno，这个文件有问题</h2>
            <p className="upd-sub">
              但是似乎可以修复 —— 常见于下载中断、传输截断或文件头损坏的 PDF。修复会另存一份副本，不会改动原文件。
            </p>
            {/* 上次修复失败时把主进程返回的中文原因展示出来，便于用户决定是否重试 */}
            {repairError && <p className="upd-hint upd-hint--error">修复失败：{repairError}</p>}
            <div className="upd-actions">
              <button type="button" className="upd-btn upd-btn--primary" data-tb-id="repair-run" disabled={repairing} onClick={repair}>
                {repairing ? '正在修复…' : '修复'}
              </button>
              <button type="button" className="upd-btn" data-tb-id="repair-cancel" disabled={repairing} onClick={dismissRepair}>
                取消
              </button>
            </div>
          </div>
        </div>
      )}


      
      {/*
        课堂辅助遮罩（黑屏 / 聚光灯 / 放大镜）。
        放在最外层、层级最高，因为它要盖住包括工具栏在内的一切 ——
        遮罩生效时用户只该看到「一块亮的区域」。
      */}
      <ScreenMask />

      {/* 启动声明：右下角浮层，可见主题自适应，可勾选不再提示 */}
      <DisclaimerToast />
      {/* 版本更新：只提示并给官网下载页链接，程序不自动下载或安装（26B1V01 起） */}
      <UpdateDialog />
      <Suspense fallback={null}>
        <FeatureTour open={tourOpen} onClose={closeTour} />
      </Suspense>
      <Suspense fallback={null}>
        <MarketPanel />
      </Suspense>
      {/* 插件商店：右栏入口打开，与主题商店（设置→外观）分家 */}
      <Suspense fallback={null}>
        <PluginStore />
      </Suspense>
      {/* 插件界面层：四角悬浮小组件（26B1V03，如右下角时钟） */}
      <PluginOverlay />

      {/*
        图片工具（编辑 / 调色 / 滤镜 / 格式转换 / 批量压缩）。
        自带右下角开关与右侧滑出抽屉，这里只挂载，不传 props。
      */}
      <Suspense fallback={null}>
        <ImageToolsPanel />
      </Suspense>


      {/*
        PDF 工具箱（合并 / 拆分 / 水印 / 压缩 / 加解密 / 图片互转 / Office→PDF）。
        与设置面板互斥由 store 的 setShowTools / setShowSettings 保证。
      */}
      {showTools ? (
        <Suspense fallback={null}>
          <ToolsPanel onClose={() => setShowTools(false)} />
        </Suspense>
      ) : null}

      {showSettings ? (
        <Suspense fallback={null}>
          <SettingsPanel
            settings={settings}
            onChange={onSettingsChange}
            onClose={() => setShowSettings(false)}
          />
        </Suspense>
      ) : null}

      {/* 沉浸模式（放映 / 阅读）下的退出入口与提示 */}
      {immersive !== 'none' ? (
        <div className="immersive-bar" data-immersive={immersive}>
          <span className="immersive-bar__label">
            {immersive === 'presentation' ? '放映模式 · 仅保留下方批注工具栏' : '阅读模式'}
          </span>
          <button
            type="button"
            className="immersive-bar__exit"
            data-tb-id="immersive-exit"
            onClick={() => exitImmersive()}
            title="退出沉浸模式（Esc）"
          >
            {immersive === 'presentation' ? '退出放映（Esc）' : '退出（Esc）'}
          </button>
        </div>
      ) : null}

      {dragging ? <div className="drop-hint">松开以打开 PDF</div> : null}

      {/* role/aria-live：屏读用户听不到「已导出 / 已清屏」这类一次性反馈 */}
      {toast ? (
        <div className="toast" role="status" aria-live="polite">
          {toast}
        </div>
      ) : null}

      {error ? (
        <div className="errorbar" role="alert">
          <span>{error}</span>
          <button className="text-btn" onClick={() => setError(null)}>
            知道了
          </button>
        </div>
      ) : null}
    </div>
  )
}

/* ============================================================
 * 空状态：引导打开文件或从最近记录继续
 * ============================================================ */

function EmptyState({
  hasDoc,
  loading,
  error,
  recent,
  onOpenRecent,
  onPick
}: {
  hasDoc: boolean
  loading: string | null
  error: string | null
  recent: Array<{ path: string; name: string; page: number; at: number }>
  onOpenRecent: (path: string) => void
  onPick: () => void
}): JSX.Element {
  if (hasDoc && error) {
    return (
      <div className="empty">
        <h2 className="empty__title">无法打开这份文档</h2>
        <p className="empty__text">{error}</p>
      </div>
    )
  }

  /*
   * 已经选了文件、但 pdf.js 还在解析（特别是大文件或加密文档）时，
   * 不能继续显示「把 PDF 拖到这里」的欢迎页 —— 那会让人以为文档没打开、
   * 刚点开就闪回首页。这里给一个明确的加载态。
   */
  if (hasDoc && !error) {
    return (
      <div className="empty" data-doc-loading="1">
        <h2 className="empty__title">正在打开文档…</h2>
        <p className="empty__text">{loading ?? '正在解析，请稍候'}</p>
      </div>
    )
  }

  return (
    <div className="empty">
      <div className="empty__card">
      <h2 className="empty__title">秋夕-PDF阅读器</h2>
      <p className="empty__text">
        把 PDF 拖到这里，或
        <button className="text-btn" onClick={onPick}>
          选择文件
        </button>
      </p>

      <div className="empty__recent">
        <RecentFiles items={recent} onOpen={(path: string) => onOpenRecent(path)} />
      </div>

      <p className="empty__hint">
        提示：也可以在文件管理器里双击 PDF 直接用它打开（安装时已关联 .pdf）
      </p>
      </div>
    </div>
  )
}