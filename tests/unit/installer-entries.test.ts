// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * 安装器卸载登记 / 快捷方式生成逻辑的单元测试（26B1V04）。
 *
 * 这些字符串最终会在 Windows 上交给 reg.exe / PowerShell 执行，
 * 一旦键名、值、转义或编码写错，用户看到的就是「装了但没有卸载程序」。
 * 这里把生成结果钉死，防止后续重构又把细节改坏。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  APP_NAME,
  DEFAULT_INSTALL_DIR,
  EXE_NAME,
  PUBLISHER,
  UNINSTALLER_NAME,
  UNINSTALL_KEY,
  UNINSTALL_KEY_HKCU,
  buildRegFile,
  buildRegistryPsScript,
  buildSelfDeleteVbs,
  buildShortcutPsScript,
  buildUninstallValues,
  encodePowerShell,
  expandRegRoot,
  installDirUninstallLinkName,
  installDirUninstallerPath,
  psQuote,
  regFileEscape,
  startMenuUninstallLinkName
} from '../../src/main/installer-entries.ts'

const SAMPLE = {
  targetDir: 'C:\\Program Files\\QXClass\\PDFreader',
  installedExe: 'C:\\Program Files\\QXClass\\PDFreader\\QXPDFreader.exe',
  version: '26B1V04',
  bytes: 366 * 1024 * 1024
}

test('卸载登记值包含 Windows 设置识别所需的全部字段', () => {
  const values = buildUninstallValues(SAMPLE)
  const byName = Object.fromEntries(values.map((v) => [v.name, v]))
  assert.equal(byName.DisplayName.value, APP_NAME)
  assert.equal(byName.Publisher.value, PUBLISHER)
  assert.equal(byName.DisplayVersion.value, '26B1V04')
  assert.equal(byName.InstallLocation.value, SAMPLE.targetDir)
  assert.equal(byName.DisplayIcon.value, `${SAMPLE.installedExe},0`)
  /* 未提供独立启动器时退回主程序 --uninstall（旧式兜底） */
  assert.equal(byName.UninstallString.value, `"${SAMPLE.installedExe}" --uninstall`)
  assert.equal(byName.UninstallString.type, 'REG_SZ')
  assert.equal(byName.NoModify.type, 'REG_DWORD')
  assert.equal(byName.NoRepair.value, '1')
  assert.equal(byName.EstimatedSize.type, 'REG_DWORD')
  assert.equal(byName.EstimatedSize.value, String(366 * 1024))
  assert.ok(byName.URLInfoAbout.value.startsWith('https://'))
})

test('卸载登记键路径与常量约定', () => {
  assert.equal(
    UNINSTALL_KEY,
    'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\QX-PDFreader'
  )
  assert.equal(
    UNINSTALL_KEY_HKCU,
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\QX-PDFreader'
  )
  assert.equal(DEFAULT_INSTALL_DIR, 'C:\\Program Files\\QXClass\\PDFreader')
  assert.equal(EXE_NAME, 'QXPDFreader.exe')
  assert.equal(expandRegRoot(UNINSTALL_KEY).startsWith('HKEY_LOCAL_MACHINE\\'), true)
  assert.equal(expandRegRoot(UNINSTALL_KEY_HKCU).startsWith('HKEY_CURRENT_USER\\'), true)
})

test('reg 文件：UTF-16LE BOM 头、中文值、转义反斜杠与引号', () => {
  assert.equal(regFileEscape('C:\\a "b"'), 'C:\\\\a \\"b\\"')
  const values = buildUninstallValues(SAMPLE)
  const text = buildRegFile(UNINSTALL_KEY, values)
  assert.equal(text.charCodeAt(0), 0xfeff, '必须带 BOM，否则 reg import 不认 UTF-16')
  assert.ok(text.includes('[HKEY_LOCAL_MACHINE\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\QX-PDFreader]'))
  assert.ok(text.includes(`"DisplayName"="${APP_NAME}"`))
  assert.ok(text.includes('"UninstallString"="\\"C:\\\\Program Files\\\\QXClass\\\\PDFreader\\\\QXPDFreader.exe\\" --uninstall"'))
  assert.ok(text.includes('"NoModify"=dword:00000001'))
  assert.ok(text.includes('\r\n'), '必须是 CRLF 换行')
})

