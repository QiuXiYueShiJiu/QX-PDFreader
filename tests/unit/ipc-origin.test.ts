// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isTrustedIpcOrigin } from '../../src/shared/ipc-origin.ts'

test('isTrustedIpcOrigin：应用自身的 file:// 页面放行', () => {
  assert.equal(isTrustedIpcOrigin('file:///C:/app/out/renderer/index.html'), true)
  assert.equal(isTrustedIpcOrigin('file:///opt/app/index.html?test-hooks=1'), true)
})

test('isTrustedIpcOrigin：开发态 localhost / 127.0.0.1 放行', () => {
  assert.equal(isTrustedIpcOrigin('http://localhost:5173/'), true)
  assert.equal(isTrustedIpcOrigin('https://127.0.0.1:5173/index.html'), true)
})

test('isTrustedIpcOrigin：远程站点与伪装来源一律拒绝', () => {
  for (const url of [
    'https://evil.example/index.html',
    'http://localhost.evil.example/',
    'file://evil.example/share/index.html',
    'data:text/html,<script></script>',
    'javascript:alert(1)',
    '',
    undefined
  ]) {
    assert.equal(isTrustedIpcOrigin(url), false, `不应放行 ${String(url)}`)
  }
})
