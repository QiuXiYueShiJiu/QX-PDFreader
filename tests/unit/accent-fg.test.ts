// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/** 强调色前景判定的单元测试（U-01 / U-04 回归护栏）。 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ACCENT_FG_DARK,
  ACCENT_FG_LIGHT,
  accentForeground,
  accentInk,
  contrastRatio,
  relativeLuminance
} from '../../src/renderer/src/accent-fg.ts'

test('相对亮度与对比度的基准值', () => {
  assert.equal(relativeLuminance([0, 0, 0]), 0)
  assert.equal(relativeLuminance([255, 255, 255]), 1)
  assert.ok(Math.abs(contrastRatio(1, 0) - 21) < 1e-9)
})

test('深色主题亮蓝强调色必须改用深字（原实现误判为白字）', () => {
  assert.equal(accentForeground('88 160 255'), ACCENT_FG_DARK)
  assert.equal(accentForeground('112 158 255'), ACCENT_FG_DARK)
})

test('Metro / 浅色 / 米色主题保持白字', () => {
  assert.equal(accentForeground('0 120 212'), ACCENT_FG_LIGHT)
  assert.equal(accentForeground('42 111 212'), ACCENT_FG_LIGHT)
  assert.equal(accentForeground('156 100 40'), ACCENT_FG_LIGHT)
})

test('非法三元组返回 null，调用方保持上一次的值', () => {
  for (const bad of ['', 'a b c', '1 2', '1 2 3 4', '   ']) {
    assert.equal(accentForeground(bad), null, `应拒绝 ${JSON.stringify(bad)}`)
  }
})

test('修复后所有内置主题的强调色前景都达到 WCAG AA 4.5:1', () => {
  // 与 styles/base.css + styles/components.css 的最终取值一致
  const themes: Record<string, string> = {
    light: '42 111 212',
    dark: '88 160 255',
    sepia: '156 100 40',
    metro: '0 120 212',
    night: '112 158 255',
    forest: '48 120 78',
    warm: '146 92 38',
    contrast: '255 196 64'
  }
  const fgLum = (s: string): number =>
    relativeLuminance(s.split(' ').map(Number))
  const darkLum = fgLum(ACCENT_FG_DARK)
  const whiteLum = fgLum(ACCENT_FG_LIGHT)

  for (const [name, triple] of Object.entries(themes)) {
    const chosen = accentForeground(triple)
    assert.ok(chosen, `${name} 应返回有效前景色`)
    const bgLum = fgLum(triple)
    const ratio = contrastRatio(bgLum, chosen === ACCENT_FG_DARK ? darkLum : whiteLum)
    assert.ok(ratio >= 4.5, `${name} 对比度 ${ratio.toFixed(2)}:1 低于 4.5:1`)
    // 选中的必须是两者中较优的那个
    assert.ok(
      chosen === (contrastRatio(bgLum, darkLum) > contrastRatio(bgLum, whiteLum) ? ACCENT_FG_DARK : ACCENT_FG_LIGHT)
    )
  }
})

test('用户自定义浅色强调色自动切成深字', () => {
  assert.equal(accentForeground('250 240 120'), ACCENT_FG_DARK)
})

test('强调色当文字用时按底色自动压暗/提亮到 AA', () => {
  const lightSurface = '255 255 255'
  const lightBg = '243 244 247'
  const darkSurface = '30 34 43'
  const darkBg = '22 25 32'
  const cases: Array<[string, string, string]> = [
    ['42 111 212', lightSurface, lightBg],
    ['146 92 38', '250 248 243', '236 233 227'],
    ['60 100 220', '255 255 255', '233 239 250'],
    ['88 160 255', darkSurface, darkBg],
    ['86 190 214', '22 32 52', '14 22 38']
  ]
  for (const [accent, surface, bg] of cases) {
    const ink = accentInk(accent, surface, bg)
    assert.ok(ink, `${accent} 应返回可读文字色`)
    const c = ink.split(' ').map(Number)
    const lum = relativeLuminance(c)
    const sLum = relativeLuminance(surface.split(' ').map(Number))
    const bLum = relativeLuminance(bg.split(' ').map(Number))
    assert.ok(contrastRatio(lum, sLum) >= 4.5, `${accent} → ${ink} 对 surface 仅 ${contrastRatio(lum, sLum).toFixed(2)}:1`)
    assert.ok(contrastRatio(lum, bLum) >= 4.5, `${accent} → ${ink} 对 bg 仅 ${contrastRatio(lum, bLum).toFixed(2)}:1`)
  }
})
