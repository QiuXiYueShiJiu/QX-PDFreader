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

/* 清理上次产物，避免误把旧安装包当成本次结果 */
if (existsSync(outFile)) {
  try {
    const { rmSync } = await import('node:fs')
    rmSync(outFile)
  } catch {
    /* 忽略 */
  }
}

const makensis = findMakensis()
console.log(`[installer] makensis: ${makensis}`)
console.log(`[installer] 正在编译 HTML 安装包 ${version} …`)
run(makensis, [nsiPath])

if (!existsSync(outFile)) throw new Error('安装包未生成')
const buf = readFileSync(outFile)
const sha = createHash('sha256').update(buf).digest('hex')
const size = statSync(outFile).size
console.log(`[installer] 产物: ${outFile}`)
console.log(`[installer] 大小: ${size} 字节 (${(size / 1024 / 1024).toFixed(1)} MB)`)
console.log(`[installer] SHA-256: ${sha}`)
