// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * 文件关联图标映射的单元测试（26B1V09）。
 *
 * 用户报「所有文件格式都显示成软件图标」，根因是旧代码所有后缀共用一个
 * ProgID + 主程序 exe 图标。这里把「后缀 → 独立 ProgID / 图标文件」钉死，
 * 特别是 jpeg/tiff 没有同名 ico，必须复用 jpg/tif 图标。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import {
  ASSOC_EXTS,
  LEGACY_PROGID,
  assocIconInfo,
  resolveAssocIcon
} from '../../src/main/association-icons.ts'

test('每种格式都有独立的 ProgID 与图标文件', () => {
  const expected: Record<string, [string, string]> = {
    '.pdf': [LEGACY_PROGID, 'pdf.ico'],
    '.png': ['QiuXi.PDFReader.png', 'png.ico'],
    '.jpg': ['QiuXi.PDFReader.jpg', 'jpg.ico'],
    '.jpeg': ['QiuXi.PDFReader.jpg', 'jpg.ico'],
    '.webp': ['QiuXi.PDFReader.webp', 'webp.ico'],
    '.bmp': ['QiuXi.PDFReader.bmp', 'bmp.ico'],
    '.gif': ['QiuXi.PDFReader.gif', 'gif.ico'],
    '.ico': ['QiuXi.PDFReader.ico', 'ico.ico'],
    '.tif': ['QiuXi.PDFReader.tif', 'tif.ico'],
    '.tiff': ['QiuXi.PDFReader.tif', 'tif.ico']
  }
  for (const ext of ASSOC_EXTS) {
    const info = assocIconInfo(ext)
    assert.ok(info, `缺少 ${ext} 的图标映射`)
    assert.deepEqual([info.progId, info.iconFile], expected[ext], `${ext} 映射不对`)
  }
  assert.equal(new Set(ASSOC_EXTS.map((ext) => assocIconInfo(ext)?.progId)).size, 8)
})

test('未支持的后缀 / 空值不返回图标信息', () => {
  assert.equal(assocIconInfo('.docx'), null)
  assert.equal(assocIconInfo(''), null)
  assert.equal(assocIconInfo(undefined), null)
  assert.equal(assocIconInfo('.PDF')?.iconFile, 'pdf.ico')
})

test('DefaultIcon 优先取打包资源，其次开发目录，且带引号与 ,0 索引', () => {
  const resources = join('C:', 'Program Files', 'QX', 'resources')
  const appDir = join('D:', 'dev', 'QX-PDFreader')
  const packed = join(resources, 'file-icons', 'png.ico')
  const dev = join(appDir, 'build', 'file-icons', 'png.ico')
  assert.equal(resolveAssocIcon('png.ico', resources, appDir, (p) => p === packed), `"${packed}",0`)
  assert.equal(resolveAssocIcon('png.ico', resources, appDir, (p) => p === dev), `"${dev}",0`)
  assert.equal(resolveAssocIcon('png.ico', resources, appDir, () => false), null)
})

test('图片格式都标记 PerceivedType=image，PDF 不标记', () => {
  for (const ext of ASSOC_EXTS) {
    const perceived = assocIconInfo(ext)?.perceivedType
    if (ext === '.pdf') assert.equal(perceived, undefined)
    else assert.equal(perceived, 'image', `${ext} 应标记为图片`)
  }
})
