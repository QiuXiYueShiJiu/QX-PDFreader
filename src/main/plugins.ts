// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * 插件宿主（2.0.0 新增，需求清单 B8）。
 *
 * ── 形态 ────────────────────────────────────────────────────────
 *   `.qxplugin` 是一个改了后缀的 zip，里面必须有 `manifest.json`：
 *     {
 *       "id": "com.example.markdown-export",
 *       "name": "Markdown 导出",
 *       "version": "1.0.0",
 *       "author": "某某",
 *       "description": "把当前页导出成 Markdown",
 *       "minAppVersion": "2.0.0",
 *       "permissions": ["document.read", "files.write"],
 *       "allowedHosts": ["api.example.com"],  // 可选：联网白名单，只支持 https
 *       "main": "main.js",
 *       "icon": "icon.png"            // 可选
 *     }
 *   代码入口 `main.js` 里必须导出 `activate(api)`。
 *
 * ── 为什么要放进 utilityProcess ─────────────────────────────────
 *   插件能碰本地文件、能联网、能做批量处理，这些渲染层沙箱做不到，
 *   所以必须有一个“有权限”的执行环境。但**不能是主进程**：
 *   旧实现用 `vm.runInNewContext` 把插件关进一个只有 `module` / `exports` /
 *   `console` / `api` 的上下文，看起来没给 `require` —— 可 vm 不是安全边界，
 *   插件只要拿到 `api` 上的任意函数，就能顺着 `constructor.constructor`
 *   拿到主进程的 `Function`，再拿到 `process` / `require` / `fs`，
 *   等于任意代码执行。所以 vm 里那五项权限声明其实拦不住任何东西。
 *
 *   现在插件代码跑在独立的 utilityProcess（见 plugin-host.ts）：
 *   即使插件拿到那个进程的 `process` / `require`，也只是子进程，
 *   碰不到主进程的窗口、IPC、用户数据目录。真正需要的能力全部以消息
 *   请求主进程，由 plugin-broker.ts 按本文件从磁盘 manifest 读出的
 *   permissions 逐条放行 —— 子进程自称有权限不作数。
 *
 * ── 崩溃策略 ───────────────────────────────────────────────────
 *   用户选了「弹框问禁用还是重试」。命令执行一律包在 try/catch 里，
 *   出错就弹原生对话框：禁用 → 标记该插件禁用并落盘；重试 → 直接再跑一次。
 *   进程级崩溃（OOM、未捕获异常）由 broker 记 `plugin-crash` 到 crash.log，
 *   并且只影响那一个插件的宿主，不会带崩应用。
 *
 * ── 生效方式 ───────────────────────────────────────────────────
 *   安装/卸载/启停之后由界面提示「重启应用生效」。宿主在启动时一次性加载，
 *   运行期不再热插拔 —— 用户在选项里选的也是「装完提示重启」，简单可靠。
 */

import { app, dialog, ipcMain, net, shell } from 'electron'
import { isPathInside } from '@shared/path-guard'
import { createHash } from 'node:crypto'
import { zipUncompressedSize } from '@shared/zip-guard'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { unzipSync } from 'fflate'
import { crashLog } from './crash-log'
import {
  clearPluginUi,
  findHostedCommand,
  listHostedCommands,
  listPluginStyles,
  listPluginWidgets,
  runHostedCommand,
  setCurrentDocument,
  startPlugin,
  stopAllHosts,
  stopPlugin,
  waitForHostsReady
} from './plugin-broker'
import type { PluginHostSpec, PluginPermission } from './plugin-protocol'

/*
 * 权限类型搬到了 plugin-protocol.ts（主进程与子进程共用的纯类型文件）。
 * 这里重新导出，保持 `import { PluginPermission } from './plugins'` 的旧写法可用。
 */
export type { PluginPermission } from './plugin-protocol'

/** 当前文档状态现在归 broker 管（插件读的是它那份），这里原样转出去 */
export { setCurrentDocument }

/* ------------------------------------------------------------------ */
/* 类型                                                               */
/* ------------------------------------------------------------------ */

export interface PluginManifest {
  id: string
  name: string
  version: string
  author?: string
  description?: string
  minAppVersion?: string
  permissions?: PluginPermission[]
  /**
   * 插件自己需要联网的域名（不含协议，只写主机名，子域自动允许）。
   * 插件能碰哪些站必须写进清单让用户看见，不能靠运行期随便请求。
   */
  allowedHosts?: string[]
  main?: string
  icon?: string
}

