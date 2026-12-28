// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * 预加载脚本 —— 渲染层与主进程之间的唯一桥。
 *
 * 安全约定：
 *   · contextIsolation: true，渲染层拿不到 Node API
 *   · 只暴露白名单方法，不暴露 ipcRenderer 本体
 *   · 所有路径校验都在主进程做，渲染层传过来的路径不被信任
 */

import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { Annotation, OpenResult, ReaderSettings, RecentFile } from '@shared/types'
import type {
  CompressPayload,
  DecryptPayload,
  EncryptPayload,
  ImagesToPdfPayload,
  MergePayload,
  OfficeConverterInfo,
  OfficeToPdfPayload,
  SaveImagesPayload,
  SplitPayload,
  ToolResult,
  WatermarkPayload
} from '@shared/pdf-tools'
import type {
  AttachmentInfo,
  AttachmentsPayload,
  BatesPayload,
  BatchPayload,
  BookmarksPayload,
  ComparePdfPayload,
  ExportExcelPayload,
  ExportWordPayload,
  FormsCreatePayload,
  FormsFillPayload,
  FormsQueryPayload,
  FormsQueryResult,
  HeaderFooterPayload,
  MetadataPayload,
  PagesApplyPayload,
  PdfAPayload,
  PrintPayload,
  RedactPayload,
  SaveBinaryPayload,
  SignPayload
} from '@shared/pdf-advanced'
/*
 * 图片工具的载荷类型 —— **就地声明**，不从 ../main/image-tools import。
 *
 * 原因：渲染层的 env.d.ts 有 `import type { OpenPayload } from '../../preload/index'`，
 * 于是 tsconfig.web 会顺着 preload 把 main/** 也拉进项目，触发 TS6307
 * （main 不在 web 的 include 里）。preload 只负责转发，用结构相同的
 * 本地类型即可；真正的参数校验一律在主进程（image-tools.ts）里做。
 */

/** 图片工具支持的输出格式 */
export type ImageOutputFormat = 'png' | 'jpg' | 'webp' | 'bmp'

/** 打开图片后记下的「临时 PDF ← 原图」信息 */
export interface ImageOpenMeta {
  sourcePath: string
  originalName: string
  tempPath: string
  isImage: true
  format: string
  formatLabel: string
  width: number
  height: number
  bytes: number
  openedAt: number
}

/* ---------- HTML 安装器 / 卸载器共享类型 ---------- */
export interface InstallerProgress {
  stage: string
  percent?: number
  text?: string
  done?: number
  total?: number
}

export interface InstallerInfo {
  mode: 'installer' | 'uninstall'
  appName: string
  version: string
  publisher: string
  defaultDir: string
  installDir: string
  existing: boolean
  platform: string
}

export interface InstallerInstallPayload {
  targetDir: string
  desktopShortcut: boolean
  startMenuShortcut: boolean
}

export interface InstallerUninstallPayload {
  keepUserData: boolean
  feedback: string
  contact: string
}

export interface InstallerResult {
  ok: boolean
  error?: string
  path?: string
  warnings?: string[]
}

/** 直接读一张图片时返回的信息 */
export interface ImageFileMeta {
  sourcePath: string
  originalName: string
  isImage: true
  format: string
  formatLabel: string
  width: number
  height: number
  bytes: number
  mtimeMs: number
}

export interface ImageReadResult {
  ok: boolean
  dataUrl?: string
  converted?: boolean
  meta?: ImageFileMeta
  error?: string
}

/** 图片元数据查询结果（临时 PDF 路径命中时为 ImageOpenMeta） */
export interface ImageMetaResult {
  ok: boolean
  meta?: ImageOpenMeta | ImageFileMeta | null
  error?: string
}

export interface ImagePickResult {
  ok: boolean
  canceled?: boolean
  files: string[]
  error?: string
}

export interface ImagePickFolderResult {
  ok: boolean
  canceled?: boolean
  directory?: string
  error?: string
}

export interface ImageSaveRequest {
  sourcePath: string
  /** 已编码好的图片字节；BMP 可以不传，改传 rgba */
  bytes?: Uint8Array
  /** 原始 RGBA（canvas.getImageData），只有 BMP 用 */
  rgba?: { bytes: Uint8Array; width: number; height: number }
  format: ImageOutputFormat
  mode: 'dialog' | 'overwrite' | 'directory'
  fileName?: string
  directory?: string
  targetPath?: string
}

