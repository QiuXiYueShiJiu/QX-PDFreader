// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * HTML 安装器 / 卸载器模式（26B1V02）。
 *
 * ── 运行方式 ────────────────────────────────────────────────
 *   · 安装：自制 NSIS 引导外壳（只负责解压与拉起，不显示任何界面）把
 *     win-unpacked 解到临时目录后，以 `--installer-mode --source=<临时目录>`
 *     启动本程序；窗口加载渲染层的安装页面（HTML/CSS/JS）。
 *   · 卸载：卸载注册表项的 UninstallString 指向
 *     `QXPDFreader.exe --uninstall`；非管理员时用 PowerShell RunAs
 *     以 `--uninstall-elevated` 重新拉起自己。
 *
 * ── 为什么安装器就是主程序本身 ──────────────────────────────
 *   不用再塞第二套 Electron 运行时（那会让安装包多出约 100MB），
 *   界面也复用同一份 Chromium 与渲染层；安装/卸载 IPC 只在这个分支注册。
 */

import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { copyFile, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { execFile, spawn } from 'node:child_process'
import { dirname, join, normalize, resolve } from 'node:path'
import { promisify } from 'node:util'
import { request as httpsRequest } from 'node:https'
import {
  APP_NAME,
  DEFAULT_INSTALL_DIR,
  EXE_NAME,
  FEEDBACK_URL,
  LEGACY_EXE_NAME,
  PUBLISHER,
  UNINSTALL_KEY,
  UNINSTALL_KEY_HKCU,
  buildRegFile,
  buildRegistryPsScript,
  buildSelfDeleteVbs,
  buildShortcutPsScript,
  buildUninstallValues,
  encodePowerShell,
  installDirUninstallLinkName,
  installDirUninstallerPath,
  startMenuLinkName,
  startMenuUninstallLinkName,
  type UninstallRegistryValue
} from './installer-entries'

const execFileAsync = promisify(execFile)


export interface InstallerModeOptions {
  uninstall: boolean
  uninstallElevated: boolean
  source: string
}

interface Progress {
  stage: string
  percent?: number
  text?: string
  done?: number
  total?: number
}

let installerWindow: BrowserWindow | null = null
let busy = false
/** 启动时缓存的展示版本号：安装过程中源文件会被移走，之后不能再读 app.asar */
let cachedVersion = ''

/** 统一提取错误文本（错误对象 / 字符串） */
function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 安装器操作日志路径（%TEMP%\QX-PDFreader-installer.log）。
 *
 * 26B1V04：上一版在用户机器上「依旧没有卸载程序」，但本机无法复现 Windows 环境；
 * 把每一步快捷方式 / 注册表写入的结果（含失败原因与回读结果）都落盘，
 * 下次再出问题能直接看日志定位，而不是只能凭猜测。
 */
function installerLogPath(): string {
  try {
    return join(app.getPath('temp'), 'QX-PDFreader-installer.log')
  } catch {
    return ''
  }
}

/** 写一行安装日志（同时输出到主进程控制台；失败不影响安装流程） */
function ilog(message: string): void {
  try {
    console.log(`[installer] ${message}`)
  } catch {
    /* 忽略 */
  }
  try {
    const file = installerLogPath()
    if (file) appendFileSync(file, `[${new Date().toISOString()}] ${message}\r\n`, 'utf8')
  } catch {
    /* 日志失败不影响安装 */
  }
}

/** 系统目录下的工具完整路径（避免 PATH 被精简/重定向时找不到 reg.exe 等） */
function systemExe(name: string): string {
  const root = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'
  return join(root, 'System32', name)
}

interface RunResult {
  ok: boolean
  stdout: string
  stderr: string
}

/** 异步执行外部工具并收集输出；任何失败都转成 { ok: false } 而不抛错 */
async function runCommand(exe: string, args: string[], timeout = 8000): Promise<RunResult> {
  try {
    const result = (await execFileAsync(exe, args, {
      windowsHide: true,
      timeout,
      encoding: 'utf8'
    })) as unknown as { stdout?: string | Buffer; stderr?: string | Buffer }
    return {
      ok: true,
      stdout: String(result.stdout ?? ''),
      stderr: String(result.stderr ?? '')
    }
  } catch (error) {
    const e = error as { stdout?: string | Buffer; stderr?: string | Buffer; message?: string }
    return {
      ok: false,
      stdout: String(e?.stdout ?? ''),
      stderr: String(e?.stderr ?? e?.message ?? errText(error))
    }
  }
}

/** 执行一段 PowerShell 脚本（UTF-16LE Base64 传入，中文/引号不会被代码页或转义搞坏） */
async function runPowerShell(script: string, timeout = 25000): Promise<boolean> {
  const res = await runCommand(
    systemExe('WindowsPowerShell\\v1.0\\powershell.exe'),
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-EncodedCommand',
      encodePowerShell(script)
    ],
    timeout
  )
  if (!res.ok) ilog(`PowerShell 执行失败：${res.stderr.trim().slice(0, 300)}`)
  return res.ok
}

/** 读取展示型版本号（26B1V02）：package.json.buildVersion 优先，兼容 build-info.json */
function displayVersion(): string {
  if (cachedVersion) return cachedVersion
  try {
    const pkg = JSON.parse(readFileSync(join(app.getAppPath(), 'package.json'), 'utf8')) as {
      buildVersion?: string
      version?: string
    }
    if (pkg.buildVersion) return String(pkg.buildVersion)
    if (pkg.version) return String(pkg.version)
  } catch {
    /* 继续尝试 build-info */
  }
  try {
    const info = JSON.parse(readFileSync(join(process.resourcesPath, 'build-info.json'), 'utf8')) as {
      buildVersion?: string
      version?: string
    }
    return String(info.buildVersion ?? info.version ?? '')
  } catch {
    return ''
  }
}