export interface InstalledPlugin {
  id: string
  name: string
  version: string
  author: string
  description: string
  permissions: PluginPermission[]
  allowedHosts: string[]
  enabled: boolean
  dir: string
  /** 加载失败时的原因（清单坏了、代码抛异常），界面直接显示 */
  error?: string
}

interface PluginState {
  /** id → 是否启用（缺省视为启用） */
  enabled: Record<string, boolean>
}

/* ------------------------------------------------------------------ */
/* 路径与状态                                                          */
/* ------------------------------------------------------------------ */

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/
/** 主机名：允许普通域名/IP，不允许协议、路径、端口写成白名单项 */
const HOSTNAME_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i
const ALLOWED_PERMISSIONS: PluginPermission[] = [
  'document.read',
  'files.write',
  'network',
  'ui.dialog',
  'ui.widget',
  'ui.style',
  'settings.write'
]

/** 插件安装根目录（userData/plugins）。 */
function pluginsRoot(): string {
  return join(app.getPath('userData'), 'plugins')
}

/** 插件启用状态文件路径（userData/plugins.json）。 */
function statePath(): string {
  return join(app.getPath('userData'), 'plugins.json')
}

/** 读取启用/停用状态表；文件缺失或损坏时返回空表。 */
function readState(): PluginState {
  try {
    const raw = JSON.parse(readFileSync(statePath(), 'utf8')) as PluginState
    return { enabled: raw?.enabled && typeof raw.enabled === 'object' ? raw.enabled : {} }
  } catch {
    return { enabled: {} }
  }
}

/** 持久化启用/停用状态表（写失败只记日志，不打断主流程）。 */
function writeState(state: PluginState): void {
  try {
    mkdirSync(app.getPath('userData'), { recursive: true })
    writeFileSync(statePath(), JSON.stringify(state, null, 2), 'utf8')
  } catch (error) {
    console.error('[plugin] 写状态失败', error)
  }
}

/* ------------------------------------------------------------------ */
/* 已安装列表                                                          */
/* ------------------------------------------------------------------ */

/**
 * 扫描 `plugins/<id>/<version>/manifest.json`。
 *
 * 同一 id 装了多个版本时只取目录名最大的那个（按字符串比较即可：
 * 版本号是点分数字，位数不同的情况极少，这里不做 semver 排序，
 * 因为安装流程本身会把旧版本删掉，多版本共存只在开发时出现）。
 */
export function listInstalled(): InstalledPlugin[] {
  const root = pluginsRoot()
  if (!existsSync(root)) return []
  const state = readState()
  const out: InstalledPlugin[] = []

  for (const id of readdirSync(root)) {
    const idDir = join(root, id)
    let versions: string[] = []
    try {
      versions = readdirSync(idDir)
    } catch {
      continue
    }
    if (versions.length === 0) continue
    versions.sort()
    const version = versions[versions.length - 1]
    const dir = join(idDir, version)
    const manifestPath = join(dir, 'manifest.json')
    let manifest: PluginManifest | null = null
    let error: string | undefined

    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as PluginManifest
    } catch (e) {
      error = `清单读不出来：${(e as Error).message}`
    }

    if (manifest) {
      const problem = validateManifest(manifest)
      if (problem) {
        error = problem
        manifest = null
      }
    }

    out.push({
      id,
      name: manifest?.name ?? id,
      version: manifest?.version ?? version,
      author: manifest?.author ?? '',
      description: manifest?.description ?? '',
      permissions: manifest?.permissions ?? [],
      allowedHosts: manifest?.allowedHosts ?? [],
      enabled: state.enabled[id] !== false,
      dir,
      error
    })
  }

  return out.sort((a, b) => a.name.localeCompare(b.name, 'zh'))
}

