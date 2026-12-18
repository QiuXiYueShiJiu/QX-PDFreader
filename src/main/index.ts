// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * 主进程入口。
 *
 * 关键设计：**自定义协议 pdf-file:// 读取本地 PDF**。
 *
 * 为什么不用 file:// 直接加载：
 *   pdf.js 在渲染进程里要按 Range 分块读取大文件，file:// 在开启
 *   webSecurity 时不允许 fetch，而关闭 webSecurity 会让整个渲染层失去沙箱。
 *   因此注册一个特权协议，由主进程用 net.fetch 转发（天然支持 Range）。
 *
 * 单实例：文件关联双击时需要把新文件交给已运行实例打开，而不是开新窗口。
 */

import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, net, protocol, screen, shell } from 'electron'
import { copyFileSync, existsSync, mkdirSync, promises as fsPromises, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { basename, dirname, extname, join, normalize, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
/*
 * ★ 审计 P2：原来这里用 pdf-lib，而 pdf-tools / pdf-advanced 用的是 @cantoo/pdf-lib。
 *   两个包各自带一份完整的 PDF 解析器，安装包体积和内存里都多一份。
 *   源码树里 @cantoo/pdf-lib 已经是主力（加密、表单等扩展只有它有），统一到它。
 */
import { PDFDocument, rgb as pdfRgb } from '@cantoo/pdf-lib'
import { isPathInside, isTrustedFrameUrl } from '@shared/path-guard'
import { diagEnabled, diagLine, diagLogPath, diagMarkerPath, initDiagLog } from './diag-log'
import { crashLog, crashLogBytes, crashLogPath, initCrashLog } from './crash-log'
import { cleanOrphanUninstallEntries, listOrphanUninstallEntries } from './orphan-uninstall'
import {
  getSettings,
  patchSettings,
  pushRecent,
  getRecent,
  readLastPosition,
  writeLastPosition,
} from './settings'
import type { Annotation, OpenResult } from '@shared/types'
import { checkForUpdate, currentVersion } from './updater'
import { ASSOC_EXTS, applyAssociations, isAutoStartOn, setAutoStart } from './associations'
import { registerPdfAdvancedIpc } from './pdf-advanced'
import { registerPdfToolsIpc } from './pdf-tools'
import { registerImageToolsIpc } from './image-tools'
import { loadPlugins, registerPluginIpc, setCurrentDocument } from './plugins'
import { installIpcSenderGuard } from './ipc-guard'
import { setPdfOpenHandler } from './plugin-host-io'
import {
  decodeImage,
  getImageMeta,
  imageHash8,
  IMAGE_DIALOG_EXTS,
  IMAGE_OPEN_EXTS,
  rememberImageMeta,
  tempPdfName,
  writeImageMetaSidecar
} from './image-decode'
import { imageFormatOf } from './image-decode'
import type { DecodedImage, ImageOpenMeta } from './image-decode'
import { isThumbFresh, saveThumb, thumbPath } from './thumbs'
import { ensureShellThumb } from './shell-thumb'

/*
 * HTML 安装器 / 卸载器模式（26B1V02）：
 *   同一个可执行文件带 `--installer-mode`（安装包解压到临时目录后启动）或
 *   `--uninstall`（已安装程序带参数启动）时，只跑安装/卸载界面与文件操作，
 *   不初始化阅读器（单实例锁、协议、主窗口、插件、守护进程全都不启动）。
 *   正常启动现在由 entry.ts 直接加载本文件，这里的分支只在有人直接运行
 *   out/main/index.js 时兜底。
 */
const QX_INSTALLER_MODE = process.argv.includes('--installer-mode')
const QX_UNINSTALL_MODE =
  process.argv.includes('--uninstall') || process.argv.includes('--uninstall-elevated')

if (QX_INSTALLER_MODE || QX_UNINSTALL_MODE) {
  const sourceArg = process.argv.find((arg) => arg.startsWith('--source='))
  void import('./installer-mode').then((m) =>
    m.runInstallerMode({
      uninstall: QX_UNINSTALL_MODE,
      uninstallElevated: process.argv.includes('--uninstall-elevated'),
      source: sourceArg ? sourceArg.slice('--source='.length) : ''
    })
  )
} else {

/*
 * 关联的图片格式：打开时先转一页 PDF，之后缩放/批注/OCR 都能用。
 * 列表本身在 src/main/image-decode.ts（与图片工具、文件对话框共用一份）。
 */
const IMAGE_EXTS = IMAGE_OPEN_EXTS

/**
 * ★ 必须在模块加载时立刻声明特权协议，位置不能挪到文件底部。
 *
 * 踩坑记录：把这段写在文件末尾，编译产物里它的执行顺序落在
 * 请求根本不会到达处理器，渲染层拿到 404。
 * `protocol.handle('pdf-file', …)` 在一个**尚未成为特权协议**的 scheme 上注册，
 * 请求根本不会到达处理器，渲染层拿到 404。
 * 表现是 pdf.js 报 `Missing PDF "pdf-file://c/Users/..."`，
 * 而主进程日志里连一行处理器输出都没有。
 *
 * 声明为特权协议后：
 *   · 可以按标准 URL 解析（含盘符冒号）
 *   · 支持 fetch 与流式响应，pdf.js 才能按 Range 分块读取大文件
 */
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'pdf-file',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      bypassCSP: false
    }
  }
])

/** 主窗口 */
let mainWindow: BrowserWindow | null = null

/**
 * ★ userData 目录钉死在改名前的名字上（2026-10-16 v2.0.0.0 改名时加）。
 *
 * ── 为什么必须钉 ─────────────────────────────────────────────
 *   Electron 的 userData = appData + productName，而 productName 刚从
 *   「秋夕月拾旧-PDF阅读器」改成「秋夕-PDF阅读器」。不钉的话
 *   %APPDATA%\秋夕-PDF阅读器 会是一个**空目录**，用户的设置、最近打开
 *   列表、每本书的阅读位置全部「凭空消失」（其实还躺在旧目录里）。
 *
 * ── 为什么放在模块顶层、单实例锁之前 ─────────────────────────
 *   · 必须早于任何 app.getPath('userData') 的使用
 *     （src/main/settings.ts、src/main/diag-log.ts 都依赖它）；
 *   · 单实例锁与缓存目录都按它派生，早点定下来才能保证
 *     新旧版本、两次启动之间锁的是同一个东西。
 *
 * 注意：**不要**用 app.setName() 来达到同样目的 —— setName 必须在任何
 * getPath 之前调用，且不会改变已经解析出来的 userData，
 * 结果只会让「应用名」和「数据目录名」不一致。
 *
 * 风险提示：删掉这段（或把常量改掉）等于让老用户数据找不到，别动。
 */
const LEGACY_USER_DATA_NAME = '秋夕月拾旧-PDF阅读器'
{
  const appData = app.getPath('appData')
  const current = app.getPath('userData')
  if (basename(current) !== LEGACY_USER_DATA_NAME) {
    const pinned = join(appData, LEGACY_USER_DATA_NAME)
    try {
      mkdirSync(pinned, { recursive: true })
      app.setPath('userData', pinned)
      console.log('[pdf] userData 目录已钉定到:', pinned)
    } catch (error) {
      console.error('[pdf] userData 目录钉定失败，继续用默认目录:', error)
    }
  }
}

/*
 * 下面三件事必须在钉定块**之外**执行。
 * 踩坑：它们原本写在 if (basename(current) !== LEGACY) 分支里，
 * 于是「userData 已经是老名字」的机器（也就是所有正常升级过来的机器）
 * 整段跳过 —— 崩溃日志不初始化、孤儿卸载项永远不清。开发机上第一次没暴露，
 * 是因为那次 dev 的 userData 恰好还是新名字。
 */

/*
 * 崩溃日志 / 缓存清理不再在模块顶层无条件执行：
 * 单实例锁失败的第二实例只是为了把文件路径转交给已有实例，几毫秒就退出，
 * 却会在退出前把这几项磁盘扫描做一遍（用户感觉「双击文件后半天没反应」）。
 * 现在挪到拿到锁之后启动时做，重活（清理）延后到首屏起来后再跑。
 */

/**
 * 待打开的**文件队列**。
 *
 * ══════════════════════════════════════════════════════════════
 * 为什么是队列，而不是单个 pendingFile（2026-10-17 修的缺陷）
 * ══════════════════════════════════════════════════════════════
 *   用户报「似乎有概率打不开」。根因就是这里：原来只有一个
 *   `pendingFile` 变量，而 `openFileInWindow` 在窗口/渲染层
 *   还没准备好时会**静默什么都不做**（下面那个 if 不成立）。
 *   于是有两条真实的丢文件路径：
 *
 *     ① 渲染层还没订阅 `pdf:open`：窗口对象已经建好，
 *        但页面的 JS 还在加载/执行。这时 `webContents.send` 发出去的
 *        消息没有任何监听者 —— 事件直接丢掉，界面一片空白。
 *        首屏加载快慢就决定了概率，所以表现为「有时打得开有时打不开」。
 *
 *     ② 窗口还没创建：`app.whenReady` 之后到 createMainWindow 之间，
 *        或者窗口被销毁重建的间隙里，mainWindow 为 null，
 *        文件被直接丢弃。
 *
 *   现在改成：**没准备好就入队**，等渲染层显式回报「我准备好收文件了」
 *   （ipc: 'app:renderer-ready'）再按序冲洗队列。
 *   队列去重（同一路径只留一次），避免文件关联被重复触发时连开多次。
 */
const pendingOpens: string[] = []

/**
 * 渲染层是否已挂上 `pdf:open` 监听。
 *
 * 只有它为 true 时才可以真的 send —— 否则消息发给空气。
 * 由渲染层在挂好监听后通过 `app:renderer-ready` 置位；
 * 页面重载（崩溃恢复 / 手动刷新）时会先复位，避免又走到丢消息那条路。
 */
let rendererReady = false

/** 入队（去重）。已就绪且窗口在，调用方可以直接 flush。 */
function queueOpen(filePath: string): void {
  const abs = resolve(filePath)
  if (pendingOpens.includes(abs)) return
  pendingOpens.push(abs)
}

/**
 * 未保存编辑标记（由渲染层同步过来）。
 *
 * 编辑 PDF（文本框/图片/批注改动）之后，用户点右上角关闭按钮
 * 不能直接退出 —— 主进程据此改成「先问渲染层」。
 */
let hasUnsavedEdits = false

/**
 * 是否已确认关闭。
 *
 * 两个来源都汇到这里：正常关闭（无未保存编辑）、渲染层问完用户后的
 * `win:force-close`。为 true 时 close 处理器直接放行。
 */
let allowClose = false


/**
 * ★ 缩略图模式（`--render-thumb <pdf> [<out.png>]`）。
 *
 * ── 为什么要有它 ──────────────────────────────────────────────
 *   资源管理器要显示 PDF 缩略图，必须有一个注册到 shell 的 COM 提供器
 *   （IThumbnailProvider）。而渲染 PDF 是本程序的事（pdf.js），C# 这侧不重复造轮子：
 *   提供器只做三件事 —— 查缓存、唤起本程序渲染一页、把 PNG 交回 explorer。
 *
 * ── 为什么是「唤起一次进程」而不是常驻服务 ──────────────────────
 *   常驻服务要处理开机自启、崩溃重连、多用户会话、升级替换 —— 成本远高于收益。
 *   缩略图只在用户浏览文件夹时按需请求，而且第一次渲染后就命中缓存，
 *   所以「按需起一个隐藏进程、渲完就退」在实际使用里几乎无感。
 *   提供器侧用全局互斥串行化，避免一屏 30 个 PDF 同时起 30 个 Electron。
 */
const THUMB_FLAG = '--render-thumb'
const thumbArgIndex = process.argv.indexOf(THUMB_FLAG)
const THUMB_MODE = thumbArgIndex > 0
const THUMB_SOURCE = THUMB_MODE ? resolve(process.argv[thumbArgIndex + 1] ?? '') : ''
const THUMB_TARGET = THUMB_MODE
  ? resolve(process.argv[thumbArgIndex + 2] ?? thumbPath(THUMB_SOURCE))
  : ''

/** 缩略图模式下一次渲染的超时（毫秒）：超时就交白卷，让 explorer 落回图标 */
const THUMB_TIMEOUT_MS = 20000

/**
 * 独立新窗口模式（26B1V01）：把标签页拖出标签栏时，会启动一个新的同配置实例，
 * 携带「文件路径 + --detached-window + --page=N」。它跳过单实例锁与守护进程，
 * 渲染层从 URL 查询参数读取待打开文件与页码。
 */
const DETACHED_FLAG = '--detached-window'
const DETACHED_WINDOW = process.argv.includes(DETACHED_FLAG)
const DETACHED_PAGE = (() => {
  const hit = process.argv.find((arg) => arg.startsWith('--page='))
  const n = Number(hit?.slice('--page='.length))
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 1
})()
const DETACHED_FILE = DETACHED_WINDOW
  ? (() => {
      const file = extractFileArg(process.argv)
      return file ? resolve(file) : ''
    })()
  : ''

/** 渲染层把 dataURL 送回来的「等待者」；thumb 模式下只会有一次 */
let thumbResolve: ((dataUrl: string | null) => void) | null = null

/**
 * 单实例锁。
 *
 * 文件关联双击 PDF 时，Windows 会再启动一次本程序并带上文件路径。
 * 若开两个实例，阅读位置与最近列表会互相覆盖，因此第二个实例
 * 直接把文件转交给已有实例处理，然后退出。
 *
 * ★ 缩略图模式例外：它由 shell 缩略图提供器唤起，**不建可见窗口、不碰设置**，
 *   而且经常发生在主窗口开着的时候 —— 一旦走锁，argv 会被转发给已有实例
 *   然后本进程直接退出（缩略图永远渲不出来），所以这里必须跳过锁。
 */
const gotLock = THUMB_MODE || DETACHED_WINDOW ? true : app.requestSingleInstanceLock()

if (!gotLock) {
  app.quit()
} else {
  /* 崩溃日志：此时 userData 已定，路径才对（第二实例不需要初始化） */
  initCrashLog()
  /* GPU / 工具进程退出：闪退里很常见，但默认完全无日志 */
  app.on('child-process-gone', (_e, details) => {
    console.error('[pdf] ★子进程退出：', JSON.stringify(details))
    crashLog('child-process-gone', details)
  })
  app.on('second-instance', (_event, argv) => {
    const file = extractFileArg(argv)
    if (file) void openFileInWindow(file)
    console.log('[pdf] 第二实例请求：', file ?? '(无文件)')

    /*
     * ★ 2026-11-05 用户报的「必须 kill 掉后台进程才能打开界面」。
     *
     *   根因：开机自启跑了一个 --hidden 实例，它握着单实例锁；
     *   用户双击图标只是把请求转给这个隐藏实例，而 revealMainWindow()
     *   在 HIDDEN_MODE 下故意拒绝显示 —— 于是双击毫无反应。
     *
     *   正确语义：**用户主动启动**（这次 argv 里没有 --hidden）就是
     *   要求看到界面，隐藏状态应当被解除，而不是继续装死。
     */
    if (!argv.includes('--hidden') && !argv.includes('--background')) {
      HIDDEN_MODE = false
      startGuardian()
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setSkipTaskbar(false)
        if (!mainWindow.isVisible()) mainWindow.showInactive()
      }
    }
    revealMainWindow()
  })

  // 首次启动：从命令行取文件（文件关联会以参数形式传入）
  /*
   * ★ 自动化测试可以用环境变量代替命令行传文件。
   *
   *   为什么需要这条：`--app-root=<目录>`（见 createMainWindow 的说明）
   *   是给探针实例指定载荷根的，而 **Electron 会把 argv 里第一个非开关
   *   参数当成「应用路径」** —— 于是「--app-root … PDF路径」这个顺序下
   *   PDF 被当成应用去 require，直接抛
   *   `ERR_UNKNOWN_FILE_EXTENSION: Unknown file extension ".pdf"`，
   *   进程活着但页面永远不就绪。把文件路径挪到环境变量里最省事，
   *   也不影响正式启动的「双击 PDF → 命令行带路径」这条链路。
   */
  /*
   * 冷启动带的文件路径直接入队。
   * 不在这里 send —— 此刻窗口通常还没建、渲染层更没就绪，
   * 发了也只会丢掉（这正是以前「有时打不开」的来源之一）。
   */
  const startFile =
    extractFileArg(process.argv) ??
    (process.env['PDF_READER_OPEN_FILE'] ? resolve(process.env['PDF_READER_OPEN_FILE']) : null)
  if (startFile && !DETACHED_WINDOW) queueOpen(startFile)

  void /* ★ 2026-11-09 审计：阅读器不需要任何浏览器权限，全部拒绝 */
app.on('web-contents-created', (_e, contents) => {
  contents.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
})
app.whenReady().then(async () => {
  /*
   * 必须在任何 register*Ipc() 之前安装调用方校验。
   * AST 复核：全部 111 个通道都在 registerIpc/registerIpcRest 内，
   * 二者的调用链在 onReady() 里，因此 whenReady 首句安装即可全覆盖；
   * 同时避免在模块加载期访问尚未就绪的 electron API（实测会报 undefined）。
   */
  installIpcSenderGuard()
  await onReady()
  /*
   * 低优先级维护任务放到窗口起来之后，且全部异步执行：
   *   注册表扫描以前用 execFileSync（同步），会在启动后约 2.5 秒把主进程卡住数秒，
   *   用户看到应用「未响应」（26B1V01 修复）。现在 execFile 异步，不阻塞 UI。
   */
  setTimeout(() => {
    /*
     * 旧工作副本 / 旧安装包的清理同样不占首屏。
     * 20 秒后且全程异步：主进程事件循环不会被目录扫描与 100MB 删除堵住。
     */
    void (async () => {
      await prunePageCopies()
      await pruneUpdatesDir()
      try {
        const removedOrphans = await cleanOrphanUninstallEntries()
        if (removedOrphans.length > 0) {
          crashLog(
            'orphan-uninstall-cleaned',
            removedOrphans.map((e) => (e.displayName || '?') + ' @ ' + e.installLocation).join(' | '),
          )
        }
      } catch (error) {
        crashLog('orphan-uninstall-failed', String(error))
      }
      })()
  }, 20000)
})
}

