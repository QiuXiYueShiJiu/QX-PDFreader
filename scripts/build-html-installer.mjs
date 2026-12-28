// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * 自制 HTML 安装包构建脚本（26B1V02 起）。
 *
 * 流程：
 *   ① 用 electron-builder `--win --x64 --dir` 生成 release/win-unpacked
 *      （只打包应用本体，不生成 NSIS 安装器 —— 之前那套向导已被替换）；
 *   ② 用 makensis 编译一个**只负责解压与拉起**的极简 NSIS 外壳：
 *        - 无任何界面（SilentInstall silent），UAC 请求管理员权限；
 *        - 把 win-unpacked 解到临时目录，然后启动
 *          `QXPDFreader.exe --installer-mode --source=<临时目录>`；
 *        - 真正的安装向导界面是应用自带的 HTML 页面（InstallerUI）。
 *   ③ 绝不事后改写生成好的安装包 exe：NSIS 会校验自身完整性头部，
 *      任何 resedit 之类的后处理都会导致 Windows 上安装时报
 *      「Installer integrity check has failed」。版本资源直接写在
 *      NSIS 脚本的 VIProductVersion / VIAddVersionKey 里，编译即生效。
 *
 * 用法：node scripts/build-html-installer.mjs [--skip-pack]
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const skipPack = process.argv.includes('--skip-pack')

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const version = String(pkg.buildVersion || pkg.version)
const productName = String(pkg.productName || '秋夕-PDF阅读器')
/* Windows 可执行文件名（package.json build.executableName；26B1V02 起为 QXPDFreader） */
const executableName = String(pkg.build?.executableName || productName)
const publisher = typeof pkg.author === 'string' && pkg.author ? pkg.author : '秋夕月拾旧'

/** 把 XXCXXVXX 展示版本转成 Windows 固定字段用的四段数字 */
function numericVersion(text) {
  const m = /^(\d{2})([A-Za-z])(\d+)V(\d+)$/.exec(text)
  if (m) {
    const rank = { E: 0, B: 1, P: 2, S: 3 }[m[2].toUpperCase()] ?? 1
    return [Number(m[1]), rank, Number(m[3]), Number(m[4])].join('.')
  }
  const parts = String(text)
    .split('.')
    .map((n) => parseInt(n, 10) || 0)
  while (parts.length < 4) parts.push(0)
  return parts.slice(0, 4).join('.')
}

function syncBuildInfo() {
  const infoPath = join(root, 'build', 'build-info.json')
  let info = {}
  try {
    info = JSON.parse(readFileSync(infoPath, 'utf8'))
  } catch {
    info = {
      product: productName,
      publisher,
      site: '秋夕月拾旧.top',
      variant: 'standard',
      channel: 'public'
    }
  }
  info.product = info.product || productName
  info.version = String(pkg.version)
  info.buildVersion = version
  info.publisher = publisher
  writeFileSync(infoPath, `${JSON.stringify(info, null, 2)}\n`, 'utf8')
}

function findMakensis() {
  if (process.env.MAKENSIS && existsSync(process.env.MAKENSIS)) return process.env.MAKENSIS
  const cache = process.env.HOME ? join(process.env.HOME, '.cache', 'electron-builder', 'nsis') : ''
  if (cache && existsSync(cache)) {
    const dirs = readdirSync(cache).sort().reverse()
    for (const dir of dirs) {
      const candidate = join(cache, dir, 'linux', 'makensis')
      if (existsSync(candidate)) return candidate
    }
  }
  const which = spawnSync('sh', ['-c', 'command -v makensis'], { encoding: 'utf8' })
  const found = (which.stdout || '').trim()
  if (found && existsSync(found)) return found
  throw new Error('找不到 makensis：请确认 electron-builder 已下载 NSIS 工具链')
}

function run(cmd, args, options = {}) {
  const res = spawnSync(cmd, args, { stdio: 'inherit', cwd: root, ...options })
  if (res.status !== 0) {
    throw new Error(`${cmd} 退出码 ${res.status ?? res.signal}`)
  }
}

syncBuildInfo()