/** 返回错误文案；没问题返回 null */
export function validateManifest(manifest: PluginManifest): string | null {
  if (!manifest || typeof manifest !== 'object') return '清单不是对象'
  if (typeof manifest.id !== 'string' || !PLUGIN_ID_RE.test(manifest.id)) return 'id 不合法（小写字母/数字/._-，2–64 字符）'
  if (typeof manifest.name !== 'string' || !manifest.name.trim()) return '缺少 name'
  if (typeof manifest.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(manifest.version)) return 'version 必须是 x.y.z'
  if (manifest.main !== undefined && typeof manifest.main !== 'string') return 'main 必须是字符串'
  if (manifest.permissions !== undefined) {
    if (!Array.isArray(manifest.permissions)) return 'permissions 必须是数组'
    const bad = manifest.permissions.find((p) => !ALLOWED_PERMISSIONS.includes(p as PluginPermission))
    if (bad) return `未知权限 ${String(bad)}`
  }
  if (manifest.allowedHosts !== undefined) {
    if (!Array.isArray(manifest.allowedHosts)) return 'allowedHosts 必须是数组'
    if (manifest.allowedHosts.length > 32) return 'allowedHosts 最多 32 条'
    const bad = manifest.allowedHosts.find(
      (host) =>
        typeof host !== 'string' ||
        host.length > 253 ||
        !HOSTNAME_RE.test(host) ||
        /^(localhost|\d+\.\d+\.\d+\.\d+)$/i.test(host)
    )
    if (bad !== undefined) return `allowedHosts 里有不合法的主机名：${String(bad)}`
  }
  return null
}

/* ------------------------------------------------------------------ */
/* 安装 / 卸载                                                         */
/* ------------------------------------------------------------------ */

export interface InstallResult {
  ok: boolean
  plugin?: InstalledPlugin
  error?: string
}

/**
 * 从 .qxplugin（zip）安装。
 *
 * 安全线：
 *   · zip 里不允许出现 `..` 或绝对路径（防 zip-slip）；
 *   · 必须先有合法 manifest.json 才落盘；
 *   · 同 id 的旧版本目录整体删掉，避免多个版本互相覆盖。
 */
export function installFromArchive(archivePath: string): InstallResult {
  let files: Record<string, Uint8Array>
  try {
    const raw = new Uint8Array(readFileSync(archivePath))
    const uncompressed = zipUncompressedSize(raw)
    if (uncompressed === null || uncompressed > 64 * 1024 * 1024) {
      return { ok: false, error: '插件包解压后大小无法静态确认或超过 64MB，已拒绝安装' }
    }
    files = unzipSync(raw)
  } catch (error) {
    return { ok: false, error: `解压失败：${(error as Error).message}` }
  }

  for (const name of Object.keys(files)) {
    if (name.startsWith('/') || name.includes('..')) {
      return { ok: false, error: `压缩包里有非法路径：${name}` }
    }
  }

  const manifestRaw = files['manifest.json']
  if (!manifestRaw) return { ok: false, error: '压缩包根目录缺少 manifest.json' }

  let manifest: PluginManifest
  try {
    manifest = JSON.parse(new TextDecoder().decode(manifestRaw)) as PluginManifest
  } catch (error) {
    return { ok: false, error: `manifest.json 不是合法 JSON：${(error as Error).message}` }
  }

  const problem = validateManifest(manifest)
  if (problem) return { ok: false, error: problem }

  const entry = manifest.main ?? 'main.js'
  if (!files[entry]) return { ok: false, error: `入口文件 ${entry} 不在压缩包里` }

  const idDir = join(pluginsRoot(), manifest.id)
  const target = join(idDir, manifest.version)
  try {
    rmSync(idDir, { recursive: true, force: true })
    mkdirSync(target, { recursive: true })
    for (const [name, bytes] of Object.entries(files)) {
      if (name.endsWith('/')) continue
      const dst = join(target, name)
      /*
       * 再查一次：join 之后仍必须落在 target 之内。
       * ★ 用 path-guard 的 isPathInside（path.relative 判定），而不是
       *   startsWith 字符串前缀 —— 后者遇到大小写差异、UNC 与末尾分隔符
       *   时既可能误放行也可能误拒绝，且与仓库其它三处规则不一致。
       */
      if (!isPathInside(target, dst)) {
        return { ok: false, error: `压缩包里有越界路径：${name}` }
      }
      mkdirSync(join(dst, '..'), { recursive: true })
      writeFileSync(dst, bytes)
    }
  } catch (error) {
    return { ok: false, error: `写入插件目录失败：${(error as Error).message}` }
  }

  const state = readState()
  state.enabled[manifest.id] = true
  writeState(state)

  /*
   * 立刻重载一次：新插件当场就能用，用户不必等重启才看见「插件」组。
   * 重启仍然建议（界面也会提示），因为插件可能注册了定时器或占了资源，
   * 重新加载是唯一干净的起点。
   */
  loadPlugins()

  // 装完立刻给一份新列表，界面不用自己拼
  const installed = listInstalled().find((p) => p.id === manifest.id)
  return { ok: true, plugin: installed }
}