function sendProgress(p: Progress): void {
  if (installerWindow && !installerWindow.isDestroyed()) {
    installerWindow.webContents.send('installer:progress', p)
  }
}

interface SourceFile {
  /** 相对源目录的路径 */
  rel: string
  /** 字节数，用于按体积计算进度 */
  size: number
}

/** 递归列出源目录里的全部文件（相对路径 + 大小），用于移动与进度统计 */
async function listFiles(root: string, prefix = ''): Promise<SourceFile[]> {
  const out: SourceFile[] = []
  const entries = await readdir(join(root, prefix), { withFileTypes: true })
  for (const entry of entries) {
    const rel = prefix ? `${prefix}\\${entry.name}` : entry.name
    if (entry.isDirectory()) out.push(...(await listFiles(root, rel)))
    else if (entry.isFile()) {
      const info = await stat(join(root, rel)).catch(() => null)
      out.push({ rel, size: info?.size ?? 0 })
    }
  }
  return out
}

/** 异步执行 reg.exe；失败静默返回 false（注册表写入/删除都容忍单项失败） */
async function reg(args: string[], timeout = 8000): Promise<boolean> {
  return (await runCommand(systemExe('reg.exe'), args, timeout)).ok
}

/**
 * 创建快捷方式（26B1V04 加固）。
 *
 * 三道保障：
 *   ① Electron `shell.writeShortcutLink`（已有同名文件时用 replace，否则 create）；
 *   ② 再试一次另一种操作（create / replace），避免「文件已存在」或首次建链失败；
 *   ③ 都失败时改用 PowerShell WScript.Shell（UTF-16LE -EncodedCommand，中文路径/参数安全）。
 * 每次结果写日志，最终以「.lnk 文件确实存在」为成功判据。
 */
async function createShortcut(
  linkPath: string,
  target: string,
  cwd: string,
  args?: string,
  description?: string
): Promise<boolean> {
  try {
    mkdirSync(dirname(linkPath), { recursive: true })
  } catch (error) {
    ilog(`创建快捷方式目录失败 ${dirname(linkPath)}：${errText(error)}`)
  }
  const options = {
    target,
    cwd,
    ...(args ? { args } : {}),
    description: description ?? `${APP_NAME} ${displayVersion()}`,
    icon: target,
    iconIndex: 0
  }
  const operations = existsSync(linkPath)
    ? (['replace', 'create'] as const)
    : (['create', 'replace'] as const)
  for (const operation of operations) {
    try {
      const written = shell.writeShortcutLink(linkPath, operation, options)
      if (written && existsSync(linkPath)) {
        ilog(`快捷方式已创建（${operation}）：${linkPath}`)
        return true
      }
      ilog(`writeShortcutLink(${operation}) 返回 ${String(written)}：${linkPath}`)
    } catch (error) {
      ilog(`writeShortcutLink(${operation}) 抛错 ${linkPath}：${errText(error)}`)
    }
  }
  const psOk = await runPowerShell(
    buildShortcutPsScript({ linkPath, target, cwd, args, description, icon: target })
  )
  if (psOk && existsSync(linkPath)) {
    ilog(`快捷方式已创建（PowerShell）：${linkPath}`)
    return true
  }
  ilog(`快捷方式创建失败（所有方式均未生成文件）：${linkPath}`)
  return false
}

function desktopShortcutPath(): string {
  return join(app.getPath('desktop'), `${APP_NAME}.lnk`)
}

/** 开始菜单里的产品文件夹（程序 + 卸载两个快捷方式同放一处） */
function startMenuDir(): string {
  return join(
    app.getPath('appData'),
    'Microsoft',
    'Windows',
    'Start Menu',
    'Programs',
    APP_NAME
  )
}

/** 开始菜单里的主程序快捷方式（新布局：产品文件夹内） */
function startMenuShortcutPath(): string {
  return join(startMenuDir(), startMenuLinkName())
}

/** 旧版本直接放在 Programs 根下的快捷方式：升级时顺手清掉 */
function legacyStartMenuShortcutPath(): string {
  return join(
    app.getPath('appData'),
    'Microsoft',
    'Windows',
    'Start Menu',
    'Programs',
    `${APP_NAME}.lnk`
  )
}

/** 开始菜单里的「卸载」快捷方式（带 --uninstall） */
function startMenuUninstallShortcutPath(): string {
  return join(startMenuDir(), startMenuUninstallLinkName())
}

/** 安装目录里的「卸载程序」快捷方式（带 --uninstall）：方便直接进目录找卸载入口 */
function installDirUninstallShortcutPath(installDir: string): string {
  return join(installDir, installDirUninstallLinkName())
}

/**
 * 覆盖安装 / 卸载前先结束占用旧程序文件的进程（26B1V05 重写）。
 *
 * 旧实现用 `taskkill /IM QXPDFreader.exe /F /FI "PID ne 1" /FI ...`：
 * 多个 /FI 过滤在部分 Windows 版本/环境下并不按预期组合，可能直接报「参数错误」
 * 导致一个旧进程都没结束，甚至可能把安装器/卸载器自己的子进程杀掉。
 * 26B1V05 改成 PowerShell 枚举进程后按 PID 排除本进程树，再逐个 Stop-Process：
 *   · 安装器：排除自己的 renderer / GPU / utility 子进程；
 *   · 卸载器：排除自己整棵进程树，结束用户还开着的阅读器进程。
 * 同时清理旧版中文名 exe 进程与守护进程 QiuXiGuard.exe。
 */
