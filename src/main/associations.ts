// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * 文件关联与开机自启（WPS 那套做法）。
 *
 * ── 为什么不是「打开系统设置页让用户自己点」────────────────────
 *   Windows 10/11 把默认程序锁在 `UserChoice` 里，安装器不能直接改它的值
 *   （键上有一条拒绝写入的 ACL，而且值里带一个用扩展名+SID+时间戳算出来的
 *   Hash，写错了系统会静默忽略）。
 *   但**删掉 UserChoice 是允许的**，删掉之后资源管理器会回落到
 *   `HKCU\Software\Classes\.ext` 的默认值 —— 那一条我们能写。
 *   所以流程是：写 ProgID → 写 `.ext` 默认值 → 删 UserChoice → 通知外壳刷新。
 *
 * ── 26B1V09：每种格式独立图标 ─────────────────────────────────
 *   旧实现把所有后缀都指向同一个 ProgID `QiuXi.PDFReader`，DefaultIcon
 *   又是主程序 exe，于是 PDF / PNG / JPG 在资源管理器里全显示成软件图标。
 *   现在每个后缀（或同图标的一组后缀）有独立 ProgID，DefaultIcon 指向
 *   `resources/file-icons/<格式>.ico`；PDF 沿用旧 ProgID 只换图标，
 *   避免升级后 PDF 关联失效。
 *
 * ── 只动 HKCU ────────────────────────────────────────────────
 *   全程 HKCU，不需要管理员，也不碰其它用户和系统级 HKLM。卸载残留只有
 *   几个 ProgID 和默认值，不影响别人。
 */

import { execFile } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { promisify } from 'node:util'
import { join } from 'node:path'
import { app } from 'electron'
import {
  ASSOC_EXTS,
  LEGACY_PROGID,
  assocIconInfo,
  resolveAssocIcon
} from './association-icons'

/* 保持原有导入路径可用：index.ts 从 associations 读取关联后缀列表 */
export { ASSOC_EXTS }

const APP_NAME = '秋夕-PDF阅读器'
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
const RUN_VALUE = 'QiuXiPDFReader'
const CAP_KEY = `HKCU\\Software\\${APP_NAME}\\Capabilities`

const execFileAsync = promisify(execFile)

/**
 * 异步调用 reg.exe 修改注册表（失败静默，例如删除不存在的键）。
 *
 * 26B1V10：这里原来是 execFileSync。一次「刷新图标」要写十来个格式、
 * 每个格式 6 条键，等于同步拉起六十来个 reg.exe 子进程把主进程卡住；
 * 而且启动后 3 秒就跑，正好卡在窗口刚出来时 —— 用户体感就是「打开很慢」。
 */
async function reg(args: string[]): Promise<void> {
  try {
    await execFileAsync('reg.exe', args, { windowsHide: true })
  } catch {
    /* 键不存在时 del 会返回非 0，忽略即可 */
  }
}

/** 读某个后缀当前的默认 ProgID；没有就返回空串 */
async function currentDefault(ext: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync(
      'reg.exe',
      ['query', `HKCU\\Software\\Classes\\${ext}`, '/ve'],
      { encoding: 'utf8', windowsHide: true }
    )
    const m = stdout.match(/REG_SZ\s+(.+)$/m)
    return m ? m[1].trim() : ''
  } catch {
    return ''
  }
}

/** 向指定注册表键写入一个 REG_SZ 值。 */
async function setValue(key: string, name: string, value: string): Promise<void> {
  await reg(['add', key, '/v', name, '/t', 'REG_SZ', '/d', value, '/f'])
}