/**
 * 卸载指定插件：校验 id 合法性 → 递归删除插件目录 → 清理启用状态并重载命令表。
 */
export function uninstall(pluginId: string): { ok: boolean; error?: string } {
  /*
   * ★ 2026-11-09 安全审计 P0：这里以前直接 join 后 rmSync，没有校验 id。
   *   plugin:uninstall('..\\..') 会让 idDir 指到 %APPDATA% 并递归删除 ——
   *   一次 IPC 就能删光用户目录。现在三重校验：形态、父级、resolve 前缀。
   */
  if (!PLUGIN_ID_RE.test(pluginId)) {
    return { ok: false, error: '插件 id 不合法' }
  }
  const root = pluginsRoot()
  const idDir = join(root, pluginId)
  if (dirname(idDir) !== root || !resolve(idDir).startsWith(resolve(root) + sep)) {
    return { ok: false, error: '插件目录越界' }
  }
  if (!existsSync(idDir)) return { ok: false, error: '没有这个插件' }
  try {
    rmSync(idDir, { recursive: true, force: true })
  } catch (error) {
    return { ok: false, error: `删除失败：${(error as Error).message}` }
  }
  const state = readState()
  delete state.enabled[pluginId]
  writeState(state)
  /* 卸掉就把它的命令从表里摘掉，否则工具栏里会留一个点了没反应的按钮 */
  loadPlugins()
  return { ok: true }
}

/**
 * 持久化插件的启用/停用状态并**立即生效**（26B1V03）。
 *
 * 旧实现只写状态文件，界面却提示「重启后生效」；现在停用直接杀掉该插件宿主
 * 并撤掉它的命令/组件/配色，启用则当场拉起宿主，其它已装插件不受影响。
 */
export function setEnabled(pluginId: string, enabled: boolean): { ok: boolean } {
  /* 与 uninstall 同一条规则：id 形态不合法就绝不写进 state */
  if (!PLUGIN_ID_RE.test(pluginId)) return { ok: false }
  const state = readState()
  state.enabled[pluginId] = enabled
  writeState(state)
  if (!enabled) {
    stopPlugin(pluginId)
    clearPluginUi(pluginId)
    return { ok: true }
  }
  const plugin = listInstalled().find((p) => p.id === pluginId)
  if (plugin && !plugin.error) void startOne(plugin, loadSeq)
  return { ok: true }
}

/* ------------------------------------------------------------------ */
/* 运行时：utilityProcess 宿主 + 权限闸门                              */
/* ------------------------------------------------------------------ */

/**
 * 每次 loadPlugins 自增；异步启动完成时如果 token 已经过期，
 * 说明期间又 reload 过（装/卸/启停），这个结果直接丢弃，
 * 否则旧插件的宿主进程会赖在内存里。
 */
let loadSeq = 0

/**
 * 启动时加载全部启用的插件。
 *
 * 这里只做「读清单、拼 spec、交给 broker」三件事；代码执行、api 代理、
 * 权限判断全在子进程 / broker 侧（见 plugin-host.ts、plugin-broker.ts）。
 * 主进程里没有 vm，也没有给插件准备的任何宿主对象。
 */
export function loadPlugins(): void {
  const token = ++loadSeq
  stopAllHosts()
  for (const plugin of listInstalled()) {
    if (!plugin.enabled) continue
    if (plugin.error) {
      console.warn(`[plugin] 跳过 ${plugin.id}：${plugin.error}`)
      continue
    }
    void startOne(plugin, token)
  }
}

/** 启动单个已装插件：读取并校验 manifest → 启动宿主进程；失败记入插件错误状态。 */
async function startOne(plugin: InstalledPlugin, token: number): Promise<void> {
  try {
    const manifestRaw = readFileSync(join(plugin.dir, 'manifest.json'), 'utf8')
    const manifest = JSON.parse(manifestRaw) as PluginManifest
    const problem = validateManifest(manifest)
    if (problem) throw new Error(problem)

    /*
     * manifest.main 是插件作者写的字符串，必须挡住 `../` 越界：
     * 入口只能在插件自己的目录里，否则等于让插件决定主进程去读哪个文件。
     */
    const entry = resolve(join(plugin.dir, manifest.main ?? 'main.js'))
    if (!entry.startsWith(resolve(plugin.dir) + sep)) throw new Error('入口文件越界')

    const code = readFileSync(entry, 'utf8')
    if (token !== loadSeq) return

    // spec 完全来自磁盘清单；子进程之后说什么都不会改变这里的权限
    const spec: PluginHostSpec = {
      id: plugin.id,
      name: manifest.name,
      version: manifest.version,
      permissions: manifest.permissions ?? [],
      allowedHosts: manifest.allowedHosts ?? []
    }
    await startPlugin(spec, code)
  } catch (error) {
    if (token !== loadSeq) return
    console.error(`[plugin] ${plugin.id} 加载失败`, error)
    crashLog('plugin-load-error', {
      pluginId: plugin.id,
      error: (error as Error)?.message ?? String(error)
    })
  }
}