test('PowerShell 编码与单引号转义', () => {
  assert.equal(psQuote("it's"), "'it''s'")
  const encoded = encodePowerShell("Write-Output '秋夕'")
  const decoded = Buffer.from(encoded, 'base64').toString('utf16le')
  assert.equal(decoded, "Write-Output '秋夕'")
})

test('快捷方式 PowerShell 兜底脚本带目标、参数与工作目录', () => {
  const script = buildShortcutPsScript({
    linkPath: 'C:\\Users\\测试\\Start Menu\\卸载 秋夕-PDF阅读器.lnk',
    target: 'C:\\Program Files\\QXClass\\PDFreader\\QXPDFreader.exe',
    cwd: 'C:\\Program Files\\QXClass\\PDFreader',
    args: '--uninstall',
    description: '卸载 秋夕-PDF阅读器'
  })
  assert.ok(script.includes('CreateShortcut('))
  assert.ok(script.includes("TargetPath = 'C:\\Program Files\\QXClass\\PDFreader\\QXPDFreader.exe'"))
  assert.ok(script.includes("Arguments = '--uninstall'"))
  assert.ok(script.includes("WorkingDirectory = 'C:\\Program Files\\QXClass\\PDFreader'"))
  assert.ok(script.includes('IconLocation'))
  assert.ok(script.includes('$lnk.Save()'))
})

test('注册表 PowerShell 兜底脚本使用 HKLM:/HKCU: 提供程序路径与正确类型', () => {
  const values = buildUninstallValues(SAMPLE)
  const hklm = buildRegistryPsScript(UNINSTALL_KEY, values)
  assert.ok(hklm.includes(`$key = 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\QX-PDFreader'`))
  assert.ok(hklm.includes("New-Item -Path $key -Force"))
  assert.ok(hklm.includes("-Name 'DisplayName'"))
  assert.ok(hklm.includes('-Type String'))
  assert.ok(hklm.includes("-Type DWord"))
  const hkcu = buildRegistryPsScript(UNINSTALL_KEY_HKCU, values)
  assert.ok(hkcu.includes(`$key = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\QX-PDFreader'`))
})

test('卸载快捷方式文件名覆盖开始菜单与安装目录两个入口', () => {
  assert.equal(startMenuUninstallLinkName(), '卸载 秋夕-PDF阅读器.lnk')
  assert.equal(installDirUninstallLinkName(), '卸载程序.lnk')
})

test('有独立卸载启动器时 UninstallString 指向 Uninstall.exe（自带管理员 manifest）', () => {
  const uninstallerPath = installDirUninstallerPath(SAMPLE.targetDir)
  assert.equal(UNINSTALLER_NAME, 'Uninstall.exe')
  assert.equal(uninstallerPath, 'C:\\Program Files\\QXClass\\PDFreader\\Uninstall.exe')
  const values = buildUninstallValues({ ...SAMPLE, uninstallerPath })
  const byName = Object.fromEntries(values.map((v) => [v.name, v]))
  assert.equal(byName.UninstallString.value, `"${uninstallerPath}"`)
  assert.ok(!byName.UninstallString.value.includes('--uninstall'))
  /* 展示图标仍指向主程序，设置里显示的是应用自己的图标 */
  assert.equal(byName.DisplayIcon.value, `${SAMPLE.installedExe},0`)
})

test('卸载后延迟删除使用无窗口 wscript（不再含 cmd / ping / rmdir）', () => {
  const vbs = buildSelfDeleteVbs('C:\\Program Files\\QXClass\\PDFreader')
  assert.match(vbs, /Scripting\.FileSystemObject/)
  assert.match(vbs, /DeleteFolder folder, True/)
  assert.match(vbs, /WScript\.Sleep 1000/)
  assert.match(vbs, /folder = "C:\\Program Files\\QXClass\\PDFreader"/)
  assert.ok(!/ping|cmd\.exe|rmdir/i.test(vbs))
})