/** 写入某个格式的 ProgID：打开命令 + 该格式自己的 DefaultIcon。 */
async function writeProgId(ext: string, exe: string): Promise<void> {
  const info = assocIconInfo(ext)
  if (!info) return
  const key = `HKCU\\Software\\Classes\\${info.progId}`
  /* 打包态取 resources/file-icons，开发态取 build/file-icons；都缺就退回主程序图标 */
  const icon =
    resolveAssocIcon(info.iconFile, process.resourcesPath, app.getAppPath(), existsSync) ??
    `"${exe}",0`
  await reg(['add', key, '/ve', '/t', 'REG_SZ', '/d', info.description, '/f'])
  await reg(['add', `${key}\\DefaultIcon`, '/ve', '/t', 'REG_SZ', '/d', icon, '/f'])
  await reg(['add', `${key}\\shell`, '/ve', '/t', 'REG_SZ', '/d', 'open', '/f'])
  await reg(['add', `${key}\\shell\\open`, '/ve', '/t', 'REG_SZ', '/d', '用秋夕-PDF阅读器打开', '/f'])
  await reg([
    'add',
    `${key}\\shell\\open\\command`,
    '/ve',
    '/t',
    'REG_SZ',
    '/d',
    `"${exe}" "%1"`,
    '/f'
  ])
}

/** 通知资源管理器：关联变了，图标和双击行为要重新读。 */
async function notifyShell(): Promise<void> {
  try {
    await execFileAsync(
      'rundll32.exe',
      ['shell32.dll,SHChangeNotify', '0x08000000', '0', '0,0'],
      { windowsHide: true }
    )
  } catch {
    /* 通知失败不影响关联本身 */
  }
  try {
    /* Win10/11 上 SHChangeNotify 不一定清掉旧图标缓存，ie4uinit -show 才真正重建 */
    await execFileAsync(
      join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'ie4uinit.exe'),
      ['-show'],
      { windowsHide: true, timeout: 15000 }
    )
  } catch {
    /* 清缓存失败也不影响关联本身 */
  }
}

/**
 * 生成「图标刷新标记」的内容：记录当前图标方案版本 + 已刷新过的后缀集合。
 *
 * 26B1V10 之前每次启动都盲刷六十来条注册表，属于无谓开销；有了标记，
 * 正常启动只读一次本地小文件、零 reg.exe 子进程，
 * 只有升级（SCHEMA 变化）或用户改勾选（后缀集合变化）后才刷一次。
 */
const ASSOC_ICON_SCHEMA = '26B1V09-per-format'
export function assocIconStamp(exts: string[]): string {
  /* 先按 ASSOC_EXTS 固定顺序过滤，保证勾选集合相同就得到同一个字符串 */
  return ASSOC_ICON_SCHEMA + '|' + ASSOC_EXTS.filter((e) => exts.includes(e)).join(',')
}

/**
 * 只刷新「已经勾过的格式」的 ProgID 图标，不碰 `.ext` 默认值与 UserChoice。
 *
 * 用途：旧版本把统一软件图标写进了 ProgID；升级到 26B1V09 后启动时调一次，
 * 用户无需去设置页重新勾选就能看到 PDF / PNG / JPG 各自的图标。
 * 26B1V10 改为全异步（不再 execFileSync 阻塞主进程），并用 markerPath 去重。
 */
export async function refreshAssociationIcons(
  exts: string[],
  markerPath?: string
): Promise<void> {
  /* 非 Windows 没有 reg.exe / 注册表关联，直接返回 */
  if (process.platform !== 'win32') return
  const wanted = ASSOC_EXTS.filter((ext) => exts.includes(ext))
  if (wanted.length === 0) return
  const stamp = assocIconStamp(wanted)
  if (markerPath) {
    try {
      /* 标记与当前 stamp 一致 = 已经刷过，直接跳过 */
      if (readFileSync(markerPath, 'utf8') === stamp) return
    } catch {
      /* 还没有标记文件：第一次跑 */
    }
  }
  for (const ext of wanted) {
    /* 重写 ProgID 主要是为了更新 DefaultIcon；打开命令仍指向当前 exe */
    await writeProgId(ext, process.execPath)
    const info = assocIconInfo(ext)
    if (!info) continue
    /* SystemFileAssociations 下的 OpenWithProgids 让「打开方式」列表出现该格式自己的 ProgID */
    await reg([
      'add',
      `HKCU\\Software\\Classes\\SystemFileAssociations\\${ext}\\OpenWithProgids`,
      '/v',
      info.progId,
      '/t',
      'REG_SZ',
      '/d',
      '',
      '/f'
    ])
  }
  await notifyShell()
  if (markerPath) {
    try {
      /* 全部成功后才写标记；中途失败下次启动会重试 */
      writeFileSync(markerPath, stamp, 'utf8')
    } catch {
      /* 标记写不进去只是下次会再刷一遍，不影响功能 */
    }
  }
}

