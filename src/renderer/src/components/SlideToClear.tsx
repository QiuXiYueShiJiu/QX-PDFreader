// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * 弹簧式滑动清屏。
 *
 * 交互来自鸿合 π6 的「滑动清页」（现场调研确认）：
 *   一条轨道，圆钮在左端；按住往右拖，拖到底触发清屏；
 *   松手后圆钮**弹回原位** —— 所以叫「弹簧式」。
 *
 * 为什么用滑动确认而不是点一下或弹对话框：
 *   · 直接点：清掉整页批注不可撤销，误触代价太大
 *   · 对话框：课堂上多一次「确认」点击很打断节奏，而且一体机上弹窗难看
 *   · 滑动：既需要明确的意图（拖到底是刻意动作），又不打断（不用看弹窗）
 *
 * 实现要点：
 *   · 用 Pointer Events 而不是鼠标事件 —— 一体机是触摸屏，
 *     必须同时支持手指、触屏笔与鼠标
 *   · setPointerCapture 让手指滑出轨道也继续跟踪，不会中途断掉
 *   · 拖动状态与进度同时写进 ref：pointermove/up 永远读到最新值，
 *     不依赖 React 状态异步刷新（触屏上 move 事件密集时尤其重要）
 *   · 触屏关键修复：base.css 的 `[role='button'] { touch-action: manipulation }`
 *     会覆盖本组件的 `touch-action: none`，浏览器把拖动当成页面手势，
 *     立刻发 pointercancel，表现为「圆钮拖不动」。见 slideclear.css 里
 *     用更高优先级选择器锁定 `touch-action: none`
 */

import { useCallback, useRef, useState } from 'react'
import { ChevronsRight, Trash2 } from 'lucide-react'

/** 松手触发清屏的阈值：拖到 ≥92% 即算「拖到底」，留出手指够不到最右端的余量 */
const CONFIRM_THRESHOLD = 0.92

/** 轨道左右内边距（与 slideclear.css 的 padding: 0 4px / 1px 边框对应） */
const TRACK_PAD = 4

/**
 * 弹簧式滑动清屏控件。
 * 指针模式：按住圆钮（或轨道任意处）拖到接近末端（≥92%）松手触发 onConfirm，否则回弹。
 * 键盘模式：Enter/→ 每次推进 25%，推进到 100% 触发；Esc/← 回退到 0。
 */
