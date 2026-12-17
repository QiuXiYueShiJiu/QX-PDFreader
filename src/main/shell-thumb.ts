import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'

/** 当前使用的缩略图 COM 组件 CLSID（与 C# 提供器保持一致）。 */
export const THUMB_CLSID = '{0A1B2C3D-4E5F-4A6B-8C7D-9E0F11223344}'
/** 旧版本遗留的 CLSID，升级时顺手清理。 */
const LEGACY_CLSID = '{7C4F1E2A-9B31-4D8E-9A57-2E6C0B7A55D1}'
/** Windows 资源管理器注册的 IThumbnailProvider 处理器 GUID。 */
const HANDLER = '{E357FCCD-A995-4576-B01F-234630154E96}'
/** 写入注册表的标记值，便于识别这是本程序注册的项。 */
const MARKER = 'qxthumb-native-1'
/** 当前用户注册表根（无需管理员权限）。 */
const HKCU = 'HKCU\\Software\\Classes'
/** 本机注册表根（只用于清理，不再写入）。 */
const HKLM = 'HKLM\\Software\\Classes'

/** 执行 reg.exe，仅关心成功与否（写入/删除用）。 */
function reg(args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    // 静默运行，禁止弹窗；err 为 null 视为命令执行成功
    execFile('reg.exe', args, { windowsHide: true, timeout: 2500 }, (err) => resolve(!err))
  })
}

/** 读取 reg query 的输出；失败/超时返回空串。 */
function regOutput(args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile(
      'reg.exe',
      args,
      { windowsHide: true, timeout: 1500, maxBuffer: 128 * 1024 },
      (err, stdout) => resolve(err ? '' : String(stdout ?? ''))
    )
  })
}

/**
 * 向注册表写一个键。
 * name 为空串时写默认值（/ve），否则写指定名称的 REG_SZ 值。
 */
async function addKey(root: string, key: string, name: string | null, value: string): Promise<boolean> {
  const full = root + '\\' + key
  const args = name ? ['add', full, '/v', name, '/t', 'REG_SZ', '/d', value, '/f'] : ['add', full, '/ve', '/t', 'REG_SZ', '/d', value, '/f']
  return reg(args)
}

/** 计算 DLL 与实际可执行文件路径：打包态走 resources，开发态走 build 目录。 */
function paths(): { dll: string; exe: string } {
  const dll = app.isPackaged
    ? join(process.resourcesPath, 'shell-thumb', 'QXThumbNative.dll')
    : join(app.getAppPath(), 'build', 'shell-thumb', 'QXThumbNative.dll')
  return { dll, exe: app.getPath('exe') }
}

/**
 * 写好完整的 COM 注册树：
 *   - CLSID 项：InprocServer32 指向 native DLL，ThreadingModel=Apartment；
 *   - 附加 ThumbExe / ThumbArgs / Marker 供提供器找到并唤起宿主程序；
 *   - 把 .pdf 与 SystemFileAssociations\.pdf 的缩略图处理器指向该 CLSID。
 */
async function writeTree(root: string, dll: string, exe: string, appPath: string): Promise<void> {
  const clsid = 'CLSID\\' + THUMB_CLSID
  await addKey(root, clsid, null, 'QiuXi PDF thumbnail')
  await addKey(root, clsid + '\\InprocServer32', null, dll)
  await addKey(root, clsid + '\\InprocServer32', 'ThreadingModel', 'Apartment')
  // 开发态把资源管理器里的唤起参数设为工程路径，打包态留空
  await addKey(root, clsid, 'ThumbExe', exe)
  await addKey(root, clsid, 'ThumbArgs', app.isPackaged ? '' : appPath)
  await addKey(root, clsid, 'Marker', MARKER)
  // 两处注册保证普通 .pdf 关联和系统级文件关联都能命中
  await addKey(root, '.pdf\\ShellEx\\' + HANDLER, null, THUMB_CLSID)
  await addKey(root, 'SystemFileAssociations\\.pdf\\ShellEx\\' + HANDLER, null, THUMB_CLSID)
}

/**
 * 确保资源管理器缩略图提供器已注册。
 * 返回 false 表示缺少 DLL 或注册失败（不影响应用主功能）。
 */
export async function ensureShellThumb(): Promise<boolean> {
  if (process.platform !== 'win32') return false
  try {
    const { dll, exe } = paths()
    if (!existsSync(dll)) { console.warn('[thumb] 缺少组件：', dll); return false }

    /*
     * 快速路径（26B1V01）：只查一次 CLSID 子树，已指向当前 dll/exe 就直接返回。
     * 之前每次启动都顺序跑 9 个 reg.exe 写整棵树 —— 在低配一体机上和首屏抢进程/IO。
     */
    const probe = await regOutput(['query', HKCU + '\\CLSID\\' + THUMB_CLSID, '/s'])
    /*
     * 只比对 DLL 路径与 Marker（两者都是 ASCII）。
     * 不再比对 exe 路径：安装目录现在固定为 C:\Program Files\QXClass\PDFreader，
     * 但 exe 名叫「秋夕-PDF阅读器.exe」，reg.exe 在 GBK 代码页下输出中文会被
     * Node 按 UTF-8 解码成乱码，比对永远失败，等于每次启动仍重写 9 个键。
     * DLL 路径随安装目录变化，足够判断是否指向当前安装。
     */
    if (probe && probe.toLowerCase().includes(dll.toLowerCase()) && probe.includes(MARKER)) {
      return true
    }

    // 只写 HKCU，避免提权；注册后当前用户立即生效
    await writeTree(HKCU, dll, exe, app.getAppPath())
    /*
     * ★ 审计 P1：不再写 HKLM。
     *   HKLM 需要管理员权限，非提权进程写不进去，全靠 reg add 静默失败撑着；
     *   更关键的是 HKLM...InprocServer32 指向一个**用户可写目录**里的 DLL，
     *   等于给任何本机用户留了一个「替换 DLL 后随资源管理器加载」的提权面。
     *   HKCU 的 CLSID 注册对当前用户同样生效，够用且不需要提权。
     */
    // 清理旧 CLSID，避免升级后残留旧版本组件仍被系统命中
    await reg(['delete', HKCU + '\\CLSID\\' + LEGACY_CLSID, '/f'])
    console.log('[thumb] 缩略图提供器已注册：', dll)
    return true
  } catch (err) {
    console.warn('[thumb] 注册失败：', err)
    return false
  }
}

/** 卸载/关闭缩略图功能时清理注册表项（HKCU 与 HKLM 都尝试删除）。 */
export async function removeShellThumb(): Promise<void> {
  if (process.platform !== 'win32') return
  for (const root of [HKCU, HKLM]) {
    // CLSID 本体（含遗留项）、.pdf 处理器关联、系统文件关联
    await reg(['delete', root + '\\CLSID\\' + THUMB_CLSID, '/f'])
    await reg(['delete', root + '\\CLSID\\' + LEGACY_CLSID, '/f'])
    await reg(['delete', root + '\\.pdf\\ShellEx\\' + HANDLER, '/f'])
    await reg(['delete', root + '\\SystemFileAssociations\\.pdf\\ShellEx\\' + HANDLER, '/f'])
  }
}
