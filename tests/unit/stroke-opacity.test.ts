// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/** 每笔独立透明度：编解码、老数据兼容、夹紧。 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  clampStrokeOpacity,
  decodeStroke,
  encodeStroke,
  LEGACY_STROKE_OPACITY,
  STROKE_VERSION
} from '../../src/shared/stroke-codec.ts'
import { DEFAULT_SETTINGS, mergeSettings } from '../../src/shared/settings.ts'

const points = [
  { x: 1, y: 2, t: 0, p: 0 },
  { x: 3, y: 4, t: 16, p: 0.5 }
]

test('v3 笔迹保存每一笔自己的透明度', () => {
  const quote = encodeStroke(points, 3, 0.4)
  const decoded = decodeStroke(quote)
  assert.ok(decoded)
  assert.equal(decoded?.opacity, 0.4)
  assert.equal(decoded?.width, 3)
  assert.equal(decoded?.points.length, 2)
  assert.ok(quote.includes(`"v":${STROKE_VERSION}`))
})

test('两笔可有不同透明度，互不覆盖', () => {
  const a = decodeStroke(encodeStroke(points, 2, 0.3))
  const b = decodeStroke(encodeStroke(points, 2, 0.8))
  assert.equal(a?.opacity, 0.3)
  assert.equal(b?.opacity, 0.8)
})

test('v2 老笔迹没有 o 字段，回落到旧版观感 0.92', () => {
  const legacy = '[笔迹]' + JSON.stringify({ v: 2, w: 4, d: [[1, 2, 0, 0], [3, 4, 16, 0]] })
  const decoded = decodeStroke(legacy)
  assert.equal(decoded?.opacity, LEGACY_STROKE_OPACITY)
  assert.equal(decoded?.width, 4)
})

test('透明度夹紧，脏数据不会画出全透明墨迹', () => {
  assert.equal(clampStrokeOpacity(0), 0.2)
  assert.equal(clampStrokeOpacity(2), 1)
  assert.equal(clampStrokeOpacity('0.5'), LEGACY_STROKE_OPACITY)
  assert.equal(decodeStroke(encodeStroke(points, 2, -1))?.opacity, 0.2)
})

test('设置里保存的是下一笔透明度，范围 0.2~1', () => {
  assert.equal(DEFAULT_SETTINGS.penOpacity, 0.92)
  assert.equal(mergeSettings({ penOpacity: 0.5 }).penOpacity, 0.5)
  assert.equal(mergeSettings({ penOpacity: 99 }).penOpacity, 1)
  assert.equal(mergeSettings({}).penOpacity, 0.92)
})