/* 命令表在 broker 里，和宿主进程同生命周期；这里只负责转发给界面 */
export function listCommands(): { id: string; label: string; pluginId: string }[] {
  return listHostedCommands()
}

/**
 * 执行命令。失败由这里弹原生对话框问「禁用还是重试」——
 * 用户选禁用就把插件停用并落盘（同时杀掉宿主进程），选重试就再跑一次
 * （只重试一次，避免死循环）。
 */
export async function runCommand(commandId: string): Promise<{ ok: boolean; error?: string }> {
  const command = findHostedCommand(commandId)
  if (!command) return { ok: false, error: '命令不存在（插件可能没加载）' }

  try {
    await runHostedCommand(commandId)
    return { ok: true }
  } catch (error) {
    const message = (error as Error)?.message ?? String(error)
    console.error(`[plugin] 命令 ${commandId} 抛错`, error)
    const plugin = listInstalled().find((p) => p.id === command.pluginId)
    const choice = await dialog.showMessageBox({
      type: 'error',
      title: '插件出错',
      message: `插件「${plugin?.name ?? command.pluginId}」执行命令时出错`,
      detail: message,
      buttons: ['禁用这个插件', '重试一次'],
      defaultId: 1,
      cancelId: 1
    })
    if (choice.response === 0) {
      setEnabled(command.pluginId, false)
      stopPlugin(command.pluginId)
      return { ok: false, error: `${message}（插件已禁用，重启后生效）` }
    }
    try {
      await runHostedCommand(commandId)
      return { ok: true }
    } catch (again) {
      return { ok: false, error: (again as Error)?.message ?? String(again) }
    }
  }
}

/* ------------------------------------------------------------------ */
/* 商店清单（独立仓库 QX-PluginIndex，与主题清单分开）                  */
/* ------------------------------------------------------------------ */

export interface PluginIndexItem {
  id: string
  name: string
  version: string
  author?: string
  description?: string
  /** 插件包下载地址（GitHub release 或镜像 asset.php） */
  download: string
  sha256?: string
  size?: number
  minAppVersion?: string
  permissions?: PluginPermission[]
  icon?: string
  /** 2.0.0 B9：分类、标签、效果图、依赖、版本历史（原样透传给商店） */
  category?: string
  tags?: string[]
  preview?: string[]
  requires?: string[]
  deps?: string[]
  versions?: { version: string; date?: string; note?: string }[]
}

/**
 * 两条清单地址。
 *
 * 用户第 5 条说的「GitHub 上没有专门的插件市场库」就是指这里：插件清单
 * 应该有自己独立的仓库，不跟主题清单混。默认 GitHub，镜像站兜底。
 */
const PLUGIN_INDEX_SOURCES: Record<'github' | 'mirror', string> = {
  github: 'https://raw.githubusercontent.com/QiuXiYueShiJiu/QX-PluginIndex/main/index.json',
  mirror: 'https://xn--6rso4u4lc86ad09c.top/contact/plugins-index.php'
}

/**
 * 拉取插件库清单：按 prefer 决定先问 GitHub 还是镜像站，失败自动回退另一个源。
 * 返回解析后的条目数组；两个源都失败时 ok=false 并带错误原因。
 */
