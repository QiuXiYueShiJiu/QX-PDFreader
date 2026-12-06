// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/** 崩溃日志脱敏与限长的单元测试（S-03 回归护栏）。 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MAX_LOG_DETAIL, sanitizeForLog } from '../../src/shared/log-sanitize.ts'

test('Windows 绝对路径压成文件名（学生姓名/班级不落盘）', () => {
  assert.equal(sanitizeForLog('打开 D:\\班级资料\\张三\\试卷.pdf 失败'), '打开 试卷.pdf 失败')
})

test('POSIX 绝对路径压成文件名', () => {
  assert.equal(sanitizeForLog('读取 /home/teacher/exam.pdf 失败'), '读取 exam.pdf 失败')
})

test('堆栈里的模块路径同样脱敏，保留文件名与行号', () => {
  assert.equal(
    sanitizeForLog('at C:\\app\\resources\\app.asar\\out\\main\\index.js:42:7'),
    'at index.js:42:7'
  )
})

test('单条日志超过上限会被截断，防止渲染层无限灌盘', () => {
  const out = sanitizeForLog('x'.repeat(MAX_LOG_DETAIL + 500))
  assert.equal(out.slice(0, MAX_LOG_DETAIL), 'x'.repeat(MAX_LOG_DETAIL))
  assert.match(out, /已截断/)
  assert.ok(out.length < MAX_LOG_DETAIL + 20)
})

test('非字符串入参不会抛异常', () => {
  assert.equal(sanitizeForLog(undefined), '')
  assert.equal(sanitizeForLog(42), '42')
  assert.doesNotThrow(() => sanitizeForLog({ a: 1 }))
})
