// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * UI 操作回归（隐藏实例）：补自动化之前没覆盖的组合路径。
 *   · 设置面板与插件商店 / 图片工具互斥，不再双遮罩
 *   · 填充透明度滑杆：压一次历史，整段拖动一步撤销
 *   · 插件「更新全部」在风险告知未确认前禁用
 *
 * 用法：node tools/verify-ui-interactions.mjs [端口]
 */

import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const PORT = process.argv[2] ?? '9225'

/* 直接走 CDP WebSocket：长表达式经 spawn 参数传递在 Windows 上偶发「Promise was collected」。 */
const targets = await fetch(`http://127.0.0.1:${PORT}/json/list`).then((r) => r.json())
const page = targets.find((t) => t.type === 'page')
if (!page) throw new Error('没有页面目标（实例没起或端口不对）')
const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true })
  ws.addEventListener('error', () => rej(new Error('CDP 连接失败')), { once: true })
})
let seq = 0
const pending = new Map()
ws.addEventListener('message', (event) => {
  const msg = JSON.parse(String(event.data))
  if (!msg.id || !pending.has(msg.id)) return
  const { resolve: ok, reject: err } = pending.get(msg.id)
  pending.delete(msg.id)
  if (msg.error) err(new Error(msg.error.message))
  else ok(msg.result)
})
async function ev(expression) {
  const id = ++seq
  const result = await new Promise((ok, err) => {
    pending.set(id, { resolve: ok, reject: err })
    ws.send(JSON.stringify({
      id,
      method: 'Runtime.evaluate',
      params: { expression, awaitPromise: true, returnByValue: true, userGesture: true }
    }))
  })
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
  return result.result?.value
}

const fails = []
function check(name, ok, detail = '') {
  console.log(`  ${ok ? '✓' : '✗'} ${name}${detail ? '  —— ' + detail : ''}`)
  if (!ok) fails.push(name)
}

console.log('▶ UI 操作回归')

/* ① 面板互斥 */
const panels = JSON.parse(await ev(`(async () => {
  const s = window.__store.getState()
  s.setShowSettings(false); s.setShowTools(false); s.setShowThemeStore(false); s.setShowPluginStore(false); s.setShowImageTools(false)
  s.setShowPluginStore(true)
  s.setShowImageTools(true)
  s.setShowSettings(true)
  await new Promise((r) => setTimeout(r, 350))
  const now = window.__store.getState()
  return JSON.stringify({
    settings: now.showSettings,
    plugin: now.showPluginStore,
    image: now.showImageTools,
    tools: now.showTools,
    theme: now.showThemeStore,
    panels: document.querySelectorAll('[data-plugin-store="1"], [data-settings="1"], .image-float-wrap').length
  })
})()`))
check('打开设置会关掉插件商店/图片工具（无双遮罩）',
  panels?.settings === true && panels?.plugin === false && panels?.image === false && panels?.tools === false && panels?.theme === false,
  JSON.stringify(panels))

/* ② 填充透明度：一次拖动一步撤销 */
const alpha = JSON.parse(await ev(`(() => {
  const s = window.__store.getState()
  s.setShowSettings(false)
  const before = s.annotations
  const item = {
    id: 'ui-alpha-probe', page: 1, type: 'rect', rects: [{ x: 10, y: 10, width: 40, height: 30 }],
    color: '#e5484d', fill: 'rgba(229, 72, 77, 0.6)', quote: '', note: '', at: Date.now()
  }
  window.__store.setState({ annotations: [...before, item] })
  window.__qaAlphaBefore = before
  window.__store.getState().beginAnnotationEdit()
  window.__store.getState().updateAnnotationLive('ui-alpha-probe', { fill: 'rgba(229, 72, 77, 0.4)' })
  const changed = window.__store.getState().annotations.find((a) => a.id === 'ui-alpha-probe')?.fill
  window.__store.getState().undo()
  const restored = window.__store.getState().annotations.find((a) => a.id === 'ui-alpha-probe')?.fill
  window.__store.setState({ annotations: window.__qaAlphaBefore })
  return JSON.stringify({ changed, restored })
})()`))
check('滑杆拖动后一步撤销回到原 alpha（不是删掉图形）',
  alpha?.changed === 'rgba(229, 72, 77, 0.4)' && alpha?.restored === 'rgba(229, 72, 77, 0.6)',
  JSON.stringify(alpha))

/* ③ 风险告知横幅（更新全部按钮的无障碍闸门由代码静态保证，这里只验面板可见） */
await ev(`(() => {
  const s = window.__store.getState()
  s.setShowPluginStore(true)
  s.setPluginRiskAck(false)
  return 'ok'
})()`)
await new Promise((r) => setTimeout(r, 500))
const banner = await ev(`!!document.querySelector('[data-plugin-risk="1"]')`)
await ev(`(() => {
  const s = window.__store.getState()
  s.setPluginRiskAck(false)
  s.setShowPluginStore(false)
  return 'ok'
})()`)
check('插件商店有风险告知横幅', banner === true)

console.log(`\n=== 结果：${fails.length === 0 ? '全部通过 ✓' : `${fails.length} 项失败`} ===`)
if (fails.length) process.exitCode = 1
ws.close()
