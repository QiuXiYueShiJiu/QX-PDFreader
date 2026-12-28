// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * 损坏 PDF 修复的安全护栏单测（26B1V15）。
 *
 * 重点钉死两件事：
 *   ① 密码错误 / 用户取消不会被当成「可修复」；
 *   ② 畸形 PDF 里出现异常大的对象编号时直接拒绝，不得进入
 *      「从 0 到 maxObj 逐行生成 xref」的循环导致 OOM。
 * 用 node --experimental-strip-types --test 直接跑，不依赖 Electron。
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { isRepairablePdfError, rebuildPdf } from '../../src/main/pdf-repair.ts'

/** 拼一份最小可修复 PDF：%PDF 头 + Catalog + Page 对象（故意缺 xref/trailer/%%EOF） */
function minimalPdf(): Buffer {
  return Buffer.from(
    '%PDF-1.7\n' +
      '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n' +
      '2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n',
    'latin1'
  )
}

test('isRepairablePdfError：密码与取消异常一律不修', () => {
  assert.equal(isRepairablePdfError('PasswordException', 'password required'), false)
  assert.equal(isRepairablePdfError('AbortException', 'aborted'), false)
  assert.equal(isRepairablePdfError('InvalidPDFException', 'Invalid PDF structure'), true)
  assert.equal(isRepairablePdfError(undefined, 'missing PDF'), true)
})

test('rebuildPdf：缺少 xref/trailer 时能重建完整结构', () => {
  const { data, action } = rebuildPdf(minimalPdf())
  const text = data.toString('latin1')
  assert.match(text, /^%PDF-1\.7/)
  assert.match(text, /xref\n0 3\n/)
  assert.match(text, /\/Root 1 0 R/)
  assert.match(text, /startxref\n\d+\n%%EOF\n$/)
  assert.match(action, /重建 xref/)
})

test('rebuildPdf：带垃圾前缀时先剥离再重建', () => {
  const raw = Buffer.concat([Buffer.from('JUNK-PREFIX\n'), minimalPdf()])
  const { data } = rebuildPdf(raw)
  assert.ok(data.toString('latin1').startsWith('%PDF-1.7'))
})

test('rebuildPdf：对象编号异常大时安全拒绝，不分配上亿行', () => {
  const evil = Buffer.from(
    '%PDF-1.7\n' +
      '% ' + 'x'.repeat(80) + '\n' +
      '999999999 0 obj\n<< /Type /Catalog >>\nendobj\n',
    'latin1'
  )
  assert.throws(() => rebuildPdf(evil), /对象编号异常/)
})

test('rebuildPdf：找不到 Catalog 时拒绝修复', () => {
  const noCatalog = Buffer.from(
    '%PDF-1.7\n1 0 obj\n<< /Type /Pages /Count 0 /MediaBox [0 0 595 842] >>\nendobj\n',
    'latin1'
  )
  assert.throws(() => rebuildPdf(noCatalog), /Catalog/)
})