app.on('window-all-closed', () => {
  // 单窗口阅读器，关窗即退出（macOS 除外）
  if (process.platform !== 'darwin') app.quit()
})


/* ───────────────────────── 后台守护进程 ───────────────────────── */

/**
 * 守护进程状态（独立可执行文件 QiuXiGuard.exe，**不是主程序自己**）。
 *
 * ★ 用户 2026-11-05 明确要求：
 *   ① 保护进程必须是**另一个文件**，不能靠同一个 exe 换个参数冒充；
 *   ② 必须**强制绑定** —— 主程序拿不到它就不该静默裸跑。
 *
 * 行为：
 *   · 主程序启动时把它拉起来（隐藏、无窗口），告诉它自己的 PID 与干净退出标记路径；
 *   · 主程序被强杀 → 标记文件不存在 → 它把主程序重新拉起来（最多 2 次，防止死循环）；
 *   · 主程序正常退出 → 先写标记文件 → 它看到标记就自己退出。
 */
let guardPath = ''
let guardCleanFlag = ''
let guardStarted = false

/** 返回守护进程可执行文件的绝对路径（打包态在 resources/guard，开发态在 build/guard）。 */
function guardExePath(): string {
  if (guardPath) return guardPath
  const dir = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'build')
  guardPath = join(dir, 'guard', 'QiuXiGuard.exe')
  return guardPath
}

/** 启动窗口防丢失守护进程（隐藏/自动化模式下跳过，非 Windows 平台自动降级）。 */
function startGuardian(): void {
  if (guardStarted) return
  if (HIDDEN_MODE) return // 自动化/隐藏实例不挂守护，免得测试时被杀就复活
  /*
   * 保护进程是 Windows 可执行文件（QiuXiGuard.exe）。
   * 在 macOS / Linux 上强行 spawn 只会得到 EACCES，而 spawn 的失败是
   * **异步 error 事件**、不会被下面的 try/catch 捕获 —— 结果是启动即崩。
   * 非 Windows 平台直接跳过：那里本来就没有「任务管理器强杀后复活」的场景。
   */
  if (process.platform !== 'win32') return
  if (process.argv.includes('--no-guard')) return
  const exe = guardExePath()
  guardCleanFlag = join(app.getPath('userData'), 'guard-clean.flag')
  try {
    if (existsSync(guardCleanFlag)) rmSync(guardCleanFlag, { force: true })
  } catch {
    /* 标记清不掉也不影响主流程 */
  }
  if (!existsSync(exe)) {
    console.error('[pdf] 守护进程缺失：', exe)
    dialog.showErrorBox(
      '缺少保护进程',
      '安装包不完整：找不到 QiuXiGuard.exe。\n请重新安装秋夕-PDF阅读器。',
    )
    app.quit()
    return
  }
  try {
    const child = spawn(exe, ['--pid', String(process.pid), '--exe', process.execPath, '--flag', guardCleanFlag], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    })
    /*
     * spawn 失败是**异步** error 事件（EACCES / ENOENT / 被杀软拦截），
     * 外层 try/catch 抓不到，会升级成 uncaughtException 直接把主进程带走。
     * 这里必须显式兜住：拿不到守护进程时给出可读提示并退出，
     * 而不是留一堆没法定位的崩溃堆栈。
     */
    child.on('error', (err) => {
      console.error('[pdf] 守护进程启动失败：', err)
      dialog.showErrorBox('保护进程启动失败', `${String(err)}\n\n请确认安装包完整、且未被安全软件拦截。`)
      app.quit()
    })
    child.unref()
    guardStarted = true
    console.log('[pdf] 守护进程已启动 pid=', child.pid)
  } catch (err) {
    console.error('[pdf] 守护进程启动失败：', err)
    dialog.showErrorBox('保护进程启动失败', String(err))
    app.quit()
  }
}

/** 正常退出前写入「干净退出」标记，避免守护进程误判为崩溃而重新拉起。 */
function markCleanExit(): void {
  if (!guardCleanFlag) return
  try {
    writeFileSync(guardCleanFlag, String(Date.now()), 'utf8')
  } catch {
    /* 写不进去就让它多活一次，无害 */
  }
}
/** Electron app ready 后的初始化：启动守护、注册协议与全部 IPC、创建主窗口并处理待打开文件。 */
async function onReady(): Promise<void> {
  console.log('[pdf] 秋夕-PDF阅读器启动')
  console.log('[pdf] 待打开文件:', pendingOpens.length ? pendingOpens.join(', ') : '(无)')
  /* 缩略图模式只是被资源管理器唤起画一张图，绝不能拉守护进程：
     它渲染完用 app.exit(0) 退出，不会写「干净退出」标记，守护进程会误判崩溃
     并把完整主程序重新拉起来（后台多一个常驻进程 + 突然弹窗）。 */
  /*
   * 守护进程延后 1.2 秒启动：刚安装完首次启动时，安全软件正在扫描新 exe，
   * 立刻再拉起一个子进程会明显拖慢首屏（用户反馈点完成后应用迟迟不出画面）。
   */
  if (!THUMB_MODE && !DETACHED_WINDOW) {
    setTimeout(() => {
      if (!guardStarted) startGuardian()
    }, 1200)
  }

  /* 渲染诊断（默认关闭，见 diag-log.ts 的说明） */
  if (initDiagLog()) {
    console.log('[pdf] ★ 渲染诊断已开启，日志：', diagLogPath())
    const displays = screen.getAllDisplays().map((d) => ({
      尺寸: `${d.size.width}x${d.size.height}`,
      缩放: d.scaleFactor,
      工作区: `${d.workAreaSize.width}x${d.workAreaSize.height}`
    }))
    diagLine(`[main] 屏幕 ${JSON.stringify(displays)}`)
    diagLine(`[main] 主屏缩放 ${screen.getPrimaryDisplay().scaleFactor}`)
  }

  registerPdfProtocol()
  registerIpc()

  /*
   * 资源管理器缩略图注册：幂等、免管理员、失败不影响启动；缩略图模式本身不需要重复写注册表。
   * 延后到首屏之后再检查/写入，避免启动时连续拉起多个 reg.exe 拖慢打开。
   */
  if (!THUMB_MODE && !DETACHED_WINDOW) {
    setTimeout(() => {
      void ensureShellThumb()
    }, 2500)
  }
  /* 独立窗口通过 URL 查询参数自己打开文件，这里只需把该文件加入 pdf-file 协议白名单 */
  if (DETACHED_WINDOW && DETACHED_FILE) allowDocPath(DETACHED_FILE)

  /* 缩略图模式不建主窗口：只需要一个隐藏的离屏窗口渲一页就退出 */
  if (THUMB_MODE) {
    await runThumbMode()
    return
  }

  /*
   * 首次启动（全新安装，或从 2.0.x 第一次升到 2.1）：先开设置窗口。
   * 主窗口要等向导结束才创建 —— 这样不存在「设置页闪一下」的时间窗。
   */
  if (!getSettings().onboarded && !DETACHED_WINDOW) {
    console.log('[pdf] 首次启动：先开设置窗口')
    createOnboardingWindow()
    return
  }

  createMainWindow()
}

/**
 * `--render-thumb` 的完整流程：建隐藏窗口 → 等渲染层要任务 → 拿到 dataURL → 写 PNG → 退出。
 *
 * 退出码约定（供 C# 提供器判断）：
 *   0 = 已写出缩略图
 *   1 = 渲染失败/超时（提供器落回图标，不重试爆炸）
 *   2 = 源文件不存在
 */
async function runThumbMode(): Promise<void> {
  if (!existsSync(THUMB_SOURCE)) {
    console.warn('[thumb] 源文件不存在：', THUMB_SOURCE)
    app.exit(2)
    return
  }

  console.log('[thumb] 渲染缩略图：', THUMB_SOURCE, '→', THUMB_TARGET)
  /* 渲染层用 pdf-file:// 协议读源文件，缩略图进程也必须先把它加入允许集 */
  allowDocPath(THUMB_SOURCE)

  const win = new BrowserWindow({
    show: false,
    width: 960,
    height: 1200,
    webPreferences: {
      preload: join(__dirname, '../preload/index.cjs'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
      // 隐藏窗口会被 Chromium 降频，关掉才能保证 rAF/定时器正常跑完一帧
      backgroundThrottling: false
    }
  })
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

  const done = new Promise<string | null>((resolveDone) => {
    thumbResolve = resolveDone
    const timer = setTimeout(() => {
      console.warn('[thumb] 超时未拿到缩略图')
      resolveDone(null)
    }, THUMB_TIMEOUT_MS)
    timer.unref?.()
  })

  const query = 'thumb=1'
  const appRoot = readAppRootArg(process.argv)
  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (devUrl) {
    await win.loadURL(`${devUrl}?${query}`)
  } else if (appRoot) {
    await win.loadFile(join(appRoot, 'out', 'renderer', 'index.html'), { search: query })
  } else {
    await win.loadFile(join(__dirname, '../renderer/index.html'), { search: query })
  }

  const dataUrl = await done
  if (!dataUrl) {
    app.exit(1)
    return
  }
  const out = saveThumb(THUMB_SOURCE, dataUrl)
  if (!out) {
    console.warn('[thumb] 写缓存失败')
    app.exit(1)
    return
  }
  /* 允许命令行显式指定输出位置（测试/调试用）：额外再写一份 */
  if (THUMB_TARGET && resolve(THUMB_TARGET) !== resolve(out)) {
    try {
      const match = /^data:image\/png;base64,(.+)$/.exec(dataUrl)
      if (match) {
        mkdirSync(dirname(THUMB_TARGET), { recursive: true })
        writeFileSync(THUMB_TARGET, Buffer.from(match[1], 'base64'))
        console.log('[thumb] 另存：', THUMB_TARGET)
      }
    } catch (err) {
      console.warn('[thumb] 另存失败：', err)
    }
  }
  console.log('[thumb] 完成：', out, statSync(out).size, 'B')
  app.exit(0)
}

/*
 * 生命周期日志。
 *
 * 之前遇到「应用启动后几秒内静默退出」，而窗口创建日志正常、没有任何错误，
 * 完全看不出退在哪一步。加上这些钩子后能直接定位是窗口被关、还是 process 退出。
 * 这类问题在打包环境里尤其难查，因此长期保留。
 */
/* 真·静默更新：包下好了记在这儿，退出时用 /S 装掉，用户全程不点按钮 */
/**
 * 清掉用完的插页工作副本。
 *
 * ★ 审计 P1：插页/删页会把整份 PDF 复制到 userData/pages/<sha1>.pdf，
 *   改完从不删 —— 用一学期能攒出几十 GB；而且最近文件列表里会混进
 *   这些 pages 下的副本，点开是一份没有名字的文档。
 *
 * 策略：保留最近 12 个（够 undo / 回滚用），其余按修改时间删掉，
 * 连带删掉同名的 .name 旁注文件。启动时跑一次，不占运行时开销。
 */
/**
 * 安装包缓存只留最新一个。
 * 2.2 起删掉了「回滚到旧版本」，userData/updates 里的旧安装包再没人引用，
 * 每份约 100MB，留着就是白占盘。
 */
/**
 * 清理旧更新包 / 工作副本。
 *
 * ★ 改为异步：之前用 readdirSync/statSync/rmSync，在启动后 3 秒集中跑，
 * 删一份 100MB 安装包或几十份工作副本时会堵住主进程事件循环，
 * 用户看到的就是「刚开起来短暂无响应」。现在全部走 fs.promises，
 * 并延后到 20 秒的空闲窗口，首屏和前几次翻页都不与它抢 CPU/IO。
 */
async function pruneUpdatesDir(keep = 1): Promise<void> {
  try {
    const dir = join(app.getPath('userData'), 'updates')
    if (!existsSync(dir)) return
    const files = (await fsPromises.readdir(dir))
      .map((name) => {
        const full = join(dir, name)
        return fsPromises
          .stat(full)
          .then((st) => (st.isFile() ? { full, at: st.mtimeMs } : null))
          .catch(() => null)
      })
    const settled = await Promise.all(files)
    const sorted = settled
      .filter((item): item is { full: string; at: number } => item !== null)
      .sort((a, b) => b.at - a.at)
    for (const file of sorted.slice(keep)) {
      await fsPromises.rm(file.full, { force: true })
      crashLog('updates-pruned', basename(file.full))
    }
  } catch (error) {
    crashLog('updates-prune-failed', String(error))
  }
}

/** 异步清理工作副本目录（userData/pages），只保留最近 keep 份。 */
async function prunePageCopies(keep = 12): Promise<void> {
  try {
    const dir = join(app.getPath('userData'), 'pages')
    if (!existsSync(dir)) return
    const names = (await fsPromises.readdir(dir)).filter((n) => n.endsWith('.pdf'))
    const items = await Promise.all(
      names.map(async (n) => {
        const full = join(dir, n)
        try {
          const st = await fsPromises.stat(full)
          return { full, at: st.mtimeMs }
        } catch {
          return null
        }
      })
    )
    const sorted = items
      .filter((item): item is { full: string; at: number } => item !== null)
      .sort((x, y) => y.at - x.at)
    for (const item of sorted.slice(keep)) {
      try {
        await fsPromises.rm(item.full, { force: true })
        await fsPromises.rm(item.full + '.name', { force: true })
      } catch {
        /* 删不掉就算了，下次启动再试 */
      }
    }
  } catch {
    /* 清理失败不影响启动 */
  }
}


/**
 * 主进程兜底：未捕获异常与未处理的 Promise 拒绝。
 *
 * ★ 2026-11-09 用户报「容易闪退」。线上包没有控制台，原来的 console.error
 *   等于把线索丢掉了 —— 现在统一写进 %APPDATA%\秋夕月拾旧-PDF阅读器\crash.log，
 *   用户下次再遇到，把那个文件发来就能定位。
 *
 *   处理策略（2026-11-09 审计 P0-9 修订）：
 *   未捕获异常意味着「主进程状态可能已经损坏」，继续跑会写坏 settings、
 *   让窗口/文件句柄错乱。所以记完日志就退出（exit 1），由守护进程决定是否重启；
 *   未处理的 Promise 拒绝不致命，只记日志。
 */
process.on('uncaughtException', (error) => {
  console.error('[pdf] 未捕获异常：', error)
  crashLog('uncaughtException', error)
  try {
    app.exit(1)
  } catch {
    process.exit(1)
  }
})
process.on('unhandledRejection', (reason) => {
  console.error('[pdf] 未处理的 Promise 拒绝：', reason)
  crashLog('unhandledRejection', reason instanceof Error ? reason : String(reason))
})

let stagedInstaller = ''

/*
 * 静默安装的三个安全阀：
 *   ① 有未导出的批注就不装（dirty 由渲染层通过 app:update-dirty 同步过来），
 *      否则用户写到一半的东西会跟着进程一起没。
 *   ② 装之前先把 stagedInstaller 清空，避免同一次退出里重复 spawn。
 *   ③ 上次装失败就留个标记，下次不再自动装，改成在更新提示里让用户手动点。
 */
let hasUnsavedWork = false

app.on('before-quit', () => {
  enteringQuit = true
  crashLog('before-quit', '用户或更新流程发起退出')
  console.log('[pdf] 生命周期：before-quit')
  /* 26B1V01 起程序不再拉取/安装更新包，退出时不做任何静默安装 */
  stagedInstaller = ''
  return
  if (hasUnsavedWork) {
    console.log('[update] 有未保存的批注，本次跳过静默安装：', stagedInstaller)
    return
  }
  const failureMark = join(app.getPath('userData'), 'update-install-failed.json')
  if (existsSync(failureMark)) {
    console.log('[update] 上次静默安装失败过，改成手动：', stagedInstaller)
    return
  }
  const target = stagedInstaller
  stagedInstaller = ''
  try {
    const { spawn } = require('node:child_process') as typeof import('node:child_process')
    const child = spawn(target, ['/S'], { detached: true, stdio: 'ignore', windowsHide: true })
    child.on('error', (error: unknown) => {
      console.log('[update] 静默安装启动失败：', String(error))
      try {
        writeFileSync(failureMark, JSON.stringify({ target, at: Date.now(), error: String(error) }))
      } catch {
        /* 写不进标记也不影响主流程 */
      }
    })
    child.unref()
    console.log('[update] 退出时静默安装：', target)
  } catch (error) {
    console.log('[update] 静默安装启动失败：', String(error))
  }
})
/*
 * 去掉 Electron 默认菜单。
 *
 * ★ 审计 P0-9：默认菜单带 Reload(Ctrl+R)、Toggle DevTools(F12)、Zoom，
 *   正式包里教师误按 Ctrl+R 会整页重载 —— 未导出的批注在内存里，直接没了。
 */
try {
  Menu.setApplicationMenu(null)
} catch {
  /* 菜单模块异常不该拦住启动 */
}

app.on('will-quit', () => {
  markCleanExit()
  console.log('[pdf] 生命周期：will-quit')
})
app.on('quit', (_e, code) => console.log('[pdf] 生命周期：quit，exitCode =', code))
process.on('exit', (code) => console.log('[pdf] 生命周期：process exit，code =', code))

/* ============================================================
 * 自定义协议：pdf-file://
 * ============================================================ */

/**
 * 注册特权协议。
 *
 * 必须在 app ready 之前调用 registerSchemesAsPrivileged（见文件顶部的声明），
 * 否则 fetch 会受 CORS 限制、且不能使用流式响应。
 */
/*
 * 协议允许集。
 *
 * ★ 2026-11-09 审计 P0-2：协议原先对任意路径 existsSync 后直接 net.fetch，
 *   而 CSP 里允许了 `connect-src pdf-file:`，于是渲染层一行
 *   `fetch('pdf-file:///C:/Users/x/AppData/Roaming/.../settings.json')`
 *   就能把本机任意文件读成 ArrayBuffer 再外发。
 *   现在只放行「本次进程打开过的文档」与 userData 下的 pages / image-cache。
 */
const allowedDocPaths = new Set<string>()

/** 把某个文档路径（及其工作副本）加入 pdf-file 协议的允许访问集合。 */
function allowDocPath(p: string): void {
  if (!p) return
  allowedDocPaths.add(normalize(resolve(p)).toLowerCase())
}

/** 判断路径是否可被 pdf-file:// 协议读取：已打开的文档、工作副本、缩略图/图片缓存、插件数据等。 */
function isPathAllowed(p: string): boolean {
  const full = normalize(resolve(p)).toLowerCase()
  if (allowedDocPaths.has(full)) return true
  const ud = app.getPath('userData')
  /*
   * 工作副本（pages/）与图片缓存（image-cache/）在 userData 之下，
   * 判定交给 isPathInside —— 分隔符与「前缀≠包含」两个坑都由它统一处理。
   */
  for (const sub of ['pages', 'image-cache']) {
    if (isPathInside(join(ud, sub), p)) return true
  }
  return false
}

/** 注册流式读取本地 PDF 的自定义协议 pdf-file://（带路径白名单校验与 Range/HEAD 支持）。 */
function registerPdfProtocol(): void {
  protocol.handle('pdf-file', async (request) => {
    const filePath = decodePathFromUrl(request.url)
    if (!filePath) {
      console.warn('[pdf] 协议：无法从 URL 解析路径 →', request.url)
      return new Response('bad request', { status: 400 })
    }
    if (!isPathAllowed(filePath)) {
      console.warn('[pdf] 协议：路径不在允许集内，已拒绝')
      crashLog('protocol-path-blocked', filePath)
      return new Response('forbidden', { status: 403 })
    }

    const exists = existsSync(filePath)
    // 协议层出问题时最难定位，因此把「收到的 URL」与「解析出的路径」都打出来
    console.log(`[pdf] 协议请求: ${decodeURIComponent(request.url)}`)
    console.log(`[pdf]   解析路径: ${filePath}  存在=${exists}`)

    if (!exists) return new Response('not found', { status: 404 })

    // net.fetch 支持 file:// 且会正确处理 Range 请求头，
    // 大文件按需分块读取，pdf.js 才能边下边渲染。
    return net.fetch(pathToFileURL(filePath).toString(), {
      headers: request.headers,
      method: request.method
    })
  })
}

/**
 * 从协议 URL 还原磁盘路径。
 *
 * ★ 必须处理 Chromium 的 URL 规范化（这是最隐蔽的一个坑）。
 *
 *   我们发出的是 `pdf-file:///C:/Users/a.pdf`（三段斜杠，盘符在路径里），
 *   但 Chromium 解析特权协议时会把它规范化为
 *       `pdf-file://c/Users/a.pdf`
 *   —— 盘符被降为小写并变成了 **host**，路径里不再有冒号。
 *   直接用 `url.slice('pdf-file://'.length)` 会得到 `c/Users/a.pdf`，
 *   既丢了盘符冒号又不是有效路径，于是永远 404。
 *
 *   正确做法：用 URL 解析，把 host（单字母盘符）与 pathname 拼回去。
 */
function decodePathFromUrl(rawUrl: string): string | null {
  if (!rawUrl.startsWith('pdf-file:')) return null

  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return null
  }

  // host 是盘符（规范化后的小写单字母），也可能是空（标准三段斜杠形式）
  const host = parsed.hostname
  const pathname = decodeURIComponent(parsed.pathname)

  if (!pathname) return null

  // 情况一：盘符落在 host 上 —— pdf-file://c/Users/a.pdf
  if (/^[a-zA-Z]$/.test(host)) {
    return normalize(`${host.toUpperCase()}:${pathname}`)
  }

  // 情况二：盘符在路径里 —— pdf-file:///C:/Users/a.pdf
  if (/^\/[a-zA-Z]:[\\/]/.test(pathname)) {
    return normalize(pathname.slice(1))
  }

  /*
   * 情况三：POSIX 绝对路径被 URL 规范化成了 host。
   *
   *   渲染层拼的是 `pdf-file:///` + encodeURIComponent(路径)，对
   *   `/home/u/a.pdf` 会得到 `pdf-file:///%2Fhome%2Fu%2Fa.pdf`；
   *   Chromium 把开头的 %2F 还原成 authority 分隔符，于是解析结果是
   *   host=`home`、pathname=`/u/a.pdf`，第一段路径被当成主机名吞掉，
   *   归一化后变成 `/u/a.pdf` —— 必然 403。
   *
   *   Windows 上因为路径带盘符走的是情况一/二，掩盖了这个缺陷；
   *   在 POSIX 上表现为「任何 PDF 都打不开」。
   */
  const isDrive = /^[a-zA-Z]$/.test(host)
  if (!isDrive && host) return normalize(`/${host}${pathname}`)

  // 情况四：普通绝对路径（非 Windows 盘符场景）
  return normalize(pathname)
}