export function SlideToClear({
  label,
  onConfirm,
  disabled = false
}: {
  /** 轨道上的提示文字，默认「滑动清屏」 */
  label?: string
  onConfirm: () => void
  disabled?: boolean
}): JSX.Element {
  const trackRef = useRef<HTMLDivElement>(null)
  const knobRef = useRef<HTMLSpanElement>(null)
  /** 是否正在拖动（同步镜像；状态只负责驱动样式） */
  const draggingRef = useRef(false)
  /** 当前进度 0~1（同步镜像，松手判定用） */
  const progressRef = useRef(0)
  /** 当前捕获的 pointerId（用于释放捕获） */
  const pointerRef = useRef<number | null>(null)
  const [progress, setProgressState] = useState(0)
  const [dragging, setDragging] = useState(false)

  /** 同时更新 ref 与渲染状态 */
  const applyProgress = useCallback((next: number) => {
    const clamped = Math.min(1, Math.max(0, next))
    progressRef.current = clamped
    setProgressState(clamped)
  }, [])

  /** 松手后回弹：清空进度，CSS 过渡负责动画 */
  const release = useCallback(() => {
    draggingRef.current = false
    pointerRef.current = null
    setDragging(false)
    applyProgress(0)
  }, [applyProgress])

  /** 把指针的 clientX 换算成 0~1 进度（扣掉左右内边距与圆钮宽度） */
  const progressFromClientX = useCallback((clientX: number): number => {
    const track = trackRef.current
    if (!track) return 0
    const rect = track.getBoundingClientRect()
    const knobWidth = knobRef.current?.offsetWidth ?? 32
    // 圆钮可移动行程 = 轨道宽 - 左右内边距 - 圆钮宽
    const travel = Math.max(1, rect.width - TRACK_PAD * 2 - knobWidth)
    const x = clientX - rect.left - TRACK_PAD - knobWidth / 2
    return Math.min(1, Math.max(0, x / travel))
  }, [])

  /** 指针按下：捕获指针、进入拖动状态，并立刻跟到按下的位置。 */
  const handleDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (disabled) return
    if (e.pointerType === 'mouse' && e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      /* 某些旧版触控驱动不支持捕获时仍可依赖事件冒泡移动 */
    }
    pointerRef.current = e.pointerId
    draggingRef.current = true
    setDragging(true)
    applyProgress(progressFromClientX(e.clientX))
  }

  /** 指针移动：按指针位置实时更新进度。 */
  const handleMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (!draggingRef.current || disabled) return
    if (pointerRef.current !== null && e.pointerId !== pointerRef.current) return
    e.preventDefault()
    applyProgress(progressFromClientX(e.clientX))
  }

  /** 指针松开：进度达标则确认清屏，无论如何都回弹归零。 */
  const handleUp = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (!draggingRef.current) return
    const current = progressRef.current
    const pointerId = pointerRef.current
    try {
      if (pointerId !== null && e.currentTarget.hasPointerCapture(pointerId)) {
        e.currentTarget.releasePointerCapture(pointerId)
      }
    } catch {
      /* 已经自动释放 */
    }
    release()
    if (current >= CONFIRM_THRESHOLD) onConfirm()
  }

  /*
   * 键盘通道：与「拖到底」等价的四步推进。
   *
   * 之所以不做成「按一下回车就清空」，是因为清屏会一次性抹掉本文档全部批注，
   * 单键触发对键盘用户同样是误触风险。四步推进与拖动一样需要「走到头」，
   * 且中途可按 Esc 或 ← 退回，语义与指针操作一致。
   */
  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    if (disabled) return
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      const next = Math.min(1, Math.round((progressRef.current + 0.25) * 100) / 100)
      applyProgress(next)
      if (next >= 1) {
        onConfirm()
        /* 确认后回弹，避免轨道停在全满状态 */
        window.setTimeout(() => applyProgress(0), 240)
      }
      return
    }
    if (e.key === 'Escape' || e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
      e.preventDefault()
      applyProgress(0)
    }
  }

  /* 拖动到 80% 以上时给一个「快到了」的视觉提示 */
  const nearEnd = progress >= 0.8
  /* 圆钮宽度参与 left 计算：宽松的触屏档圆钮是 40px，桌面是 32px */
  const knobWidth = knobRef.current?.offsetWidth ?? 32

  return (
    <div
      ref={trackRef}
      className={`slideclear ${dragging ? 'is-dragging' : ''} ${nearEnd ? 'is-near' : ''} ${
        disabled ? 'is-disabled' : ''
      }`}
      onPointerDown={handleDown}
      onPointerMove={handleMove}
      onPointerUp={handleUp}
      onPointerCancel={release}
      onLostPointerCapture={() => {
        if (draggingRef.current) release()
      }}
      onKeyDown={handleKeyDown}
      role="button"
      tabIndex={disabled ? -1 : 0}
      aria-label={`${label ?? '滑动清屏'}：按住圆钮向右拖到底以清空本页批注；键盘可用 Enter 或 → 分四步推进，Esc 取消`}
      aria-disabled={disabled}
      title="按住圆钮向右拖到底，清空本文档全部批注"
    >
      {/* 进度填充：跟着圆钮走，给出「已完成多少」的反馈 */}
      <span className="slideclear__fill" style={{ width: `${progress * 100}%` }} aria-hidden="true" />

      <span className="slideclear__text">
        {progress === 0 ? (
          <>
            {label ?? '滑动清屏'}
            <ChevronsRight size={14} aria-hidden="true" />
          </>
        ) : nearEnd ? (
          <>
            松手清空
            <Trash2 size={14} aria-hidden="true" />
          </>
        ) : (
          `${Math.round(progress * 100)}%`
        )}
      </span>

      <span
        ref={knobRef}
        className="slideclear__knob"
        style={{
          left: `calc(${(progress * 100).toFixed(2)}% - ${(progress * (knobWidth + TRACK_PAD * 2)).toFixed(2)}px + ${TRACK_PAD}px)`
        }}
      >
        <Trash2 size={14} aria-hidden="true" />
      </span>
    </div>
  )
}
