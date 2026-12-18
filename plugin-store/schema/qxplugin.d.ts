// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * 秋夕-PDF阅读器 插件运行时类型声明（`.qxplugin`）。
 *
 * 用法（给插件作者的 main.js / main.ts 用）：
 *
 *   /// <reference path="../schema/qxplugin.d.ts" />
 *
 *   module.exports = {
 *     async activate(api) {
 *       await api.ui.addWidget({ id: 'clock', slot: 'bottom-right', text: '08:00:00' })
 *     }
 *   } satisfies QxPluginModule
 *
 * ★ 26B1V03 起：所有 api 方法都是 **Promise（异步）**。
 *   插件跑在独立 utilityProcess 里，「调用宿主能力」要通过消息往返，
 *   所以必须 `await`；文档与示例已同步更新。
 *
 * 版本：客户端 26B1V02 重发 / 26B1V03（插件 API v2）。
 */

/** 权限。不声明就调用即抛错（主进程按 manifest 校验，子进程谎报无效）。 */
export type QxPluginPermission =
  /** 读当前文档路径、当前页文本、页码/总页数，以及订阅文档事件 */
  | 'document.read'
  /** 通过系统对话框写文本文件、读文本或二进制文件 */
  | 'files.write'
  /** 用 net.fetchText 取 https 文本（域名需在 allowedHosts 白名单里） */
  | 'network'
  /** 弹原生提示框 / 确认框，以及界面轻提示 toast */
  | 'ui.dialog'
  /** 在窗口四角显示悬浮小组件（右下角时钟等） */
  | 'ui.widget'
  /** 覆盖界面配色变量（accent / bg / surface / text / muted / border / readerBg） */
  | 'ui.style'
  /** 读应用设置快照，改写 accentColor / pageBackground / uiScale */
  | 'settings.write'

/** 包根目录的 manifest.json。 */
export interface QxPluginManifest {
  /** 全局唯一 id，`^[a-z0-9][a-z0-9._-]{1,63}$`；装上后不要改 */
  id: string
  /** 展示名，建议 ≤ 20 字 */
  name: string
  /** 语义化版本 MAJOR.MINOR.PATCH */
  version: string
  author?: string
  /** 一句话说明，商店详情页显示 */
  description?: string
  /** 低于此版本的客户端不加载（仅展示/清单筛选用） */
  minAppVersion?: string
  /** 不写 = 无任何权限 */
  permissions?: QxPluginPermission[]
  /** 联网白名单：主机名（不带协议与路径），子域自动允许；只支持 https */
  allowedHosts?: string[]
  /** 入口文件名，默认 main.js */
  main?: string
  /** 图标文件名（建议 64×64 png） */
  icon?: string
}

/** 只读快照，由客户端注入。 */
export interface QxPluginApiManifest {
  readonly id: string
  readonly name: string
  readonly version: string
  readonly permissions: readonly QxPluginPermission[]
}

/** 当前文档信息（document.getInfo 的返回值）。 */
export interface QxDocumentInfo {
  /** 当前文档路径；未打开文档时为空串 */
  path: string
  /** 文件名（不含目录） */
  fileName: string
  /** 当前页纯文本（由渲染层按当前页提取后推送） */
  text: string
  /** 当前页码（从 1 开始） */
  page: number
  /** 文档总页数 */
  pageCount: number
}

/** 需要 `document.read`。 */
export interface QxPluginDocumentApi {
  /** 当前文档路径；未打开文档时为空串。 */
  getPath(): Promise<string>
  /** 当前页纯文本。 */
  getText(): Promise<string>
  /** 一次拿全：路径 / 文件名 / 当前页文本 / 页码 / 总页数。 */
  getInfo(): Promise<QxDocumentInfo>
}

/** 需要 `document.read`（主进程只会把事件推给声明了该权限的插件）。 */
export interface QxPluginEventsApi {
  /**
   * 订阅事件，返回取消订阅函数。
   *   document:change  { path, fileName, page, pageCount }
   *   page:change      { path, page, pageCount }
   */
  on(name: 'document:change' | 'page:change' | string, handler: (data: unknown) => void): () => void
}

/** 不需要额外权限。 */
export interface QxPluginAppApi {
  /** 应用版本号（Electron app.getVersion()）。 */
  getVersion(): Promise<string>
}

/** 需要 `files.write` / `document.read`（见各方法说明）。 */
export interface QxPluginFilesApi {
  /**
   * 弹系统保存对话框后写入 UTF-8 文本（需要 files.write）。
   * @returns 实际写入的完整路径；用户取消时返回空串
   */
  save(defaultName: string, content: string): Promise<string>
  /** 弹打开对话框读取文本文件（≤10MB，需要 document.read）。取消返回空串。 */
  read(defaultPath?: string): Promise<string>
  /**
   * 弹打开对话框读取二进制文件（≤64MB，需要 document.read）。
   * 返回 `{ path, size, base64 }`；取消返回 null。
   */
  readBytes(defaultPath?: string): Promise<{ path: string; size: number; base64: string } | null>
}

/** 需要 `document.read`。 */
export interface QxPluginZipApi {
  /** 从 zip/docx 的 base64 里取一个文本条目（单条解压上限 32MB）。 */
  readText(base64: string, entry: string): Promise<string>
}

/** 需要 `document.read`。 */
export interface QxPluginPdfApi {
  /**
   * 文本 → 排版成 A4 PDF 并交给应用打开（新标签页）。
   * @returns 生成的临时 PDF 路径
   */
  createFromText(title: string, text: string): Promise<string>
}

