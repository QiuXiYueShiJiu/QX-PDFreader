// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * 日志脱敏 —— 纯函数，不依赖 electron，可在 node 下直接单测。
 *
 * 隐私要求：日志里不能出现 `D:\班级资料\张三\试卷.pdf` 这类路径，
 * 里面有学生姓名和班级。凡是「盘符:\…\name.ext」或 POSIX 绝对路径，
 * 一律压成末段文件名；堆栈里的 node_modules 路径同样处理。
 *
 * 另外给单条记录加长度上限：crash.log 只在启动时轮转，运行期由渲染层
 * 上报的 message/stack 若无上限，可被无成本地写满磁盘。
 */

export const MAX_LOG_DETAIL = 4096

/** 去掉绝对路径，只留文件名；并限制单条日志长度 */
export function sanitizeForLog(input: unknown): string {
  const text = typeof input === 'string' ? input : String(input ?? '')
  const stripped = text
    .replace(/[A-Za-z]:\\[^\s'"()<>]*\\([^\s\\'"()<>]+)/g, '$1')
    .replace(/\/[^\s'"()<>]*\/([^\s/'"()<>]+)/g, '$1')
  return stripped.length > MAX_LOG_DETAIL
    ? `${stripped.slice(0, MAX_LOG_DETAIL)}…[已截断]`
    : stripped
}