export interface ImageSaveResult {
  ok: boolean
  path?: string
  dir?: string
  backup?: string
  bytes?: number
  canceled?: boolean
  error?: string
}

/** 选图对话框参数 */
export interface ImagePickOptions {
  multi?: boolean
  title?: string
}

/** 统一封装 ipcRenderer.invoke，返回主进程响应并保留泛型类型。 */
function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  return ipcRenderer.invoke(channel, ...args) as Promise<T>
}

/** 主进程推来的「打开文件」通知载荷 */
export interface OpenPayload {
  path: string
  name: string
  size: number
  /** 打开后要跳到第几页（1 起）。同一文件夹的图片会合成一份多页 PDF，靠它落到点的那张 */
  page?: number
}

/** 更新检查结果（与 src/main/updater.ts 的形状保持一致） */
export interface UpdateAsset {
  name: string
  size: number
  url: string
  /** 静默部署版清单里的校验值 */
  sha256?: string
  /** 静默部署版下载要带的变量 */
  token?: string
  /** 来源通道（github / mirror / special） */
  source?: string
}

export interface UpdateCheckResult {
  ok: boolean
  newer: boolean
  current: string
  latest: string
  /** 这条结果来自哪条通道 */
  source?: 'github' | 'mirror' | 'special'
  /** 另一条通道的版本（都查到时） */
  others?: Array<{ source: 'github' | 'mirror' | 'special'; latest: string }>
  page?: string
  notes?: string
  publishedAt?: string
  asset?: UpdateAsset
  error?: string
}

export interface UpdateProgress {
  received: number
  total: number
  fraction: number
}