/**
 * 把勾选的后缀交给秋夕。
 *
 * 传空数组 = 撤销：把 `.ext` 的默认值和 UserChoice 都删掉，交还给系统默认。
 */
export async function applyAssociations(
  exts: string[]
): Promise<{ ok: boolean; applied: string[]; error?: string }> {
  /* Windows 注册表（reg.exe）专用；Linux/macOS 上直接返回空结果，避免 spawn 失败 */
  if (process.platform !== 'win32') return { ok: false, applied: [], error: '当前系统不支持修改文件关联' }
  const wanted = ASSOC_EXTS.filter((e) => exts.includes(e))
  const exe = process.execPath

  try {
    /* 1) 每种格式独立 ProgID：DefaultIcon / shell open command / 打开方式名称 */
    for (const ext of wanted) await writeProgId(ext, exe)

    /*
     * 2) 只处理「用户这次勾了」的后缀，未勾的一个字都不写。
     *
     *    UserChoice 也只在勾选时删——它是系统里那条「这个后缀归谁」的最终裁定，
     *    删掉等于替用户改默认程序。我们只在用户亲手勾了某个后缀时这么做，
     *    安装、升级、启动一概不碰（applyAssociations 只有设置页会调）。
     */
    for (const ext of wanted) {
      const info = assocIconInfo(ext)
      if (!info) continue
      const key = `HKCU\\Software\\Classes\\${ext}`
      await reg(['add', key, '/ve', '/t', 'REG_SZ', '/d', info.progId, '/f'])
      await reg(['add', `${key}\\OpenWithProgids`, '/v', info.progId, '/t', 'REG_SZ', '/d', '', '/f'])
      /* 旧版把所有格式都塞进 QiuXi.PDFReader，这里把那条旧记录撤掉 */
      if (info.progId !== LEGACY_PROGID) {
        await reg(['delete', `${key}\\OpenWithProgids`, '/v', LEGACY_PROGID, '/f'])
      }
      if (info.perceivedType) {
        await reg(['add', key, '/v', 'PerceivedType', '/t', 'REG_SZ', '/d', info.perceivedType, '/f'])
      }
      await reg([
        'delete',
        `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\${ext}\\UserChoice`,
        '/f'
      ])
      await reg([
        'add',
        `HKCU\\Software\\Classes\\SystemFileAssociations\\${ext}\\OpenWithProgids`,
        '/v',
        info.progId,
        '/t',
        'REG_SZ',
        '/d',
        '',
        '/f'
      ])
    }

    /*
     * 取消勾选的后缀：只撤回**确实是我们写的**那一条。
     * 先读一遍默认值比对 ProgID —— 如果这个后缀后来被别的程序接管了，
     * 或者用户把它指给了别的阅读器，删掉就等于替别人擦屁股。
     */
    for (const ext of ASSOC_EXTS) {
      if (wanted.includes(ext)) continue
      const info = assocIconInfo(ext)
      if (!info) continue
      const key = `HKCU\\Software\\Classes\\${ext}`
      const current = await currentDefault(ext)
      if (current === info.progId || current === LEGACY_PROGID) {
        await reg(['delete', key, '/ve', '/f'])
      }
      await reg(['delete', `${key}\\OpenWithProgids`, '/v', info.progId, '/f'])
      await reg(['delete', `${key}\\OpenWithProgids`, '/v', LEGACY_PROGID, '/f'])
      await reg([
        'delete',
        `HKCU\\Software\\Classes\\SystemFileAssociations\\${ext}\\OpenWithProgids`,
        '/v',
        info.progId,
        '/f'
      ])
    }

    /* 3) 删掉已经没有任何勾选格式在用的旧 ProgID，避免「打开方式」里残留重复项 */
    const usedProgIds = new Set(
      wanted.map((ext) => assocIconInfo(ext)?.progId).filter((id): id is string => Boolean(id))
    )
    const allProgIds = new Set(
      ASSOC_EXTS.map((ext) => assocIconInfo(ext)?.progId).filter((id): id is string => Boolean(id))
    )
    for (const progId of allProgIds) {
      /* 26B1V15：V10 异步化时漏了 await，补齐以免与后续 notifyShell 竞争 */
      if (!usedProgIds.has(progId)) await reg(['delete', `HKCU\\Software\\Classes\\${progId}`, '/f'])
    }
    /* 老版本 1.0.x 的统一图片 ProgID，已由独立 ProgID 取代 */
    await reg(['delete', 'HKCU\\Software\\Classes\\QiuXiImage', '/f'])

    /* 4) 「设置 → 默认应用」里能按应用名找到我们（Capabilities） */
    await setValue(CAP_KEY, 'ApplicationName', APP_NAME)
    await setValue(CAP_KEY, 'ApplicationDescription', '上课能批注的 PDF 阅读器，支持 PDF 与常见图片')
    await reg(['add', `${CAP_KEY}\\FileAssociations`, '/f'])
    for (const ext of ASSOC_EXTS) {
      const info = assocIconInfo(ext)
      if (!info) continue
      /* 26B1V15：同样补齐 await，保证返回 ok 时 Capabilities 已写完 */
      if (wanted.includes(ext)) await setValue(`${CAP_KEY}\\FileAssociations`, ext, info.progId)
      else await reg(['delete', `${CAP_KEY}\\FileAssociations`, '/v', ext, '/f'])
    }
    await reg([
      'add',
      'HKCU\\Software\\RegisteredApplications',
      '/v',
      APP_NAME,
      '/t',
      'REG_SZ',
      '/d',
      `Software\\${APP_NAME}\\Capabilities`,
      '/f'
    ])

    await notifyShell()
    return { ok: true, applied: wanted }
  } catch (error) {
    return { ok: false, applied: [], error: String(error) }
  }
}