/* ============================================================
 * 主窗口
 * ============================================================ */

/**
 * 是否以「隐藏窗口」模式运行。
 *
 * 用途：自动化测试。测试窗口若出现在用户桌面上会不断干扰（挡视野、抢焦点），
 *   而 Chrome DevTools Protocol 对隐藏窗口完全有效 ——
 *   渲染、脚本执行、截图都不受影响。
 *
 * 因此提供一个显式开关，让窗口从创建到销毁都保持隐藏，
 * 不依赖外部的 -WindowStyle Hidden 之类的技巧（实测不可靠且难以排查）。
 */
/*
 * 开机自启（后台常驻）用 --background：同样不显示窗口，但保留 Chromium 的
 * 后台节流 —— 之前自启直接复用 --hidden，而后台节流原本只为自动化测试关掉，
 * 结果用户不开应用时后台进程也全速跑定时器/渲染，白占 CPU 与电量。
 */
const BACKGROUND_START = process.argv.includes('--background')
let HIDDEN_MODE = process.argv.includes('--hidden') || BACKGROUND_START

/*
 * ★ 录屏模式（QX_CAPTURE=1）：窗口不显示在屏幕上，但保持「可见」状态并关掉节流，
 *   这样 Page.startScreencast 才能持续出帧（隐藏窗口没有合成帧，screencast 只会零星来几张）。
 *   窗口被挪到屏幕外 + 不进任务栏，用户看不到任何东西。
 */
const CAPTURE_MODE = process.env.QX_CAPTURE === '1'


/** 插件市场清单的内存缓存（10 分钟内复用） */
/**
 * 市场源可被测试替换（**仅 --test-hooks 下生效**）。
 *
 * 为什么需要：清单的校验与「两源回落」是纯逻辑，但它读的是写死的两个公网 URL，
 * 离线测试既不能依赖公网、也不能往真服务器塞坏包。测试期用本地 http 服务器喂
 * 正常包 / 坏包 / 404 / 连不上四种情况，覆盖回落与丢弃逻辑。
 */
let MARKET_SOURCES: { name: string; url: string }[] | null = null

let MARKET_CACHE: { at: number; sourceKey: string; value: { ok: boolean; items: unknown[]; at: number; source?: string } } | null = null

/**
 * 插件市场的两个清单来源（同一份 schema）。
 *
 * 顺序由渲染层传入的偏好决定（用户 2026-10-27 要求：默认 GitHub 源，可选镜像源）：
 *   · github —— 仓库里的 `plugins/index.json`，是别人提 PR 加主题包的原始入口；
 *   · mirror —— 中转站的 `plugins.php`，国内更快，含还没同步到 GitHub 的包。
 * 偏好只决定「先问谁」：先失败的那个会被跳过，另一个仍然兜底。
 */
const MARKET_SOURCE_LIST = [
  {
    name: 'github',
    url: 'https://raw.githubusercontent.com/QiuXiYueShiJiu/QX-PDFreader/main/plugins/index.json'
  },
  { name: 'mirror', url: 'https://xn--6rso4u4lc86ad09c.top/contact/plugins.php' }
] as const

/**
 * 原生对话框探针（**只在自动化测试里打开**）。
 *
 * ── 为什么需要它 ─────────────────────────────────────────────
 *   `--hidden` 下 `app:quit` 会跳过原生确认框直接退出，这是为了让自动化
 *   不弹窗、不抢前台。代价是：**「原生框到底弹不弹得出来」这条路从来没被
 *   验证过** —— 而 2026-10-16 用户报的「退出窗口不能正常弹出」正是这条路
 *   上的缺陷（原因见 scripts/inject-dpi-manifest.mjs：注入清单里的
 *   `<dpiAwareness>` 会让所有原生框把进程打崩）。
 *
 *   所以给一个显式开关：带上 `--allow-native-dialogs` 时，隐藏实例**照常
 *   调用原生框**，验证脚本就能：
 *     ① 观察原生框窗口真的出现（#32770，标题「退出应用」）；
 *     ② 用 PostMessage(WM_CLOSE) 把它关掉（不动前台）；
 *     ③ 断言进程没有崩、也没有自己退出。
 *
 *   开关名刻意写得刺眼：普通启动、正式交付的 exe 都不会带它，
 *   因此线上行为与以前完全一致。
 *
 * ── 为什么还要一个**运行期**开关（踩过的连锁假红）────────────────
 *   最初只认启动参数，套件启动时就带上。结果：
 *     · verify-quit-dialog 期望「点退出 → 应用真的退出」，
 *       带上探针后却变成「弹框并阻塞」，判据全红；
 *     · 更要命的是**弹出来的模态框没人关**，主进程被卡住，
 *       后面每一支用例都开始 CDP 超时 —— 一次泄漏引发六支假红。
 *   现在默认关闭；需要验框的用例在渲染层显式打开、用完显式关闭
 *   （preload 的 `pdfApp.diag.setDialogProbe`）。
 *   启动参数仍然有效，用于「整支进程都要验框」的场景。
 */
let DIALOG_PROBE = process.argv.includes('--allow-native-dialogs')

/**
 * 主窗口是否已经完成首次绘制（ready-to-show 之后）。
 *
 * ★ 为什么需要这个标志（2026-10-15 用户报的缺陷，别再删掉）：
 *   用户原话：「现在前台有一个空白无标题栏窗口弹出」。
 *   本窗口是 frame:false 的自绘标题栏窗口，所以**没画过内容时它就是
 *   一个空白、没有标题栏的矩形** —— 与用户描述的形状完全一致。
 *   而 second-instance 分支原先直接 `mainWindow.show()`：
 *   冷启动竞态下（双击 PDF 时上一个实例还在启动）窗口刚 new 出来、
 *   渲染层还没画过，被 show() 出来就是那个空白窗口。
 *   因此任何 show() 都必须等到 ready-to-show 之后。
 */
let contentReady = false

/**
 * 首启向导窗口（2.1 起）。
 *
 * 为什么必须是独立窗口，而不是主窗口里盖一层遮罩：
 *   主窗口一创建就挂整套 App，设置还没读出来时 onboarded 先是默认 false，
 *   遮罩会先画出来再消失 —— 用户看到的就是「每次启动都闪一下设置页」。
 *   独立窗口从根上避免：向导没走完之前，主窗口根本不创建。
 */
let onboardingWindow: BrowserWindow | null = null
/** 向导是否已经收尾（走完或关闭），防止 closed 事件重复拉起主窗口 */
let onboardingSettled = false

/** 是否已进入退出流程（用来判断窗口 close 是正常退出还是异常） */
let enteringQuit = false

/** 上一次因渲染进程崩溃而重载的时间（防止崩溃循环） */
let lastRendererReloadAt = 0

/**
 * 把主窗口带到前台。
 *
 * 两条硬规则（对应上面两个缺陷）：
 *   ① 隐藏模式（自动化测试）下**绝不允许**显示或抢焦点 ——
 *      用户的硬约束是「全程不能更改前台」，测试实例也不许冒头；
 *   ② 内容没准备好（!contentReady）就什么都不做，交给 ready-to-show
 *      再显示，保证用户看到的窗口一定有内容。
 */
function revealMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return

  if (HIDDEN_MODE) {
    console.log('[pdf] 隐藏模式：忽略前台请求（窗口保持隐藏）')
    return
  }

  if (!contentReady) {
    console.log('[pdf] 窗口尚未完成首次绘制：推迟到 ready-to-show 再显示')
    return
  }

  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

/** 每个有批注的页面一张透明 PNG（尺寸 = 未旋转的页面框，单位 pt） */
interface ExportPageImage {
  /** 页码，1 起 */
  page: number
  /** PNG 字节。渲染层用 canvas.toBlob → arrayBuffer 传过来 */
  data: Uint8Array | ArrayBuffer
}

interface ExportPayload {
  sourcePath: string
  /** 目标路径；不给就弹系统「另存为」（自动化测试给固定路径，免得弹框卡住） */
  targetPath?: string
  defaultName?: string
  pages: ExportPageImage[]
}

/**
 * 「关于」面板要的版本信息。
 *
 * 打包后 app.getAppPath() 指向 resources/app.asar，readFileSync 能直接读到
 * 里面那份被 electron-builder 覆盖过的 package.json（含 productName 与
 * buildVersion）；开发时指向项目根，读到的是源文件。两条路都成立，
 * 所以不需要额外注入构建常量。
 *
 * 显示四段式 buildVersion（2.0.0.0）而不是三段式 version（2.0.0）：
 * 用户认的是「v2.0.0.0」和安装包名。
 */
/**
 * 「关于」面板要的**版本 + 品牌 + 法律声明**。
 *
 * ── 版本号从哪来 ─────────────────────────────────────────────
 *   打包后 app.getAppPath() 指向 resources/app.asar，readFileSync 能直接读到
 *   里面那份被 electron-builder 覆盖过的 package.json（含 productName 与
 *   buildVersion）；开发时指向项目根，读到的是源文件。两条路都成立。
 *
 *   显示四段式 buildVersion（2.1.0.0）而不是三段式 version（2.1.0）：
 *   用户认的是「v2.1.0.0」和安装包名。
 *
 * ── 品牌与声明从哪来（2026-10-17 新增）────────────────────────
 *   著作权 / 官方网站 / 授权协议 / 适用范围 / 技术支持**不能写在源码里**：
 *   用户要求「公开版安装包不得出现任何单位信息」，而专供版必须带
 *   适用范围声明与技术支持。所以由 scripts/build-setup.mjs 在打包前生成
 *   build/build-info.json，经 extraResources 装到 resources/build-info.json
 *   （开发时读工程根的 build/）。这里按「打包内 → 工程内 → 内置默认值」
 *   顺序取，任何一步缺失都不会让面板显示空白。
 */
interface BuildBranding {
  product?: string
  version?: string
  buildVersion?: string
  publisher?: string
  site?: string
  notice?: string
  variant?: 'standard' | 'quick'
  org?: string
  usageScope?: string
  support?: string
}

/** 读取构建期注入的品牌/版本信息（resources 或工程 build 目录），缺失时返回空对象。 */
function readBuildInfo(): BuildBranding {
  const candidates = [
    /* 打包后：resources/build-info.json（extraResources 的落点） */
    process.resourcesPath ? join(process.resourcesPath, 'build-info.json') : '',
    /* 开发 / --app-root 模式：工程根的 build/build-info.json */
    join(app.getAppPath(), 'build', 'build-info.json'),
    join(app.getAppPath(), '..', 'build', 'build-info.json'),
    join(app.getAppPath(), '..', '..', 'build', 'build-info.json')
  ]
  for (const p of candidates) {
    if (!p) continue
    try {
      if (!existsSync(p)) continue
      return JSON.parse(readFileSync(p, 'utf8')) as BuildBranding
    } catch {
      /* 试下一个候选 */
    }
  }
  return {}
}

/** 汇总应用版本、构建号、版权与公开网址等「关于」信息（供设置面板展示）。 */
function appVersionInfo(): {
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
} {
  const brand = readBuildInfo()
  let pkg: { productName?: string; version?: string; buildVersion?: string } = {}
  try {
    pkg = JSON.parse(readFileSync(join(app.getAppPath(), 'package.json'), 'utf8'))
  } catch {
    /* 读不到就用下面的默认值 */
  }
  return {
    product: pkg.productName ?? brand.product ?? '秋夕-PDF阅读器',
    version: pkg.version ?? brand.version ?? app.getVersion(),
    build: pkg.buildVersion ?? brand.buildVersion ?? '',
    publisher: brand.publisher ?? '秋夕月拾旧',
    site: brand.site ?? '',
    notice: brand.notice ?? '',
    variant: brand.variant ?? 'standard',
    /* ★ 公开版这三个字段必须是空的：专供版才由 packaging.json 注入 */
    org: brand.org ?? '',
    usageScope: brand.usageScope ?? '',
    support: brand.support ?? ''
  }
}

/**
 * 窗口底色（跟随主题）。
 *
 * 加载瞬间、窗口缩放露出的底色要和界面一致，否则会闪白/闪黑。
 * sepia 取 base.css 里 `--reader-bg: 226 216 196` 的 #e2d8c4。
 */function themeWindowBackground(theme: string): string {
  if (theme === 'dark') return '#1a1d24'
  if (theme === 'sepia') return '#e2d8c4'
  return '#f3f4f7'
}

/**
 * 首启设置窗口。
 *
 * 用带边框的普通窗口（frame: true）：用户中途想关掉要有个关闭按钮，
 * 关掉按「跳过」处理（写 onboarded，下次不再弹），否则会变成关不掉的坑。
 */
