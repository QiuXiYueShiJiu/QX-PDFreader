/**
 * 清理「孤儿」卸载注册表项。
 *
 * ── 为什么要做 ─────────────────────────────────────────────
 *   从 2.1.1.0 起标准版把安装目录从 `C:\Program Files\QiuXiPDFReader` / `C:\Program Files\QiuXiPDFReader`
 *   换到了 `%LOCALAPPDATA%\Programs\QiuXiPDFReader`。旧版卸载器会用 RMDir 把旧目录删掉，
 *   但 NSIS 的卸载注册表项（`...\Uninstall\秋夕-PDF阅读器`）留了下来：
 *   「应用和功能」里还列着旧版，点它去调一个已经不存在的 uninstall.exe。
 *
 * ── 判据（宁可漏删，不可误删）──────────────────────────────
 *   · 只认 `InstallLocation`（去掉尾反斜杠、统一大小写后）**完全等于**已知旧安装目录；
 *   · `DisplayName` 只进日志，不参与判断 —— 同名产品可能是别人家的；
 *   · 当前正在运行的这个安装目录永远不删；
 *   · 没写 InstallLocation 的项一律跳过。
 *
 * ── 性能 ─────────────────────────────────────────────────
 *   一开始是「每个子键一次 reg query」，实测扫三根要 ~240 次进程启动、20 秒以上，
 *   而且跑在启动路径上（阻塞窗口）。改成每根一次 `reg query <root> /s`，
 *   一次拿到全部子键与值，再在内存里切块解析 —— 三次进程调用搞定。
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { dirname, normalize } from 'node:path'

/** 历史上出现过的安装目录（比较前统一 normalize，见 normalizeDir） */
const LEGACY_INSTALL_DIRS = [
  'C:\\Program Files\\QiuXiPDFReader',
  'C:\\Program Files\\QiuXiPDFReader\\QXPDFReader',
  'C:\\Program Files\\秋夕-教学软件\\QXClass',
]

const UNINSTALL_ROOTS = [
  'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
]

export interface OrphanEntry {
  root: string
  key: string
  displayName: string
  installLocation: string
}

/** 目录比较用归一化：去首尾空白、去尾部分隔符、小写化。 */
function normalizeDir(value: string): string {
  return normalize(value.trim())
    .replace(/[\\/]+$/, '')
    .toLowerCase()
}

/** 当前 exe 所在目录（已归一化，用于识别「旧安装目录残留」）。 */
function currentInstallDir(): string {
  return normalizeDir(dirname(process.execPath))
}

const execFileAsync = promisify(execFile)

/**
 * 异步调用 reg.exe 并返回标准输出；失败返回空串。
 * ★ 必须异步：扫描 Uninstall 注册表可能耗时数秒，同步 execFileSync 会卡死主进程，
 *   让窗口在启动后 2~3 秒突然「未响应」（26B1V01 用户反馈的完成页后卡顿之一）。
 */
async function reg(args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync('reg.exe', args, {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 6000,
      maxBuffer: 16 * 1024 * 1024,
    })
    return String(stdout ?? '')
  } catch {
    return ''
  }
}

/**
 * reg.exe 输出里根键是全称（HKEY_CURRENT_USER\\…），而我们传进去的是缩写
 * （HKCU\\…）——直接 startsWith 会一条都匹配不上，表现为「扫描恒为空」。
 */
function expandRoot(root: string): string {
  if (root.startsWith('HKCU\\')) return 'HKEY_CURRENT_USER\\' + root.slice(5)
  if (root.startsWith('HKLM\\')) return 'HKEY_LOCAL_MACHINE\\' + root.slice(5)
  return root
}

interface RawKey {
  key: string
  values: Map<string, string>
}

/** 一次 reg query <root> /s，把输出切成「键 → 值」 */
async function scanRoot(root: string): Promise<RawKey[]> {
  const out = await reg(['query', root, '/s'])
  if (!out) return []
  const fullRoot = expandRoot(root).toLowerCase()
  const result: RawKey[] = []

  let current: RawKey | null = null
  for (const raw of out.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue

    // 值行：名字 + 空格 + REG_XXX + 空格 + 值
    const valueMatch = line.match(/^(.+?)\s{2,}(REG_[A-Z_]+)\s{2,}(.*)$/)
    if (valueMatch && current) {
      current.values.set(valueMatch[1].trim(), valueMatch[3].trim())
      continue
    }

    // 键行：整行是 HKEY_… 路径
    if (line.toLowerCase().startsWith(fullRoot + '\\')) {
      const key = line.slice(fullRoot.length + 1)
      if (key && !key.includes('\\')) {
        current = { key, values: new Map() }
        result.push(current)
      } else {
        current = null
      }
      continue
    }

    current = null
  }
  return result
}

/** 扫出所有「InstallLocation 指向已知旧目录」的卸载项 */
export async function listOrphanUninstallEntries(): Promise<OrphanEntry[]> {
  if (process.platform !== 'win32') return []
  const current = currentInstallDir()
  const legacy = new Set(LEGACY_INSTALL_DIRS.map(normalizeDir))
  const found: OrphanEntry[] = []

  for (const root of UNINSTALL_ROOTS) {
    for (const entry of await scanRoot(root)) {
      const loc = entry.values.get('InstallLocation')
      if (!loc) continue
      const norm = normalizeDir(loc)
      if (!legacy.has(norm)) continue
      if (norm === current) continue
      found.push({
        root,
        key: entry.key,
        displayName: entry.values.get('DisplayName') || '',
        installLocation: loc,
      })
    }
  }
  return found
}

/** 删除扫出来的孤儿项；用「再查一次是否还在」判定，不信返回码 */
export async function cleanOrphanUninstallEntries(): Promise<OrphanEntry[]> {
  if (process.platform !== 'win32') return []
  const removed: OrphanEntry[] = []
  for (const entry of await listOrphanUninstallEntries()) {
    await reg(['delete', `${entry.root}\\${entry.key}`, '/f'])
    if (!(await reg(['query', `${entry.root}\\${entry.key}`]))) removed.push(entry)
  }
  return removed
}

export { LEGACY_INSTALL_DIRS }
