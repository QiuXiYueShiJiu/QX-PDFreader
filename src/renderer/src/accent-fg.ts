// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * 强调色上的字色 —— 纯函数，不依赖 DOM，可在 node 下直接单测。
 *
 * 旧实现用固定阈值 `luminance > 0.42 ? 深字 : 白字`，这是错的：
 * 两条对比度曲线的交点由 (L+0.05)^2 = 0.0525 解得 L≈0.179，
 * 而不是 0.42。于是「中等亮度的蓝」仍被判成白字，深色主题会出现
 * 2.6:1 这种远低于 WCAG AA(4.5:1) 的组合。
 *
 * 正确做法：分别算白字与深字对该强调色的对比度，取较大者。
 * 用户自定义强调色、市场主题包的 accent 也因此自动合规。
 */

/** 浅色强调色上使用的深色前景（RGB 三元组）。 */
export const ACCENT_FG_LIGHT = '255 255 255'
export const ACCENT_FG_DARK = '18 22 30'

/** WCAG 相对亮度；入参为 0-255 的 R G B 三元组 */
export function relativeLuminance(rgb: readonly number[]): number {
  const [r, g, b] = rgb.map((n) => {
    const c = Math.min(255, Math.max(0, n)) / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

/** WCAG 对比度（1 ~ 21） */
export function contrastRatio(a: number, b: number): number {
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

/**
 * @param triple CSS 变量写法，例如 `'88 160 255'`；非法入参返回 null
 * @returns 写回 `--accent-fg` 的 RGB 三元组字符串
 */
export function accentForeground(triple: string): string | null {
  if (typeof triple !== 'string') return null
  const parts = triple.trim().split(/\s+/).map(Number)
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return null
  const accentLum = relativeLuminance(parts)
  const darkLum = relativeLuminance([18, 22, 30])
  return contrastRatio(darkLum, accentLum) > contrastRatio(1, accentLum)
    ? ACCENT_FG_DARK
    : ACCENT_FG_LIGHT
}