function createOnboardingWindow(): void {
  const settings = getSettings()

  onboardingWindow = new BrowserWindow({
    width: 920,
    height: 660,
    useContentSize: true,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    show: false,
    frame: true,
    autoHideMenuBar: true,
    backgroundColor: themeWindowBackground(settings.theme),
    title: '秋夕-PDF阅读器 · 初次设置',
    webPreferences: {
      preload: join(__dirname, '../preload/index.cjs'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      webSecurity: true,
      backgroundThrottling: !(HIDDEN_MODE && !BACKGROUND_START && !CAPTURE_MODE)
    }
  })

  onboardingWindow.once('ready-to-show', () => {
    if (HIDDEN_MODE) {
      console.log('[pdf] 隐藏模式：设置窗口不显示（供自动化测试使用）')
      return
    }
    onboardingWindow?.show()
  })

  /* 用户直接关窗口 = 跳过：把 onboarded 写掉，避免每次启动都被拦一道 */
  onboardingWindow.on('closed', () => {
    onboardingWindow = null
    if (onboardingSettled) return
    onboardingSettled = true
    patchSettings({ onboarded: true })
    createMainWindow()
  })

  const devUrl = process.env['ELECTRON_RENDERER_URL']
  const params = new URLSearchParams({ page: 'onboarding' })
  if (process.argv.includes('--test-hooks')) params.set('test-hooks', '1')
  const search = params.toString()

  if (devUrl) {
    void onboardingWindow.loadURL(`${devUrl}?${search}`)
  } else {
    void onboardingWindow.loadFile(join(__dirname, '../renderer/index.html'), { search })
  }
}

/** 向导完成：关窗 → 建主窗口（只做一次） */
function finishOnboarding(): void {
  if (onboardingSettled) return
  onboardingSettled = true
  const win = onboardingWindow
  onboardingWindow = null
  if (win && !win.isDestroyed()) win.close()
  createMainWindow()
}

/** 创建主窗口：无边框/预加载脚本/窗口状态恢复，并挂载加载失败处理与关闭拦截。 */
function createMainWindow(): void {
  const settings = getSettings()

  mainWindow = new BrowserWindow({
    width: 1440,
    height: 940,
    minWidth: 900,
    minHeight: 600,
    // 隐藏模式下全程不显示窗口
    show: false,
    backgroundColor: themeWindowBackground(settings.theme),
    title: '秋夕-PDF阅读器',
    // 无边框 + 自绘标题栏，便于在一体机上做更大的点击区域
    frame: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.cjs'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      // pdf.js 需要读取本地文件，但必须走自定义协议而不是关闭安全策略
      webSecurity: true,
      /*
       * ★ 隐藏实例（--hidden，自动化测试用）必须关掉后台节流。
       *
       *   窗口从「显示过」再被藏回去之后，Chromium 会把它当成后台页面：
       *   定时器降频到 1s 级、渲染帧停发（页面进入 hidden 生命周期）。
       *   后果是回归用例整片假红：
       *     · 工具条靠 ResizeObserver 自适应 → 拿不到帧就永远不重算；
       *     · 合成触摸事件的时序被拖到秒级 → 双击/捏合判定失真；
       *     · 一次内容编辑冒烟从 10s 变成 229s。
       *   真机用户看不见窗口时省电是好事，只有隐藏实例需要「照常跑」。
       */
      backgroundThrottling: !(HIDDEN_MODE && !BACKGROUND_START && !CAPTURE_MODE)
    }
  })

  mainWindow.once('ready-to-show', () => {
    // 首次绘制完成：此后才允许任何 show()（见 revealMainWindow 的说明）
    contentReady = true

    /* 诊断：记录窗口几何与最大化状态 —— 用户窗口宽度变化的来源可能就在这里 */
    if (diagLogPath() && mainWindow) {
      const b = mainWindow.getBounds()
      diagLine(
        `[main] ready-to-show 窗口 ${b.width}x${b.height}@${b.x},${b.y} 最大化=${mainWindow.isMaximized()} 隐藏模式=${HIDDEN_MODE}`
      )
    }

    // 隐藏模式下不调用 show()，窗口始终不出现在屏幕上
    if (CAPTURE_MODE && mainWindow) {
      // 录屏：挪到屏幕外再 showInactive，既不抢焦点也不出现在用户眼前
      mainWindow.setSkipTaskbar(true)
      mainWindow.setPosition(-4000, -3000)
      mainWindow.showInactive()
      console.log('[pdf] 录屏模式：窗口置于屏幕外，仅用于抓帧')
    } else if (!HIDDEN_MODE) {
      mainWindow?.show()
    } else {
      console.log('[pdf] 隐藏模式：窗口不显示（供自动化测试使用）')
    }

    // 窗口就绪后再送待打开文件，避免渲染层还没挂载就发消息丢失
    /*
     * 这里不再直接送文件。
     * 窗口「画出来了」不等于渲染层的监听已挂好，仍可能丢消息；
     * 统一等渲染层的 app:renderer-ready 握手来冲洗队列。
     * （若渲染层因异常迟迟不回报，下面还有一个兜底定时器。）
     */
    void pendingOpens
  })

  /* 诊断：窗口尺寸/最大化状态变化记一行（渲染层那边也会记 clientWidth） */
  const logBounds = (why: string): void => {
    if (!mainWindow) return
    try {
      const b = mainWindow.getBounds()
      diagLine(`[main] 窗口${why} ${b.width}x${b.height}@${b.x},${b.y} 最大化=${mainWindow.isMaximized()}`)
    } catch {
      /* 忽略 */
    }
  }
  mainWindow.on('resize', () => logBounds('resize'))
  mainWindow.on('maximize', () => logBounds('maximize'))
  mainWindow.on('unmaximize', () => logBounds('unmaximize'))

  /* 全屏状态变化（放映模式 / 阅读模式 / F11）通知渲染层，便于同步沉浸式界面 */
  mainWindow.on('enter-full-screen', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('win:fullscreen-changed', true)
  })
  mainWindow.on('leave-full-screen', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('win:fullscreen-changed', false)
  })

  mainWindow.on('closed', () => {
    console.log('[pdf] 主窗口已关闭')
    mainWindow = null
    // 窗口没了，绘制状态一并作废：新窗口要重新等 ready-to-show
    contentReady = false
    allowClose = false
    hasUnsavedEdits = false
  })

  /**
   * 主窗口收到 close 时先拦一次并记录来源。
   *
   * ★ 为什么保留这段诊断代码：
   *   排查中发现窗口会在加载完成后约 6 秒**自己关闭**，
   *   而渲染层并未调用关闭按钮（已实测确认），渲染进程也没有崩溃。
   *   在定位到根因之前，这里先记录一条线索，
   *   便于下次复现时快速判断是「窗口主动关闭」还是「被外部关闭」。
   */
  let closeConfirmed = false
  mainWindow.on('close', (event) => {
    if (closeConfirmed || allowClose) return

    /*
     * 有未保存的编辑：不直接关，先让渲染层问用户
     * （保存 / 不保存 / 取消）。渲染层问完会调 win:force-close。
     */
    if (hasUnsavedEdits) {
      event.preventDefault()
      console.log('[pdf] 有未保存的编辑，先向渲染层发起关闭确认')
      mainWindow?.webContents.send('win:close-request')
      return
    }

    console.log('[pdf] 主窗口即将关闭（若为意外关闭请查此行上方的日志）')
    // 不强拦关闭：用户点关闭按钮时必须能正常退出
    closeConfirmed = true
    allowClose = true
    void event
  })

  /*
   * 渲染进程异常诊断。
   *
   * 之前遇到「页面加载完全正常，几秒后窗口自己关闭」，主进程日志里
   * 只有一句 close，看不出是谁触发的。加上这些钩子能区分：
   *   渲染进程崩溃 / 无响应 / 窗口被外部关闭。
   */
  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    console.error('[pdf] ★渲染进程退出：', JSON.stringify(details))
    crashLog('render-process-gone', details)
    /* 崩溃后自动重载一次：用户看到的是「闪一下恢复」，而不是白窗口。
       反复崩溃时不无限重载——60 秒内只救一次。 */
    const now = Date.now()
    if (now - lastRendererReloadAt > 60_000) {
      lastRendererReloadAt = now
      crashLog('render-process-reload', '尝试重载渲染层')
      setTimeout(() => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.reload()
      }, 400)
    }
  })
  mainWindow.webContents.on('unresponsive', () => {
    console.error('[pdf] ★渲染进程无响应')
    crashLog('renderer-unresponsive')
  })
  mainWindow.webContents.on('preload-error', (_e, preloadPath, error) => {
    console.error('[pdf] ★preload 出错：', preloadPath, error)
    crashLog('preload-error', { preloadPath, error: String(error) })
  })
  mainWindow.on('unresponsive', () => {
    console.error('[pdf] ★窗口无响应')
    crashLog('window-unresponsive')
  })
  mainWindow.on('responsive', () => console.log('[pdf] 窗口恢复响应'))
  /* 窗口自己关掉时，至少留下一条「是谁关的」 */
  mainWindow.on('close', () => crashLog('window-close', enteringQuit ? '进入退出流程' : '非退出流程（可能是崩溃或外部关闭）'))
  mainWindow.on('closed', () => crashLog('window-closed'))

  // 拦截外部链接，用系统浏览器打开而不是在阅读器里导航
  /* ★ 2026-11-09 审计 P0-4：没有 will-navigate 时，窗口一旦被导航到远程页，
     注入过的 preload 仍然在，远程页面可以直接调 plugin:install-path 等 IPC。
     这里只允许 file:// 自有页面，其余一律拦下；同时拒绝 webview 挂载与一切权限申请。 */
  mainWindow.webContents.on('will-navigate', (event, url) => {
    /*
     * 与 IPC 调用方校验共用同一套严格来源规则。
     * 只放行本应用目录下的 html 页面（含 --app-root 载荷根）与 devOrigin 同源；
     * 任意 file:/// 外部页面、非 html 资源、UNC file://host、错端口 localhost 一律拒绝。
     */
    const trusted = isTrustedFrameUrl(url, {
      appRoot: app.getAppPath(),
      devOrigin: process.env['ELECTRON_RENDERER_URL']
        ? new URL(process.env['ELECTRON_RENDERER_URL']).origin
        : undefined,
      extraRoots: process.argv
        .filter((arg) => arg.startsWith('--app-root='))
        .map((arg) => resolve(arg.slice('--app-root='.length)))
    })
    if (!trusted) {
      event.preventDefault()
      crashLog('nav-blocked', url)
    }
  })
  mainWindow.webContents.on('will-attach-webview', (event) => {
    event.preventDefault()
    crashLog('webview-blocked', 'will-attach-webview')
  })
  /* ★ 审计 P0-9：屏蔽 F12 / Ctrl+Shift+I，避免正式包被打开调试面板改状态 */
  mainWindow.webContents.on('before-input-event', (event, input) => {
    const key = (input.key || '').toLowerCase()
    const devtoolsCombo = input.control && input.shift && (key === 'i' || key === 'j' || key === 'c')
    if (key === 'f12' || devtoolsCombo) event.preventDefault()
  })

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })

  const devUrl = process.env['ELECTRON_RENDERER_URL']

  /**
   * ★ `--app-root=<目录>`：**只给自动化测试用**的载荷根覆盖。
   *
   * ── 为什么需要它（踩坑记录）──────────────────────────────────
   *   tools/verify-native-dialogs.mjs 要验「原生退出确认框真的弹得出来」，
   *   那需要在 `--hidden` 之外再带 `--allow-native-dialogs` 重启一个实例。
   *   一开始的做法是把 app.asar 解包、改产物、再打包成新 asar 塞进
   *   临时 resources 目录 —— 结果 electron 找不到打包时被内联的
   *   运行时依赖（pdf-lib 等，electron-vite 的 externalizeDepsPlugin
   *   把它们留在外部），`resources/node_modules` 又没跟着复制，
   *   进程起来了却什么都不打印、页面永远不就绪（白排查很久）。
   *
   *   改成直接指到**已经装好依赖的工程根**：electron 按正常的
   *   「未打包应用」路径加载 package.json 的 main（out/main/index.js），
   *   依赖走工程自己的 node_modules，最接近真实运行状态，也不用打包。
   *
   *   正式启动与交付的 exe 都不会带这个参数（默认走 asar）。
   */
  const appRoot = readAppRootArg(process.argv)

  /*
   * 测试挂钩开关：启动时带 --test-hooks 就给页面加上 ?test-hooks=1，
   * 渲染层据此把 store 挂到 window，供 tools/ 下的验证脚本读写数据层。
   *
   * 为什么用查询参数而不是让渲染层读 process.argv：
   *   渲染层开了 contextIsolation，拿不到 process。
   *   而 location.search 在任何情况下都可用。
   *
   * 正常启动不会带这个参数，因此正式使用时不暴露任何内部对象。
   */
  const searchParts: string[] = []
  if (process.argv.includes('--test-hooks')) searchParts.push('test-hooks=1')
  if (DETACHED_WINDOW && DETACHED_FILE) {
    searchParts.push(`open=${encodeURIComponent(DETACHED_FILE)}`)
    searchParts.push(`page=${DETACHED_PAGE}`)
  }
  const query = searchParts.length ? `?${searchParts.join('&')}` : ''

  if (devUrl) {
    void mainWindow.loadURL(devUrl + query)
  } else if (appRoot) {
    const indexPath = join(appRoot, 'out', 'renderer', 'index.html')
    console.log('[pdf] --app-root 指定载荷根：', indexPath)
    void mainWindow.loadFile(indexPath, {
      search: query ? query.slice(1) : undefined
    })
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'), {
      search: query ? query.slice(1) : undefined
    })
  }
}

/**
 * 从 argv 里取 `--app-root=<目录>`。
 *
 * 只在目录里确实有 out/renderer/index.html 时才认，避免误把
 * 用户命令行里的同名参数当成载荷根。
 */
function readAppRootArg(argv: string[]): string | null {
  for (const arg of argv) {
    if (!arg.startsWith('--app-root=')) continue
    const dir = resolve(arg.slice('--app-root='.length))
    if (existsSync(join(dir, 'out', 'renderer', 'index.html'))) return dir
    console.warn('[pdf] --app-root 指向的目录里没有 out/renderer/index.html，忽略：', dir)
  }
  return null
}

/* ============================================================
 * 打开文件
 * ============================================================ */

/**
 * 从命令行参数里挑出第一个可打开的路径（PDF 或图片）。
 *
 * ★ 2026-10-23：以前这里只认 `.pdf`，于是双击图片（注册表明明指向本程序）
 * 会被当成"没有文件参数"直接开空窗口 —— 用户看到的就是"图片格式不支持"。
 * 图片在主进程里会先转成一页 PDF（见 imageToPdfFile），所以这里放行即可。
 */
function extractFileArg(argv: string[]): string | null {
  for (const arg of argv.slice(1)) {
    if (arg.startsWith('-')) continue
    const ext = extname(arg).toLowerCase()
    if (ext !== '.pdf' && !IMAGE_EXTS.includes(ext)) continue
    const abs = resolve(arg)
    if (existsSync(abs)) return abs
  }
  return null
}

/**
 * 最近一次发给渲染层的打开请求（路径 + 时间）。
 *
 * ★ 用于切断「发送 → 渲染层回调 → 再次请求 → 再次发送」的反馈循环。
 *
 * 踩坑记录：渲染层对 `pdf:open` 的回调里会调用 open.path()，
 * 若监听器因为组件重渲染被重复注册（effect 依赖不稳定），
 * 一条消息会触发 N 次 open.path()，每次都让主进程再发一条，
 * 形成指数级放大 —— 实测一份文件被打开了 400 多次，
 * 最终把窗口拖垮、应用静默退出。
 *
 * 因此主进程侧做最后一道防线：极短时间内对同一路径的重复发送直接忽略。
 * 真正的重开请求（用户再次双击）间隔远大于这个窗口，不会被误挡。
 */
let lastSentPath = ''
let lastSentAt = 0
const SEND_DEDUPE_MS = 800

/**
 * 让渲染层打开指定文件。
 *
 * 校验放在主进程做：渲染层拿不到 fs，无法自行判断文件是否存在、是否可读。
 */
/**
 * 图片转单页 PDF。
 *
 * 用 Electron 自带的 nativeImage 解码（解码与格式表在 image-decode.ts），
 * 再交给 pdf-lib 排版，省掉一整套图片解码依赖。
 *
 * ★ 2026-10-24 提速（用户反馈"图片加载有点慢"）：
 *   1. **结果缓存**：key = 绝对路径 + mtime + size 的 sha1，命中就直接返回，
 *      第二次打开同一张图不再解码 / 重编码（之前每次都是全流程重做）。
 *      缓存放在 userData/image-cache，按 48 个文件 / 7 天滚动清理。
 *   2. **能直嵌就不重编码**：JPEG 源直接把原始字节塞进 PDF（省掉 toPNG 的
 *      一次解码 + PNG 压码，10MP 图这一项就是好几百毫秒）。
 *   3. **先缩小再编码**：超过 1600px 的图先 resize 到 1600 再编码/直嵌，
 *      避免把 4000×3000 的整张 PNG 写进 PDF。
 */
/** 解码结果 → 打开元数据（临时 PDF ↔ 原图） */
function imageMetaFromDecoded(decoded: DecodedImage, tempPath: string): ImageOpenMeta {
  return {
    sourcePath: decoded.sourcePath,
    originalName: decoded.originalName,
    tempPath,
    isImage: true,
    format: decoded.ext,
    formatLabel: decoded.format.label,
    width: decoded.width,
    height: decoded.height,
    bytes: decoded.bytes,
    openedAt: Date.now()
  }
}

/** 清掉过期缓存：保留最近 48 个，且删掉 7 天没被碰过的 */
function pruneImageCache(dir: string): void {
  try {
    const files = readdirSync(dir)
      .filter((name) => name.endsWith('.pdf'))
      .map((name) => {
        const full = join(dir, name)
        const st = statSync(full)
        return { full, at: st.mtimeMs, size: st.size }
      })
      .sort((a, b) => b.at - a.at)
    const cutoff = Date.now() - 7 * 24 * 3600 * 1000
    for (const [index, file] of files.entries()) {
      if (index >= 48 || file.at < cutoff) {
        rmSync(file.full, { force: true })
        /* 元数据旁车跟着一起删，免得缓存目录里只剩孤儿 .json */
        rmSync(`${file.full}.json`, { force: true })
      }
    }
  } catch {
    /* 缓存清理失败不影响打开 */
  }
}

/**
 * 借渲染进程（完整 Chromium）把一张图片解成 PNG 字节。
 *
 * 存在的理由：主进程的 nativeImage 只稳定支持 PNG / JPEG；
 * WebP / BMP / GIF 在部分 Windows 上 createFromPath 返回空图。
 * 这三种 Chromium 全都能解码，所以让渲染层画到 canvas 上再转 PNG 回来。
 * 失败返回 null，调用方保留原始错误信息。
 */