async function stopRunningApp(_installedExe: string): Promise<void> {
  if (process.platform !== 'win32') return
  try {
    await runCommand(systemExe('taskkill.exe'), ['/IM', 'QiuXiGuard.exe', '/F'], 4000)
    const ownPids = new Set<number>([process.pid])
    try {
      for (const metric of app.getAppMetrics()) ownPids.add(metric.pid)
    } catch {
      /* 拿不到指标时至少排除主进程 */
    }
    const ownList = [...ownPids].join(',')
    const script = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      `$own = @(${ownList})`,
      "Get-Process | Where-Object { ($_.ProcessName -ieq 'QXPDFreader' -or $_.ProcessName -ieq '秋夕-PDF阅读器') -and ($own -notcontains $_.Id) } | ForEach-Object { Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue }"
    ].join('\r\n')
    const stopped = await runPowerShell(script, 12000)
    ilog(`结束占用程序文件的旧进程：PowerShell ${stopped ? '成功' : '失败'}（排除本进程树 PID ${ownList}）`)
    await new Promise((r) => setTimeout(r, 700))
  } catch {
    /* 没有运行中的旧进程很正常 */
  }
}

/**
 * 修正安装目录的 NTFS 权限（26B1V02）。
 *
 * ── 为什么必须做 ──────────────────────────────────────────────
 *   新版安装器把文件从 `%TEMP%\nsXXXX.tmp\app` 复制到安装目录。
 *   在 Windows 8 及以上，CopyFile 会把源文件的安全描述符一并带过来：
 *   源文件继承自「解压安装包的那个账户」的临时目录 ACL（通常只含
 *   Administrators / SYSTEM / 那个账户）。一旦 UAC 抬升用的是另一个
 *   管理员账户（或普通用户以管理员凭据安装），复制出来的
 *   QXPDFreader.exe / DLL 对当前交互用户就是「拒绝访问」，
 *   双击启动会直接弹「应用程序无法正常启动(0xc0000022)」。
 *   安装完统一 /reset 让权限重新从 Program Files 继承（Users 读取和执行），
 *   再显式给 Users 读写执行权限，保证任何登录账户都能启动。
 */
async function normalizeInstallPermissions(targetDir: string): Promise<void> {
  if (process.platform !== 'win32') return
  try {
    /* /reset：移除复制过来的显式 ACE，改为继承目标父目录（Program Files → Users RX） */
    await execFileAsync('icacls.exe', [targetDir, '/reset', '/T', '/C', '/Q'], {
      windowsHide: true,
      timeout: 60000
    }).catch(() => undefined)
    /* 显式授予 Users（SID 跨系统语言一致）读取和执行，避免任何继承异常 */
    await execFileAsync(
      'icacls.exe',
      [targetDir, '/grant', '*S-1-5-32-545:(OI)(CI)RX', '/T', '/C', '/Q'],
      { windowsHide: true, timeout: 60000 }
    ).catch(() => undefined)
  } catch {
    /* 权限调整失败不阻断安装，复制本身已成功 */
  }
}

/** 复制单个文件并在文件被占用/杀毒软件短暂锁定时重试，避免一次瞬态失败让安装中止 */
async function copyFileWithRetry(src: string, dest: string): Promise<void> {
  let lastError: unknown = null
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      await copyFile(src, dest)
      return
    } catch (error) {
      lastError = error
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 150 * (attempt + 1)))
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

/**
 * 把安装临时目录里的程序文件复制到目标目录（覆盖旧版本）。
 *
 * 26B1V02 修正：这里**只能复制，不能移动（rename）**。
 *   安装器界面本身就跑在临时目录里的那份程序中，之前为了省时间把源文件 rename
 *   到目标目录，会把正在运行的 resources/app.asar 直接搬走：一旦某一步失败
 *   （例如目标目录里的旧文件被占用），源目录已不完整，用户再点「开始安装」
 *   就会报 ENOENT ...\Temp\nsXXXX.tmp\app\resources\app.asar。
 *   改成只读复制后源目录始终保持完整，可以反复重试，也避免了运行中程序被拆空。
 *   为弥补复制耗时，采用 4 路并发并逐文件按体积汇报进度。
 */
