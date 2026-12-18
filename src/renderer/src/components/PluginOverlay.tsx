// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * 插件界面层（26B1V03）。
 *
 * 插件跑在独立 utilityProcess 里，不能直接碰 DOM；它通过 api.ui.addWidget /
 * updateWidget 把「结构化的小组件数据」发给主进程，主进程广播到每个窗口，
 * 由本组件在窗口四角渲染成悬浮小组件（例如右下角时钟）。
 *
 * 安全取舍：
 *   · 只渲染纯文本字段（title / text / subtext），不接受 HTML / 脚本，
 *     所以插件改不了应用界面 DOM，也不会被注入 XSS；
 *   · 小组件是点击穿透的（pointer-events: none），不挡阅读区和工具条；
 *   · 配色覆盖也只接受归一化后的 `R G B` 三元组，写入 --accent 等 7 个主题变量，
 *     插件停止 / 卸载时立即恢复原值。
 */

import { useEffect, useRef, useState } from 'react'
import { useViewer } from '../store'
import { accentForeground } from '../accent-fg'

interface PluginWidgetLike {
  pluginId: string
  id: string
  slot: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right'
  title?: string
  text?: string
  subtext?: string
  accent?: string
  order?: number
}

interface PluginStyleLike {
  pluginId: string
  style: Record<string, string>
}

/** 插件配色键 → CSS 变量名（与主题包的 7 个颜色变量对应） */
const CSS_KEY_MAP: Record<string, string> = {
  accent: '--accent',
  bg: '--bg',
  surface: '--surface',
  text: '--text',
  muted: '--muted',
  border: '--border',
  readerBg: '--reader-bg'
}

const SLOTS: PluginWidgetLike['slot'][] = ['top-left', 'top-right', 'bottom-left', 'bottom-right']
const TRIPLE_RE = /^\d{1,3} \d{1,3} \d{1,3}$/

export function PluginOverlay(): JSX.Element {
  const [widgets, setWidgets] = useState<PluginWidgetLike[]>([])
  const [styles, setStyles] = useState<PluginStyleLike[]>([])
  /** 应用插件覆盖前记录的行内原值，撤销覆盖时恢复 */
  const baseRef = useRef(new Map<string, { value: string; priority: string }>())
  const appliedRef = useRef<Set<string>>(new Set())
  /* 用户切主题 / 强调色后重新压一遍插件覆盖，避免被 applyTheme 冲掉 */
  const themeKey = useViewer(
    (s) => `${s.settings.theme}|${s.settings.customThemeId}|${s.settings.accentColor}|${s.settings.pageBackground}|${s.settings.uiScale}`
  )

  // 订阅主进程广播，并补取一次已存在的组件/配色（挂载前的插件已就绪）
  useEffect(() => {
    const api = window.pdfApp?.plugins
    if (!api) return
    let alive = true
    const offWidgets = api.onWidgets((list) => setWidgets(Array.isArray(list) ? (list as PluginWidgetLike[]) : []))
    const offStyles = api.onStyles((list) => setStyles(Array.isArray(list) ? (list as PluginStyleLike[]) : []))
    const offSettings = api.onSettingsPatch((patch) => {
      // 插件 settings.set（accentColor / pageBackground / uiScale）落到界面 store
      void useViewer.getState().patchSettings(patch as never)
    })
    void api
      .getWidgets()
      .then((list) => {
        if (alive && Array.isArray(list)) setWidgets(list as PluginWidgetLike[])
      })
      .catch(() => undefined)
    void api
      .getStyles()
      .then((list) => {
        if (alive && Array.isArray(list)) setStyles(list as PluginStyleLike[])
      })
      .catch(() => undefined)
    return () => {
      alive = false
      offWidgets()
      offStyles()
      offSettings()
    }
  }, [])

  // 把插件配色合并后写到 html 根节点的行内 CSS 变量；插件撤掉时恢复原值
  useEffect(() => {
    const root = document.documentElement
    const merged: Record<string, string> = {}
    for (const entry of styles) {
      if (!entry || typeof entry !== 'object' || !entry.style) continue
      for (const [key, value] of Object.entries(entry.style)) {
        if (!CSS_KEY_MAP[key] || typeof value !== 'string' || !TRIPLE_RE.test(value)) continue
        merged[key] = value
      }
    }
    const nextVars = new Set<string>()
    const applyVar = (varName: string, value: string): void => {
      if (!baseRef.current.has(varName)) {
        baseRef.current.set(varName, {
          value: root.style.getPropertyValue(varName),
          priority: root.style.getPropertyPriority(varName)
        })
      }
      root.style.setProperty(varName, value)
      nextVars.add(varName)
    }
    for (const [key, triple] of Object.entries(merged)) {
      applyVar(CSS_KEY_MAP[key], triple)
      if (key === 'accent') {
        const fg = accentForeground(triple)
        if (fg) applyVar('--accent-fg', fg)
      }
    }
    for (const varName of [...appliedRef.current]) {
      if (nextVars.has(varName)) continue
      const base = baseRef.current.get(varName)
      if (base && base.value) root.style.setProperty(varName, base.value, base.priority)
      else root.style.removeProperty(varName)
      baseRef.current.delete(varName)
    }
    appliedRef.current = nextVars
  }, [styles, themeKey])

  return (
    <div className="qx-plugin-layer" data-plugin-overlay="1" aria-hidden="true">
      {SLOTS.map((slot) => {
        const list = widgets.filter((w) => (w.slot ?? 'bottom-right') === slot)
        if (list.length === 0) return null
        return (
          <div
            key={slot}
            className={`qx-widgets qx-widgets--${slot}`}
            data-plugin-widget-slot={slot}
          >
            {list.map((w) => (
              <div
                key={`${w.pluginId}:${w.id}`}
                className="qx-widget"
                data-plugin-widget={`${w.pluginId}:${w.id}`}
                style={w.accent ? ({ '--qw-accent': w.accent } as React.CSSProperties) : undefined}
              >
                {w.title ? <div className="qx-widget__title">{w.title}</div> : null}
                {w.text ? <div className="qx-widget__text">{w.text}</div> : null}
                {w.subtext ? <div className="qx-widget__sub">{w.subtext}</div> : null}
              </div>
            ))}
          </div>
        )
      })}
    </div>
  )
}