export async function fetchPluginIndex(
  prefer: 'github' | 'mirror' = 'github'
): Promise<{ ok: boolean; items: PluginIndexItem[]; source?: string; error?: string }> {
  const order: ('github' | 'mirror')[] = prefer === 'mirror' ? ['mirror', 'github'] : ['github', 'mirror']
  let lastError = ''
  for (const key of order) {
    try {
      /*
       * 每个源最多等 6 秒：GitHub raw 在部分网络下会一直挂着不返回，
       * 没有超时插件商店就一直停在「加载中」，镜像兜底也永远轮不到。
       */
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 6000)
      let res: Response
      try {
        res = await net.fetch(
          `${PLUGIN_INDEX_SOURCES[key]}${PLUGIN_INDEX_SOURCES[key].includes('?') ? '&' : '?'}t=${Date.now()}`,
          { signal: controller.signal }
        )
      } finally {
        clearTimeout(timer)
      }
      if (!res.ok) {
        lastError = `${key} 返回 HTTP ${res.status}`
        continue
      }
      const payload = (await res.json()) as { items?: unknown }
      const rawItems = Array.isArray(payload?.items) ? payload.items : []
      /*
       * 26B1V03：清单条目录入前统一归一（社区 PR 可能漏字段/写成 summary）。
       * 下载直链只接受 https，sha256 必须是 64 位十六进制；不完整的条目不进商店，
       * 避免用户点「安装」后才发现根本装不了。
       */
      const items: PluginIndexItem[] = []
      for (const rawItem of rawItems) {
        const item = normalizeIndexItem(rawItem)
        if (item) items.push(item)
      }
      return { ok: true, items, source: key }
    } catch (error) {
      lastError = `${key} 连不上：${(error as Error).message}`
    }
  }
  return { ok: false, items: [], error: lastError || '插件清单不可用' }
}

/**
 * 归一插件清单条目：任何作者提的 PR 只要按规范填好字段就能在商店上架并可安装。
 * 兼容 `summary` 作为 `description`、`permission` 单数字符串等旧写法；
 * 必填 id/name/version/https 下载地址/64 位 sha256 任一不合格则丢弃。
 */
function normalizeIndexItem(raw: unknown): PluginIndexItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const item = raw as Record<string, unknown>
  const id = typeof item.id === 'string' ? item.id.trim() : ''
  const name = typeof item.name === 'string' ? item.name.trim() : ''
  const version = typeof item.version === 'string' ? item.version.trim() : ''
  const download = typeof item.download === 'string' ? item.download.trim() : ''
  const sha256 = typeof item.sha256 === 'string' ? item.sha256.trim().toLowerCase() : ''
  if (!PLUGIN_ID_RE.test(id)) return null
  if (!name) return null
  if (!/^\d+\.\d+\.\d+$/.test(version)) return null
  if (!/^https:\/\//i.test(download)) return null
  if (!/^[0-9a-f]{64}$/.test(sha256)) return null
  const permissionsRaw = Array.isArray(item.permissions)
    ? item.permissions
    : typeof item.permissions === 'string'
      ? [item.permissions]
      : []
  const permissions = permissionsRaw.filter(
    (p): p is PluginPermission => typeof p === 'string' && ALLOWED_PERMISSIONS.includes(p as PluginPermission)
  )
  const str = (v: unknown, max: number): string | undefined =>
    typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined
  const strList = (v: unknown, maxItems: number, maxLen: number): string[] | undefined =>
    Array.isArray(v)
      ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim().slice(0, maxLen)).slice(0, maxItems)
      : undefined
  const sizeNum = Number(item.size)
  return {
    id,
    name: name.slice(0, 60),
    version,
    ...(str(item.author, 60) ? { author: str(item.author, 60) } : {}),
    ...(str(item.description, 400) ?? str(item.summary, 400)
      ? { description: str(item.description, 400) ?? str(item.summary, 400) }
      : {}),
    download,
    sha256,
    ...(Number.isFinite(sizeNum) && sizeNum > 0 ? { size: Math.round(sizeNum) } : {}),
    ...(str(item.minAppVersion, 20) ? { minAppVersion: str(item.minAppVersion, 20) } : {}),
    permissions,
    ...(str(item.icon, 500) && /^https:\/\//i.test(str(item.icon, 500)!) ? { icon: str(item.icon, 500) } : {}),
    ...(str(item.category, 24) ? { category: str(item.category, 24) } : {}),
    ...(strList(item.tags, 8, 16) ? { tags: strList(item.tags, 8, 16) } : {}),
    ...(strList(item.preview, 6, 500) ? { preview: strList(item.preview, 6, 500) } : {}),
    ...(strList(item.requires, 8, 60) ? { requires: strList(item.requires, 8, 60) } : {}),
    ...(strList(item.deps, 8, 64) ? { deps: strList(item.deps, 8, 64) } : {}),
    ...(Array.isArray(item.versions)
      ? {
          versions: item.versions
            .filter((v): v is Record<string, unknown> => Boolean(v && typeof v === 'object'))
            .map((v) => ({
              version: String(v.version ?? '').slice(0, 20),
              ...(typeof v.date === 'string' ? { date: v.date.slice(0, 20) } : {}),
              ...(typeof v.note === 'string' ? { note: v.note.slice(0, 200) } : {})
            }))
            .filter((v) => /^\d+\.\d+\.\d+$/.test(v.version))
            .slice(0, 30)
        }
      : {})
  }
}