async function installFiles(
  sourceDir: string,
  targetDir: string,
  onProgress: (done: number, total: number, processedBytes: number, totalBytes: number) => void
): Promise<{ files: number; bytes: number }> {
  /*
   * ★ 关键（26B1V02 修正 96% 处 ENOENT app.asar）：
   *
   * Electron 默认给 Node 的 fs 套了一层 asar 虚拟文件系统：路径里只要出现
   * `.asar`，就会被当成「asar 归档内部路径」处理，而不是磁盘上的普通文件。
   * 因此 fs.copyFile('...\resources\app.asar', dest) 根本不会去复制这个归档
   * 文件本身，而是到归档里找空路径，直接抛：
   *     ENOENT,  not found in ...\resources\app.asar
   * fs.stat 也会把它当目录、体积报成 0（所以按体积算的进度恰好卡在 app.asar
   * 附近停止，看起来像「到 96% 才出错」，其实是必然失败，重试也不会好）。
   *
   * process.noAsar = true 会临时关闭这层拦截，让 stat/readdir/copyFile 全部
   * 走真实文件系统；安装期间不加载任何 asar 内资源，结束后立刻恢复。
   * （本函数只做「临时目录 → 安装目录」的纯文件拷贝，不涉及 asar 虚拟路径。）
   */
  const prevNoAsar = process.noAsar
  process.noAsar = true
  try {
    await mkdir(targetDir, { recursive: true })
    const files = await listFiles(sourceDir)
    if (files.length === 0 || !existsSync(join(sourceDir, 'resources', 'app.asar'))) {
      throw new Error('安装源文件不完整（缺少 resources/app.asar），请关闭本窗口后重新运行安装包')
    }
    const totalBytes = Math.max(1, files.reduce((sum, item) => sum + item.size, 0))
    let bytes = 0
    let processed = 0
    let done = 0
    let lastPercent = -1

    const report = (force = false): void => {
      const percent = Math.min(96, Math.round((processed / totalBytes) * 96))
      if (!force && percent === lastPercent) return
      lastPercent = percent
      onProgress(done, files.length, processed, totalBytes)
    }

    let cursor = 0
    const worker = async (): Promise<void> => {
      while (cursor < files.length) {
        const index = cursor
        cursor += 1
        const file = files[index]
        const src = join(sourceDir, file.rel)
        const dest = join(targetDir, file.rel)
        await mkdir(dirname(dest), { recursive: true })
        try {
          await copyFileWithRetry(src, dest)
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          throw new Error(`写入 ${file.rel} 失败：${reason}`)
        }
        bytes += file.size
        processed += file.size
        done += 1
        report(done === files.length)
      }
    }

    const concurrency = Math.min(4, files.length)
    await Promise.all(Array.from({ length: concurrency }, () => worker()))
    return { files: done, bytes }
  } finally {
    process.noAsar = prevNoAsar
  }
}

/**
 * 判断卸载登记键下所有值是否都能回读（按值名逐个 `reg query`）。
 * 只认退出码：reg.exe 的标准输出受控制台代码页影响，中文可能乱码，不适合逐字比对。
 */
async function verifyUninstallValues(keyPath: string, values: UninstallRegistryValue[]): Promise<boolean> {
  for (const item of values) {
    if (!(await reg(['query', keyPath, '/v', item.name]))) {
      ilog(`回读失败：${keyPath} → ${item.name}`)
      return false
    }
  }
  return true
}

/** 方法一：写 UTF-16LE .reg 临时文件再 `reg import`（一次写完，中文不乱码） */
async function importUninstallRegFile(keyPath: string, values: UninstallRegistryValue[]): Promise<boolean> {
  let file = ''
  try {
    file = join(app.getPath('temp'), `qx-uninstall-${process.pid}-${Date.now()}.reg`)
    /* buildRegFile 已带 \ufeff BOM；以 utf16le 写出即标准「Windows Registry Editor Version 5.00」格式 */
    await writeFile(file, buildRegFile(keyPath, values), 'utf16le')
    const res = await runCommand(systemExe('reg.exe'), ['import', file], 15000)
    if (!res.ok) ilog(`reg import 失败（${keyPath}）：${res.stderr.trim().slice(0, 200)}`)
    return res.ok
  } catch (error) {
    ilog(`写 .reg 文件失败：${errText(error)}`)
    return false
  } finally {
    if (file) await rm(file, { force: true }).catch(() => undefined)
  }
}

/** 方法二：逐条 `reg add`（不在前面单独建空键：第一条 add 会自动创建键，少一次失败点） */
async function addUninstallValuesViaReg(
  keyPath: string,
  values: UninstallRegistryValue[]
): Promise<boolean> {
  let allOk = true
  for (const item of values) {
    const res = await runCommand(systemExe('reg.exe'), [
      'add',
      keyPath,
      '/v',
      item.name,
      '/t',
      item.type,
      '/d',
      item.value,
      '/f'
    ])
    if (!res.ok) {
      allOk = false
      ilog(`reg add ${item.name} 失败（${keyPath}）：${res.stderr.trim().slice(0, 160)}`)
    }
  }
  return allOk
}

/**
 * 写入 Windows「设置 → 应用 / 应用和功能」的卸载登记（26B1V04 重写）。
 *
 * 26B1V03 只用 `reg add` 并在 HKLM 失败时写 HKCU，但用户反馈仍然看不到卸载程序。
 * 现在对每个根键（先 HKLM，失败再 HKCU）依次尝试三种写法，并在每种写法后
 * **逐值回读验证**，任一方式让全部值都可读即算成功：
 *   ① 临时 .reg 文件 + `reg import`（UTF-16LE + BOM）；
 *   ② 逐条 `reg add`；
 *   ③ PowerShell `Set-ItemProperty`（UTF-16LE -EncodedCommand）。
 * 三种都不行才记录详细原因（写进日志并显示在安装完成页的警告里）。
 */
async function writeUninstallRegistry(
  targetDir: string,
  installedExe: string,
  bytes: number,
  version: string,
  uninstallerPath = ''
): Promise<string[]> {
  const warnings: string[] = []
  const values = buildUninstallValues({ targetDir, installedExe, bytes, version, uninstallerPath })
  const details: string[] = []

  for (const key of [UNINSTALL_KEY, UNINSTALL_KEY_HKCU]) {
    const label = key === UNINSTALL_KEY ? 'HKLM' : 'HKCU'
    /* 先清掉旧键，避免旧版本残留路径 / 值（清不掉也不影响后续写入） */
    await reg(['delete', key, '/f'])
    const tried: string[] = []

    if (await importUninstallRegFile(key, values)) {
      if (await verifyUninstallValues(key, values)) {
        ilog(`卸载登记已写入 ${label}（reg import）`)
        return warnings
      }
      tried.push('reg import 写入后回读不完整')
    } else {
      tried.push('reg import 失败')
    }

    if (await addUninstallValuesViaReg(key, values)) {
      if (await verifyUninstallValues(key, values)) {
        ilog(`卸载登记已写入 ${label}（reg add）`)
        return warnings
      }
      tried.push('reg add 写入后回读不完整')
    } else {
      tried.push('reg add 失败')
    }

    if (await runPowerShell(buildRegistryPsScript(key, values))) {
      if (await verifyUninstallValues(key, values)) {
        ilog(`卸载登记已写入 ${label}（PowerShell）`)
        return warnings
      }
      tried.push('PowerShell 写入后回读不完整')
    } else {
      tried.push('PowerShell 失败')
    }

    /* 该根键彻底失败：尽量清掉可能写了一半的项，避免设置里出现残缺条目 */
    await reg(['delete', key, '/f'])
    details.push(`${label}：${tried.join('，')}`)
    ilog(`卸载登记写入 ${label} 全部方式失败：${tried.join('，')}`)
  }

  warnings.push(
    `卸载登记写入失败（${details.join(' / ')}），安装日志：${installerLogPath() || '%TEMP%\\QX-PDFreader-installer.log'}`
  )
  return warnings
}

