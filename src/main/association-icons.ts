// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

import { join } from 'node:path'

/**
 * 文件关联图标映射（26B1V09）。
 *
 * ── 为什么单独拆一个文件 ───────────────────────────────────
 *   旧实现把所有后缀都写到同一个 ProgID `QiuXi.PDFReader` 上，
 *   DefaultIcon 指向主程序 exe —— 于是 PDF、PNG、JPG 在资源管理器里
 *   全都显示成同一个软件图标，而不是各自的格式图标。
 *
 *   现在每种（或每组同图标的）格式有独立 ProgID，图标取自随包发布的
 *   `resources/file-icons/<iconFile>`。这里只放纯数据与纯函数：
 *   associations.ts 负责写注册表，单测可以在不依赖 Windows / Electron 的
 *   情况下钉死「哪个后缀用哪个图标」。
 */

/** 关联候选项：顺序与设置页 / 首次启动向导保持一致 */
export const ASSOC_EXTS = [
  '.pdf',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.bmp',
  '.gif',
  '.ico',
  '.tif',
  '.tiff'
] as const

export type AssocExt = (typeof ASSOC_EXTS)[number]

/** 一个后缀对应的 ProgID / 图标 / 资源管理器描述 */
export interface AssocIconInfo {
  /** 注册表里的 ProgID；PDF 沿用旧值以兼容已有关联 */
  progId: string
  /** resources/file-icons 下的图标文件名 */
  iconFile: string
  /** 「打开方式」列表里显示的名称 */
  description: string
  /** 图片格式写到 .ext 的 PerceivedType，便于资源管理器按图片处理 */
  perceivedType?: 'image'
}

/** PDF 的旧 ProgID：继续作为 PDF 的 ProgID，避免升级后 PDF 关联失效 */
export const LEGACY_PROGID = 'QiuXi.PDFReader'

const INFO: Record<AssocExt, AssocIconInfo> = {
  '.pdf': {
    progId: LEGACY_PROGID,
    iconFile: 'pdf.ico',
    description: 'PDF 文档（用秋夕-PDF阅读器打开）'
  },
  '.png': {
    progId: 'QiuXi.PDFReader.png',
    iconFile: 'png.ico',
    description: 'PNG 图片（用秋夕-PDF阅读器打开）',
    perceivedType: 'image'
  },
  '.jpg': {
    progId: 'QiuXi.PDFReader.jpg',
    iconFile: 'jpg.ico',
    description: 'JPEG 图片（用秋夕-PDF阅读器打开）',
    perceivedType: 'image'
  },
  '.jpeg': {
    progId: 'QiuXi.PDFReader.jpg',
    iconFile: 'jpg.ico',
    description: 'JPEG 图片（用秋夕-PDF阅读器打开）',
    perceivedType: 'image'
  },
  '.webp': {
    progId: 'QiuXi.PDFReader.webp',
    iconFile: 'webp.ico',
    description: 'WebP 图片（用秋夕-PDF阅读器打开）',
    perceivedType: 'image'
  },
  '.bmp': {
    progId: 'QiuXi.PDFReader.bmp',
    iconFile: 'bmp.ico',
    description: 'BMP 图片（用秋夕-PDF阅读器打开）',
    perceivedType: 'image'
  },
  '.gif': {
    progId: 'QiuXi.PDFReader.gif',
    iconFile: 'gif.ico',
    description: 'GIF 图片（用秋夕-PDF阅读器打开）',
    perceivedType: 'image'
  },
  '.ico': {
    progId: 'QiuXi.PDFReader.ico',
    iconFile: 'ico.ico',
    description: 'ICO 图标（用秋夕-PDF阅读器打开）',
    perceivedType: 'image'
  },
  '.tif': {
    progId: 'QiuXi.PDFReader.tif',
    iconFile: 'tif.ico',
    description: 'TIFF 图片（用秋夕-PDF阅读器打开）',
    perceivedType: 'image'
  },
  '.tiff': {
    progId: 'QiuXi.PDFReader.tif',
    iconFile: 'tif.ico',
    description: 'TIFF 图片（用秋夕-PDF阅读器打开）',
    perceivedType: 'image'
  }
}

/** 取后缀对应的图标信息；未支持的后缀返回 null。 */
export function assocIconInfo(ext: string | undefined | null): AssocIconInfo | null {
  if (typeof ext !== 'string') return null
  const normalized = ext.toLowerCase()
  return INFO[normalized as AssocExt] ?? null
}

/**
 * 解析 DefaultIcon 的注册表值：打包态读 `resources/file-icons/`，
 * 开发态读 `<项目>/build/file-icons/`；文件不存在返回 null，由调用方退回主程序图标。
 *
 * 返回值带 `,0` 图标索引与引号（路径含空格时必须加引号，否则资源管理器只读到前半段）。
 */
export function resolveAssocIcon(
  iconFile: string,
  resourcesDir: string,
  appDir: string,
  exists: (path: string) => boolean
): string | null {
  for (const candidate of [
    join(resourcesDir, 'file-icons', iconFile),
    join(appDir, 'build', 'file-icons', iconFile)
  ]) {
    if (exists(candidate)) return `"${candidate}",0`
  }
  return null
}

