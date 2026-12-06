// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sanitizeLogDetail } from '../../src/shared/log-sanitize.ts'

test('sanitizeLogDetail：Windows 绝对路径只留末段文件名', () => {
  const out = sanitizeLogDetail('D:\\班级资料\\张三\\试卷.pdf 被拒绝')
  assert.match(out, /试卷\.pdf/)
  assert.doesNotMatch(out, /班级资料/)
  assert.doesNotMatch(out, /张三/)
})

test('sanitizeLogDetail：POSIX 绝对路径只留末段文件名', () => {
  const out = sanitizeLogDetail('rejected /home/teacher/张三/试卷.pdf')
  assert.match(out, /试卷\.pdf/)
  assert.doesNotMatch(out, /\/home\/teacher/)
})

test('sanitizeLogDetail：URL 丢弃 userinfo、路径与查询串', () => {
  const out = sanitizeLogDetail('nav-blocked https://user:pw@host.example/张三/试卷.pdf?token=abcdef123456')
  assert.match(out, /https:\/\/host\.example/)
  assert.doesNotMatch(out, /user:pw/)
  assert.doesNotMatch(out, /token=abcdef/)
  assert.doesNotMatch(out, /张三/)
})

test('sanitizeLogDetail：令牌与 key=value 凭据被盖掉', () => {
  const out = sanitizeLogDetail('Bearer abcdefghijklmnop api_key=abcdefghijklmnop password: secretvalue123')
  assert.doesNotMatch(out, /abcdefghijklmnop/)
  assert.doesNotMatch(out, /secretvalue123/)
  assert.match(out, /<REDACTED>/)
})

test('sanitizeLogDetail：Error 对象仍保留类型与首行消息', () => {
  const err = new Error('坏路径 C:\\班级\\张三\\a.pdf')
  const out = sanitizeLogDetail(err)
  assert.match(out, /Error: 坏路径/)
  assert.match(out, /a\.pdf/)
  assert.doesNotMatch(out, /张三/)
})

test('sanitizeLogDetail：单条详情限制在 4096 字符以内', () => {
  const out = sanitizeLogDetail('x'.repeat(10000))
  assert.ok(out.length <= 4096 + 20)
  assert.match(out, /\[truncated\]/)
})

test('sanitizeLogDetail：普通文本与非字符串输入不丢失语义', () => {
  assert.equal(sanitizeLogDetail('被拒绝的后缀 .exe'), '被拒绝的后缀 .exe')
  assert.equal(sanitizeLogDetail(undefined), '')
  assert.equal(sanitizeLogDetail(123), '123')
})
