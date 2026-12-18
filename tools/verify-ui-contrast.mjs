// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * UI 对比度与风格一致性回归（隐藏实例）。
 *
 * 覆盖用户报的「某些情况对比度不够 / 风格错位」：
 *   · 功能区 10px 组标签不再用 0.5 低 alpha 小字
 *   · 侧栏选中项 label 必须达到 WCAG AA 4.5:1
 *   · warm / glass 强调色当小字用时也达到 AA
 *   · muted 在面板底色（--bg）上达到 AA
 *   · --line 变量已定义，dock 分隔线不会整条失效
 *   · 宽度 / 透明度两个并列滑杆读数颜色一致
 *   · .newpdf__ok 用 --accent-fg，而不是写死白字
 *
 * 用法：node tools/verify-ui-contrast.mjs [端口]
 */

import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const PORT = process.argv[2] ?? '9224'

function cdp(expr) {
  const r = spawnSync('node', [join(root, 'scripts', 'cdp-eval.mjs'), PORT, expr], {
    cwd: root,
    windowsHide: true,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 60000
  })
  return `${r.stdout ?? ''}${r.stderr ?? ''}`.trim()
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const fails = []
function check(label, ok, detail = '') {
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? '  —— ' + detail : ''}`)
  if (!ok) fails.push(label)
}

const expr = `(async () => {
  const parse = (s) => {
    const m = /rgba?\\(([^)]+)\\)/.exec(s || '')
    if (!m) return null
    const p = m[1].split(/[,\\s/]+/).filter(Boolean).map(Number)
    return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 }
  }
  const lum = (c) => {
    const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4) }
    return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b)
  }
  const ratio = (a, b) => {
    const l1 = lum(a), l2 = lum(b)
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
  }
  const blend = (fg, bg) => ({
    r: fg.r * fg.a + bg.r * (1 - fg.a),
    g: fg.g * fg.a + bg.g * (1 - fg.a),
    b: fg.b * fg.a + bg.b * (1 - fg.a), a: 1
  })
  const bgOf = (el) => {
    const stack = []
    for (let n = el; n; n = n.parentElement) {
      const c = parse(getComputedStyle(n).backgroundColor)
      if (!c) continue
      if (c.a > 0) stack.push(c)
      if (c.a >= 1) break
    }
    let bg = { r: 255, g: 255, b: 255, a: 1 }
    for (let i = stack.length - 1; i >= 0; i--) bg = blend(stack[i], bg)
    return bg
  }
  const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim().split(/\\s+/).map(Number)
  const s = window.__store.getState()
  s.setDrawMode(true)
  const themes = ['light', 'sepia', 'paper', 'warm', 'plum', 'glow', 'forest', 'metro', 'glass', 'contrast', 'dark', 'night', 'midnight']
  const out = {}
  for (const t of themes) {
    await window.__store.getState().patchSettings({ theme: t })
    await new Promise((r) => setTimeout(r, 140))
    const label = document.querySelector('.ribbon__group-label')
    const rail = document.querySelector('.rail-btn.is-active .rail-btn__label')
    const widthReadout = document.querySelector('.dock__group--width .ribbon__readout')
    const opacityReadout = document.querySelector('.dock__group--opacity .ribbon__readout')
    const labelColor = label ? parse(getComputedStyle(label).color) : null
    const railColor = rail ? blend(parse(getComputedStyle(rail).color), bgOf(rail)) : null
    const railBg = rail ? bgOf(rail) : null
    const accentInk = css('--accent-ink')
    const accent = accentInk.length === 3 ? accentInk : css('--accent')
    const surface = css('--surface')
    const muted = css('--muted')
    const bg = css('--bg')
    const accentFg = css('--accent-fg')
    const temp = document.createElement('button')
    temp.className = 'newpdf__ok'
    temp.textContent = 'probe'
    document.body.appendChild(temp)
    const okColor = parse(getComputedStyle(temp).color)
    temp.remove()
    out[t] = {
      labelAlpha: labelColor ? Math.round(labelColor.a * 100) / 100 : null,
      railRatio: railColor && railBg ? Math.round(ratio(railColor, railBg) * 100) / 100 : null,
      accentRatio: Math.round(ratio({ r: accent[0], g: accent[1], b: accent[2], a: 1 }, { r: surface[0], g: surface[1], b: surface[2], a: 1 }) * 100) / 100,
      mutedRatio: Math.round(ratio({ r: muted[0], g: muted[1], b: muted[2], a: 1 }, { r: bg[0], g: bg[1], b: bg[2], a: 1 }) * 100) / 100,
      line: getComputedStyle(document.documentElement).getPropertyValue('--line').trim(),
      readoutSame: !!widthReadout && !!opacityReadout && getComputedStyle(widthReadout).color === getComputedStyle(opacityReadout).color,
      okUsesAccentFg: okColor && accentFg.length === 3 &&
        Math.abs(okColor.r - accentFg[0]) < 2 && Math.abs(okColor.g - accentFg[1]) < 2 && Math.abs(okColor.b - accentFg[2]) < 2
    }
  }
  /* 恢复默认主题与强调色，避免污染后续用例 */
  await window.__store.getState().patchSettings({ theme: 'sepia', accentColor: '' })
  return JSON.stringify(out)
})()`

console.log('▶ UI 对比度与风格一致性')
const raw = cdp(expr)
let data = null
try { data = JSON.parse(String(raw).split('\n').pop()) } catch { /* 下面统一报错 */ }
if (!data) {
  check('页面返回对比度采样数据', false, raw.slice(0, 200))
} else {
  for (const [theme, v] of Object.entries(data)) {
    check(`${theme}: 功能区组标签不再用低 alpha 小字`, v.labelAlpha === null || v.labelAlpha >= 0.68, `alpha=${v.labelAlpha}`)
    check(`${theme}: 侧栏选中项对比度 ≥ 4.5:1`, v.railRatio === null || v.railRatio >= 4.5, `${v.railRatio}:1`)
    check(`${theme}: 强调色文字版(--accent-ink)对比度 ≥ 4.5:1`, v.accentRatio >= 4.5, `${v.accentRatio}:1`)
    check(`${theme}: muted 在 --bg 上对比度 ≥ 4.5:1`, v.mutedRatio >= 4.5, `${v.mutedRatio}:1`)
    check(`${theme}: --line 已定义`, Boolean(v.line), v.line || '(empty)')
    check(`${theme}: 两个滑杆读数颜色一致`, v.readoutSame)
    check(`${theme}: 新建 PDF 按钮用 --accent-fg`, v.okUsesAccentFg)
  }
}

console.log(`\n=== 结果：${fails.length === 0 ? '全部通过 ✓' : `${fails.length} 项失败`} ===`)
if (fails.length) process.exitCode = 1
