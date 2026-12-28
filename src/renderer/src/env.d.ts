// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * 渲染层的全局类型声明。
 */

import type { Annotation, ReaderSettings, RecentFile } from '@shared/types'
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
  FormsFillPayload,
  FormsCreatePayload,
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
import type {
  InstallerInfo,
  InstallerInstallPayload,
  InstallerProgress,
  InstallerResult,
  InstallerUninstallPayload,
  OpenPayload
} from '../../preload/index'

export interface OpenResult {
  ok: boolean
  error?: string
  path?: string
  /** 图片转 PDF 时保留原文件名 */
  title?: string
}

export interface PdfAppApi {
  open: {
    pick: () => Promise<OpenResult | null>
    path: (filePath: string) => Promise<OpenResult>
    reveal: (filePath: string) => Promise<boolean>
    external: (filePath: string) => Promise<boolean>
    url: (url: string) => Promise<{ ok: boolean; error?: string }>
  }
  /** 拖放文件取磁盘路径（Electron 32+ 必须经 webUtils） */
  files: {
    pathForFile: (file: File) => string
  }
  /** 分屏对比参考窗 */
  compare: {
    pick: () => Promise<{ ok: boolean; canceled?: boolean; path?: string; error?: string }>
    allow: (filePath: string) => Promise<boolean>
  }
  create: {
    /** 新建空白 PDF（页数/纸张/方向/底色），成功后直接作为文档打开 */
    blank: (spec: {
      pages: number
      size: 'A4' | 'A3' | 'Letter'
      landscape: boolean
      background: string
    }) => Promise<OpenResult & { blank?: boolean; pages?: number }>
  }
  /** 页面结构编辑：插入空白页 / 删除本页（改的是工作副本，原文件不动） */
  pages: {
    insertBlank: (
      filePath: string,
      index: number
    ) => Promise<{ ok: true; path: string; pages: number; index: number } | { ok: false; error: string }>
    remove: (
      filePath: string,
      index: number
    ) => Promise<{ ok: true; path: string; pages: number; index: number } | { ok: false; error: string }>
  }
  settings: {
    get: () => Promise<ReaderSettings>
    patch: (patch: Partial<ReaderSettings>) => Promise<ReaderSettings>
    onboardingApply: (patch: Partial<ReaderSettings>) => Promise<ReaderSettings>
  }
  recent: {
    list: () => Promise<RecentFile[]>
    push: (entry: { path: string; name: string; page: number }) => Promise<RecentFile[]>
  }
  position: {
    get: (filePath: string) => Promise<number | null>
    set: (filePath: string, page: number) => Promise<boolean>
  }
  /** 批注读写：每个方法都返回该文档的最新全量列表，便于直接替换本地状态 */
  annotations: {
    list: (filePath: string) => Promise<Annotation[]>
    add: (filePath: string, item: Annotation) => Promise<Annotation[]>
    remove: (filePath: string, id: string) => Promise<Annotation[]>
    update: (filePath: string, id: string, patch: Partial<Annotation>) => Promise<Annotation[]>
    clear: (filePath: string) => Promise<Annotation[]>
    replace: (filePath: string, items: Annotation[]) => Promise<Annotation[]>
  }
  win: {
    minimize: () => Promise<void>
    toggleMaximize: () => Promise<boolean>
    close: () => Promise<void>
    isMaximized: () => Promise<boolean>
    /** 进入 / 退出系统全屏（放映模式） */
    setFullscreen: (on: boolean) => Promise<boolean>
    /** 全屏阅读（工具条左四按钮里的「全屏」），返回切换**后**的状态 */
    toggleFullscreen: () => Promise<boolean>
    isFullscreen: () => Promise<boolean>
    /** 问过用户之后真正关窗（有未保存编辑时主进程会先拦下 close） */
    forceClose: () => Promise<void>
    onCloseRequest: (handler: () => void) => () => void
    onFullscreenChange: (handler: (fullscreen: boolean) => void) => () => void
  }
  /** 文档级状态：未保存标记、当前标签页、导出 */
  doc: {
    setDirty: (dirty: boolean) => void
    setActive: (filePath: string) => void
    exportPdf: (payload: {
      sourcePath: string
      targetPath?: string
      defaultName?: string
      pages: Array<{ page: number; data: ArrayBuffer }>
    }) => Promise<
      | { ok: true; path: string; baked: number; pages: number }
      | { ok: false; canceled?: boolean; error?: string }
    >
    /** 有未保存编辑时的原生三选一：保存为 PDF / 不保存 / 取消 */
    confirmUnsaved: (fileName: string) => Promise<'save' | 'discard' | 'cancel'>
    /**
     * 26B1V12：损坏 PDF 自动修复（重建 xref，另存 userData/repaired 下的副本）。
     * ok=true 时 path 为副本路径，渲染层据此重新加载；否则看 error。
     */
    repairPdf: (filePath: string) => Promise<{ ok: boolean; path?: string; action?: string; error?: string }>
  }
  app: {
    /** 选一张图片当阅读区背景 */
    pickBackground: () => Promise<{ ok: boolean; path?: string; error?: string; canceled?: boolean }>

  /* 崩溃日志：渲染层异常上报 + 设置页展示日志位置 */
  reportError: (payload: {
    kind: string
    message: string
    stack?: string
    source?: string
    line?: number
  }) => Promise<boolean>
  crashLog: () => Promise<{ path: string; bytes: number }>
  orphanUninstallList: () => Promise<Array<{ root: string; key: string; displayName: string; installLocation: string }>>
  orphanUninstallClean: () => Promise<Array<{ root: string; key: string; displayName: string; installLocation: string }>>
    /** 退出应用（渲染层已弹确认框；主进程负责落盘后退出） */
    quit: () => Promise<void>
    /** 问完用户后真正退出（不再弹一次「确定退出吗」） */
    quitNow: () => Promise<boolean>
    /** 用户点了退出但有未保存编辑：主进程把决定权交回渲染层 */
    onQuitRequest: (handler: () => void) => () => void
    /**
     * 「关于」面板要的**版本 + 品牌 + 法律声明**。
     *
     * ★ 这份类型必须与 preload 的实现保持一致 ——
     *   渲染层读的是这里的声明；preload 改了字段而这里没跟，
     *   tsc 会在**渲染层**报「属性不存在」，报错位置却看起来像渲染层的 bug。
     *   改 preload 的 `app.info` 时记得同步这里。
     *
     * variant='quick'（专供版）时 org / usageScope / support 才有值；
     * 公开版（standard）这三个字段恒为空串，界面据此不渲染任何单位信息。
     */
    /** 报到：渲染层已挂好 pdf:open 监听（主进程据此冲洗待打开队列） */
    rendererReady: () => Promise<boolean>
    /** 把标签页拆到独立新窗口（同配置打开同一文件并定位到指定页） */
    detachWindow: (filePath: string, page?: number) => Promise<boolean>
    openDefaultApps: () => Promise<{ ok: boolean; error?: string }>
      assocList: () => Promise<{ exts: string[]; current: string[] }>
      assocApply: (exts: string[]) => Promise<{ ok: boolean; applied: string[]; error?: string }>
      assocAutoStart: (on: boolean) => Promise<{ ok: boolean; on: boolean; error?: string }>
      assocAutoStartState: () => Promise<boolean>
    info: () => Promise<{
      product: string
      version: string
      build: string
      publisher: string
      site: string
      notice: string
      variant: string
      org: string
      usageScope: string
      support: string
    }>
  }
  /**
   * 资源管理器缩略图。
   *
   * `mode=true` 表示本次进程是 shell 提供器唤起的（`--render-thumb`），
   * 渲染层只渲首页、交回 dataURL 就该退出，不挂界面。
   * `mode=false` 表示正常启动，此时只需在文档打开后顺手暖一次缓存。
   */
  thumb: {
    task: () => Promise<{ mode: boolean; pdfPath: string; width: number }>
    done: (dataUrl: string) => Promise<boolean>
    save: (filePath: string, dataUrl: string) => Promise<boolean>
    fresh: (filePath: string) => Promise<boolean>
  }
  /** 渲染诊断日志（只在主进程开启诊断时才落盘，平时零副作用） */
  diag: {
    log: (line: string) => void
    info: () => Promise<{ 启用: boolean; 日志: string; 标记: string }>
  }
  /**
   * PDF 工具箱。
   *
   * 类型来源是 shared/pdf-tools.ts —— 主进程、preload、渲染层共用同一份
   * 参数/结果定义。这里只声明方法签名，实体实现在 preload。
   */
  tools: {
    merge: (payload: MergePayload) => Promise<ToolResult>
    split: (payload: SplitPayload) => Promise<ToolResult>
    watermark: (payload: WatermarkPayload) => Promise<ToolResult>
    compress: (payload: CompressPayload) => Promise<ToolResult>
    encrypt: (payload: EncryptPayload) => Promise<ToolResult>
    decrypt: (payload: DecryptPayload) => Promise<ToolResult>
    saveImages: (payload: SaveImagesPayload) => Promise<ToolResult>
    imagesToPdf: (payload: ImagesToPdfPayload) => Promise<ToolResult>
    officeToPdf: (payload: OfficeToPdfPayload) => Promise<ToolResult>
    pickPdfs: () => Promise<string[]>
    pickImages: () => Promise<string[]>
    pickOffice: () => Promise<string[]>
    pickFolder: () => Promise<string | null>
    converterInfo: () => Promise<OfficeConverterInfo[]>
  }
  /**
   * 文档编辑（Acrobat 级能力）。
   * 类型与参数说明见 shared/pdf-advanced.ts。
   */
  advanced: {
    pages: (payload: PagesApplyPayload) => Promise<ToolResult>
    headerFooter: (payload: HeaderFooterPayload) => Promise<ToolResult>
    bates: (payload: BatesPayload) => Promise<ToolResult>
    metadata: (payload: MetadataPayload) => Promise<ToolResult>
    bookmarks: (payload: BookmarksPayload) => Promise<ToolResult>
    attachments: (payload: AttachmentsPayload) => Promise<ToolResult & { attachments?: AttachmentInfo[] }>
    formsQuery: (payload: FormsQueryPayload) => Promise<FormsQueryResult>
    formsFill: (payload: FormsFillPayload) => Promise<ToolResult>
    formsCreate: (payload: FormsCreatePayload) => Promise<ToolResult>
    sign: (payload: SignPayload) => Promise<ToolResult>
    print: (payload: PrintPayload) => Promise<ToolResult>
    pdfa: (payload: PdfAPayload) => Promise<ToolResult>
    redact: (payload: RedactPayload) => Promise<ToolResult>
    exportWord: (payload: ExportWordPayload) => Promise<ToolResult>
    exportExcel: (payload: ExportExcelPayload) => Promise<ToolResult>
    comparePdf: (payload: ComparePdfPayload) => Promise<ToolResult>
    saveBinary: (payload: SaveBinaryPayload) => Promise<ToolResult>
    batch: (payload: BatchPayload) => Promise<ToolResult>
    pickFiles: () => Promise<string[]>
  }
  /**
   * 版本更新。
   *
   * ★ 网络请求全部在主进程（渲染层 CSP 不放外网），这里只是壳。
   *   与 preload 的 `update` 字段一一对应，改一边记得同步另一边。
   */
  market: {
    /** prefer：'github'（默认）或 'mirror'，决定先问哪个源；失败会退到另一个 */
    list: (prefer?: 'github' | 'mirror') => Promise<{ ok: boolean; items: unknown[]; at?: number; error?: string }>
    setSources: (list: { name: string; url: string }[]) => Promise<boolean>
    clearCache: () => Promise<boolean>
  }
  plugins: {
    index: (prefer?: 'github' | 'mirror') => Promise<{ ok: boolean; items: unknown[]; source?: string; error?: string }>
    installUrl: (url: string, sha256?: string) => Promise<{ ok: boolean; error?: string; verified?: boolean }>
    list: () => Promise<
      {
        id: string
        name: string
        version: string
        author: string
        description: string
        permissions: string[]
        enabled: boolean
        dir: string
        error?: string
      }[]
    >
    commands: () => Promise<{ id: string; label: string; pluginId: string }[]>
    run: (commandId: string) => Promise<{ ok: boolean; error?: string }>
    install: () => Promise<{ ok: boolean; canceled?: boolean; error?: string }>
    installPath: (archivePath: string) => Promise<{ ok: boolean; error?: string }>
    uninstall: (pluginId: string) => Promise<{ ok: boolean; error?: string }>
    setEnabled: (pluginId: string, enabled: boolean) => Promise<{ ok: boolean }>
    openFolder: () => Promise<string>
    setDocument: (path: string, text: string, page?: number, pageCount?: number) => Promise<boolean>
    getWidgets: () => Promise<PluginWidgetLike[]>
    onWidgets: (cb: (widgets: PluginWidgetLike[]) => void) => () => void
    getStyles: () => Promise<PluginStyleLike[]>
    onStyles: (cb: (styles: PluginStyleLike[]) => void) => () => void
    onSettingsPatch: (cb: (patch: Record<string, unknown>) => void) => () => void
    onChanged: (cb: (list: unknown[]) => void) => () => void
  }
  update: {
    check: () => Promise<UpdateInfoLike>
    current: () => Promise<string>
    download: (asset: {
      name: string
      size: number
      url: string
    }) => Promise<{ ok: boolean; path?: string; error?: string }>
        stage: (path: string) => Promise<{ ok: boolean; error?: string }>
        dirty: (dirty: boolean) => Promise<{ ok: boolean }>
    install: (path: string) => Promise<{ ok: boolean; error?: string }>
    openPage: (url: string) => Promise<boolean>
    backup: () => Promise<{ ok: boolean; dir?: string; files?: number; error?: string }>
    onAvailable: (handler: (info: UpdateInfoLike) => void) => () => void
    onProgress: (
      handler: (p: { received: number; total: number; fraction: number }) => void
    ) => () => void
  }
  onOpen: (handler: (payload: OpenPayload) => void) => () => void
  onPluginToast: (
    handler: (payload: { pluginId: string; message: string; kind?: string }) => void
  ) => () => void
  /** HTML 安装器 / 卸载器桥 */
  installer: {
    info: () => Promise<InstallerInfo>
    pickDir: (current?: string) => Promise<string | null>
    install: (payload: InstallerInstallPayload) => Promise<InstallerResult>
    uninstall: (payload: InstallerUninstallPayload) => Promise<InstallerResult>
    launch: (exePath: string) => Promise<boolean>
    /** 启动已安装版本的卸载程序（26B1V04） */
    uninstallExisting: () => Promise<{ ok: boolean; error?: string }>
    finish: () => Promise<void>
    minimize: () => Promise<void>
    close: () => Promise<void>
    onProgress: (handler: (p: InstallerProgress) => void) => () => void
  }
}

/** 更新检查结果（与 src/main/updater.ts 的 UpdateCheckResult 同形） */
export interface UpdateInfoLike {
  ok: boolean
  newer: boolean
  current: string
  latest: string
  source?: 'github' | 'mirror' | 'special'
  others?: Array<{ source: 'github' | 'mirror' | 'special'; latest: string }>
  page?: string
  notes?: string
  publishedAt?: string
  asset?: { name: string; size: number; url: string }
  error?: string
}
/** 插件悬浮小组件（主进程 plugin:get-widgets / plugin:widgets 下发） */
export interface PluginWidgetLike {
  pluginId: string
  id: string
  slot: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right'
  title?: string
  text?: string
  subtext?: string
  accent?: string
  order?: number
}

/** 插件覆盖的界面配色（键为 accent / bg / surface / text / muted / border / readerBg） */
export interface PluginStyleLike {
  pluginId: string
  style: Record<string, string>
}

declare global {
  interface Window {
    pdfApp: PdfAppApi
  }
}

export {}