async function pngViaRenderer(abs: string): Promise<Buffer | null> {
  const win = mainWindow
  if (!win || win.isDestroyed()) return null
  const url = `pdf-file:///${abs.replace(/\\/g, '/')}`
  try {
    const dataUrl = (await win.webContents.executeJavaScript(
      `(async () => {
        const src = ${JSON.stringify(url)}
        const img = new Image()
        await new Promise((res, rej) => {
          img.onload = () => res(true)
          img.onerror = () => rej(new Error('decode failed'))
          img.src = src
        })
        const canvas = document.createElement('canvas')
        canvas.width = img.naturalWidth
        canvas.height = img.naturalHeight
        const ctx = canvas.getContext('2d')
        if (!ctx) throw new Error('no 2d context')
        ctx.drawImage(img, 0, 0)
        return canvas.toDataURL('image/png')
      })()`,
      true
    )) as string
    const base64 = String(dataUrl).split(',')[1]
    return base64 ? Buffer.from(base64, 'base64') : null
  } catch {
    return null
  }
}

/**
 * TIFF 走 Windows 自带的 WIC 解码（System.Drawing）。
 *
 * 理由：Chromium 与 Skia 都不认 TIFF，而 Windows 的 GDI+ 天生能读。
 * 这里起一个隐藏的 PowerShell 把 TIFF 转成 PNG 到临时目录，
 * 拿到字节后统一走后续流程。失败返回 null，由调用方给「另存为 PNG」的提示。
 */
function tiffToPng(abs: string): Promise<Buffer | null> {
  const target = join(app.getPath('temp'), `qx-tiff-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.png`)
  const script = [
    'Add-Type -AssemblyName System.Drawing',
    `$img = [System.Drawing.Image]::FromFile('${abs.replace(/'/g, "''")}')`,
    `$img.Save('${target.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png)`,
    '$img.Dispose()'
  ].join('; ')

  return new Promise((resolvePromise) => {
    try {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
        { windowsHide: true, timeout: 20000 },
        (error: Error | null) => {
          if (error) {
            resolvePromise(null)
            return
          }
          try {
            const bytes = readFileSync(target)
            rmSync(target, { force: true })
            resolvePromise(bytes)
          } catch {
            resolvePromise(null)
          }
        }
      )
    } catch {
      resolvePromise(null)
    }
  })
}

/*
 * ---------- 图片转换的串行闸门 ----------
 * 用户反馈「连开两张图，第二张偶尔打不开」。根因不是格式，是竞态：
 * 两次转换并行时，后一张可能读到前一张刚被截断的缓存文件，或者两边
 * 同时抢 nativeImage 的共享缓冲。
 *
 * 三条保险，和 A 的分支 fix/image-open-race（74daa6b）思路一致：
 *   1. 同一个文件同时只跑一次（inFlight 去重），重复请求共享同一个 Promise；
 *   2. 全局串行链（chain），保证缓存文件的读写不交错；
 *   3. 解码失败交给兜底链（渲染进程 → WIC），不在本层重试 —— 坏文件重试只会白慢一倍。
 */
const imageInFlight = new Map<string, Promise<string>>()
let imageChain: Promise<unknown> = Promise.resolve()

/** 计算某张图片对应的缓存 PDF 路径（userData/image-cache/基于路径指纹命名）。 */
function imageCachePathOf(source: string): string {
  const dir = join(app.getPath('userData'), 'image-cache')
  return join(dir, tempPdfName(source, imageHash8(source)))
}

/**
 * 把图片源文件转成可被阅读器直接打开的临时 PDF：
 * 命中缓存直接返回，否则单飞执行转换并写缓存。
 */
function imageToPdfFile(source: string): Promise<string> {
  const abs = resolve(source)
  const cached = imageCachePathOf(abs)

  /*
   * 去重键用「缓存路径」而不是「源路径」：x.jpg 与 x.jpeg 是两个源路径、
   * 却是同一个缓存文件，用源路径去重会漏掉这一类（A 的分支上踩过）。
   */
  const key = cached
  const running = imageInFlight.get(key)
  if (running) return running

  /* 命中缓存不进串行链：命中等价于一次 utimes，排队只会让连开多张时白等 */
  if (existsSync(cached)) return imageToPdfFileOnce(abs)

  const job = imageChain.then(() => imageToPdfFileOnce(abs))
  imageInFlight.set(key, job)
  imageChain = job.then(
    () => undefined,
    () => undefined
  )
  return job.finally(() => {
    imageInFlight.delete(key)
  })
}

/* 同文件夹图片最多收录多少张：太多会拖慢首次打开，40 张够一个课件的配图量 */
/**
 * `pdf:open-external` 允许交给系统打开的后缀白名单。
 *
 * 只放「文档 / 图片 / 音视频」这类双击不会执行代码的类型。
 * 特别注意不要放 .exe .lnk .bat .cmd .ps1 .vbs .js .msi .scr .com ——
 * 那些等于把任意代码执行交给调用方。
 */
/** 是否带着自动化测试钩子启动（决定是否接受渲染层指定输出路径） */
const TEST_HOOKS = process.argv.includes('--test-hooks')

/* 允许写入/打开的目录：用户主目录、文档、桌面、下载、userData */
function isInsideUserWritable(p: string): boolean {
  const bases = [
    app.getPath('userData'),
    app.getPath('documents'),
    app.getPath('desktop'),
    app.getPath('downloads'),
    app.getPath('home')
  ]
  return bases.some((b) => isPathInside(b, p))
}

const OPENABLE_EXTS = new Set([
  '.pdf', '.txt', '.md', '.csv', '.json',
  '.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif', '.ico', '.tif', '.tiff',
  '.mp4', '.mp3', '.wav', '.ogg',
  '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx'
])
const IMAGE_BUNDLE_MAX = 40

/** 解码一张图，带「渲染进程 canvas → WIC」两级兜底 */
async function decodeImageFile(source: string): Promise<DecodedImage> {
  try {
    return decodeImage(source)
  } catch (error) {
    let png = await pngViaRenderer(source)
    if (!png) png = await tiffToPng(source)
    const img = png ? nativeImage.createFromBuffer(png) : null
    if (!img || img.isEmpty()) throw error
    const size = img.getSize()
    if (!size.width || !size.height) throw error
    return {
      sourcePath: source,
      originalName: basename(source),
      ext: '.png',
      format: imageFormatOf(source) ?? {
        ext: extname(source).toLowerCase(),
        label: extname(source).replace('.', '').toUpperCase(),
        aliases: [],
        native: false,
        note: ''
      },
      image: img,
      width: size.width,
      height: size.height,
      bytes: 0,
      mtimeMs: Date.now()
    }
  }
}

/** 同目录里所有图片，按文件名自然序（和资源管理器看到的一致） */
function siblingImages(source: string): string[] {
  const dir = dirname(source)
  let names: string[] = []
  try {
    names = readdirSync(dir)
  } catch {
    return [source]
  }
  const list = names
    .filter((name) => IMAGE_EXTS.includes(extname(name).toLowerCase()))
    .sort((a, b) => a.localeCompare(b, 'zh-Hans-CN', { numeric: true }))
    .slice(0, IMAGE_BUNDLE_MAX)
    .map((name) => join(dir, name))
  return list.includes(source) ? list : [source, ...list].slice(0, IMAGE_BUNDLE_MAX)
}

/**
 * 把一个文件夹的图片合成一份多页 PDF。
 *
 * 单独打开一张图时左侧缩略图只有一页，看不到同文件夹的其它图；
 * 合成多页之后左侧就是这本「相册」的全部页，点一下就翻，
 * 标签页标题仍然是点开的那张图的名字。
 *
 * 缓存指纹 = 目录下每个文件的大小 + 修改时间：任何一张变了就重做。
 */
async function imageFolderBundle(source: string): Promise<{ path: string; page: number } | null> {
  const files = siblingImages(source)
  if (files.length <= 1) return null

  const dir = join(app.getPath('userData'), 'image-cache')
  mkdirSync(dir, { recursive: true })
  const stamp = files
    .map((file) => {
      try {
        const st = statSync(file)
        return `${basename(file)}:${st.size}:${Math.round(st.mtimeMs)}`
      } catch {
        return basename(file)
      }
    })
    .join('|')
  const hash = createHash('sha1').update(stamp).digest('hex').slice(0, 10)
  const cached = join(dir, `folder-${hash}.pdf`)
  const page = Math.max(0, files.indexOf(source))
  if (existsSync(cached)) return { path: cached, page }

  const pdf = await PDFDocument.create()
  let added = 0
  for (const file of files) {
    try {
      const decoded = await decodeImageFile(file)
      const { image, width, height, ext } = decoded
      const scale = Math.min(1600 / width, 1600 / height, 1)
      const pageW = width * scale
      const pageH = height * scale
      const resized = scale < 1 ? image.resize({ width: Math.round(pageW), height: Math.round(pageH) }) : image
      const embedded =
        ext === '.jpg' || ext === '.jpeg'
          ? await pdf.embedJpg(resized.toJPEG(88))
          : await pdf.embedPng(resized.toPNG())
      pdf.addPage([pageW, pageH]).drawImage(embedded, { x: 0, y: 0, width: pageW, height: pageH })
      added += 1
      if (file === source) rememberImageMeta(imageMetaFromDecoded(decoded, cached))
    } catch {
      /* 单张坏图不该毁掉整本相册 */
    }
  }
  if (!added) return null

  const part = `${cached}.part-${process.pid}-${Date.now()}`
  try {
    await writeFile(part, await pdf.save())
    rmSync(cached, { force: true })
    renameSync(part, cached)
  } catch (error) {
    rmSync(part, { force: true })
    throw error
  }
  pruneImageCache(dir)
  return { path: cached, page }
}
/** 图片转 PDF 的实际实现：同一源文件并发调用时复用同一 Promise（单飞）。 */
async function imageToPdfFileOnce(source: string): Promise<string> {
  const dir = join(app.getPath('userData'), 'image-cache')
  mkdirSync(dir, { recursive: true })

  /*
   * 缓存文件名 = `原文件名-<8位指纹>.pdf`。
   * 指纹含 mtime/size：图片一改就换名，旧缓存自然失效，不会拿旧图当新图。
   */
  const hash8 = imageHash8(source)
  const cached = join(dir, tempPdfName(source, hash8))
  if (existsSync(cached)) {
    /* 命中就刷新 mtime，让它排在"最近使用"里，不被滚动清理掉 */
    try {
      const now = new Date()
      utimesSync(cached, now, now)
    } catch {
      /* 忽略 */
    }
    /*
     * 进程重启后映射表是空的：补一次解码拿到尺寸与格式，
     * 标签页标题与图片工具面板才有正确的原文件名 / 宽高。
     */
    if (!getImageMeta(cached)) {
      const meta = imageMetaFromDecoded(decodeImage(source), cached)
      rememberImageMeta(meta)
      writeImageMetaSidecar(meta)
    }
    return cached
  }

  /*
   * 解码与格式校验都在 image-decode.ts：
   * ico / tif 读不出来时那里给的是「此格式暂不支持 + 该怎么办」，
   * 而不是笼统的「无法解码这张图片」。
   */
  /*
   * ★ WebP / BMP / GIF 的解码兜底。
   *
   *   nativeImage.createFromPath 只稳定认 PNG / JPEG，这三种在部分 Windows 上
   *   直接返回空图（用户反馈「特殊格式只是说能开，其实没支持」）。
   *   渲染进程是完整 Chromium，三种都能画进 canvas，所以借它转一张 PNG 回来，
   *   后续流程（嵌 PDF、缩放、批注）完全不用改。
   */
  let decoded: DecodedImage
  try {
    decoded = decodeImage(source)
  } catch (error) {
    /*
     * 先交给 Chromium（WebP / BMP / GIF / ICO 都能画），
     * 再交给 Windows 的 WIC（TIFF）。两条都失败才把原始错误抛出去。
     */
    let png = await pngViaRenderer(source)
    if (!png) png = await tiffToPng(source)
    const fallback = png ? nativeImage.createFromBuffer(png) : null
    if (!fallback || fallback.isEmpty()) throw error
    const fallbackSize = fallback.getSize()
    if (!fallbackSize.width || !fallbackSize.height) throw error
    decoded = {
      sourcePath: source,
      originalName: basename(source),
      ext: '.png',
      format: imageFormatOf(source) ?? {
        ext: extname(source).toLowerCase(),
        label: extname(source).replace('.', '').toUpperCase(),
        aliases: [],
        native: false,
        note: ''
      },
      image: fallback,
      width: fallbackSize.width,
      height: fallbackSize.height,
      bytes: 0,
      mtimeMs: Date.now()
    }
  }
  const { image, width, height, ext } = decoded

  const scale = Math.min(1600 / width, 1600 / height, 1)
  const pageW = width * scale
  const pageH = height * scale

  const pdf = await PDFDocument.create()
  const resized = scale < 1 ? image.resize({ width: Math.round(pageW), height: Math.round(pageH) }) : image
  let embedded
  if (ext === '.jpg' || ext === '.jpeg') {
    /* JPEG 直嵌：resize 之后的 toJPEG 仍然比 toPNG 快很多，体积也小 */
    embedded = await pdf.embedJpg(resized.toJPEG(88))
  } else {
    embedded = await pdf.embedPng(resized.toPNG())
  }

  const page = pdf.addPage([pageW, pageH])
  page.drawImage(embedded, { x: 0, y: 0, width: pageW, height: pageH })

  /*
   * 先写 .part 再 rename：中途失败不会留下一个「看起来命中、其实是半截」
   * 的缓存文件 —— 那正是「第二张图偶尔打不开」的另一半原因。
   */
  const part = `${cached}.part-${process.pid}-${Date.now()}`
  try {
    await writeFile(part, await pdf.save())
    /* Windows 上 rename 不能覆盖已存在的目标，先删再改；失败要把 .part 清掉 */
    rmSync(cached, { force: true })
    renameSync(part, cached)
  } catch (error) {
    rmSync(part, { force: true })
    throw error
  }
  const meta = imageMetaFromDecoded(decoded, cached)
  rememberImageMeta(meta)
  writeImageMetaSidecar(meta)
  pruneImageCache(dir)
  return cached
}

/* ---------------- 新建空白 PDF ---------------- */

/** 常用纸张（pt）。A4 是默认值，教室打印最常用。 */
const BLANK_SIZES: Record<string, [number, number]> = {
  A4: [595.28, 841.89],
  A3: [841.89, 1190.55],
  Letter: [612, 792]
}

interface BlankPdfSpec {
  pages: number
  size: 'A4' | 'A3' | 'Letter'
  landscape: boolean
  /** 纸面底色（十六进制）。默认纯白；米黄纸打印前肉眼更舒服。 */
  background: string
}

/**
 * 把渲染层传来的（不可信）参数收敛成合法值。
 *
 * 页数上限 200：再多也不是"新建空白"该干的事，而且 pdf-lib 生成会明显变慢。
 */
function normalizeBlankSpec(input: unknown): BlankPdfSpec {
  const raw = (input ?? {}) as Partial<BlankPdfSpec>
  const pages = Math.min(200, Math.max(1, Math.round(Number(raw.pages ?? 1) || 1)))
  const size = (Object.keys(BLANK_SIZES).includes(String(raw.size)) ? String(raw.size) : 'A4') as BlankPdfSpec['size']
  const hex = String(raw.background ?? '#ffffff').trim()
  const background = /^#[0-9a-fA-F]{6}$/.test(hex) ? hex.toLowerCase() : '#ffffff'
  return { pages, size, landscape: Boolean(raw.landscape), background }
}

/**
 * 生成一份空白 PDF 并返回路径。
 *
 * 文件名带时间戳，避免多次新建互相覆盖；目录在 userData/untitled，
 * 属于"临时工作区"，导出时用户自己选位置。
 */
async function createBlankPdf(spec: BlankPdfSpec): Promise<string> {
  const pdf = await PDFDocument.create()
  const [shortSide, longSide] = BLANK_SIZES[spec.size]
  const width = spec.landscape ? longSide : shortSide
  const height = spec.landscape ? shortSide : longSide
  const color = pdfRgb(
    parseInt(spec.background.slice(1, 3), 16) / 255,
    parseInt(spec.background.slice(3, 5), 16) / 255,
    parseInt(spec.background.slice(5, 7), 16) / 255
  )

  for (let index = 0; index < spec.pages; index += 1) {
    const page = pdf.addPage([width, height])
    /* 白纸不用画（默认就是白），只有非白底才铺一层色块，省体积 */
    if (spec.background !== '#ffffff') {
      page.drawRectangle({ x: 0, y: 0, width, height, color })
    }
  }

  pdf.setTitle('新建文档')
  pdf.setCreator('秋夕-PDF阅读器')

  const dir = join(app.getPath('userData'), 'untitled')
  mkdirSync(dir, { recursive: true })
  const stamp = new Date()
  const base = `新建文档-${String(stamp.getMonth() + 1).padStart(2, '0')}${String(stamp.getDate()).padStart(2, '0')}-${String(stamp.getHours()).padStart(2, '0')}${String(stamp.getMinutes()).padStart(2, '0')}${String(stamp.getSeconds()).padStart(2, '0')}`
  /*
   * ★ 同秒内连按「新建」会拿到同一个文件名，后一份把前一份直接覆盖 ——
   *   实际表现是「新建第二份空白文档后，第一份刚写的批注全没了」。
   *   时间戳只到秒不够，这里再往后加序号，直到拿到一个不存在的名字。
   */
  let target = join(dir, `${base}.pdf`)
  for (let seq = 2; existsSync(target); seq += 1) {
    target = join(dir, `${base}-${seq}.pdf`)
  }
  await writeFile(target, await pdf.save(), { flag: 'wx' })
  return target
}

/* ---------------- 页面结构编辑（插入空白页 / 删除本页） ---------------- */

