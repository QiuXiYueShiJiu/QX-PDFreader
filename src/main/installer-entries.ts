// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * 安装器 / 卸载器的纯数据与脚本生成（26B1V04）。
 *
 * 这里不 import electron，方便单测直接核对：
 *   · 「设置 → 应用」卸载登记项需要写的全部值（名称 / 类型 / 数据）；
 *   · 给 `reg import` 的 .reg 文件正文（UTF-16LE + BOM，中文不乱码）；
 *   · 写不进去时兜底用的 PowerShell 脚本（快捷方式 / 注册表）；
 *   · 开始菜单 / 安装目录里「卸载」快捷方式的路径与参数约定。
 *
 * 为什么单独拆出来：
 *   上一版（26B1V03）在真实 Windows 上依旧出现「没有卸载程序」，
 *   说明只靠一种写入方式不够稳。现在所有外部写入都走多条策略并回读验证，
 *   生成出来的命令与文件内容用单测钉死，排错时也能直接对照。
 */

/** 界面与快捷方式里显示的产品名 */
export const APP_NAME = '秋夕-PDF阅读器'
/** 著作权人 / 发行商（注册表 Publisher、窗口标题等统一使用） */
export const PUBLISHER = '秋夕月拾旧'
/** 主程序可执行文件名（26B1V02 起改成 ASCII 名，避免中文名/安全软件误判） */
export const EXE_NAME = 'QXPDFreader.exe'
/**
 * 独立卸载启动器文件名（26B1V05）。
 *
 * 由构建脚本用 NSIS 编译出来的极小 exe（manifest 带 requireAdministrator）：
 * 只负责以管理员身份启动 `QXPDFreader.exe --uninstall --uninstall-elevated`。
 * 「设置 → 应用」的 UninstallString、开始菜单与安装目录的卸载快捷方式全部指向它，
 * 由 Windows 在启动时弹 UAC，不再依赖安装目录里的主程序自己用 PowerShell 提权。
 */
