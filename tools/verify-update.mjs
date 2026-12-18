// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * 更新功能回归（离线，不真的连官网 / 镜像站）。
 *
 * ★ 契约已于 26B1V01 变更：更新改为「只提示、不下载」。
 *   旧版这里验的是 toast + 下载 stage（data-update-toast / updateStage=error /
 *   update-install / update-later …），而现产品是居中模态框 UpdateDialog：
 *     · [data-update-dialog="1"] / .upd-mask
 *     · 四个按钮：update-now / update-snooze / update-skip / update-never
 *     · 点按钮只写设置并收起弹框，不发任何网络请求
 *   旧用例按新版本注入后会在弹框上找不到 update-close，抛错退出，
 *   把 .upd-mask 永久留在页面最上层 —— 后续 content-edit / edit-shapes /
 *   tabs 的点击全被它挡住，白红一片。所以这里整体按新契约重写，
 *   并用 try/finally 保证无论断言成败都把状态清干净。
 *
 * 用法：node tools/run-verify-suite.mjs --dev <port> verify-update.mjs
 */

import { spawnSync } from 'node:child_process'

const PORT = Number(process.argv[2] ?? 9521)
const CDP = process.cwd().replace(/\\/g, '/') + '/scripts/cdp-eval.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function evl(expression) {
  const run = spawnSync(process.execPath, [CDP, String(PORT), expression], {
    encoding: 'utf8',
    timeout: 60000
  })
  const out = (run.stdout ?? '').trim()
  if (run.status !== 0) throw new Error((run.stderr || out).slice(0, 400))
  try {
    return JSON.parse(out)
  } catch {
    return out
  }
}

let failed = 0
const check = (name, ok, detail) => {
  if (ok) console.log(`  ✓ ${name}${detail ? `：${detail}` : ''}`)
  else {
    failed += 1
    console.log(`  ✗ ${name}${detail ? `：${detail}` : ''}`)
  }
}

/** 注入一条「有新版本」信息；source 决定弹框里的来源文案 */
const inject = (source) => `(() => {
  window.__store.getState().setUpdateInfo({
    ok: true, newer: true,
    current: '1.0.1.0', latest: '1.0.2.0',
    page: 'https://example.invalid/release',
    source: '${source}',
    asset: { name: 'fake-setup.exe', size: 1024, url: 'https://example.invalid/never-download.exe' }
  })
  return true
})()`