/** 需要 `network`。 */
export interface QxPluginNetApi {
  /**
   * 取 https 文本（最多 5MB，30 秒超时）。域名必须在 manifest.allowedHosts
   * 或内置白名单（GitHub / 镜像站）里，否则抛错。非 2xx 抛 `HTTP <status>`。
   */
  fetchText(url: string): Promise<string>
}

/** 小组件字段（addWidget 参数）。 */
export interface QxPluginWidgetInput {
  /** 1–40 位字母/数字/._-，插件内唯一 */
  id: string
  /** 停靠角落，默认 bottom-right */
  slot?: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right'
  /** 小标题（≤40 字） */
  title?: string
  /** 主文本（≤200 字），如 08:30:05 */
  text?: string
  /** 副文本（≤80 字），如日期/星期 */
  subtext?: string
  /** 可选强调色：#rrggbb 或 "R G B" */
  accent?: string
  /** 同角落排序，数字小的靠前（0–999） */
  order?: number
}

/** 需要 `ui.dialog` / `ui.widget` / `ui.style`（见各方法说明）。 */
export interface QxPluginUiApi {
  /** 原生信息框，单个「好」按钮（ui.dialog）。 */
  notify(message: string): Promise<boolean>
  /** 原生「取消 / 确定」，确定返回 true（ui.dialog）。 */
  confirm(message: string): Promise<boolean>
  /** 界面轻提示 toast；kind: 'info' | 'success' | 'warn' | 'error'（ui.dialog）。 */
  toast(message: string, kind?: 'info' | 'success' | 'warn' | 'error'): Promise<boolean>

  /** 添加（或覆盖同 id 的）悬浮小组件（需要 ui.widget）；每个插件最多同时 8 个。 */
  addWidget(widget: QxPluginWidgetInput): Promise<boolean>
  /** 局部更新小组件字段（需要 ui.widget）；传 '' / null 可清除可选字段。 */
  updateWidget(
    id: string,
    patch: Partial<{
      slot: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right'
      title: string | null
      text: string | null
      subtext: string | null
      accent: string | null
      order: number | null
    }>
  ): Promise<boolean>
  /** 移除一个小组件（需要 ui.widget）。 */
  removeWidget(id: string): Promise<boolean>
  /** 清除本插件全部小组件（需要 ui.widget）。 */
  clearWidgets(): Promise<boolean>

  /**
   * 覆盖界面配色（需要 ui.style）。可写键：
   * accent / bg / surface / text / muted / border / readerBg，值为 #rrggbb 或 "R G B"。
   * 插件停止、禁用或卸载时自动恢复。
   */
  setStyle(
    style: Partial<Record<'accent' | 'bg' | 'surface' | 'text' | 'muted' | 'border' | 'readerBg', string>>
  ): Promise<boolean>
  /** 撤销本插件的全部配色覆盖（需要 ui.style）。 */
  resetStyle(): Promise<boolean>
}

/** 需要 `settings.write`。 */
export interface QxPluginSettingsApi {
  /** 读取设置快照：theme / uiScale / accentColor / pageBackground / performanceMode / appVersion。 */
  get(): Promise<{
    theme: string
    uiScale: number
    accentColor: string
    pageBackground: string
    performanceMode: boolean
    appVersion: string
  }>
  /**
   * 写入有限的安全设置：accentColor（#rrggbb 或空串恢复默认）、
   * pageBackground（#rrggbb）、uiScale（0.8–1.6）。其它设置会抛错。
   */
  set(patch: { accentColor?: string; pageBackground?: string; uiScale?: number }): Promise<boolean>
}

/** 插件私有键值存储（不需要额外权限）：单值 ≤64KB，整文件 ≤1MB。 */
export interface QxPluginStorageApi {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<boolean>
  delete(key: string): Promise<boolean>
  keys(): Promise<string[]>
}

/** 命令注册参数。全局 id 为 `<插件 id>:<id>`。 */
export interface QxPluginCommandInput {
  /** 本插件内的短 id，不要带冒号 */
  id: string
  /** 菜单里显示的文字 */
  label: string
  /** 点击后执行；抛错时客户端会问「禁用还是重试」 */
  run: () => void | Promise<void>
}

export interface QxPluginCommandsApi {
  register(input: QxPluginCommandInput): void
}

/** 注入插件沙箱的全部能力。所有方法返回 Promise，请 await。 */
export interface QxPluginApi {
  readonly manifest: QxPluginApiManifest
  readonly document: QxPluginDocumentApi
  readonly events: QxPluginEventsApi
  readonly app: QxPluginAppApi
  readonly files: QxPluginFilesApi
  readonly zip: QxPluginZipApi
  readonly pdf: QxPluginPdfApi
  readonly net: QxPluginNetApi
  readonly ui: QxPluginUiApi
  readonly settings: QxPluginSettingsApi
  readonly storage: QxPluginStorageApi
  readonly commands: QxPluginCommandsApi
}

/**
 * 入口模块形状：`main.js` 必须导出 `activate(api)`，可以是 async。
 * 客户端等 activate 的 Promise 完成后再认为插件就绪（随后命令才会出现在工具栏）。
 * 同步执行/等待超过 5 秒判启动失败。
 */
export interface QxPluginModule {
  activate(api: QxPluginApi): void | Promise<void>
}
