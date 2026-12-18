// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/** ZIP 解压前限额：挡住「压缩很小、解压很大」的炸弹。 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { zipUncompressedSize } from '../../src/shared/zip-guard.ts'
import { zipSync, strToU8 } from 'fflate'

test('普通 zip 能读出解压后总大小', () => {
  const zipped = zipSync({ 'a.txt': strToU8('hello'), 'b.txt': strToU8('world!!') })
  const size = zipUncompressedSize(new Uint8Array(zipped))
  assert.equal(size, 5 + 7)
})

test('空 zip 无法判定，调用方应拒绝', () => {
  assert.equal(zipUncompressedSize(new Uint8Array([1, 2, 3])), null)
})