const main = async () => {
  // 记住原始偏好，收尾时还原，免得污染后续用例
  const before = evl(`JSON.stringify({
    updateChannel: window.__store.getState().settings.updateChannel,
    updateAutoCheck: window.__store.getState().settings.updateAutoCheck,
    updateSkipVersion: window.__store.getState().settings.updateSkipVersion,
    updateSnoozeUntil: window.__store.getState().settings.updateSnoozeUntil,
    updateNotify: window.__store.getState().settings.updateNotify
  })`)

  try {
    // 等渲染层就绪
    for (let i = 0; i < 80; i += 1) {
      const ready = evl('Boolean(window.__store && document.querySelector(".pdf-page"))')
      if (ready) break
      await sleep(250)
    }

    // ① 设置面板入口
    evl('window.__store.getState().setShowSettings(true), true')
    await sleep(350)
    const hasButton = evl('Boolean(document.querySelector("[data-tb-id=\\"settings-check-update\\"]"))')
    check('设置面板里有「检查更新」按钮', hasButton === true, `button=${hasButton}`)

    const autoDefault = evl('window.__store.getState().settings.updateAutoCheck')
    check('自动检查更新是布尔开关', typeof autoDefault === 'boolean', `updateAutoCheck=${autoDefault}`)

    const hasSwitch = evl(
      'Boolean(document.querySelector("input[type=checkbox][id$=\\"update-auto\\"]"))'
    )
    check('自动检查开关渲染出来了', hasSwitch === true, `switch=${hasSwitch}`)

    // ①b 更新来源选择（自动 / 镜像站 / GitHub）
    const channels = evl(`(() => {
      const root = document.querySelector('[data-update-channel]')
      if (!root) return null
      return {
        options: [...root.querySelectorAll('[data-update-channel-option]')].map((b) => b.getAttribute('data-update-channel-option')),
        pressed: [...root.querySelectorAll('[data-update-channel-option]')].filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.getAttribute('data-update-channel-option')),
        now: window.__store.getState().settings.updateChannel
      }
    })()`)
    check(
      '设置页提供「自动 / 镜像站 / GitHub」三个更新来源',
      Boolean(channels) && ['auto', 'mirror', 'github'].every((v) => channels.options.includes(v)),
      JSON.stringify(channels)
    )
    check(
      '高亮与 store 里的通道一致',
      Boolean(channels) && channels.pressed.join(',') === channels.now,
      JSON.stringify(channels)
    )
    evl(`(() => {
      const btn = document.querySelector('[data-update-channel-option="github"]')
      if (btn) btn.click()
      return true
    })()`)
    await sleep(250)
    const afterPick = evl('window.__store.getState().settings.updateChannel')
    check('点「GitHub」后设置里真的切到这个通道', afterPick === 'github', `updateChannel=${afterPick}`)

    evl('window.__store.getState().setShowSettings(false), true')
    await sleep(250)

    // ② 注入「有新版本」→ 居中弹框出现（不再自动下载）
    evl(inject('github'))
    let dialog = null
    for (let i = 0; i < 40; i += 1) {
      await sleep(150)
      dialog = evl(`(() => { const el = document.querySelector('[data-update-dialog="1"]'); return el ? el.textContent.replace(/\\s+/g, " ").trim() : null })()`)
      if (dialog) break
    }
    check('注入新版本后弹框出现', Boolean(dialog), String(dialog ?? '').slice(0, 80))
    check('弹框里写明了新版本号', String(dialog ?? '').includes('v1.0.2.0'), String(dialog ?? '').slice(0, 80))
    check('弹框标出了结果来自哪条通道', String(dialog ?? '').includes('GitHub'), String(dialog ?? '').slice(0, 100))
    check(
      '弹框提供「前往官网下载 / 七天不通知 / 跳过这个版本 / 不再通知」四个按钮',
      evl(`['update-now','update-snooze','update-skip','update-never'].every((id) => Boolean(document.querySelector('[data-tb-id="' + id + '"]')))`) === true
    )

    // ③ 七天不通知 → 只写偏好 + 收起，不发网络请求
    evl('document.querySelector("[data-tb-id=\\"update-snooze\\"]").click(), true')
    await sleep(300)
    check(
      '点「七天不通知」后弹框收起',
      evl('!document.querySelector("[data-update-dialog=\\"1\\"]")') === true
    )
    const snoozeUntil = evl('window.__store.getState().settings.updateSnoozeUntil')
    check('七天不通知写进了设置', Number(snoozeUntil) > Date.now(), `snoozeUntil=${snoozeUntil}`)

    // ④ 跳过这个版本 → 记录版本号
    evl(inject('mirror'))
    await sleep(300)
    evl('document.querySelector("[data-tb-id=\\"update-skip\\"]").click(), true')
    await sleep(300)
    const skipped = evl('window.__store.getState().settings.updateSkipVersion')
    check('跳过版本写进了设置', skipped === '1.0.2.0', `updateSkipVersion=${skipped}`)

    // ⑤ 再次注入仍能弹出（dismiss 只作用于当前这一次）
    evl(inject('github'))
    await sleep(300)
    check(
      '再次注入会重新弹框',
      evl('Boolean(document.querySelector("[data-update-dialog=\\"1\\"]"))') === true
    )
  } finally {
    /*
     * ★ 必须无条件执行：弹框是全屏 .upd-mask，留着会挡住后面所有用例的点击。
     */
    try {
      evl(`(() => {
        const s = window.__store.getState()
        s.setUpdateInfo(null)
        window.__store.setState({ updateDismissed: false, updateStage: 'idle', updateFile: '' })
        const before = ${JSON.stringify(before)}
        void s.patchSettings({
          updateChannel: before.updateChannel,
          updateAutoCheck: before.updateAutoCheck,
          updateSkipVersion: before.updateSkipVersion,
          updateSnoozeUntil: before.updateSnoozeUntil,
          updateNotify: before.updateNotify
        })
        return true
      })()`)
    } catch (error) {
      console.error('✗ 收尾清理失败：', error)
      failed += 1
    }
  }

  console.log(failed === 0 ? '\n✓ 更新功能（提示型弹框）全部通过' : `\n✗ ${failed} 项失败`)
  process.exit(failed === 0 ? 0 : 1)
}

main().catch((error) => {
  console.error('✗ 用例异常：', error)
  process.exit(1)
})