/** 发送卸载反馈（UTF-8 JSON），失败静默；最多等 8 秒 */
function postFeedback(text: string, source: string): Promise<boolean> {
  return new Promise((resolvePromise) => {
    try {
      const body = Buffer.from(JSON.stringify({ text, source }), 'utf8')
      const req = httpsRequest(
        FEEDBACK_URL,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': String(body.length),
            'User-Agent': 'QX-PDFreader-Uninstaller'
          },
          timeout: 10000
        },
        (res) => {
          res.resume()
          resolvePromise(Boolean(res.statusCode && res.statusCode < 400))
        }
      )
      req.on('timeout', () => {
        req.destroy()
        resolvePromise(false)
      })
      req.on('error', () => resolvePromise(false))
      req.write(body)
      req.end()
    } catch {
      resolvePromise(false)
    }
  })
}

async function removeDirQuiet(path: string): Promise<void> {
  try {
    await rm(path, { recursive: true, force: true, maxRetries: 2 })
  } catch {
    /* 用户配置/缓存被占用时不影响卸载继续 */
  }
}

async function removeIfExists(path: string): Promise<void> {
  try {
    await rm(path, { force: true })
  } catch {
    /* 忽略 */
  }
}

/** 卸载时用户数据目录候选（主目录 + 旧版本遗留名） */
function userDataCandidates(): string[] {
  const out: string[] = []
  try {
    const roaming = app.getPath('appData')
    out.push(
      join(roaming, '秋夕月拾旧-PDF阅读器'),
      join(roaming, '秋夕-PDF阅读器'),
      join(roaming, 'QXClass')
    )
    const local = process.env.LOCALAPPDATA || join(roaming, '..', 'Local')
    out.push(join(local, '秋夕月拾旧-PDF阅读器'), join(local, 'QiuxiPdfThumbs'))
  } catch {
    /* 忽略路径查询失败 */
  }
  return out
}

/**
 * 卸载后延迟删除安装目录：当前卸载器（以及 Uninstall.exe 启动器）正在运行，不能当场删自己。
 *
 * 26B1V08：改用 `wscript.exe //B` 无窗口运行临时 .vbs 脚本每秒重试删除，
 * 最多 60 次，目录消失后脚本自行退出并删除自身；不再调用 cmd / ping，
 * 彻底消除旧版卸载后连续弹出命令行黑框执行 ping 的问题。
 */
function scheduleSelfDelete(installDir: string): void {
  if (process.platform !== 'win32') return
  const dir = installDir.replace(/"/g, '')
  if (!dir) return
  const scriptPath = join(app.getPath('temp'), `qx-self-delete-${process.pid}-${Date.now()}.vbs`)
  try {
    /* UTF-16LE + BOM：安装目录可能含中文，wscript 需要 Unicode 才能正确读到路径 */
    writeFileSync(scriptPath, `\ufeff${buildSelfDeleteVbs(dir)}`, 'utf16le')
    const child = spawn(systemExe('wscript.exe'), ['//B', '//Nologo', scriptPath], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      cwd: app.getPath('temp')
    })
    child.once('error', (error) => ilog(`延迟删除脚本启动失败：${errText(error)}`))
    child.unref()
    ilog(`已安排无窗口延迟删除：${dir}`)
  } catch (error) {
    ilog(`延迟删除脚本创建失败：${errText(error)}`)
  }
}

