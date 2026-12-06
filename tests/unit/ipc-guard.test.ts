// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/** IPC 调用方来源判定的单元测试（S-01 回归护栏）。 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isTrustedFrameUrl } from '../../src/shared/path-guard.ts'

const appRoot = join(process.cwd(), 'app')
const devOrigin = 'http://localhost:5173'
const own = (rel: string): string => pathToFileURL(join(appRoot, rel)).href

test('放行本应用目录下的 html 页面', () => {
  assert.equal(isTrustedFrameUrl(own('renderer/index.html'), { appRoot }), true)
  assert.equal(isTrustedFrameUrl(own('renderer/print.html'), { appRoot }), true)
})

test('放行带查询串的本应用页面（test-hooks=?… 场景）', () => {
  assert.equal(isTrustedFrameUrl(`${own('renderer/index.html')}?test-hooks=1`, { appRoot }), true)
})

test('拒绝应用目录之外的 file:// 页面', () => {
  assert.equal(isTrustedFrameUrl(pathToFileURL(join(process.cwd(), 'evil.html')).href, { appRoot }), false)
})

test('放行 --app-root 指定的自动化/缩略图载荷根', () => {
  const payloadRoot = join(process.cwd(), 'build-fixtures', 'payload')
  const page = pathToFileURL(join(payloadRoot, 'out', 'renderer', 'index.html')).href
  assert.equal(isTrustedFrameUrl(page, { appRoot }), false)
  assert.equal(isTrustedFrameUrl(page, { appRoot, extraRoots: [payloadRoot] }), true)
  // 同一目录下非 html 资源仍不合法
  assert.equal(
    isTrustedFrameUrl(pathToFileURL(join(payloadRoot, 'out', 'renderer', 'worker.js')).href, { appRoot, extraRoots: [payloadRoot] }),
    false
  )
})

test('拒绝非 html 的本应用资源（防止任意资源被当作调用来源）', () => {
  assert.equal(isTrustedFrameUrl(own('renderer/worker.js'), { appRoot }), false)
})

test('拒绝 data: / about:blank / 空串 / 畸形 URL', () => {
  for (const url of ['data:text/html,<script>1</script>', 'about:blank', '', 'not a url']) {
    assert.equal(isTrustedFrameUrl(url, { appRoot }), false, `应拒绝 ${url}`)
  }
})

test('无 devOrigin 时一律拒绝 http(s)', () => {
  assert.equal(isTrustedFrameUrl('http://localhost:5173/', { appRoot }), false)
  assert.equal(isTrustedFrameUrl('https://github.com/', { appRoot }), false)
})

test('开发态只放行 devOrigin 同源的 localhost', () => {
  assert.equal(isTrustedFrameUrl('http://localhost:5173/?x=1', { appRoot, devOrigin }), true)
  assert.equal(isTrustedFrameUrl('http://127.0.0.1:5173/', { appRoot, devOrigin: 'http://127.0.0.1:5173' }), true)
  assert.equal(isTrustedFrameUrl('http://evil.com/', { appRoot, devOrigin }), false)
  assert.equal(isTrustedFrameUrl('http://localhost:9999/', { appRoot, devOrigin }), false)
})