/**
 * 开机自启。
 *
 * 写 HKCU\...\Run 一条就够，不需要计划任务也不需要管理员。
 * 用 app.getPath('exe') 而不是 process.execPath：打包后两者相同，
 * 但开发态下 execPath 是 electron.exe，不加参数会起个空白窗口。
 */
export async function setAutoStart(enabled: boolean): Promise<{ ok: boolean; error?: string }> {
  if (process.platform !== 'win32') return { ok: false, error: '当前系统不支持修改 Windows 开机自启' }
  try {
    if (enabled) {
      /*
       * --background：隐藏启动（开机自启），但保留后台节流；
       * 不要用 --hidden（那是自动化测试专用，会关闭节流一直全速跑）。
       */
      await reg([
        'add',
        RUN_KEY,
        '/v',
        RUN_VALUE,
        '/t',
        'REG_SZ',
        '/d',
        `"${app.getPath('exe')}" --background`,
        '/f'
      ])
    } else {
      await reg(['delete', RUN_KEY, '/v', RUN_VALUE, '/f'])
    }
    return { ok: true }
  } catch (error) {
    return { ok: false, error: String(error) }
  }
}

/** 当前开机自启是否开着（读注册表，不靠设置文件猜） */
export async function isAutoStartOn(): Promise<boolean> {
  if (process.platform !== 'win32') return false
  try {
    await execFileAsync('reg.exe', ['query', RUN_KEY, '/v', RUN_VALUE], { windowsHide: true })
    return true
  } catch {
    return false
  }
}
