// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * path-guard 的单元测试。
 *
 * 运行：npm test（= node --experimental-strip-types --test tests/unit/*.test.ts）
 * 之所以用 node 内置 test runner：项目原先完全没有测试框架，为了不引入
 * 新依赖与新的 lockfile 变更，先用 Node 22 原生能力把「路径判定」这条
 * 安全边界锁住 —— 它同时是 pdf-file:// 允许集、open-external 与
 * save-binary 三处的共同依赖。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { isPathInside, isExecutableExt, normalizeForCompare } from '../../src/shared/path-guard.ts'

test('isPathInside：同一路径算在内', () => {
  assert.equal(isPathInside('/a/b', '/a/b'), true)
})

test('isPathInside：子路径算在内', () => {
  assert.equal(isPathInside('/a/b', '/a/b/c.pdf'), true)
  assert.equal(isPathInside('/a/b', '/a/b/pages/1.pdf'), true)
})

test('isPathInside：前缀相同的兄弟目录不算在内', () => {
  // 这是字符串 startsWith 最容易出错的一类：'/a/bc' 不能被当成 '/a/b' 的子路径
  assert.equal(isPathInside('/a/b', '/a/bc'), false)
  assert.equal(isPathInside('/u/data', '/u/dataX/a'), false)
})

test('isPathInside：父目录与逃逸路径不算在内', () => {
  assert.equal(isPathInside('/a/b', '/a'), false)
  assert.equal(isPathInside('/a/b', '/a/b/../c'), false)
  assert.equal(isPathInside('/a/b', '/etc/passwd'), false)
})

test('isPathInside：相对路径按进程 cwd 解析后判定', () => {
  const inside = isPathInside(process.cwd(), 'src/shared/path-guard.ts')
  assert.equal(inside, true)
})

test('isPathInside：空入参一律拒绝', () => {
  assert.equal(isPathInside('', '/a/b'), false)
  assert.equal(isPathInside('/a/b', ''), false)
})

test('normalizeForCompare：折叠 . 与 ..（跨平台，不再写死 POSIX 字面量）', () => {
  /*
   * 原断言写死 '/a/c'，在 Windows 上 path.resolve('/a/b/../c') = 'c:\\a\\c'，
   * 导致 npm test 恒红 8 pass / 1 fail。改为同平台解析后再比较。
   */
  assert.equal(normalizeForCompare('/a/b/../c'), normalizeForCompare(resolve('/a/c')))
})

test('normalizeForCompare：末尾分隔符与重复分隔符不影响判定', () => {
  assert.equal(normalizeForCompare('/a/b/'), normalizeForCompare('/a/b'))
})

test('isPathInside：base 带末尾分隔符也算在内', () => {
  assert.equal(isPathInside('/a/b/', '/a/b/c.pdf'), true)
})

test('isPathInside：大小写按平台语义处理', () => {
  const same = isPathInside('/Home/a', '/home/a/file.pdf')
  assert.equal(same, process.platform === 'win32')
})

test('isExecutableExt：拦执行类后缀（含大写与不带点）', () => {
  for (const ext of ['.exe', '.EXE', 'exe', '.bat', '.cmd', '.ps1', '.lnk', '.dll', '.js']) {
    assert.equal(isExecutableExt(ext), true, `应拦截 ${ext}`)
  }
})

test('isExecutableExt：文档类后缀放行', () => {
  for (const ext of ['.pdf', '.docx', '.xlsx', '.txt', '.png', '.zip', '']) {
    assert.equal(isExecutableExt(ext), false, `不应拦截 ${ext}`)
  }
})