if (!skipPack) {
  /*
   * 只生成 win-unpacked。注意这里不带 --publish，也不生成 NSIS 安装器；
   * 镜像环境变量供未命中缓存的 Electron / winCodeSign 下载使用。
   */
  const env = {
    ...process.env,
    ELECTRON_MIRROR: process.env.ELECTRON_MIRROR || 'https://npmmirror.com/mirrors/electron/',
    ELECTRON_BUILDER_BINARIES_MIRROR:
      process.env.ELECTRON_BUILDER_BINARIES_MIRROR ||
      'https://npmmirror.com/mirrors/electron-builder-binaries/'
  }
  const builderBin = join(root, 'node_modules', '.bin', 'electron-builder')
  run(builderBin, ['--win', '--x64', '--dir', '--publish', 'never'], { env })
}

const unpacked = join(root, 'release', 'win-unpacked')
const appExe = join(unpacked, `${executableName}.exe`)
if (!existsSync(appExe)) {
  throw new Error(`未找到应用可执行文件：${appExe}`)
}

const outFile = join(root, 'release', `${productName}-${version}-安装程序.exe`)
const nsiPath = join(root, 'release', 'html-installer.generated.nsi')
const iconPath = join(root, 'build', 'icon.ico')
const numeric = numericVersion(version)
const originalFilename = `QX-PDFreader-${version}-setup.exe`

const toPosix = (p) => p.replace(/\\/g, '/')

const nsi = `; 由 scripts/build-html-installer.mjs 自动生成 —— 不要手改
; 极简 NSIS 引导外壳：只解压应用本体到临时目录并启动 --installer-mode，
; 界面全部由应用内的 HTML 安装页（InstallerUI）呈现。
Unicode true
Name "${productName} ${version} 安装程序"
Caption "${productName} ${version} 安装程序"
OutFile "${toPosix(outFile)}"
Icon "${toPosix(iconPath)}"
SilentInstall silent
AutoCloseWindow true
ShowInstDetails nevershow
RequestExecutionLevel admin
; 26B1V02 重发版：改用 zlib 压缩。
;   LZMA 解压 366 MB 在低配一体机上要十几到几十秒，而安装包起窗口前必须先把
;   整个 app 解到临时目录，用户看到的就是「双击后半天没反应」。
;   zlib 解压速度是 LZMA 的十倍以上（体积从约 95 MB 增到约 143 MB），
;   换来安装窗口几乎立刻出现；文件写入阶段再由 installer-mode rename 免去二次复制。
;
; 26B1V12 曾试过改回 LZMA 并裁掉多余语言包（体积 142.7MB→89.1MB），
; 26B1V13 又改回 zlib：实测 LZMA 解压让安装启动耗时接近一分钟，体积换速度不划算。
; 结论：保持 zlib，不要再为缩小安装包改回 LZMA。
SetCompressor /SOLID zlib
VIProductVersion "${numeric}"
VIAddVersionKey /LANG=2052 "ProductName" "${productName}"
VIAddVersionKey /LANG=2052 "CompanyName" "${publisher}"
VIAddVersionKey /LANG=2052 "FileDescription" "${productName} ${version} 安装程序"
VIAddVersionKey /LANG=2052 "FileVersion" "${version}"
VIAddVersionKey /LANG=2052 "ProductVersion" "${version}"
VIAddVersionKey /LANG=2052 "LegalCopyright" "Copyright (C) 2026 ${publisher}"
VIAddVersionKey /LANG=2052 "OriginalFilename" "${originalFilename}"

Section "Install"
  InitPluginsDir
  SetOutPath "$PLUGINSDIR\\app"
  File /r "${toPosix(unpacked)}\\*.*"
  ExecWait '"$PLUGINSDIR\\app\\${executableName}.exe" --installer-mode "--source=$PLUGINSDIR\\app"' $0
SectionEnd
`

mkdirSync(join(root, 'release'), { recursive: true })
writeFileSync(nsiPath, nsi, 'utf8')

