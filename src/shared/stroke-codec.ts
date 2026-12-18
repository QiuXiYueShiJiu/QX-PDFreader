// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * 笔迹编解码（纯函数，主进程 / 渲染层 / 单测共用）。
 *
 * v3 起每笔自带 opacity：滑杆只决定「下一笔」用什么值，
 * 老笔迹（v1/v2）没有 o 字段，解码时回落到 0.92，观感不变。
 */

export interface StrokePoint {
  x: number
  y: number
  /** 采样时间戳（毫秒），用于按速度估算笔锋 */
  t: number
  /** 压力 0~1；鼠标与手指恒为 0，绘制时由速度推算 */
  p: number
}

export interface StrokePayload {
  v: number
  w?: number
  /** 每笔独立透明度（0.2~1） */
  o?: number
  /** 压缩存储：[x, y, t, p] 四元组 */
  d: number[][]
}

export const STROKE_VERSION = 3
export const STROKE_PREFIX = '[笔迹]'
export const LEGACY_STROKE_OPACITY = 0.92

/** 透明度夹紧；脏 payload / settings 不会画出全透明墨迹。 */
export function clampStrokeOpacity(value: unknown, fallback = LEGACY_STROKE_OPACITY): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(1, Math.max(0.2, value))
    : fallback
}

/** 编码成紧凑 JSON；opacity 写进每一笔自己的 payload。 */
export function encodeStroke(
  points: StrokePoint[],
  width: number,
  opacity: number = LEGACY_STROKE_OPACITY
): string {
  const d = points.map((p) => [
    Math.round(p.x * 10) / 10,
    Math.round(p.y * 10) / 10,
    Math.round(p.t),
    Math.round(p.p * 100) / 100
  ])
  const payload: StrokePayload = { v: STROKE_VERSION, w: width, o: clampStrokeOpacity(opacity), d }
  return STROKE_PREFIX + JSON.stringify(payload)
}

/** 解析 v1/v2/v3；老数据一律可读。 */
export function decodeStroke(
  quote: string
): { points: StrokePoint[]; width: number; opacity: number } | null {
  if (!quote?.startsWith(STROKE_PREFIX)) return null
  try {
    const raw = JSON.parse(quote.slice(STROKE_PREFIX.length)) as Record<string, unknown>

    if (Array.isArray(raw.d)) {
      const points: StrokePoint[] = []
      for (const item of raw.d as number[][]) {
        if (!Array.isArray(item) || item.length < 2) continue
        points.push({
          x: Number(item[0]) || 0,
          y: Number(item[1]) || 0,
          t: Number(item[2]) || points.length * 16,
          p: typeof item[3] === 'number' ? item[3] : 0
        })
      }
      if (points.length < 2) return null
      return {
        points,
        width: typeof raw.w === 'number' ? raw.w : 3,
        opacity: clampStrokeOpacity(raw.o)
      }
    }

    if (Array.isArray(raw.points)) {
      const points: StrokePoint[] = []
      for (const item of raw.points as Array<{ x: number; y: number }>) {
        points.push({ x: Number(item.x) || 0, y: Number(item.y) || 0, t: points.length * 16, p: 0 })
      }
      if (points.length < 2) return null
      return {
        points,
        width: typeof raw.width === 'number' ? raw.width : 3,
        opacity: LEGACY_STROKE_OPACITY
      }
    }

    return null
  } catch {
    return null
  }
}