/**
 * 页面结构编辑的工作副本路径。
 *
 * 为什么不直接改原文件：
 *   原文件属于用户（可能只读、在 U 盘、正被别的程序占用），改写它风险太大，
 *   也没有回退的机会。这里把它复制到 userData/pages/<hash>.pdf 当工作副本，
 *   页结构编辑只在副本上叠加；用户要留存就「导出 PDF」另存。
 *
 * 已经是副本（路径落在 pages 目录里）就直接用 —— 连续插页/删页都在同一份副本上，
 * 不会再复制出第二份、更不会把用户刚加的页丢掉。
 */
function pageWorkCopy(sourcePath: string): string {
  const abs = resolve(sourcePath)
  const dir = join(app.getPath('userData'), 'pages')
  if (dirname(abs) === dir) return abs
  mkdirSync(dir, { recursive: true })
  const hash = createHash('sha1').update(abs).digest('hex').slice(0, 16)
  const target = join(dir, `${hash}.pdf`)
  /*
   * 每次都从原文件重新起一份副本。
   *
   * 为什么不是「副本存在就复用」：副本会留在 userData 里跨会话存在，用户上次
   * 编辑过、这次又打开原文件重新插页时，复用旧副本会把上一次的改动叠上去
   * （实测出现过「明明 20 页，插一页变 22 页」）。既然进编辑时看到的是原文件，
   * 副本就必须以原文件为基准重建 —— 编辑的语义才是「在原文件基础上改」。
   */
  copyFileSync(abs, target)
  /*
   * 记下原文件名。工作副本是按哈希命名的，打开它时如果没有这张便签，
   * 标签页、窗口标题、任务栏全都会显示 `447b2a2971e5213e.pdf`。
   */
  try {
    writeFileSync(`${target}.name`, basename(abs), 'utf8')
  } catch {
    /* 便签写不进去不影响功能，只是名字会退化成哈希 */
  }
  return target
}

/** 工作副本的原始文件名（不是副本就返回 undefined）。 */
function workCopyTitle(abs: string): string | undefined {
  const dir = join(app.getPath('userData'), 'pages')
  if (dirname(abs) !== dir) return undefined
  try {
    return readFileSync(`${abs}.name`, 'utf8').trim() || undefined
  } catch {
    return undefined
  }
}

/** 插入一张空白页：落在第 index 页（0 起始）之前，尺寸跟随参照页。 */
async function insertBlankPage(
  sourcePath: string,
  index: number
): Promise<{ ok: true; path: string; pages: number; index: number } | { ok: false; error: string }> {
  try {
    if (!existsSync(sourcePath)) return { ok: false, error: '文件不存在' }
    const work = pageWorkCopy(sourcePath)
    const pdf = await PDFDocument.load(readFileSync(work), { ignoreEncryption: true })
    const total = pdf.getPageCount()
    const at = Math.min(Math.max(0, Math.round(Number(index) || 0)), total)
    /* 新页尺寸跟上一页一致：老师插页多半是为了接着写，纸张大小得一样 */
    const ref = pdf.getPage(Math.min(Math.max(at - 1, 0), total - 1))
    const { width, height } = ref.getSize()
    pdf.insertPage(at, [width, height])
    await writeFile(work, await pdf.save())
    return { ok: true, path: work, pages: total + 1, index: at }
  } catch (error) {
    return { ok: false, error: `插入空白页失败：${String(error)}` }
  }
}

/** 删除第 index 页（0 起始）。最后一页不允许删 —— 删完就没有文档了。 */
async function deletePage(
  sourcePath: string,
  index: number
): Promise<{ ok: true; path: string; pages: number; index: number } | { ok: false; error: string }> {
  try {
    if (!existsSync(sourcePath)) return { ok: false, error: '文件不存在' }
    const work = pageWorkCopy(sourcePath)
    const pdf = await PDFDocument.load(readFileSync(work), { ignoreEncryption: true })
    const total = pdf.getPageCount()
    if (total <= 1) return { ok: false, error: '只剩这一页了，删不掉' }
    const at = Math.min(Math.max(0, Math.round(Number(index) || 0)), total - 1)
    pdf.removePage(at)
    await writeFile(work, await pdf.save())
    return { ok: true, path: work, pages: total - 1, index: Math.min(at, total - 2) }
  } catch (error) {
    return { ok: false, error: `删除本页失败：${String(error)}` }
  }
}

/** 在主窗口打开文件：校验路径、处理图片转 PDF/工作副本，并通知渲染层加载。 */
async function openFileInWindow(filePath: string): Promise<OpenResult> {
  const abs = resolve(filePath)

  if (!existsSync(abs)) {
    return { ok: false, error: `文件不存在：${abs}` }
  }

  let size = 0
  try {
    const st = statSync(abs)
    if (!st.isFile()) return { ok: false, error: '目标不是文件' }
    size = st.size
  } catch (error) {
    return { ok: false, error: `无法读取文件信息：${String(error)}` }
  }

  const ext = extname(abs).toLowerCase()
  const isImage = IMAGE_EXTS.includes(ext)
  if (ext !== '.pdf' && !isImage) {
    return { ok: false, error: `仅支持 PDF 与常见图片格式（${IMAGE_DIALOG_EXTS.join(' / ')}）` }
  }

  if (size === 0) {
    return { ok: false, error: '文件为空' }
  }

  // 图片先转成一页 PDF，这样缩放、批注、OCR、导出全都直接可用
  let target = abs
  /* 页面结构编辑打开的哈希工作副本，标题要用原文件名（见 workCopyTitle） */
  let title: string | undefined = workCopyTitle(abs)
  let initialPage: number | undefined
  if (isImage) {
    try {
      /* 先把同文件夹的图合成一本相册；整夹只有一张时才回退到单页 */
      const bundle = await imageFolderBundle(abs)
      if (bundle) {
        target = bundle.path
        initialPage = bundle.page + 1
      } else {
        target = await imageToPdfFile(abs)
      }
      title = basename(abs)
    } catch (error) {
      return { ok: false, error: `这张图片打不开：${String(error)}` }
    }
  }

  /*
   * ★ 未就绪时**入队**，绝不丢弃（这就是「概率打不开」的修法）。
   *
   *   两种未就绪：
   *     · 窗口还没建好（mainWindow 为 null / 已销毁）
   *     · 窗口在，但渲染层还没挂上 pdf:open 监听（rendererReady=false）
   *   后者最隐蔽：webContents.send 不报错，消息却没有接收者。
   *   以前两种都直接 return，文件就没了 —— 概率取决于首屏加载快慢。
   */
  if (!mainWindow || mainWindow.isDestroyed() || !rendererReady) {
    queueOpen(target)
    console.log(
      `[pdf] 尚未就绪（窗口=${!!mainWindow && !mainWindow.isDestroyed()} 渲染层=${rendererReady}），已排队:`,
      target
    )
    // 窗口不在就先把它建出来，否则永远不会有人来冲洗队列
    if (!mainWindow || mainWindow.isDestroyed()) {
      createMainWindow()
    }
    return { ok: true, path: target, title }
  }

  sendOpenToRenderer(target, size, title, initialPage)
  return { ok: true, path: target, title }
}

/**
 * 真正把打开请求发给渲染层。
 *
 * 反馈循环的最后一道防线：短时间内同一路径只发一次
 * （文件关联监听器 + 拖放可能对同一次操作各触发一遍）。
 */
function sendOpenToRenderer(abs: string, size: number, title?: string, page?: number): void {
  /* 登记到协议允许集：只有真正打开过的文档才允许经 pdf-file:// 读取 */
  allowDocPath(abs)
  /* 同步当前文档给插件宿主：插件 command 里的 api.document.getPath() 才能拿到路径 */
  setCurrentDocument(abs, '')

  if (!mainWindow || mainWindow.isDestroyed()) return
  const now = Date.now()
  if (abs === lastSentPath && now - lastSentAt < SEND_DEDUPE_MS) {
    console.log('[pdf] 同一路径短时间内重复请求，已忽略:', abs)
    return
  }
  lastSentPath = abs
  lastSentAt = now

  console.log('[pdf] 发送打开请求:', abs)
  mainWindow.webContents.send('pdf:open', { path: abs, name: title ?? basename(abs), size, page })
  /*
   * 更新窗口标题。
   * 图片打开的是临时 PDF，标题必须用**原文件名**，否则任务栏/Alt+Tab
   * 里显示的是 `IMG_2026-3f9a1c0d.pdf` 这种缓存名。
   */
  mainWindow.setTitle(`${title ?? basename(abs)} - 秋夕-PDF阅读器`)
}

/**
 * 冲洗待打开队列（渲染层就绪时调用）。
 *
 * 逐个重新走 openFileInWindow：它会重新校验文件是否还存在，
 * 用户在这几百毫秒里删掉文件也不会崩。
 * 队列里同一路径已去重，所以不会被 dedupe 误伤。
 */
function flushPendingOpens(): void {
  if (pendingOpens.length === 0) return
  const list = pendingOpens.splice(0, pendingOpens.length)
  console.log(`[pdf] 渲染层就绪，冲洗待打开队列（${list.length} 个）`)
  for (const p of list) {
    void openFileInWindow(p)
  }
}

/* ============================================================
 * IPC
 * ============================================================ */

/**
 * 其余 IPC handler（从 registerIpc 里拆出来的历史代码）。
 *
 * ★ 2026-11-09 修复插页副本清理时误把这一段移到了模块级，导致括号失衡、
 *   整个主进程文件语法错误。这里包成函数，跟 registerIpc() 一起调用，
 *   顺序不变（先 registerIpc 注册前半段，再注册这一段）。
 */
function registerIpcRest(): void {
  ipcMain.handle('app:info', () => appVersionInfo())

    /* ---------- 版本更新 ---------- */

    /**
     * 查最新版本。
     *
     * 走镜像站（见 src/main/updater.ts），返回结构化结果而不是抛异常：
     * 断网/镜像挂了都只是「查不到」，界面据此显示一句话即可。
     */
    ipcMain.handle('app:update-check', async () => {
      const result = await checkForUpdate(undefined, getSettings().updateChannel ?? 'auto')
      console.log(
        `[update] 检查完成（${result.source ?? '未知通道'}）：本地 ${result.current}，远端 ${result.latest}` +
          (result.newer ? '（有新版本）' : result.ok ? '（已是最新）' : `（${result.error}）`)
      )
      return result
    })

    /* ---------- 插件市场（主题扩展包） ---------- */

    /**
     * 拉取插件市场清单。
     *
     * 只做一件事：GET 镜像站的 `/contact/plugins.php`，把 JSON 原样交给渲染层。
     * 校验放在渲染层做（它是纯展示逻辑），主进程只负责「别让渲染层直接连外网」。
     * 结果缓存 10 分钟：用户来回开关面板不该反复打服务器。
     */
    /**
     * 更新前备份用户数据。
     *
     * 「更新时保存历史数据」的落点：settings.json 里有主题、背景图路径、
     * 界面缩放、快捷键开关等全部偏好，阅读位置也在同一个文件里，
     * 所以备份这一个文件就够；再带上 customThemes 里引用的背景图副本。
     * 备份目录按时间戳分，保留最近 10 份，避免无限长大。
     */
    ipcMain.handle('app:update-backup', async () => {
      try {
        const dir = app.getPath('userData')
        const root = join(dir, 'backups')
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
        const target = join(root, `update-${stamp}`)
        mkdirSync(target, { recursive: true })
        let copied = 0
        for (const name of ['settings.json', 'positions.json', 'reading-positions.json']) {
          const from = join(dir, name)
          try {
            copyFileSync(from, join(target, name))
            copied += 1
          } catch {
            /* 文件不存在是正常的：不是每个版本都写这几个文件 */
          }
        }
        const entries = (() => {
          try {
            return readdirSync(root, { withFileTypes: true })
          } catch {
            return []
          }
        })()
        const olds = entries
          .filter((e) => e.isDirectory() && e.name.startsWith('update-'))
          .map((e) => e.name)
          .sort()
        for (const name of olds.slice(0, Math.max(0, olds.length - 10))) {
          rmSync(join(root, name), { recursive: true, force: true })
        }
        console.log(`[update] 已备份用户数据 ${copied} 个文件 → ${target}`)
        return { ok: true, dir: target, files: copied }
      } catch (error) {
        console.error('[update] 备份用户数据失败', error)
        return { ok: false, error: (error as Error).message }
      }
    })

    /** 测试挂钩：替换市场源（不联网、只改内存） */
    ipcMain.handle('market:set-sources', (_e, list: unknown) => {
      if (!process.argv.includes('--test-hooks')) {
        console.warn('[market] 拒绝了源替换：未带 --test-hooks')
        return false
      }
      if (!Array.isArray(list)) return false
      const next = list
        .map((one) => one as { name?: unknown; url?: unknown })
        .filter((one) => typeof one?.name === 'string' && typeof one?.url === 'string')
        .map((one) => ({ name: String(one.name), url: String(one.url) }))
      MARKET_SOURCES = next.length > 0 ? next : null
      MARKET_CACHE = null
      console.log(`[market] 源已替换为 ${next.map((s) => s.name).join(', ') || '默认'}`)
      return true
    })

    /** 测试挂钩：清掉 10 分钟缓存，让下一次 market:list 真的重新拉 */
    ipcMain.handle('market:clear-cache', () => {
      MARKET_CACHE = null
      return true
    })

    ipcMain.handle('market:list', async (_e, prefer?: unknown) => {
      const now = Date.now()
      /*
       * 偏好在缓存键里 —— 否则用户把「GitHub / 镜像」切过来，10 分钟内仍然拿到
       * 上一个源的清单，看着像开关没反应。
       */
      const preferKey = prefer === 'mirror' ? 'mirror' : 'github'
      if (MARKET_CACHE && MARKET_CACHE.sourceKey === preferKey && now - MARKET_CACHE.at < 10 * 60_000) {
        return MARKET_CACHE.value
      }

      /*
       * 两个源，同一份 schema，偏好只决定「先问谁」：
       *   ① 用户选的那个源；
       *   ② 另一个源兜底（镜像站被墙 / GitHub 被墙时都还能用）。
       * 任一成功就返回；两个都失败才报错（文案合并两边的失败原因）。
       * 测试挂钩 MARKET_SOURCES 一旦设置，就完全替换这份列表（离线用例要可控）。
       */
      const preferred = MARKET_SOURCE_LIST.find((s) => s.name === preferKey)
      const other = MARKET_SOURCE_LIST.find((s) => s.name !== preferKey)
      const sources = MARKET_SOURCES ?? (preferred && other ? [preferred, other] : [...MARKET_SOURCE_LIST])

      const errors: string[] = []
      for (const source of sources) {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 8000)
        try {
          const res = await net.fetch(source.url, { signal: controller.signal })
          if (!res.ok) {
            errors.push(`${source.name} ${res.status}`)
            continue
          }
          const json = (await res.json()) as { items?: unknown[] }
          const items = Array.isArray(json.items) ? json.items : []
          const value = { ok: true, items, at: now, source: source.name }
          MARKET_CACHE = { at: now, sourceKey: preferKey, value }
          console.log(`[market] 清单 ${items.length} 项（来源 ${source.name}）`)
          return value
        } catch (error) {
          const aborted = (error as Error)?.name === 'AbortError'
          errors.push(`${source.name} ${aborted ? '超时' : '连不上'}`)
        } finally {
          clearTimeout(timer)
        }
      }

      return { ok: false, error: `市场不可用（${errors.join(' / ')}）`, items: [] }
    })

    /** 当前版本号（界面显示用，不触发网络） */

    ipcMain.handle('app:update-current', () => currentVersion())

    /**
     * 下载安装包。进度用 send 推给渲染层，避免 IPC invoke 一直挂着。
     * 下载是长任务（约 100 MB），这里不设超时 —— 由用户取消或断网结束。
     */
    ipcMain.handle('app:update-download', async () => {
      /*
       * 26B1V01 起：更新改为「提示 + 打开官网下载页」，程序不再下载安装包。
       * 保留通道只为旧渲染层/测试调用时得到明确答复，不发起任何网络请求。
       */
      return { ok: false, error: '当前版本不再由程序下载更新，请前往官网下载页手动下载' }
    })

    ipcMain.handle('app:update-install', async () => {
      return { ok: false, error: '当前版本不再由程序安装更新，请前往官网下载页手动下载' }
    })

    /** 在浏览器里打开 release 页面，供用户自己看说明/手动下载 */
    ipcMain.handle('app:update-open-page', (_e, url: unknown) => {
      const target = String(url ?? '')
      if (!/^https:\/\//i.test(target)) return false
      void shell.openExternal(target)
      return true
    })

    /*
     * ---------- PDF 工具箱 ----------
     * 合并 / 拆分 / 水印 / 压缩 / 加解密 / 图片互转 / Office→PDF。
     * 实现集中在 src/main/pdf-tools.ts；这里只把「当前窗口」的取值函数交过去。
     */
    registerPdfToolsIpc(() => mainWindow)

    /*
     * ---------- 文档编辑（进阶） ----------
     * 页面整理 / 页眉页脚 / 贝茨编号 / 元数据 / 书签 / 附件 / 表单 / 签名 /
     * PDF/A / 安全遮盖 / 导出 Word、Excel / 对比 / 打印。
     * 实现集中在 src/main/pdf-advanced.ts。
     */
    registerPdfAdvancedIpc(() => mainWindow)

    /*
     * ---------- 图片工具 ----------
     * 编辑 / 调色 / 滤镜 / 格式转换 / 批量压缩。
     * 像素运算在渲染层（ImageToolsPanel）用 canvas 做，
     * 落盘与安全校验集中在 src/main/image-tools.ts。
     */
    registerImageToolsIpc(() => mainWindow)

    /*
     * ---------- 插件宿主（2.0.0） ----------
     * 第三方插件的安装 / 启停 / 命令执行都在 src/main/plugins.ts。
     * 插件跑在主进程的 vm 沙箱里（用户选的），权限靠清单声明 + 运行时闸门。
     * 这里注册完通道后立刻加载已启用的插件，命令会出现在上栏「工具」的「插件」组。
     */
    registerPluginIpc()

/*
 * 插件生成的 PDF 要交给应用打开，但 broker 不能直接 import 本文件（循环依赖）。
 * 这里把「打开一份 PDF」的实现登记过去，插件侧调 api.pdf.createFromText 时走这条路。
 */
setPdfOpenHandler(async (filePath: string) => {
  await openFileInWindow(filePath)
})
  /* 缩略图模式不加载插件宿主：它只需要画一页缩略图，起一堆子进程纯属浪费；
     普通模式延后到 2.2 秒：首帧绘制和首次翻页都不与插件子进程抢 CPU/IO，
     渲染层 3 秒后才来取命令表，不会漏掉插件按钮。 */
  if (!THUMB_MODE && !DETACHED_WINDOW) {
    setTimeout(() => {
      loadPlugins()
    }, 2200)
  }

    /**
     * 标签页切换时同步窗口标题。
     *
     * 不做的话，切到第二个文件后任务栏/Alt+Tab 里还写着第一个文件名，
     * 对「一个窗口多个文件」的浏览器式用法来说很别扭。
     */
    ipcMain.on('doc:active', (_e, filePath: unknown) => {
      if (!mainWindow || mainWindow.isDestroyed()) return
      /*
       * ★ 审计 P3：页面结构编辑打开的是 userData/pages/<sha1>.pdf 工作副本，
       *   直接 basename 会让任务栏显示一串哈希名。workCopyTitle 会翻出原始文件名。
       */
      const name =
        typeof filePath === 'string' && filePath
          ? (workCopyTitle(resolve(filePath)) ?? basename(filePath))
          : ''
      mainWindow.setTitle(name ? `${name} - 秋夕-PDF阅读器` : '秋夕-PDF阅读器')
      /* 切换标签/换文档时同步当前文档路径给插件宿主 */
      setCurrentDocument(typeof filePath === 'string' ? filePath : '', '')
    })

    /* ---------- 导出：把批注烘焙成新 PDF ---------- */

    /**
     * 把渲染层画好的「批注图层」烘焙进一份**新** PDF（原文件一个字节都不动）。
     *
     * ── 为什么用位图而不是矢量 ─────────────────────────────────
     *   · 文本框/图片/涂白/笔迹本来就是渲染层用 canvas 画的，同一套
     *     绘制代码再往离屏 canvas 上画一遍，所见即所得，不会出现
     *     「界面上是这样、导出后错位」的经典问题；
     *   · 走矢量就得嵌入中文字体（pdf-lib 内置标准字体不含 CJK），
     *     还要自己处理换行、字距、下划线 —— 代码量和出错面都大得多。
     *   代价：导出的批注是位图，不能在别的软件里再编辑/搜索。
     *   这个取舍在界面上有说明（导出对话框的提示语）。
     *
     * ── 为什么不需要旋转补偿 ───────────────────────────────────
     *   渲染层保证每张 PNG 都在**未旋转**的页面框坐标系里绘制，
     *   尺寸与 pdf-lib 的 page.getSize() 一致，所以这里直接铺满整页。
     *
     * ── 为什么禁止覆盖原文件 ───────────────────────────────────
     *   导出是「另存为」语义：源文件可能正被别的程序占用，
     *   写回原路径要么失败要么把用户的原稿改掉，都不合适。
     */
    ipcMain.handle('pdf:export', async (_e, payload: ExportPayload) => {
      try {
        if (!payload || typeof payload.sourcePath !== 'string' || !existsSync(payload.sourcePath)) {
          return { ok: false, error: '源文件不存在' }
        }

        /*
         * ★ 2026-11-09 审计 P0-3：targetPath 来自渲染层，原先有值就直接 writeFile，
         *   等于「任意路径写入」（可覆盖 settings.json、别的文档、可写的系统目录）。
         *   现在只有自动化测试（--test-hooks）才接受，且必须落在用户可写目录内。
         */
        let target = ''
        if (typeof payload.targetPath === 'string' && payload.targetPath) {
          if (!TEST_HOOKS) return { ok: false, error: '不允许指定输出路径' }
          const candidate = resolve(payload.targetPath)
          if (!isInsideUserWritable(candidate)) {
            crashLog('export-path-rejected', candidate)
            return { ok: false, error: '输出路径不在允许目录内' }
          }
          target = candidate
        }
        if (!target) {
          const result = await dialog.showSaveDialog(mainWindow ?? undefined!, {
            title: '导出为 PDF',
            defaultPath:
              payload.defaultName ??
              `${basename(payload.sourcePath, extname(payload.sourcePath))}-已批注.pdf`,
            filters: [{ name: 'PDF 文档', extensions: ['pdf'] }]
          })
          if (result.canceled || !result.filePath) return { ok: false, canceled: true }
          target = result.filePath
        }

        if (resolve(target) === resolve(payload.sourcePath)) {
          return { ok: false, error: '不能覆盖原文件，请换一个文件名' }
        }

        const pdfDoc = await PDFDocument.load(readFileSync(payload.sourcePath), {
          ignoreEncryption: true
        })
        const total = pdfDoc.getPageCount()
        const list = Array.isArray(payload.pages) ? payload.pages : []

        let baked = 0
        for (const item of list) {
          const index = Math.max(0, Math.min(total - 1, Math.floor(item.page) - 1))
          const bytes = item.data instanceof Uint8Array ? item.data : new Uint8Array(item.data)
          if (bytes.byteLength === 0) continue
          const png = await pdfDoc.embedPng(bytes)
          const page = pdfDoc.getPage(index)
          const { width, height } = page.getSize()
          page.drawImage(png, { x: 0, y: 0, width, height })
          baked++
        }

        await writeFile(target, await pdfDoc.save())
        console.log(`[pdf] 导出完成：${target}（${baked} 页批注图层 / 共 ${total} 页）`)
        return { ok: true, path: target, baked, pages: total }
      } catch (error) {
        console.error('[pdf] 导出失败:', error)
        return { ok: false, error: String(error) }
      }
    })

    /* ---------- 在系统文件管理器中定位 ---------- */

    ipcMain.handle('pdf:reveal', (_e, filePath: unknown) => {
      /*
       * 与 open-external 对齐：只允许定位真实存在的普通文件，且落在用户可写目录内。
       * 原实现把任意字符串直接交给 shell.showItemInFolder，传对象还会让 resolve 抛错、
       * 变成未结构化的 IPC reject。返回值保持 boolean，preload 的类型契约不变。
       */
      if (typeof filePath !== 'string' || !filePath) return false
      let target: string
      try {
        target = resolve(filePath)
      } catch {
        return false
      }
      if (!existsSync(target)) return false
      let st: import('node:fs').Stats
      try {
        st = statSync(target)
      } catch {
        return false
      }
      if (!st.isFile()) return false
      if (!isInsideUserWritable(target)) {
        crashLog('reveal-path-rejected', target)
        return false
      }
      shell.showItemInFolder(target)
      return true
    })

    /* ---------- 用系统默认程序打开（便于对照） ---------- */

    /*
     * 用系统默认程序打开一个文件。
     *
     * ★ 安全：这个接口以前是「渲染层给什么路径就 openPath 什么」，
     *   等于把「执行任意程序」的能力借给了渲染层 —— 一旦渲染层被 XSS
     *   或恶意插件碰到，传个 .exe / .lnk / .bat 就是任意代码执行。
     *   现在只允许「已存在的、常见文档/图片后缀」，且必须在用户目录或
     *   当前打开的文档目录下；可执行类后缀一律拒绝。
     */
    ipcMain.handle('pdf:open-external', async (_e, filePath: unknown) => {
      if (typeof filePath !== 'string' || !filePath) return false
      let target: string
      try {
        target = resolve(filePath)
      } catch {
        return false
      }
      if (!existsSync(target)) return false

      const ext = extname(target).toLowerCase()
      /*
       * ★ 2026-11-09 审计 P0-3：openPath 之前对任意路径直接交给系统 Shell，
       *   传一个 .exe 就是执行。这里除了后缀白名单，还要求文件在用户可写目录内，
       *   并且必须是真实存在的普通文件（防符号链接/目录）。
       */
      /* 必须是普通文件：目录 / 设备 / 符号链接一律不交给 Shell */
      let stat: import('node:fs').Stats
      try {
        stat = statSync(target)
      } catch {
        return false
      }
      if (!stat.isFile()) return false
      if (!isInsideUserWritable(target)) {
        crashLog('open-external-path-rejected', target)
        return false
      }
      if (!OPENABLE_EXTS.has(ext)) {
        crashLog('open-external-blocked', `被拒绝的后缀 ${ext}`)
        return false
      }

      const error = await shell.openPath(target)
      return error === ''
    })
}