export const UNINSTALLER_NAME = 'Uninstall.exe'
/** 旧版本的可执行文件名：覆盖升级时要清掉 */
export const LEGACY_EXE_NAME = '秋夕-PDF阅读器.exe'
/** 卸载注册表项在 Uninstall 根下的子键名（HKLM / HKCU 共用） */
export const UNINSTALL_SUBKEY = 'QX-PDFreader'
/** 卸载项根路径（HKLM，写不进去时改成 HKCU） */
export const UNINSTALL_KEY = `HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${UNINSTALL_SUBKEY}`
/** HKCU 对应的卸载项路径 */
export const UNINSTALL_KEY_HKCU = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${UNINSTALL_SUBKEY}`

/** 卸载 / 安装都要用到的默认安装目录 */
export const DEFAULT_INSTALL_DIR = 'C:\\Program Files\\QXClass\\PDFreader'

/** 卸载反馈接收地址 */
export const FEEDBACK_URL = 'https://xn--6rso4u4lc86ad09c.top/contact/uninstall-feedback.php'

/** 注册表值的一条（顺序即写入顺序） */
export interface UninstallRegistryValue {
  name: string
  type: 'REG_SZ' | 'REG_DWORD'
  value: string
}

export interface UninstallRegistryInput {
  /** 安装目录（写入 InstallLocation，也用于计算 EstimatedSize 之外的展示） */
  targetDir: string
  /** 安装后的主程序完整路径（DisplayIcon / UninstallString 使用） */
  installedExe: string
  /** 展示版本号（如 26B1V05） */
  version: string
  /** 独立卸载启动器完整路径（如 C:\...\Uninstall.exe）；为空时退回主程序 `--uninstall` */
  uninstallerPath?: string
  /** 本次安装写入的总字节数（换算成 KB 写进 EstimatedSize） */
  bytes: number
  /** 产品名 / 发行商默认取常量，单测或定制时可覆盖 */
  appName?: string
  publisher?: string
}

/**
 * 生成「设置 → 应用」里能看到并点击卸载所需的全部注册表值。
 *
 * 字段保持最小集：
 *   DisplayName / DisplayVersion / Publisher / InstallLocation / DisplayIcon /
 *   UninstallString / URLInfoAbout / NoModify / NoRepair / EstimatedSize。
 * UninstallString 统一指向主程序 `--uninstall`（由主程序以管理员身份重新拉起自己）。
 */
export function buildUninstallValues(input: UninstallRegistryInput): UninstallRegistryValue[] {
  const appName = input.appName ?? APP_NAME
  const publisher = input.publisher ?? PUBLISHER
  const exeQuoted = `"${input.installedExe}"`
  /* 有独立卸载启动器时 UninstallString 直接指向它（manifest 带 requireAdministrator，Windows 自动提权） */
  const uninstallCommand =
    input.uninstallerPath && input.uninstallerPath.trim()
      ? `"${input.uninstallerPath.trim()}"`
      : `${exeQuoted} --uninstall`
  const sizeKb = Math.max(1, Math.round(input.bytes / 1024))
  return [
    { name: 'DisplayName', type: 'REG_SZ', value: appName },
    { name: 'DisplayVersion', type: 'REG_SZ', value: input.version },
    { name: 'Publisher', type: 'REG_SZ', value: publisher },
    { name: 'InstallLocation', type: 'REG_SZ', value: input.targetDir },
    { name: 'DisplayIcon', type: 'REG_SZ', value: `${input.installedExe},0` },
    { name: 'UninstallString', type: 'REG_SZ', value: uninstallCommand },
    { name: 'URLInfoAbout', type: 'REG_SZ', value: 'https://xn--6rso4u4lc86ad09c.top/pdf/' },
    { name: 'NoModify', type: 'REG_DWORD', value: '1' },
    { name: 'NoRepair', type: 'REG_DWORD', value: '1' },
    { name: 'EstimatedSize', type: 'REG_DWORD', value: String(sizeKb) }
  ]
}

/** .reg 文件里的字符串转义：反斜杠与双引号都要加反斜杠 */
export function regFileEscape(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/**
 * 把 HKLM / HKCU 缩写展开成 .reg 文件需要的长根键名。
 * 例如 `HKLM\Software\...` → `HKEY_LOCAL_MACHINE\Software\...`。
 */
export function expandRegRoot(keyPath: string): string {
  if (/^HKLM\\/i.test(keyPath)) return `HKEY_LOCAL_MACHINE\\${keyPath.slice(5)}`
  if (/^HKCU\\/i.test(keyPath)) return `HKEY_CURRENT_USER\\${keyPath.slice(5)}`
  return keyPath
}

/**
 * 生成可直接 `reg import` 的 .reg 文件正文（含 UTF-16LE BOM）。
 *
 * 为什么要 .reg import：一次调用写完整个键，中文产品名/路径由系统按
 * UTF-16LE 解析，不受控制台代码页影响；逐条 `reg add` 只作为兜底。
 */
export function buildRegFile(keyPath: string, values: UninstallRegistryValue[]): string {
  const lines = ['Windows Registry Editor Version 5.00', '', `[${expandRegRoot(keyPath)}]`]
  for (const item of values) {
    if (item.type === 'REG_DWORD') {
      const num = Number(item.value) >>> 0
      lines.push(`"${item.name}"=dword:${num.toString(16).padStart(8, '0')}`)
    } else {
      lines.push(`"${item.name}"="${regFileEscape(item.value)}"`)
    }
  }
  return `\ufeff${lines.join('\r\n')}\r\n`
}

/** PowerShell 单引号字符串转义：内部单引号写两遍 */
export function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

/** 把 PowerShell 脚本编码成 `-EncodedCommand` 需要的 Base64（UTF-16LE） */
export function encodePowerShell(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64')
}

export interface ShortcutSpec {
  /** .lnk 完整路径 */
  linkPath: string
  /** 目标 exe（或文件）完整路径 */
  target: string
  /** 起始位置 */
  cwd: string
  /** 附加命令行参数（如 `--uninstall`） */
  args?: string
  /** 备注（鼠标悬停提示 / 右键属性里的注释） */
  description?: string
  /** 图标路径（默认与 target 相同） */
  icon?: string
}

/**
 * 生成 PowerShell 的快捷方式创建脚本（WScript.Shell 兜底方案）。
 * 当 Electron `shell.writeShortcutLink` 返回 false 或抛错时用它。
 */
export function buildShortcutPsScript(spec: ShortcutSpec): string {
  const icon = spec.icon ?? spec.target
  const lines = [
    "$ErrorActionPreference = 'Stop'",
    '$shell = New-Object -ComObject WScript.Shell',
    `$lnk = $shell.CreateShortcut(${psQuote(spec.linkPath)})`,
    `$lnk.TargetPath = ${psQuote(spec.target)}`,
    `$lnk.WorkingDirectory = ${psQuote(spec.cwd)}`,
    `$lnk.Description = ${psQuote(spec.description ?? spec.target)}`,
    `$lnk.IconLocation = ${psQuote(`${icon},0`)}`
  ]
  if (spec.args) lines.push(`$lnk.Arguments = ${psQuote(spec.args)}`)
  lines.push('$lnk.Save()')
  return `${lines.join('\r\n')}\r\n`
}

/**
 * 生成 PowerShell 的注册表写入脚本（第三道兜底）。
 * keyPath 传缩写（HKLM\... / HKCU\...），脚本里转成 PowerShell 的 HKLM:\ / HKCU:\ 路径。
 */
export function buildRegistryPsScript(keyPath: string, values: UninstallRegistryValue[]): string {
  const psPath = keyPath.replace(/^HKLM\\/i, 'HKLM:\\').replace(/^HKCU\\/i, 'HKCU:\\')
  const lines = [
    "$ErrorActionPreference = 'Stop'",
    `$key = ${psQuote(psPath)}`,
    'if (-not (Test-Path -LiteralPath $key)) { New-Item -Path $key -Force | Out-Null }'
  ]
  for (const item of values) {
    if (item.type === 'REG_DWORD') {
      lines.push(
        `Set-ItemProperty -LiteralPath $key -Name ${psQuote(item.name)} -Value ${Number(item.value) >>> 0} -Type DWord`
      )
    } else {
      lines.push(
        `Set-ItemProperty -LiteralPath $key -Name ${psQuote(item.name)} -Value ${psQuote(item.value)} -Type String`
      )
    }
  }
  return `${lines.join('\r\n')}\r\n`
}

/**
 * 开始菜单产品文件夹里的「卸载」快捷方式文件名。
 * 放在 `…\Start Menu\Programs\秋夕-PDF阅读器\卸载 秋夕-PDF阅读器.lnk`。
 */
export function startMenuUninstallLinkName(): string {
  return `卸载 ${APP_NAME}.lnk`
}

/** 安装目录里的「卸载程序」快捷方式文件名（方便直接进目录找卸载入口） */
export function installDirUninstallLinkName(): string {
  return '卸载程序.lnk'
}

/** 安装目录里的独立卸载启动器完整路径 */
export function installDirUninstallerPath(installDir: string): string {
  return `${installDir.replace(/[\\/]+$/, '')}\\${UNINSTALLER_NAME}`
}

/** 开始菜单主快捷方式文件名 */
export function startMenuLinkName(): string {
  return `${APP_NAME}.lnk`
}


/**
 * 生成卸载后延迟删除安装目录的 VBScript（26B1V08）。
 *
 * 旧实现用 `cmd.exe /c ping ... & rmdir ...` 重试 20 次：既是控制台程序，
 * 又会留下持续几十秒的命令行窗口（用户看到的就是卸载后不停弹黑框执行 ping）。
 * 现在改由 `wscript.exe //B` 无窗口运行这段脚本：
 *   · 目录还在就尝试删除，删不掉等 1 秒重试，最多 60 次；
 *   · 目录消失（或本来就没了）立刻结束，并删除脚本自身；
 *   · 绝不再调用 cmd / ping，也不产生任何可见窗口或任务栏图标。
 */
export function buildSelfDeleteVbs(installDir: string): string {
  const safePath = installDir.replace(/[\r\n\0]/g, '').replace(/"/g, '""')
  return (
    'Option Explicit\r\n' +
    'On Error Resume Next\r\n' +
    'Dim fso, folder, i\r\n' +
    'Set fso = CreateObject("Scripting.FileSystemObject")\r\n' +
    `folder = "${safePath}"\r\n` +
    'For i = 1 To 60\r\n' +
    '  If Not fso.FolderExists(folder) Then Exit For\r\n' +
    '  fso.DeleteFolder folder, True\r\n' +
    '  If Not fso.FolderExists(folder) Then Exit For\r\n' +
    '  WScript.Sleep 1000\r\n' +
    'Next\r\n' +
    'fso.DeleteFile WScript.ScriptFullName, True\r\n'
  )
}