/** 安装器窗口/任务栏图标：与主程序、安装包使用同一份应用图标 */
function installerWindowIcon(): string | undefined {
  const candidates =
    process.platform === 'win32'
      ? [join(process.resourcesPath, 'icon.ico'), join(app.getAppPath(), 'build', 'icon.ico')]
      : [join(process.resourcesPath, 'icon.png'), join(app.getAppPath(), 'build', 'icon.png')]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

function createInstallerWindow(mode: 'installer' | 'uninstall'): BrowserWindow {
  const win = new BrowserWindow({
    width: 840,
    height: 620,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    frame: false,
    show: false,
    backgroundColor: '#eaf4ff',
    icon: installerWindowIcon(),
    title: mode === 'uninstall' ? `${APP_NAME} 卸载程序` : `${APP_NAME} 安装程序`,
    webPreferences: {
      preload: join(app.getAppPath(), 'out', 'preload', 'index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      webSecurity: true
    }
  })
  win.setMenuBarVisibility(false)
  win.once('ready-to-show', () => {
    win.show()
    win.focus()
  })
  void win.loadFile(join(app.getAppPath(), 'out', 'renderer', 'index.html'), {
    query: { mode }
  })
  win.on('closed', () => {
    if (installerWindow === win) installerWindow = null
  })
  return win
}

/** 安装模式 IPC 注册 */
function registerInstallerIpc(sourceDir: string): void {
  ipcMain.handle('installer:info', () => {
    const installedExe = join(DEFAULT_INSTALL_DIR, EXE_NAME)
    const legacyExe = join(DEFAULT_INSTALL_DIR, LEGACY_EXE_NAME)
    return {
      mode: 'installer',
      appName: APP_NAME,
      version: displayVersion(),
      publisher: PUBLISHER,
      defaultDir: DEFAULT_INSTALL_DIR,
      installDir: DEFAULT_INSTALL_DIR,
      existing: process.platform === 'win32' && (existsSync(installedExe) || existsSync(legacyExe)),
      platform: process.platform
    }
  })

  ipcMain.handle('installer:pick-dir', async (_e, current: unknown) => {
    const win = installerWindow
    if (!win) return null
    try {
      const result = await dialog.showOpenDialog(win, {
        title: '选择安装目录',
        defaultPath: typeof current === 'string' && current ? current : DEFAULT_INSTALL_DIR,
        properties: ['openDirectory', 'createDirectory']
      })
      if (result.canceled || result.filePaths.length === 0) return null
      return result.filePaths[0]
    } catch {
      return null
    }
  })

  ipcMain.handle('installer:install', async (_e, payload: unknown) => {
    if (busy) return { ok: false, error: '安装正在进行中' }
    if (process.platform !== 'win32') {
      return { ok: false, error: '当前系统不支持运行 Windows 安装程序' }
    }
    const data = (payload ?? {}) as {
      targetDir?: unknown
      desktopShortcut?: unknown
      startMenuShortcut?: unknown
    }
    const targetDirRaw = typeof data.targetDir === 'string' ? data.targetDir.trim() : ''
    if (!targetDirRaw) return { ok: false, error: '请填写安装目录' }
    const targetDir = normalize(resolve(targetDirRaw))
    if (dirname(targetDir) === targetDir || targetDir.length <= 3) {
      return { ok: false, error: '不能直接安装到磁盘根目录，请选择子目录' }
    }
    const source = resolve(sourceDir || join(__dirname, '../..'))
    if (!existsSync(source)) {
      return { ok: false, error: '安装源文件不完整，请重新下载安装包' }
    }
    if (
      source.toLowerCase() === targetDir.toLowerCase() ||
      targetDir.toLowerCase().startsWith(source.toLowerCase() + '\\')
    ) {
      return { ok: false, error: '安装目录不能指向安装临时目录' }
    }

    busy = true
    const warnings: string[] = []
    try {
      const installedExe = join(targetDir, EXE_NAME)
      sendProgress({ stage: 'prepare', percent: 1, text: '正在准备安装…' })
      await stopRunningApp(installedExe)

      const { bytes } = await installFiles(source, targetDir, (done, total, processedBytes, totalBytes) => {
        const percent = Math.min(96, Math.round((processedBytes / totalBytes) * 96))
        sendProgress({
          stage: 'copy',
          percent,
          done,
          total,
          text: `正在写入程序文件…（${done}/${total}）`
        })
      })

      /*
       * 修正复制带过来的源 ACL（否则可能出现 0xc0000022 无法启动），
       * 并移除旧版中文名 exe（若覆盖升级自旧版本）。
       */
      sendProgress({ stage: 'permissions', percent: 96, text: '正在校正文件权限…' })
      await normalizeInstallPermissions(targetDir)
      if (LEGACY_EXE_NAME.toLowerCase() !== EXE_NAME.toLowerCase()) {
        await rm(join(targetDir, LEGACY_EXE_NAME), { force: true }).catch(() => undefined)
      }
      if (!existsSync(installedExe)) {
        throw new Error('安装后未找到主程序 QXPDFreader.exe，请确认没有被安全软件隔离后重试')
      }

      ilog(`开始写入快捷方式与卸载登记：版本 ${displayVersion()}，目录 ${targetDir}，字节 ${bytes}`)
      sendProgress({ stage: 'shortcuts', percent: 97, text: '正在创建快捷方式…' })
      if (data.desktopShortcut !== false) {
        if (!(await createShortcut(desktopShortcutPath(), installedExe, targetDir))) {
          warnings.push('桌面快捷方式创建失败')
        }
      }
      if (data.startMenuShortcut !== false) {
        if (!(await createShortcut(startMenuShortcutPath(), installedExe, targetDir))) {
          warnings.push('开始菜单快捷方式创建失败')
        }
        // 顺带清掉旧版直接放在 Programs 根目录的快捷方式，避免开始菜单出现两个同名图标
        await removeIfExists(legacyStartMenuShortcutPath())
      }
      /*
       * 卸载入口（26B1V05：开始菜单 + 安装目录两处都放，目标统一为独立卸载启动器）：
       *   · 开始菜单产品文件夹：`卸载 秋夕-PDF阅读器.lnk`
       *   · 安装目录：`卸载程序.lnk`
       *   · 「设置 → 应用」里的卸载项由下面的注册表项提供
       * 三处全部指向安装目录里的 `Uninstall.exe`（NSIS 编译的极简启动器，
       * manifest 带 requireAdministrator：Windows 直接弹 UAC 并以管理员身份启动它，
       * 它再拉起 `QXPDFreader.exe --uninstall --uninstall-elevated` 显示自写 HTML 卸载界面）。
       * 这样不再依赖安装目录里的主程序自己用 PowerShell 提权。
       * 万一旧包里没有 Uninstall.exe，退回旧方式（主程序带 --uninstall）。
       */
      const uninstallerPath = installDirUninstallerPath(targetDir)
      const hasUninstaller = existsSync(uninstallerPath)
      const uninstallTarget = hasUninstaller ? uninstallerPath : installedExe
      const uninstallArgs = hasUninstaller ? undefined : '--uninstall'
      ilog(`卸载启动器：${hasUninstaller ? uninstallerPath : '缺失，回退为 QXPDFreader.exe --uninstall'}`)
      const uninstallDescription = `卸载 ${APP_NAME}`
      if (!(await createShortcut(
        startMenuUninstallShortcutPath(),
        uninstallTarget,
        targetDir,
        uninstallArgs,
        uninstallDescription
      ))) {
        warnings.push('开始菜单卸载快捷方式创建失败')
      }
      if (!(await createShortcut(
        installDirUninstallShortcutPath(targetDir),
        uninstallTarget,
        targetDir,
        uninstallArgs,
        uninstallDescription
      ))) {
        warnings.push('安装目录卸载快捷方式创建失败')
      }

      sendProgress({ stage: 'registry', percent: 99, text: '正在写入卸载信息…' })
      warnings.push(
        ...(await writeUninstallRegistry(
          targetDir,
          installedExe,
          bytes,
          displayVersion(),
          hasUninstaller ? uninstallerPath : ''
        ))
      )
      ilog(`安装收尾：${warnings.length ? `警告 ${warnings.join(' | ')}` : '无警告'}`)

      sendProgress({ stage: 'done', percent: 100, text: '安装完成' })
      return { ok: true, path: installedExe, warnings }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { ok: false, error: `安装失败：${message}` }
    } finally {
      busy = false
    }
  })

  ipcMain.handle('installer:launch', async (_e, exePath: unknown) => {
    if (process.platform !== 'win32') return false
    if (typeof exePath !== 'string' || !exePath) return false
    const abs = resolve(exePath)
    if (!existsSync(abs)) return false
    try {
      /*
       * 用 explorer 代为启动：安装器以管理员身份运行，直接 spawn 会让
       * 阅读器也继承管理员令牌；经 explorer 打开则回到普通用户权限。
       * 复制刚完成时安全软件可能还在扫描大体积 exe，稍等片刻再拉起，
       * 避免偶发 0xc0000022 / 文件占用导致首次启动失败。
       */
      await new Promise((r) => setTimeout(r, 500))
      const child = spawn('explorer.exe', [abs], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true
      })
      child.unref()
      return true
    } catch {
      return false
    }
  })

  /*
   * 26B1V04：允许在安装界面里直接启动已安装版本的卸载程序。
   * 26B1V05：优先启动安装目录里的 Uninstall.exe 启动器（自带管理员 manifest，
   * 由系统弹 UAC），没有时才退回旧的 QXPDFreader.exe --uninstall。
   */
  ipcMain.handle('installer:uninstall-existing', async () => {
    if (process.platform !== 'win32') {
      return { ok: false, error: '当前系统不支持 Windows 卸载程序' }
    }
    const uninstallerPath = installDirUninstallerPath(DEFAULT_INSTALL_DIR)
    const legacyExe = join(DEFAULT_INSTALL_DIR, EXE_NAME)
    let command = ''
    let args: string[] = []
    if (existsSync(uninstallerPath)) {
      command = uninstallerPath
    } else if (existsSync(legacyExe)) {
      command = legacyExe
      args = ['--uninstall']
    } else {
      return { ok: false, error: '未找到已安装的卸载程序，可能已经被卸载' }
    }
    try {
      ilog(`从安装界面启动卸载程序：${command}${args.length ? ` ${args.join(' ')}` : ''}`)
      const child = spawn(command, args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: false
      })
      child.once('error', (error) => ilog(`启动卸载程序失败：${errText(error)}`))
      child.unref()
      return { ok: true }
    } catch (error) {
      return { ok: false, error: errText(error) }
    }
  })
}