const api = {
  /* ---------- 打开 ---------- */
  open: {
    /** 弹系统文件选择框 */
    pick: () => invoke<OpenResult | null>('pdf:pick'),
    /** 打开指定路径（最近列表 / 拖放 / 命令行） */
    path: (filePath: string) => invoke<OpenResult>('pdf:open-path', filePath),
    /** 在文件管理器中定位 */
    reveal: (filePath: string) => invoke<boolean>('pdf:reveal', filePath),
    /** 用系统默认程序打开（对照用） */
    external: (filePath: string) => invoke<boolean>('pdf:open-external', filePath),
    /** 打开网址（PDF 里的 http/https 内链） */
    url: (url: string) => invoke<{ ok: boolean; error?: string }>('app:open-url', url)
  },

  /* ---------- 本地文件路径（拖放用） ---------- */
  files: {
    /**
     * 取拖入的 File 对应的磁盘绝对路径。
     * Electron 32 起移除了 File.path，必须走 webUtils；拿不到返回空串。
     */
    pathForFile: (file: File): string => {
      try {
        return webUtils.getPathForFile(file) || ''
      } catch {
        return ''
      }
    }
  },

  /* ---------- 分屏对比参考窗 ---------- */
  compare: {
    /** 选一份 PDF 给参考窗（只登记协议权限，不在主阅读区打开新标签） */
    pick: () =>
      invoke<{ ok: boolean; canceled?: boolean; path?: string; error?: string }>('compare:pick'),
    /** 登记一份已知路径的对比 PDF，让 pdf-file:// 协议放行 */
    allow: (filePath: string) => invoke<boolean>('compare:allow', filePath)
  },

  /* ---------- 新建 ---------- */
  create: {
    /**
     * 新建空白 PDF 并直接打开。
     *
     * spec 的合法范围由主进程再收一次（页数 1~200、纸张三选一、底色 #rrggbb），
     * 渲染层传什么都行，不会被拼进奇怪的文件。
     */
    blank: (spec: {
      pages: number
      size: 'A4' | 'A3' | 'Letter'
      landscape: boolean
      background: string
    }): Promise<OpenResult & { blank?: boolean; pages?: number }> => invoke('pdf:create-blank', spec)
  },

  /* ---------- 页面结构编辑（插入空白页 / 删除本页） ---------- */
  pages: {
    /**
     * 在第 index 页（0 起始）之前插入一张空白页，尺寸跟随上一页。
     *
     * 主进程把它写到 userData/pages/ 下的工作副本里再返回副本路径，
     * 渲染层拿到路径后重开这个副本 —— 原文件一个字节都不动。
     */
    insertBlank: (filePath: string, index: number) =>
      invoke<{ ok: true; path: string; pages: number; index: number } | { ok: false; error: string }>(
        'pdf:page-insert-blank',
        filePath,
        index
      ),
    /** 删除第 index 页（0 起始）；只剩一页时主进程会拒绝。 */
    remove: (filePath: string, index: number) =>
      invoke<{ ok: true; path: string; pages: number; index: number } | { ok: false; error: string }>(
        'pdf:page-delete',
        filePath,
        index
      )
  },

  /* ---------- 设置 ---------- */
  settings: {
    get: () => invoke<ReaderSettings>('pdf:settings-get'),
    patch: (patch: Partial<ReaderSettings>) => invoke<ReaderSettings>('pdf:settings-patch', patch),
    /** 首启向导：写设置并在 onboarded=true 时关窗、建主窗口 */
    onboardingApply: (patch: Partial<ReaderSettings>) =>
      invoke<ReaderSettings>('app:onboarding-apply', patch)
  },

  /* ---------- 最近打开 ---------- */
  recent: {
    list: () => invoke<RecentFile[]>('pdf:recent'),
    push: (entry: { path: string; name: string; page: number }) =>
      invoke<RecentFile[]>('pdf:recent-push', entry)
  },

  /* ---------- 阅读位置 ---------- */
  position: {
    get: (filePath: string) => invoke<number | null>('pdf:position-get', filePath),
    set: (filePath: string, page: number) => invoke<boolean>('pdf:position-set', filePath, page)
  },

  /* ---------- 批注 ---------- */
  annotations: {
    list: (filePath: string) => invoke<Annotation[]>('pdf:anno-list', filePath),
    add: (filePath: string, item: Annotation) => invoke<Annotation[]>('pdf:anno-add', filePath, item),
    remove: (filePath: string, id: string) => invoke<Annotation[]>('pdf:anno-remove', filePath, id),
    update: (filePath: string, id: string, patch: Partial<Annotation>) =>
      invoke<Annotation[]>('pdf:anno-update', filePath, id, patch),
    clear: (filePath: string) => invoke<Annotation[]>('pdf:anno-clear', filePath),
    /** 全量覆盖（撤销/重做后一次性同步） */
    replace: (filePath: string, items: Annotation[]) =>
      invoke<Annotation[]>('pdf:anno-replace', filePath, items)
  },

  /* ---------- 窗口控制（自绘标题栏用） ---------- */
  win: {
    minimize: () => invoke<void>('win:minimize'),
    toggleMaximize: () => invoke<boolean>('win:toggle-maximize'),
    close: () => invoke<void>('win:close'),
    isMaximized: () => invoke<boolean>('win:is-maximized'),
    /** 进入 / 退出系统全屏（放映模式使用），返回设置后的实际状态 */
    setFullscreen: (on: boolean) => invoke<boolean>('win:set-fullscreen', on),
    /** 切换系统全屏，返回切换后的状态 */
    toggleFullscreen: () => invoke<boolean>('win:toggle-fullscreen'),
    /** 当前是否系统全屏 */
    isFullscreen: () => invoke<boolean>('win:is-fullscreen'),
    /** 订阅全屏状态变化（包含用户按 F11 / 系统手势退出全屏） */
    onFullscreenChange: (handler: (fullscreen: boolean) => void): (() => void) => {
      const listener = (_e: unknown, value: boolean): void => handler(Boolean(value))
      ipcRenderer.on('win:fullscreen-changed', listener)
      return () => ipcRenderer.removeListener('win:fullscreen-changed', listener)
    },
    /**
     * 关闭确认流程：
     *   · 有未保存编辑时，主进程拦下 close 并发 'win:close-request'
     *   · 渲染层问完用户后再调 forceClose() 真正关窗
     */
    forceClose: () => invoke<void>('win:force-close'),
    onCloseRequest: (handler: () => void): (() => void) => {
      const listener = (): void => handler()
      ipcRenderer.on('win:close-request', listener)
      return () => ipcRenderer.removeListener('win:close-request', listener)
    }
  },

  /* ---------- 文档编辑状态 ---------- */
  doc: {
    /**
     * 同步「当前文档有未保存的编辑」给主进程。
     *
     * 主进程不解析内容，只存一个布尔：点右上角关闭按钮时据此
     * 决定直接关还是先问渲染层（保存 / 不保存 / 取消）。
     */
    setDirty: (dirty: boolean): void => {
      ipcRenderer.send('doc:dirty', dirty)
    },

    /** 标签页切换时同步窗口标题（任务栏 / Alt+Tab 里显示当前文件） */
    setActive: (filePath: string): void => {
      ipcRenderer.send('doc:active', filePath)
    },

    /**
     * 导出为新的 PDF：把渲染层画好的批注图层（每页一张透明 PNG）
     * 烘焙进去。原文件不会被修改。
     *
     * targetPath 只在自动化测试里给（避免弹系统对话框卡住主进程），
     * 正常用户路径不给，由主进程弹「另存为」。
     */
    exportPdf: (payload: {
      sourcePath: string
      targetPath?: string
      defaultName?: string
      pages: Array<{ page: number; data: ArrayBuffer }>
    }): Promise<
      | { ok: true; path: string; baked: number; pages: number }
      | { ok: false; canceled?: boolean; error?: string }
    > => invoke('pdf:export', payload),

    /**
     * 有未保存编辑时的三选一（原生对话框）。
     *
     * 返回 'save' | 'discard' | 'cancel'：渲染层据此决定是跑导出、
     * 直接放行，还是什么都不做（取消关闭/退出）。
     */
    confirmUnsaved: (fileName: string): Promise<'save' | 'discard' | 'cancel'> =>
      invoke('doc:confirm-unsaved', fileName),

    /**
     * 26B1V12：损坏 PDF 自动修复（重建 xref 另存副本，不覆盖原文件）。
     * 成功时 path 为 userData/repaired 下的副本绝对路径，action 是修复动作说明；
     * 失败时 error 带中文原因，供修复弹框直接展示。
     */
    repairPdf: (filePath: string): Promise<{ ok: boolean; path?: string; action?: string; error?: string }> =>
      invoke('pdf:repair', filePath)
  },

  /* ---------- 应用级操作 ---------- */
  app: {
    /**
     * 退出应用。
     *
     * 由渲染进程的「退出应用」按钮调用（已经过确认弹窗）。
     * 走 IPC 而不是 window.close()：主进程需要在此刻把待写数据
     * （设置、阅读位置）落盘后再退出，直接关窗口会跳过这一步。
     */
    quit: () => invoke<void>('app:quit'),

    /**
     * 问完用户之后真正退出（不再弹确认框）。
     *
     * 与 quit 的区别：quit 会再弹一次「确定退出吗」——
     * 用户刚在「保存/不保存」里选完，不该被问第二遍。
     */
    quitNow: () => invoke<boolean>('app:quit-now'),

    /** 订阅「用户点了退出，但有未保存编辑」的通知（渲染层负责问用户） */
    onQuitRequest: (handler: () => void): (() => void) => {
      const listener = (): void => handler()
      ipcRenderer.on('win:quit-request', listener)
      return () => ipcRenderer.removeListener('win:quit-request', listener)
    },

    /**
     * 「关于」面板的版本信息（productName / version / buildVersion）。
     *
     * 从主进程读打包内的 package.json 得到 —— 界面上不再硬编码版本号，
     * 否则每次发版都会忘改（此前「关于」里一直写着 1.1.0.1）。
     */
    /**
     * 告诉主进程「渲染层已挂好 pdf:open 监听」。
     *
     * 主进程在收到这个信号之前，所有打开文件的请求都排队 ——
     * 否则 `webContents.send` 会发给空气（无监听者时消息静默丢失），
     * 表现为「有概率打不开」。详见 src/main/index.ts 的 pendingOpens。
     */
    openDefaultApps: (): Promise<{ ok: boolean; error?: string }> => invoke('app:open-default-apps'),
    /** 文件关联（WPS 那套）：勾了哪些后缀就静默接管哪些 */
    assocList: (): Promise<{ exts: string[]; current: string[] }> => invoke('assoc:list'),
    assocApply: (exts: string[]): Promise<{ ok: boolean; applied: string[]; error?: string }> =>
      invoke('assoc:apply', exts),
    assocAutoStart: (on: boolean): Promise<{ ok: boolean; on: boolean; error?: string }> =>
      invoke('assoc:autostart', on),
    assocAutoStartState: (): Promise<boolean> => invoke('assoc:autostart-state'),

  /* 渲染层异常上报：写进同一个 crash.log，打包版才有线索可查 */
  reportError: (payload: {
    kind: string
    message: string
    stack?: string
    source?: string
    line?: number
  }): Promise<boolean> => invoke('app:report-error', payload),

  /* 设置页展示「崩溃日志在哪」 */
  crashLog: (): Promise<{ path: string; bytes: number }> => invoke('app:crash-log'),
  orphanUninstallList: (): Promise<Array<{ root: string; key: string; displayName: string; installLocation: string }>> => invoke('app:orphan-uninstall-list'),
  orphanUninstallClean: (): Promise<Array<{ root: string; key: string; displayName: string; installLocation: string }>> => invoke('app:orphan-uninstall-clean'),
    rendererReady: (): Promise<boolean> => invoke('app:renderer-ready'),
    /** 把文档拆到独立新窗口（启动新的同配置实例并定位到指定页） */
    detachWindow: (filePath: string, page?: number): Promise<boolean> =>
      invoke<boolean>('app:detach-window', filePath, page),
    /** 选一张图片当阅读区背景（主进程负责落盘到 userData） */
    pickBackground: () =>
      invoke<{ ok: boolean; path?: string; error?: string; canceled?: boolean }>(
        'app:pick-background'
      ),
    info: () =>
      invoke<{
        product: string
        version: string
        build: string
        /** 著作权人 */
        publisher: string
        /** 官方网站 */
        site: string
        /** 授权协议摘要 */
        notice: string
        /** 'standard' = 公开发行版；'quick' = 专供版 */
        variant: string
        /** ↓ 仅专供版非空；公开版恒为空串（不得泄漏任何单位信息） */
        org: string
        usageScope: string
        support: string
      }>('app:info')
  },

  /* ---------- 资源管理器缩略图 ---------- */
  /**
   * 缩略图链路。
   *
   * `task()`：渲染层启动后问「这次要渲什么」——带 `--render-thumb` 启动时
   * 主进程会给出 PDF 路径；正常启动时 `mode=false`，渲染层就只做「顺手暖缓存」。
   * `done()`：把首页 PNG 的 dataURL 交回主进程（thumb 模式的主链路）。
   * `save()`：正常打开文件时顺手写缓存，失败也不影响打开。
   * `fresh()`：已有新鲜缩略图就跳过重复渲染。
   */
  thumb: {
    task: (): Promise<{ mode: boolean; pdfPath: string; width: number }> =>
      invoke('thumb:task'),
    done: (dataUrl: string): Promise<boolean> => invoke('thumb:done', dataUrl),
    save: (filePath: string, dataUrl: string): Promise<boolean> =>
      invoke('thumb:save', filePath, dataUrl),
    fresh: (filePath: string): Promise<boolean> => invoke('thumb:fresh', filePath)
  },

  /* ---------- 渲染诊断日志 ---------- */
  /**
   * 把一行诊断文本交给主进程写盘。
   *
   * 只在主进程处于诊断模式（--diag-render 或 userData 下有 render-diag.on）时才真正落盘，
   * 否则主进程直接丢弃 —— 所以生产包里调用它是零副作用的。
   * 用 send 不用 invoke：诊断不能让渲染层的滑动多等一个往返。
   */
  diag: {
    log: (line: string): void => {
      ipcRenderer.send('diag:log', line)
    },
    info: () => invoke<{ 启用: boolean; 日志: string; 标记: string }>('diag:info'),
    /**
     * 运行期开关「原生对话框探针」（仅主进程带 --test-hooks 时生效）。
     *
     * 为什么需要：隐藏实例默认会跳过原生确认框，而「框到底弹不弹得出来」
     * 是用户报过的缺陷点，必须能单独验；但整轮都开着又会让「点退出就退出」
     * 的判据失真，且模态框一旦没人关就会卡死主进程、连累后续用例。
     * 因此做成「谁要验谁自己开关」，用例用完必须关掉。
     */
    setDialogProbe: (on: boolean): Promise<boolean> => invoke('diag:set-dialog-probe', on)
  },

  /* ---------- 事件订阅 ---------- */
  /**
   * 订阅「打开文件」通知，返回取消订阅函数。
   * 组件卸载时必须调用，否则热更新时会累积监听器。
   */
  /**
   * 插件宿主跑在独立 utilityProcess 里，它的 ui.toast 只能经主进程中转。
   * 不接这条，插件的提示会静默丢失（用户以为插件坏了）。
   */
  onPluginToast: (
    handler: (payload: { pluginId: string; message: string; kind?: string }) => void
  ): (() => void) => {
    const listener = (
      _e: unknown,
      payload: { pluginId: string; message: string; kind?: string }
    ): void => handler(payload)
    ipcRenderer.on('plugin:toast', listener)
    return () => ipcRenderer.removeListener('plugin:toast', listener)
  },

  onOpen: (handler: (payload: OpenPayload) => void): (() => void) => {
    const listener = (_e: unknown, payload: OpenPayload): void => handler(payload)
    ipcRenderer.on('pdf:open', listener)
    return () => ipcRenderer.removeListener('pdf:open', listener)
  },

  /* ---------- 版本更新 ---------- */
  /**
   * 更新检查的所有网络请求都在主进程做（渲染层 CSP 不放外网），
   * 这里只暴露「查 / 下 / 装」三件事 + 两个事件订阅。
   */
  /** 插件市场：清单来自镜像站，主题包由渲染层落到 settings.customThemes */
  market: {
    /** prefer：'github'（默认）或 'mirror'，决定先问哪个源；失败会退到另一个 */
    list: (prefer?: 'github' | 'mirror') =>
      invoke<{ ok: boolean; items: unknown[]; at?: number; error?: string }>('market:list', prefer),
    /** 仅 --test-hooks 生效：替换市场源（离线测试用） */
    setSources: (list: { name: string; url: string }[]) => invoke<boolean>('market:set-sources', list),
    /** 清掉 10 分钟清单缓存 */
    clearCache: () => invoke<boolean>('market:clear-cache')
  },

  /* ---------- 更新回滚（2.0.0） ---------- */

  plugins: {
    /** 商店清单（独立插件库，github 默认 / mirror 兜底） */
    index: (prefer?: 'github' | 'mirror') =>
      invoke<{ ok: boolean; items: unknown[]; source?: string; error?: string }>('plugin:index', prefer),
    /** 从商店装：下载 + 校验 sha256 + 安装 */
    installUrl: (url: string, sha256?: string) =>
      invoke<{ ok: boolean; error?: string; verified?: boolean }>('plugin:install-url', url, sha256),
    /** 已安装列表（含启用状态与加载错误） */
    list: () => invoke<unknown[]>('plugin:list'),
    /** 插件注册的命令，上栏「工具 → 插件」组用它渲染 */
    commands: () => invoke<{ id: string; label: string; pluginId: string }[]>('plugin:commands'),
    /** 执行一条命令；失败时主进程已弹过「禁用 / 重试」对话框 */
    run: (commandId: string) => invoke<{ ok: boolean; error?: string }>('plugin:run', commandId),
    /** 弹文件选择框装 .qxplugin */
    install: () => invoke<{ ok: boolean; canceled?: boolean; error?: string }>('plugin:install'),
    /** 不弹框、直接装指定路径（验证脚本用） */
    installPath: (archivePath: string) =>
      invoke<{ ok: boolean; error?: string }>('plugin:install-path', archivePath),
    uninstall: (pluginId: string) =>
      invoke<{ ok: boolean; error?: string }>('plugin:uninstall', pluginId),
    setEnabled: (pluginId: string, enabled: boolean) =>
      invoke<{ ok: boolean }>('plugin:set-enabled', pluginId, enabled),
    /** 打开插件目录，方便用户手动放包 */
    openFolder: () => invoke<string>('plugin:open-folder'),
    /** 渲染层把当前页文本 / 页码推给宿主，插件通过 api.document 读 */
    setDocument: (path: string, text: string, page?: number, pageCount?: number) =>
      invoke<boolean>('plugin:set-document', path, text, page, pageCount),
    /** 插件界面层（26B1V03）：悬浮小组件当前快照 + 变更广播 */
    getWidgets: () => invoke<unknown[]>('plugin:get-widgets'),
    onWidgets: (cb: (widgets: unknown[]) => void) => {
      const handler = (_e: unknown, widgets: unknown[]): void => cb(widgets)
      ipcRenderer.on('plugin:widgets', handler)
      return () => ipcRenderer.removeListener('plugin:widgets', handler)
    },
    /** 插件覆盖的界面配色当前快照 + 变更广播 */
    getStyles: () => invoke<unknown[]>('plugin:get-styles'),
    onStyles: (cb: (styles: unknown[]) => void) => {
      const handler = (_e: unknown, styles: unknown[]): void => cb(styles)
      ipcRenderer.on('plugin:styles', handler)
      return () => ipcRenderer.removeListener('plugin:styles', handler)
    },
    /** 插件调用 settings.set 后主进程下发的设置补丁 */
    onSettingsPatch: (cb: (patch: Record<string, unknown>) => void) => {
      const handler = (_e: unknown, patch: Record<string, unknown>): void => cb(patch)
      ipcRenderer.on('plugin:settings-patch', handler)
      return () => ipcRenderer.removeListener('plugin:settings-patch', handler)
    },
    /** 安装完成后主进程会主动推一次新列表 */
    onChanged: (cb: (list: unknown[]) => void) => {
      const handler = (_e: unknown, list: unknown[]): void => cb(list)
      ipcRenderer.on('plugin:changed', handler)
      return () => ipcRenderer.removeListener('plugin:changed', handler)
    }
  },

  update: {
    /** 查最新版本；失败也 resolve（带 error 文案），不 reject */
    check: () => invoke<UpdateCheckResult>('app:update-check'),
    /** 当前版本号（不联网） */
    current: () => invoke<string>('app:update-current'),
    /** 下载安装包；进度走 onProgress */
    download: (asset: UpdateAsset) => invoke<{ ok: boolean; path?: string; error?: string }>('app:update-download', asset),
    /** 登记安装包：下次退出应用时静默装掉 */
    stage: (path: string) => invoke<{ ok: boolean; error?: string }>('app:update-stage', path),
    /** 有未导出的批注时告诉主进程：这次退出别装 */
    dirty: (dirty: boolean) => invoke<{ ok: boolean }>('app:update-dirty', dirty),
    /** 打开安装包，交给系统安装程序 */
    install: (path: string) => invoke<{ ok: boolean; error?: string }>('app:update-install', path),
    /** 下载完成后登记：退出应用时用 /S 静默装掉，用户不用点任何按钮 */
    /** 在浏览器里打开 release 页面 */
    openPage: (url: string) => invoke<boolean>('app:update-open-page', url),
    /** 装之前备份 settings.json 等用户数据（失败不阻断安装） */
    backup: () => invoke<{ ok: boolean; dir?: string; files?: number; error?: string }>('app:update-backup'),
    /** 启动时自动检查发现新版本（每个进程最多一次） */
    onAvailable: (handler: (info: UpdateCheckResult) => void): (() => void) => {
      const listener = (_e: unknown, info: UpdateCheckResult): void => handler(info)
      ipcRenderer.on('app:update-available', listener)
      return () => ipcRenderer.removeListener('app:update-available', listener)
    },
    /** 下载进度 */
    onProgress: (handler: (p: UpdateProgress) => void): (() => void) => {
      const listener = (_e: unknown, p: UpdateProgress): void => handler(p)
      ipcRenderer.on('app:update-progress', listener)
      return () => ipcRenderer.removeListener('app:update-progress', listener)
    }
  },

  /* ---------- PDF 工具箱 ---------- */
  tools: {
    merge: (payload: MergePayload) => invoke<ToolResult>('tools:merge', payload),
    split: (payload: SplitPayload) => invoke<ToolResult>('tools:split', payload),
    watermark: (payload: WatermarkPayload) => invoke<ToolResult>('tools:watermark', payload),
    compress: (payload: CompressPayload) => invoke<ToolResult>('tools:compress', payload),
    encrypt: (payload: EncryptPayload) => invoke<ToolResult>('tools:encrypt', payload),
    decrypt: (payload: DecryptPayload) => invoke<ToolResult>('tools:decrypt', payload),
    saveImages: (payload: SaveImagesPayload) => invoke<ToolResult>('tools:save-images', payload),
    imagesToPdf: (payload: ImagesToPdfPayload) => invoke<ToolResult>('tools:images-to-pdf', payload),
    officeToPdf: (payload: OfficeToPdfPayload) => invoke<ToolResult>('tools:office-to-pdf', payload),
    pickPdfs: () => invoke<string[]>('tools:pick-pdfs'),
    pickImages: () => invoke<string[]>('tools:pick-images'),
    pickOffice: () => invoke<string[]>('tools:pick-office'),
    pickFolder: () => invoke<string | null>('tools:pick-folder'),
    converterInfo: () => invoke<OfficeConverterInfo[]>('tools:converter-info')
  },

  /* ---------- 文档编辑（进阶） ---------- */
  advanced: {
    pages: (payload: PagesApplyPayload) => invoke<ToolResult>('adv:pages', payload),
    headerFooter: (payload: HeaderFooterPayload) => invoke<ToolResult>('adv:header-footer', payload),
    bates: (payload: BatesPayload) => invoke<ToolResult>('adv:bates', payload),
    metadata: (payload: MetadataPayload) => invoke<ToolResult>('adv:metadata', payload),
    bookmarks: (payload: BookmarksPayload) => invoke<ToolResult>('adv:bookmarks', payload),
    attachments: (payload: AttachmentsPayload) =>
      invoke<ToolResult & { attachments?: AttachmentInfo[] }>('adv:attachments', payload),
    formsQuery: (payload: FormsQueryPayload) => invoke<FormsQueryResult>('adv:forms-query', payload),
    formsFill: (payload: FormsFillPayload) => invoke<ToolResult>('adv:forms-fill', payload),
    formsCreate: (payload: FormsCreatePayload) => invoke<ToolResult>('adv:form-create', payload),
    sign: (payload: SignPayload) => invoke<ToolResult>('adv:sign', payload),
    print: (payload: PrintPayload) => invoke<ToolResult>('adv:print', payload),
    pdfa: (payload: PdfAPayload) => invoke<ToolResult>('adv:pdfa', payload),
    redact: (payload: RedactPayload) => invoke<ToolResult>('adv:redact', payload),
    exportWord: (payload: ExportWordPayload) => invoke<ToolResult>('adv:export-word', payload),
    exportExcel: (payload: ExportExcelPayload) => invoke<ToolResult>('adv:export-excel', payload),
    comparePdf: (payload: ComparePdfPayload) => invoke<ToolResult>('adv:compare-pdf', payload),
    saveBinary: (payload: SaveBinaryPayload) => invoke<ToolResult>('adv:save-binary', payload),
    batch: (payload: BatchPayload) => invoke<ToolResult>('adv:batch', payload),
    pickFiles: () => invoke<string[]>('adv:pick-files')
  },

  /* ---------- 图片工具 ---------- */
  image: {
    read: (filePath: string) => invoke<ImageReadResult>('img:read', filePath),
    meta: (filePath: string) => invoke<ImageMetaResult>('img:meta', filePath),
    pick: (options?: ImagePickOptions) => invoke<ImagePickResult>('img:pick', options ?? {}),
    pickFolder: () => invoke<ImagePickFolderResult>('img:pick-folder'),
    save: (payload: ImageSaveRequest) => invoke<ImageSaveResult>('img:save', payload)
  },

  /* ---------- HTML 安装器 / 卸载器 ---------- */
  installer: {
    info: () => invoke<InstallerInfo>('installer:info'),
    pickDir: (current?: string) => invoke<string | null>('installer:pick-dir', current),
    install: (payload: InstallerInstallPayload) => invoke<InstallerResult>('installer:install', payload),
    uninstall: (payload: InstallerUninstallPayload) => invoke<InstallerResult>('installer:uninstall', payload),
    launch: (exePath: string) => invoke<boolean>('installer:launch', exePath),
    /** 26B1V04：在安装界面里直接拉起已安装版本的卸载程序 */
    uninstallExisting: () => invoke<{ ok: boolean; error?: string }>('installer:uninstall-existing'),
    finish: () => invoke<void>('installer:finish'),
    minimize: () => invoke<void>('installer:minimize'),
    close: () => invoke<void>('installer:close'),
    onProgress: (handler: (p: InstallerProgress) => void): (() => void) => {
      const listener = (_e: unknown, value: InstallerProgress): void => handler(value)
      ipcRenderer.on('installer:progress', listener)
      return () => ipcRenderer.removeListener('installer:progress', listener)
    }
  }
}
contextBridge.exposeInMainWorld('pdfApp', api)

export type PdfAppApi = typeof api