/** 注册前半部分 ipcMain 处理器（文件打开、设置、文档导出/关闭、工作副本等）。 */
function registerIpc(): void {
  /* 后半段 handler（app:info 起）在 registerIpcRest 里，定义在本函数内部，声明提升可用 */
  registerIpcRest()

  /*
   * 渲染层回报「我已经挂好 pdf:open 监听了」。
   *
   * 这是整套「不丢文件」机制的握手点：在此之前打开的请求全部排队，
   * 到这里才真正 send。页面重载也会再报一次，所以队列里的东西
   * 总能落到新的监听器上。
   */
  ipcMain.handle('app:renderer-ready', () => {
    rendererReady = true
    flushPendingOpens()
    void autoCheckUpdateOnce()
    return true
  })

  /* ============================================================
   * 资源管理器缩略图（渲染层 ←→ 主进程 ←→ shell 提供器）
   * ============================================================ */

  /** 渲染层启动时问「要渲哪个文件」；非 thumb 模式下返回 pdfPath: '' */
  ipcMain.handle('thumb:task', () => ({
    mode: THUMB_MODE,
    pdfPath: THUMB_SOURCE,
    width: 512
  }))

  /** 渲染层交回 dataURL（thumb 模式的主链路） */
  ipcMain.handle('thumb:done', (_e, dataUrl: string) => {
    const resolveDone = thumbResolve
    thumbResolve = null
    resolveDone?.(typeof dataUrl === 'string' && dataUrl.startsWith('data:image/png') ? dataUrl : null)
    return true
  })

  /** 正常打开 PDF 时顺手把首页缩略图写进缓存（走后门，不影响打开速度） */
  ipcMain.handle('thumb:save', (_e, filePath: string, dataUrl: string) => {
    if (typeof filePath !== 'string' || !filePath) return false
    const out = saveThumb(filePath, dataUrl)
    return out !== null
  })

  /** 已有新鲜缩略图就不必再渲一次（渲染层用它跳过重复工作） */
  ipcMain.handle('thumb:fresh', (_e, filePath: string) => {
    if (typeof filePath !== 'string' || !filePath) return false
    return isThumbFresh(thumbPath(filePath), filePath)
  })

  /**
   * 启动后静默查一次新版本（每个进程只查一次）。
   *
   * 为什么延迟 4 秒：刚启动时渲染层在解析 PDF、画首页，网络请求与
   * 版本比较虽然不重，但没必要和首屏抢带宽/主线程。查不到（断网、
   * 镜像站挂了）就什么都不做 —— 用户不该被「检查失败」打扰。
   */
  let autoChecked = false
  async function autoCheckUpdateOnce(): Promise<void> {
    if (autoChecked) return
    autoChecked = true
    const before = getSettings()
    if (before.updateAutoCheck === false) return
    if (before.updateNotify === 'never') return
    /* 自动化测试不联网检查更新：否则模态框随时可能在用例中途弹出，污染手势/点击 */
    if (TEST_HOOKS) return
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 4000))
    if (!mainWindow || mainWindow.isDestroyed()) return
    /* 延迟的 4 秒里用户可能刚点了「不再通知 / 七天不提醒 / 跳过」，发送前按最新设置再过滤一次 */
    const now = getSettings()
    if (now.updateNotify === 'never') return
    if (now.updateSnoozeUntil && now.updateSnoozeUntil > Date.now()) return
    const result = await checkForUpdate(6000, now.updateChannel ?? 'auto')
    if (!result.ok || !result.newer) return
    if (now.updateSkipVersion && now.updateSkipVersion === result.latest) return
    if (now.updateSnoozeUntil && now.updateSnoozeUntil > Date.now()) return
    if (!mainWindow || mainWindow.isDestroyed()) return
    mainWindow.webContents.send('app:update-available', result)
  }


  /* ---------- 打开文件 ---------- */

  /** 弹系统文件选择框 */
  ipcMain.handle('pdf:pick', async () => {
    const result = await dialog.showOpenDialog(mainWindow ?? undefined!, {
      title: '打开 PDF',
      filters: [
        { name: 'PDF 与图片', extensions: ['pdf', ...IMAGE_DIALOG_EXTS] },
        { name: 'PDF 文档', extensions: ['pdf'] },
        { name: '图片', extensions: [...IMAGE_DIALOG_EXTS] }
      ],
      properties: ['openFile']
    })
    if (result.canceled || result.filePaths.length === 0) return null
    return openFileInWindow(result.filePaths[0])
  })

  /** 打开指定路径（最近列表、拖放都会用到） */
  ipcMain.handle('pdf:open-path', (_e, filePath: string) => openFileInWindow(filePath))

  /* ---------- 分屏对比参考窗 ---------- */

  /**
   * 给右侧参考窗选文件。
   * 只选、只登记协议权限，不调用 openFileInWindow —— 后者会往主阅读区
   * 推送 pdf:open 并多开一个标签（从参考窗选文件不该顶掉左边正在看的文档）。
   */
  ipcMain.handle('compare:pick', async () => {
    const picked = await dialog.showOpenDialog(mainWindow ?? undefined!, {
      title: '选择对比 PDF',
      filters: [{ name: 'PDF 文档', extensions: ['pdf'] }],
      properties: ['openFile']
    })
    const chosen = picked.canceled ? '' : picked.filePaths[0] ?? ''
    if (!chosen) return { ok: false, canceled: true }
    const abs = resolve(chosen)
    if (extname(abs).toLowerCase() !== '.pdf' || !existsSync(abs)) {
      return { ok: false, error: '请选择一份 PDF 文件' }
    }
    allowDocPath(abs)
    return { ok: true, path: abs }
  })

  /** 登记一份对比文件路径（拖放 / 上次记住的路径），只放行本地存在的 PDF */
  ipcMain.handle('compare:allow', (_e, filePath: unknown) => {
    if (typeof filePath !== 'string' || !filePath.trim()) return false
    const abs = resolve(filePath)
    if (extname(abs).toLowerCase() !== '.pdf' || !existsSync(abs)) return false
    allowDocPath(abs)
    return true
  })

  /*
   * 新建空白 PDF（2026-10-24，用户提的「没法新建空白 pdf」）。
   *
   * 只做「一叠白纸」：页数 / 纸张 / 方向 / 底色。生成后落在 userData 的
   * untitled 目录里，当普通文档打开；要留存就用「导出 PDF」另存为。
   */
  ipcMain.handle('pdf:create-blank', async (_e, spec: unknown) => {
    try {
      const parsed = normalizeBlankSpec(spec)
      const filePath = await createBlankPdf(parsed)
      const opened = await openFileInWindow(filePath)
      if (!opened.ok) return opened
      return { ...opened, blank: true as const, pages: parsed.pages }
    } catch (error) {
      return { ok: false as const, error: `新建失败：${String(error)}` }
    }
  })

  /* ---------- 页面结构编辑：插入空白页 / 删除本页 ---------- */

  ipcMain.handle('pdf:page-insert-blank', async (_e, filePath: string, index: number) => {
    const result = await insertBlankPage(filePath, index)
    if (!result.ok) return result
    return result
  })

  ipcMain.handle('pdf:page-delete', async (_e, filePath: string, index: number) => {
    const result = await deletePage(filePath, index)
    if (!result.ok) return result
    return result
  })

  /* ---------- 阅读区背景图 ---------- */

  ipcMain.handle('app:pick-background', async () => {
    if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, error: '窗口未就绪' }
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: '选择阅读区背景图片',
      properties: ['openFile'],
      filters: [
        { name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'avif', 'bmp', 'gif', 'svg'] }
      ]
    })
    if (picked.canceled || picked.filePaths.length === 0) return { ok: false, canceled: true }

    const source = picked.filePaths[0]
    const ext = extname(source).toLowerCase() || '.png'
    const dir = join(app.getPath('userData'), 'backgrounds')
    mkdirSync(dir, { recursive: true })
    const target = join(dir, `reader-bg${ext}`)
    try {
      copyFileSync(source, target)
      // 换格式时删掉上一张，避免 userData 里越堆越多
      for (const old of readdirSync(dir)) {
        if (old !== basename(target)) rmSync(join(dir, old), { force: true })
      }
      return { ok: true, path: target }
    } catch (error) {
      return { ok: false, error: `保存背景图失败：${String(error)}` }
    }
  })


  /* ---------- 设置 ---------- */

  ipcMain.handle('pdf:settings-get', () => getSettings())
  /*
   * 首启向导的保存通道。
   * 单独开一个 handler 而不是复用 pdf:settings-patch，是因为它还要负责
   * 「写完之后关掉向导窗口、把主窗口建起来」这一步副作用。
   */
  /*
   * 渲染层异常上报。
   *
   * 渲染进程里 window.onerror / unhandledrejection 抓到的错误，
   * 通过这里落到同一个 crash.log —— 否则渲染层崩溃在打包版里什么都不留。
   * 只收 message / stack / 来源，不收文档内容。
   */
  ipcMain.handle('app:report-error', (_e, payload: unknown) => {
    try {
      const p = (payload ?? {}) as Record<string, unknown>
      crashLog('renderer-' + String(p['kind'] ?? 'error'), {
        message: String(p['message'] ?? ''),
        stack: String(p['stack'] ?? ''),
        source: String(p['source'] ?? ''),
        line: Number(p['line'] ?? 0) || 0
      })
    } catch {
      /* 日志失败不影响渲染层 */
    }
    return true
  })

  /* 设置页要展示「日志在哪」，顺便给字节数，方便判断有没有内容 */
  ipcMain.handle('app:crash-log', () => ({ path: crashLogPath(), bytes: crashLogBytes() }))
  ipcMain.handle('app:onboarding-apply', (_e, patch: Record<string, unknown>) => {
    const next = patchSettings(patch as never)
    if (next.onboarded) finishOnboarding()
    return next
  })

  ipcMain.handle('pdf:settings-patch', (_e, patch: Record<string, unknown>) => {
    const next = patchSettings(patch as never)
    // 主题变化时同步窗口底色，避免加载瞬间闪白
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setBackgroundColor(themeWindowBackground(next.theme))
    }
    return next
  })

  /* ---------- 最近打开 ---------- */

  ipcMain.handle('pdf:recent', () => getRecent())
  ipcMain.handle('pdf:recent-push', (_e, entry: { path: string; name: string; page: number }) => {
    /*
     * 图片是「原图 → 临时 PDF」打开的，渲染层手里只有临时 PDF 的路径，
     * 于是最近列表会记成 IMG_2026-ab12cd34.pdf。这里查一下图片元数据，
     * 有就用原文件名覆盖——最近文件列表也就显示 IMG_2026.jpg 了。
     */
    const meta = getImageMeta(entry.path)
    return pushRecent(meta ? { ...entry, name: meta.originalName } : entry)
  })

  /* ---------- 阅读位置 ---------- */

  ipcMain.handle('pdf:position-get', (_e, filePath: string) => readLastPosition(filePath))
  ipcMain.handle('pdf:position-set', (_e, filePath: string, page: number) =>
    writeLastPosition(filePath, page)
  )

  /* ---------- 批注 ---------- */

  /*
   * ---------- 批注 ----------
   *
   * 按需求**不做持久化**：批注只活在当前这次运行的会话里，
   * 关掉程序即清空，也不会在 PDF 旁边生成任何额外文件。
   *
   * 因此这些通道不再读写磁盘，只回显渲染层传来的数据 ——
   * 保留通道是为了不改动渲染层结构（它仍按「有后端」的方式调用），
   * 以后若恢复持久化，改这里即可。
   */
  /*
   * ---------- 批注持久化 ----------
   *
   * ★ 2026-11-09 审计 P1-4：这里原先全是「返回空数组」的桩函数，
   *   而 README 三处承诺「批注随文档自动保存、异常退出后可恢复」。
   *   实际是崩溃/断电/误关窗 = 全部手写笔迹消失，这是本应用最高频的数据丢失。
   *
   *   现在按文档路径的 sha1 存到 userData/annos/<hash>.json，写入走
   *   临时文件 + rename，避免写一半断电留下半截 JSON。
   */
  const annoFile = (filePath: string): string => {
    const key = createHash('sha1').update(resolve(filePath).toLowerCase()).digest('hex').slice(0, 16)
    return join(app.getPath('userData'), 'annos', key + '.json')
  }

  const readAnnos = (filePath: string): Annotation[] => {
    try {
      const file = annoFile(filePath)
      if (!existsSync(file)) return []
      const data = JSON.parse(readFileSync(file, 'utf8')) as { items?: Annotation[] }
      return Array.isArray(data.items) ? data.items : []
    } catch {
      return []
    }
  }

  const writeAnnos = (filePath: string, items: Annotation[]): boolean => {
    try {
      const file = annoFile(filePath)
      mkdirSync(dirname(file), { recursive: true })
      const tmp = file + '.tmp'
      writeFileSync(tmp, JSON.stringify({ file: basename(filePath), savedAt: Date.now(), items }))
      renameSync(tmp, file)
      return true
    } catch (error) {
      crashLog('anno-save-failed', error as Error)
      return false
    }
  }

  ipcMain.handle('pdf:anno-list', (_e, filePath: string) =>
    typeof filePath === 'string' && filePath ? readAnnos(filePath) : []
  )

  ipcMain.handle('pdf:anno-add', (_e, filePath: string, item: Annotation) => {
    const next = [...readAnnos(filePath), item]
    writeAnnos(filePath, next)
    return next
  })
  ipcMain.handle(
    'pdf:anno-update',
    (_e, filePath: string, id: string, patch: Partial<Annotation>) => {
      const next = readAnnos(filePath).map((a) => (a.id === id ? { ...a, ...patch } : a))
      writeAnnos(filePath, next)
      return next
    }
  )
  ipcMain.handle('pdf:anno-remove', (_e, filePath: string, id: string) => {
    const next = readAnnos(filePath).filter((a) => a.id !== id)
    writeAnnos(filePath, next)
    return next
  })
  ipcMain.handle('pdf:anno-clear', (_e, filePath: string) => {
    writeAnnos(filePath, [])
    return []
  })

  /* 全量覆盖：渲染层撤销/重做后一次性同步，避免逐条 IPC */
  ipcMain.handle('pdf:anno-replace', (_e, filePath: string, items: Annotation[]) => {
    if (typeof filePath !== 'string' || !filePath) return []
    const list = Array.isArray(items) ? items : []
    writeAnnos(filePath, list)
    return list
  })

  /* ---------- 窗口控制（自绘标题栏需要） ---------- */

  /** 取发起 IPC 的窗口（多窗口时按发送者定位，单窗口时回落到主窗口） */
  const senderWindow = (event: { sender: Electron.WebContents }): BrowserWindow | null =>
    BrowserWindow.fromWebContents(event.sender) ?? mainWindow

  ipcMain.handle('win:minimize', (event) => senderWindow(event)?.minimize())
  ipcMain.handle('win:toggle-maximize', (event) => {
    const win = senderWindow(event)
    if (!win) return false
    if (win.isMaximized()) win.unmaximize()
    else win.maximize()
    return win.isMaximized()
  })
  ipcMain.handle('win:close', (event) => {
    // 诊断：确认「窗口自己关闭」是否来自渲染层的关闭按钮调用
    console.log('[pdf] 收到 win:close 请求（渲染层标题栏关闭按钮）')
    senderWindow(event)?.close()
  })
  ipcMain.handle('win:is-maximized', (event) => senderWindow(event)?.isMaximized() ?? false)
  ipcMain.handle('win:set-fullscreen', (event, on: unknown) => {
    const win = senderWindow(event)
    if (!win || win.isDestroyed()) return false
    const next = Boolean(on)
    if (win.isFullScreen() !== next) win.setFullScreen(next)
    return win.isFullScreen()
  })
  ipcMain.handle('win:toggle-fullscreen', (event) => {
    const win = senderWindow(event)
    if (!win || win.isDestroyed()) return false
    const next = !win.isFullScreen()
    win.setFullScreen(next)
    return next
  })
  ipcMain.handle('win:is-fullscreen', (event) => senderWindow(event)?.isFullScreen() ?? false)


  /* ---------- 关闭请求（有未保存编辑时先问渲染层） ---------- */

  /**
   * 渲染层把「当前是否有未保存的编辑」同步过来。
   *
   * 主进程不解析编辑内容，只存一个布尔 —— 关窗口时据此决定
   * 是直接关，还是先问渲染层（保存 / 不保存 / 取消）。
   */
  ipcMain.on('doc:dirty', (_e, dirty: unknown) => {
    hasUnsavedEdits = dirty === true
  })

  /** 渲染层问完用户后，用这个通道真正关窗 */
  ipcMain.handle('win:force-close', () => {
    allowClose = true
    hasUnsavedEdits = false
    mainWindow?.close()
  })

  /* ---------- 退出应用 ---------- */
  /**
   * 渲染层的「退出应用」按钮（已弹确认框）走这里。
   *
   * 用 app.quit() 而不是 mainWindow.close()：
   *   quit 会触发 before-quit，让我们有机会在真正退出前
   *   把阅读位置等数据落盘；close 只是关窗口，
   *   若还有隐藏窗口未关，进程可能不退出。
   */
  /*
   * ---------- 退出应用（原生确认对话框）----------
   *
   * ★ 为什么必须是**原生**对话框，不能用渲染层自己画的浮层
   *   渲染层的浮层（RightRail 里那个 ExitConfirm）是 DOM 节点：
   *     · 不进任务栏、Alt+Tab 切不到；
   *     · 主窗口被遮挡或最小化时用户根本看不见它，
   *       点了「退出应用」像是没反应；
   *     · 与 Windows 原生确认框观感不一致。
   *   dialog.showMessageBox 挂在 mainWindow 上就是**模态子窗口**，
   *   一定浮在阅读器之上，不存在「看不见」的情况。
   *
   * ★ defaultId / cancelId 都取 0（取消）
   *   回车和 Esc 都落到「取消」，避免用户手快一下回车就把程序退了。
   *
   * ★ 隐藏模式（自动化测试）下直接退出，不弹框
   *   测试进程里弹一个模态框会**卡住主进程**，而且没人点它，
   *   最后只能强杀 —— 那正是「测试把用户前台搞乱」的典型来源。
   *   所以 --hidden 时跳过确认，语义仍然正确（本来就是请求退出）。
   *
   * 用 app.quit() 而不是 mainWindow.close()：
   *   quit 会触发 before-quit，让我们有机会在真正退出前
   *   把阅读位置等数据落盘；close 只是关窗口，
   *   若还有隐藏窗口未关，进程可能不退出。
   */
  ipcMain.handle('app:quit', async () => {
    console.log('[pdf] 收到 app:quit 请求（渲染层「退出应用」按钮）')

    if (HIDDEN_MODE && !DIALOG_PROBE) {
      console.log('[pdf] 隐藏模式：跳过退出确认，直接退出')
      app.quit()
      return true
    }

    /*
     * 有未保存的编辑（涂白/文字/图片等覆盖式编辑还没导出）时，
     * 主进程不自己弹框 —— 因为「保存」必须在渲染层跑导出（要 pdf.js 文档对象），
     * 只有渲染层知道怎么保存。这里把决定权交回去，用户选完会调 app:quit-now。
     */
    if (hasUnsavedEdits) {
      console.log('[pdf] 有未保存编辑，交给渲染层问「保存/不保存/取消」')
      mainWindow?.webContents.send('win:quit-request')
      return false
    }

    const { response } = await dialog.showMessageBox(mainWindow ?? undefined!, {
      type: 'warning',
      buttons: ['取消', '退出应用'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      title: '退出应用',
      message: '确定要退出秋夕-PDF阅读器吗？',
      detail: '批注和笔迹不会保存，退出后即清空。'
    })

    if (response === 1) {
      console.log('[pdf] 用户确认退出')
      app.quit()
    } else {
      console.log('[pdf] 用户在确认框里选了取消')
    }
    return true
  })

  /**
   * 渲染层问完用户「保存 / 不保存 / 取消」后，真的要退出时调这里。
   *
   * 单独开一个通道而不是复用 app:quit：那样会又弹一次确认框 ——
   * 用户刚选完「不保存退出」，紧接着再被问一次「确定退出吗」很荒谬。
   */
  ipcMain.handle('app:quit-now', () => {
    console.log('[pdf] 渲染层确认退出，正在退出')
    app.quit()
    return true
  })

  /**
   * 「有未保存的编辑」三选一确认框（保存为 PDF / 不保存 / 取消）。
   *
   * 放在主进程弹原生框，和「退出应用」的确认保持一致：
   *   · 一体机上原生框比自绘弹窗更省事，也不怕被页面样式影响；
   *   · 渲染层只需要 await 一个字符串，不用维护一套模态状态机。
   * 返回 'save' | 'discard' | 'cancel'。
   */
  ipcMain.handle('doc:confirm-unsaved', async (_e, fileName: unknown) => {
    const name = typeof fileName === 'string' && fileName ? fileName : '当前文档'
    const { response } = await dialog.showMessageBox(mainWindow ?? undefined!, {
      type: 'question',
      buttons: ['保存为 PDF', '不保存', '取消'],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
      title: '还有编辑没有导出',
      message: `《${name}》有编辑内容还没有导出成 PDF`,
      detail:
        '涂白、文字框、图片、图形只存在于这次阅读中，退出后就会丢失。\n' +
        '「保存为 PDF」会另存为一份新文件（原文件不会被修改）。'
    })
    return response === 0 ? 'save' : response === 1 ? 'discard' : 'cancel'
  })

  /* ---------- 渲染诊断日志 ---------- */

  /**
   * 渲染层往诊断日志追加一行。
   *
   * 用 send（不等回执）而不是 invoke：诊断是「尽力而为」的旁路，
   * 绝不能因为写日志让渲染层的滑动/渲染多等一个 IPC 往返。
   * 长度上限是防呆（正常一条记录几百字节）。
   */
  ipcMain.on('diag:log', (_e, line: unknown) => {
    if (typeof line !== 'string' || line.length === 0 || line.length > 4000) return
    diagLine(line)
  })

  /**
   * 运行期开关原生对话框探针（**仅测试挂钩开启时可用**）。
   *
   * 为什么要有它：`--hidden` 默认跳过原生框，而「框到底弹不弹得出来」
   * 是用户报过的缺陷点，必须能单独验一次；但如果整轮套件都带着它，
   * 「点退出就退出」这类判据会集体失真，而且弹出来的模态框一旦没人关
   * 就会把主进程卡死、后续用例全部 CDP 超时。
   * 所以做成「谁要验，谁自己开、验完关」。
   */
  ipcMain.handle('diag:set-dialog-probe', (_e, value: unknown) => {
    if (!process.argv.includes('--test-hooks')) {
      console.warn('[pdf] 拒绝了运行期探针开关：未带 --test-hooks')
      return false
    }
    DIALOG_PROBE = value === true
    console.log(`[pdf] 原生对话框探针 → ${DIALOG_PROBE ? '开启' : '关闭'}`)
    return DIALOG_PROBE
  })

  /** 诊断模式下，渲染层可以问「开了没 / 日志在哪」，便于界面上提示用户 */
  ipcMain.handle('diag:info', () => ({
    启用: diagEnabled(),
    日志: diagLogPath(),
    标记: diagMarkerPath()
  }))

  /* ---------- 关于面板 / 标签页标题 ---------- */

  /** 「关于」里的版本号取自 package.json，避免界面里硬编码一个会过期的号 */
  /*
 * 「默认应用」入口：Windows 10/11 不允许安装器直接改写 UserChoice，
 * 只能把用户送到系统设置页让他自己点一次（见 installer.nsh.in 的
 * Capabilities 注册）。这里只负责打开设置页，不改任何注册表。
 */
/* ---------- 文件关联 / 开机自启（WPS 那套：勾了就静默接管） ---------- */
ipcMain.handle('assoc:list', () => ({ exts: ASSOC_EXTS, current: getSettings().associatedExts ?? [] }))
ipcMain.handle('assoc:apply', (_e, exts: unknown) => {
  const list = Array.isArray(exts) ? exts.map((x) => String(x)) : []
  const result = applyAssociations(list)
  if (result.ok) patchSettings({ associatedExts: result.applied })
  return result
})
ipcMain.handle('assoc:autostart', (_e, on: unknown) => {
  const enabled = Boolean(on)
  const result = setAutoStart(enabled)
  if (result.ok) patchSettings({ autoStart: enabled })
  return { ...result, on: isAutoStartOn() }
})
ipcMain.handle('assoc:autostart-state', () => isAutoStartOn())

/* 更新包下完先登记，退出时静默装 */
/* 渲染层同步「有没有未导出的批注」：静默安装前要看这个，别把没导出的东西装没了 */
ipcMain.handle('app:update-dirty', (_e, dirty: unknown) => {
  hasUnsavedWork = Boolean(dirty)
  return true
})
/* 更新改为官网手动下载（26B1V01）；旧的「退出时静默安装」通道已停用 */
ipcMain.handle('app:update-stage', (_e, path: unknown) => {
  /*
   * ★ 安全审计 P0：原先只校验 .exe 后缀，渲染层可让任意程序在退出时被 /S 静默安装。
   *   现在只接受 userData/updates 内的文件；before-quit 执行前再校验一次。
   */
  void path
  /* 26B1V01 起不再支持退出时静默安装：更新一律走官网手动下载安装 */
  return { ok: false, error: '当前版本不再由程序安装更新，请前往官网下载页手动下载' }
})
/**
 * 打开网址（PDF 里的外部链接）。
 *
 * ★ 审计 P3：PDF 内链点了没反应，用户以为软件坏了。
 *   只放行 http/https —— file:/ms-settings:/search-ms: 这些交给 shell
 *   就是任意本地文件或系统设置被打开，等于把 shell 借给渲染层。
 */
ipcMain.handle('app:orphan-uninstall-list', () => listOrphanUninstallEntries())
ipcMain.handle('app:orphan-uninstall-clean', () => cleanOrphanUninstallEntries())
/* ---------- 把标签页拆成独立新窗口（26B1V01） ---------- */
ipcMain.handle('app:detach-window', (_e, filePath: unknown, page: unknown) => {
  if (typeof filePath !== 'string' || !filePath) return false
  let abs: string
  try {
    abs = resolve(filePath)
  } catch {
    return false
  }
  if (!existsSync(abs)) return false
  const pageNo = Math.max(1, Math.round(Number(page) || 1))
  const args = app.isPackaged
    ? [abs, DETACHED_FLAG, `--page=${pageNo}`]
    : [app.getAppPath(), abs, DETACHED_FLAG, `--page=${pageNo}`]
  for (const flag of ['--no-sandbox', '--test-hooks', '--disable-gpu']) {
    if (process.argv.includes(flag)) args.push(flag)
  }
  try {
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, QX_DETACHED_WINDOW: '1' }
    })
    child.unref()
    return true
  } catch (error) {
    crashLog('detach-window-failed', String(error))
    return false
  }
})

ipcMain.handle('app:open-url', async (_e, url: unknown) => {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
    crashLog('open-url-blocked', String(url).slice(0, 120))
    return { ok: false, error: '只支持 http/https 链接' }
  }
  try {
    await shell.openExternal(url)
    return { ok: true }
  } catch (error) {
    return { ok: false, error: String(error) }
  }
})

ipcMain.handle('app:open-default-apps', async () => {
  if (process.platform !== 'win32') return { ok: false, error: '仅 Windows 支持在系统设置中修改默认应用' }
  try {
    await shell.openExternal('ms-settings:defaultapps')
    return { ok: true }
  } catch (error) {
    return { ok: false, error: String(error) }
  }
})
}
}