/** 卸载模式 IPC 注册 */
function registerUninstallIpc(): void {
  const installDir = dirname(app.getPath('exe'))

  ipcMain.handle('installer:info', () => ({
    mode: 'uninstall',
    appName: APP_NAME,
    version: displayVersion(),
    publisher: PUBLISHER,
    defaultDir: installDir,
    installDir,
    existing: false,
    platform: process.platform
  }))

  ipcMain.handle('installer:pick-dir', async () => null)

  ipcMain.handle('installer:install', async () => ({
    ok: false,
    error: '当前是卸载模式'
  }))

  ipcMain.handle('installer:uninstall', async (_e, payload: unknown) => {
    if (busy) return { ok: false, error: '卸载正在进行中' }
    if (process.platform !== 'win32') {
      return { ok: false, error: '当前系统不支持运行 Windows 卸载程序' }
    }
    const data = (payload ?? {}) as {
      keepUserData?: unknown
      feedback?: unknown
      contact?: unknown
    }
    const keepUserData = data.keepUserData === true
    const feedback = typeof data.feedback === 'string' ? data.feedback.trim().slice(0, 4000) : ''
    const contact = typeof data.contact === 'string' ? data.contact.trim().slice(0, 200) : ''
    const warnings: string[] = []

    busy = true
    ilog(`开始卸载：目录 ${installDir}，版本 ${displayVersion()}，保留配置=${keepUserData}，反馈字数=${feedback.length}`)
    try {
      const installedExe = join(installDir, EXE_NAME)

      /*
       * 用户填了反馈就先发：此时程序文件还在，网络失败也只作为警告，
       * 绝不因为反馈发不出去而卡住卸载；返回结果会告诉用户到底发没发成功。
       */
      if (feedback) {
        sendProgress({ stage: 'feedback', percent: 8, text: '正在发送卸载反馈…' })
        const text = `${feedback}\r\n---\r\n${contact || '联系方式：未填写'}\r\n---\r\nversion=${displayVersion()}`
        const sent = await postFeedback(text, 'uninstaller')
        if (!sent) warnings.push('卸载反馈发送失败（网络不可用或反馈服务器未响应），不影响卸载。')
      }

      // 先结束还在运行的阅读器 / 守护进程，否则 Windows 不允许删除正在占用的程序文件
      sendProgress({ stage: 'stop', percent: 20, text: '正在关闭正在运行的程序…' })
      await stopRunningApp(installedExe)

      sendProgress({ stage: 'config', percent: 30, text: keepUserData ? '已选择保留用户配置' : '正在清理用户配置…' })
      if (!keepUserData) {
        for (const dir of userDataCandidates()) await removeDirQuiet(dir)
      }

      sendProgress({ stage: 'shortcuts', percent: 50, text: '正在移除快捷方式…' })
      await removeIfExists(desktopShortcutPath())
      await removeIfExists(startMenuShortcutPath())
      await removeIfExists(startMenuUninstallShortcutPath())
      await removeIfExists(installDirUninstallShortcutPath(installDir))
      await removeIfExists(legacyStartMenuShortcutPath())
      // 产品文件夹空了就一起删掉
      try {
        await rm(startMenuDir(), { recursive: true, force: true })
      } catch {
        /* 忽略 */
      }

      sendProgress({ stage: 'registry', percent: 70, text: '正在移除卸载登记信息…' })
      const hklmGone = await reg(['delete', UNINSTALL_KEY, '/f'])
      const hkcuKey = UNINSTALL_KEY.replace(/^HKLM\\/i, 'HKCU\\')
      const hkcuGone = await reg(['delete', hkcuKey, '/f'])
      if (!hklmGone && !hkcuGone) {
        // 两个键都不存在也算正常（之前可能只写了其中一个）
        const stillThere = await reg(['query', UNINSTALL_KEY])
        if (stillThere) warnings.push('卸载登记信息未能从注册表移除')
      }

      sendProgress({ stage: 'files', percent: 90, text: '正在移除程序文件…' })
      scheduleSelfDelete(installDir)

      sendProgress({ stage: 'done', percent: 100, text: '卸载完成' })
      return { ok: true, path: installDir, warnings }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { ok: false, error: `卸载失败：${message}`, warnings }
    } finally {
      busy = false
    }
  })

  ipcMain.handle('installer:launch', async () => false)
}