/*
 * ── 生成独立卸载启动器 Uninstall.exe（26B1V05）──
 *
 * 和安装包同一套思路：真正界面仍是应用内的自写 HTML 卸载页（--uninstall 模式）。
 * 这里只额外编译一个极小的 NSIS 启动器放进 win-unpacked 根目录，随安装一起复制到安装目录：
 *   · manifest 带 RequestExecutionLevel admin → 由 Windows 负责弹 UAC 提权，
 *     不再依赖安装目录里的主程序自己 spawn PowerShell -Verb RunAs；
 *     （26B1V04 用户反馈设置里点卸载、点目录里快捷方式都没反应，排查为这条提权链没跑通。）
 *   · 提权后执行 `"$EXEDIR\QXPDFreader.exe" --uninstall --uninstall-elevated`，
 *     显示的仍是自写 HTML 卸载界面；
 *   · 「设置 → 应用」的 UninstallString、开始菜单/安装目录卸载快捷方式都指向本启动器。
 *
 * 同样禁止事后 resedit 改写（NSIS 会校验头部）；版本资源直接写在脚本里。
 */
const uninstallerOut = join(unpacked, 'Uninstall.exe')
const uninstallerNsiPath = join(root, 'release', 'uninstall-launcher.generated.nsi')
const uninstallerNsi = `; 由 scripts/build-html-installer.mjs 自动生成 —— 不要手改
; 极简卸载启动器：提权后拉起主程序的 --uninstall-elevated（界面是应用内自写 HTML 卸载页）。
Unicode true
Name "${productName} 卸载程序"
Caption "${productName} 卸载程序"
OutFile "${toPosix(uninstallerOut)}"
Icon "${toPosix(iconPath)}"
SilentInstall silent
AutoCloseWindow true
ShowInstDetails nevershow
RequestExecutionLevel admin
; 与主安装器一致：26B1V12 试过 LZMA、26B1V13 改回 zlib（解压速度优先）
SetCompressor /SOLID zlib
VIProductVersion "${numeric}"
VIAddVersionKey /LANG=2052 "ProductName" "${productName} 卸载程序"
VIAddVersionKey /LANG=2052 "CompanyName" "${publisher}"
VIAddVersionKey /LANG=2052 "FileDescription" "${productName} ${version} 卸载程序"
VIAddVersionKey /LANG=2052 "FileVersion" "${version}"
VIAddVersionKey /LANG=2052 "ProductVersion" "${version}"
VIAddVersionKey /LANG=2052 "LegalCopyright" "Copyright (C) 2026 ${publisher}"
VIAddVersionKey /LANG=2052 "OriginalFilename" "Uninstall.exe"

; 注意：NSIS 把名为 "Uninstall" 的节保留给卸载器生成，这里必须用普通节名
Section "Launch"
  IfFileExists "$EXEDIR\\${executableName}.exe" found
    MessageBox MB_OK|MB_ICONEXCLAMATION "找不到 ${executableName}.exe，无法启动卸载程序。"
    Quit
  found:
  ExecWait '"$EXEDIR\\${executableName}.exe" --uninstall --uninstall-elevated'
SectionEnd
`
writeFileSync(uninstallerNsiPath, uninstallerNsi, 'utf8')

const makensis = findMakensis()
console.log(`[installer] makensis: ${makensis}`)

/* 先清掉可能残留的旧启动器，再编译（NSIS 会直接覆盖 OutFile） */
if (existsSync(uninstallerOut)) {
  try {
    const { rmSync } = await import('node:fs')
    rmSync(uninstallerOut)
  } catch {
    /* 忽略 */
  }
}
console.log('[installer] 正在编译独立卸载启动器 Uninstall.exe …')
run(makensis, [uninstallerNsiPath])
if (!existsSync(uninstallerOut)) throw new Error('卸载启动器 Uninstall.exe 未生成')
console.log(`[installer] 卸载启动器: ${uninstallerOut}（${statSync(uninstallerOut).size} 字节）`)

/* 清理上次产物，避免误把旧安装包当成本次结果 */
if (existsSync(outFile)) {
  try {
    const { rmSync } = await import('node:fs')
    rmSync(outFile)
  } catch {
    /* 忽略 */
  }
}

console.log(`[installer] 正在编译 HTML 安装包 ${version} …`)
run(makensis, [nsiPath])

if (!existsSync(outFile)) throw new Error('安装包未生成')
const buf = readFileSync(outFile)
const sha = createHash('sha256').update(buf).digest('hex')
const size = statSync(outFile).size
console.log(`[installer] 产物: ${outFile}`)
console.log(`[installer] 大小: ${size} 字节 (${(size / 1024 / 1024).toFixed(1)} MB)`)
console.log(`[installer] SHA-256: ${sha}`)