/** 插件目录的哈希（调试用：确认装的是哪份包） */export function pluginDirHash(pluginId: string): string {
  const root = join(pluginsRoot(), pluginId)
  if (!existsSync(root)) return ''
  try {
    return createHash('sha1').update(root).digest('hex').slice(0, 12)
  } catch {
    return ''
  }
}

/* ------------------------------------------------------------------ */
/* IPC                                                                */
/* ------------------------------------------------------------------ */

export function registerPluginIpc(): void {
  ipcMain.handle('plugin:list', () => listInstalled())

  ipcMain.handle('plugin:index', async (_e, prefer: unknown) =>
    fetchPluginIndex(prefer === 'mirror' ? 'mirror' : 'github')
  )

  /*
   * 宿主是异步启动的：界面一上来就取命令表，必须等这一轮启动落地，
   * 否则会稳定拿到空列表（旧实现同步 vm，没这个窗口）。
   * 某个插件启动失败不影响其他插件，waitForHostsReady 内部吞掉失败。
   */
  ipcMain.handle('plugin:commands', async () => {
    await waitForHostsReady()
    return listCommands()
  })

  ipcMain.handle('plugin:run', async (_e, commandId: unknown) => {
    if (typeof commandId !== 'string') return { ok: false, error: '命令 id 不合法' }
    await waitForHostsReady()
    return runCommand(commandId)
  })

  ipcMain.handle('plugin:install', async (e) => {
    const picked = await dialog.showOpenDialog({
      title: '选择插件包',
      filters: [{ name: '秋夕插件包', extensions: ['qxplugin', 'zip'] }],
      properties: ['openFile']
    })
    if (picked.canceled || picked.filePaths.length === 0) return { ok: false, canceled: true }
    const result = installFromArchive(picked.filePaths[0])
    if (result.ok) {
      // 让安装对话框所在窗口立刻刷新列表
      e.sender.send('plugin:changed', listInstalled())
    }
    return result
  })

  ipcMain.handle('plugin:install-path', (_e, archivePath: unknown) => {
    /*
     * ★ 安全：这是本地导入的测试通道，界面不用它。
     *   原先在生产包里也注册 —— 渲染层一旦被控制，就能指定任意本地压缩包，
     *   解包、启用、loadPlugins() 当场执行插件代码。
     *   现在只有显式带 --test-hooks 的自动化实例可用；
     *   tools/verify-plugin-store.mjs 已经带该参数，回归不受影响。
     */
    if (!process.argv.includes('--test-hooks')) {
      return { ok: false, error: '该通道仅在自动化测试中可用' }
    }
    if (typeof archivePath !== 'string') return { ok: false, error: '路径不合法' }
    return installFromArchive(archivePath)
  })

  /**
   * 从商店装：先下载到临时文件，校验 sha256（清单里给了就必须对），再安装。
   * 不给 sha256 也允许，但会在返回里标 `verified:false`，界面上提示「未校验来源」。
   */
  ipcMain.handle('plugin:install-url', async (_e, url: unknown, sha256: unknown) => {
    if (typeof url !== 'string' || !/^https:\/\//i.test(url)) {
      return { ok: false, error: '下载地址不合法' }
    }
    /*
     * 下载地址来源（26B1V03）：
     *   插件清单由官方 QX-PluginIndex 仓库维护（每个人都可以提 PR 上架自己的插件），
     *   作者可以把 .qxplugin 放在任何 HTTPS 静态托管上。旧实现只放行 4 个固定域名，
     *   导致社区作者自己域名的安装包全被判「不接受」，商店装不上。
     *   现在的安全线改为：只接受 https + 禁止内网/本机地址 + 必须提供并校验 sha256
     *   （见下方哈希校验），真正决定字节可信度的是清单里的摘要而不是域名。
     */
    const parsedUrl = (() => {
      try {
        return new URL(url)
      } catch {
        return null
      }
    })()
    if (!parsedUrl || parsedUrl.protocol !== 'https:') return { ok: false, error: '下载地址不合法' }
    if (parsedUrl.username || parsedUrl.password) {
      return { ok: false, error: '下载地址不能带用户名或密码' }
    }
    const host = parsedUrl.hostname.toLowerCase()
    const isPrivateHost = (name: string): boolean =>
      name === 'localhost' ||
      name === '0.0.0.0' ||
      name === '[::1]' ||
      name.endsWith('.localhost') ||
      name.endsWith('.local') ||
      /^127\./.test(name) ||
      /^10\./.test(name) ||
      /^192\.168\./.test(name) ||
      /^169\.254\./.test(name) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(name)
    if (isPrivateHost(host)) {
      return { ok: false, error: `不接受来自内网地址 ${host} 的安装包` }
    }
    try {
      /* 下载给 20 秒超时：源站被墙时快速失败，界面不会一直卡在「安装中」 */
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 20000)
      let res: Response
      try {
        res = await net.fetch(url, { signal: controller.signal })
      } finally {
        clearTimeout(timer)
      }
      if (!res.ok) return { ok: false, error: `下载失败：HTTP ${res.status}` }
      /* 重定向复检：初始 URL 合法不代表最终下载源合法（可能是被重定向到内网） */
      const finalRaw = res.url || url
      let finalUrl: URL | null = null
      try {
        finalUrl = new URL(finalRaw)
      } catch {
        finalUrl = null
      }
      if (!finalUrl || finalUrl.protocol !== 'https:' || isPrivateHost(finalUrl.hostname.toLowerCase())) {
        return { ok: false, error: '下载地址重定向到了不合法或内网地址，已拒绝安装' }
      }
      const declared = Number(res.headers.get('content-length') ?? 0) || 0
      if (declared > 32 * 1024 * 1024) {
        return { ok: false, error: '安装包过大（插件上限 32 MB）' }
      }
      const bytes = new Uint8Array(await res.arrayBuffer())
      if (bytes.byteLength > 32 * 1024 * 1024) {
        return { ok: false, error: '安装包过大（插件上限 32 MB）' }
      }
      /*
       * ★ 安全：原来 sha256 是可选的，缺失时只标 verified=false 照常安装。
       *   商店清单托管在 GitHub 用户仓库（raw.githubusercontent.com 的路径由
       *   清单作者控制），缺少校验就等于「谁改得了包谁就能执行代码」。
       *   远程安装一律要求 64 位十六进制 sha256；本地文件安装仍走 install-path。
       */
      const expect = typeof sha256 === 'string' ? sha256.trim().toLowerCase() : ''
      if (!/^[0-9a-f]{64}$/.test(expect)) {
        return { ok: false, error: '缺少或非法的 sha256 校验值，已拒绝从网络安装' }
      }
      const actual = createHash('sha256').update(bytes).digest('hex')
      if (actual !== expect) {
        return { ok: false, error: `校验失败：期望 ${expect.slice(0, 12)}…，实际 ${actual.slice(0, 12)}…` }
      }
      const verified = true
      const tmp = join(app.getPath('temp'), `qxplugin-${Date.now()}.qxplugin`)
      writeFileSync(tmp, bytes)
      const result = installFromArchive(tmp)
      rmSync(tmp, { force: true })
      return { ...result, verified }
    } catch (error) {
      return { ok: false, error: `下载安装失败：${(error as Error).message}` }
    }
  })

  ipcMain.handle('plugin:uninstall', (_e, pluginId: unknown) => {
    if (typeof pluginId !== 'string') return { ok: false, error: 'id 不合法' }
    return uninstall(pluginId)
  })

  ipcMain.handle('plugin:set-enabled', (_e, pluginId: unknown, enabled: unknown) => {
    if (typeof pluginId !== 'string') return { ok: false, error: 'id 不合法' }
    return setEnabled(pluginId, Boolean(enabled))
  })

  ipcMain.handle('plugin:open-folder', () => {
    mkdirSync(pluginsRoot(), { recursive: true })
    void shell.openPath(pluginsRoot())
    return pluginsRoot()
  })

  ipcMain.handle(
    'plugin:set-document',
    (_e, path: unknown, text: unknown, page: unknown, pageCount: unknown) => {
      setCurrentDocument(
        typeof path === 'string' ? path : '',
        typeof text === 'string' ? text : '',
        typeof page === 'number' ? page : 1,
        typeof pageCount === 'number' ? pageCount : 0
      )
      return true
    }
  )

  /* 26B1V03：渲染层首屏挂载时补取当前插件界面（组件/配色），之后靠广播增量刷新 */
  ipcMain.handle('plugin:get-widgets', () => listPluginWidgets())
  ipcMain.handle('plugin:get-styles', () => listPluginStyles())
}