/**
 * 进入安装器 / 卸载器模式。
 * 在 app ready 后创建独立窗口；主阅读器的初始化完全不会执行。
 */
export async function runInstallerMode(options: InstallerModeOptions): Promise<void> {
  /* 启动时先缓存版本号：安装过程中源目录可能被外部清理，之后不再依赖它 */
  cachedVersion = displayVersion()
  ilog(
    `进入${options.uninstall ? '卸载' : '安装'}模式（elevated=${options.uninstallElevated}，源=${options.source || '无'}，exe=${process.execPath}）`
  )

  /*
   * 安装器需要一个临时 userData，避免在用户真正的配置目录里留下
   * Electron 缓存（尤其是卸载时刚清完配置又被写回来）。必须在 ready 前设置。
   */
  try {
    app.setPath('userData', join(app.getPath('temp'), 'QX-PDFreader-installer-profile'))
  } catch {
    /* 忽略 */
  }

  app.on('window-all-closed', () => app.quit())

  if (options.uninstall && process.platform === 'win32' && !options.uninstallElevated) {
    /*
     * 兼容旧快捷方式（直接 `QXPDFreader.exe --uninstall`）：
     * 非管理员时通过 PowerShell RunAs 以管理员身份重新拉起自己（一次 UAC 确认）。
     * 26B1V05 起新装的入口都指向独立启动器 Uninstall.exe（manifest 自带 requireAdministrator），
     * 不再走这里；这里保留并修好：用绝对路径 powershell.exe、正确转义路径、
     * 把失败写进安装日志，避免像旧版那样静默失败（用户点了「卸载」毫无反应）。
     */
    const exe = process.execPath
    const psPath = systemExe('WindowsPowerShell\\v1.0\\powershell.exe')
    const quotedExe = `'${exe.replace(/'/g, "''")}'`
    const script = `Start-Process -FilePath ${quotedExe} -ArgumentList '--uninstall --uninstall-elevated' -Verb RunAs`
    ilog(`非管理员 --uninstall：通过 PowerShell 提权重新启动 ${exe}`)
    try {
      const child = spawn(
        psPath,
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-WindowStyle',
          'Hidden',
          '-Command',
          script
        ],
        { detached: true, stdio: 'ignore', windowsHide: true }
      )
      child.once('error', (error) => {
        ilog(`PowerShell 提权启动失败：${errText(error)}`)
      })
      child.unref()
    } catch (error) {
      ilog(`PowerShell 提权异常：${errText(error)}`)
    }
    await new Promise((r) => setTimeout(r, 250))
    app.quit()
    return
  }

  await app.whenReady()

  if (options.uninstall) registerUninstallIpc()
  else registerInstallerIpc(options.source)

  ipcMain.handle('installer:finish', () => {
    app.quit()
  })
  ipcMain.handle('installer:minimize', () => {
    installerWindow?.minimize()
  })
  ipcMain.handle('installer:close', () => {
    if (!busy) app.quit()
  })

  installerWindow = createInstallerWindow(options.uninstall ? 'uninstall' : 'installer')
}
