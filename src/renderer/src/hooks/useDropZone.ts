// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * 拖放打开 PDF。
 *
 * 为什么单独抽一个 hook：
 *   dragover 必须持续 preventDefault，否则浏览器不会触发 drop；
 *   而计数器要处理「在子元素之间移动时会连续触发 dragleave」的问题 ——
 *   用 enter/leave 计数比用布尔量可靠，否则鼠标划过子元素时提示会闪。
 */

import { useEffect, useRef, useState } from 'react'

/** 从 DataTransfer 里取出第一个 PDF 路径 */
function extractPdfPath(dt: DataTransfer | null): string | null {
  if (!dt) return null
  for (const file of Array.from(dt.files)) {
    /*
     * ★ Electron 32 起移除了非标准的 File.path 属性，必须经 preload 里的
     *   webUtils.getPathForFile 取真实文件路径；继续读 File.path 会恒为
     *   undefined，拖放打开 PDF 就完全失效（界面只显示「松开以打开 PDF」，
     *   松手后没有任何反应）。
     */
    const path = window.pdfApp?.files?.pathForFile(file) ?? ''
    if (path && path.toLowerCase().endsWith('.pdf')) return path
  }
  return null
}

/**
 * 全局监听窗口拖放，拖入 .pdf 时回调其本地路径。
 * 返回 dragging 供界面显示拖放提示层。
 */
export function useDropZone(onFile: (path: string) => void): { dragging: boolean } {
  const [dragging, setDragging] = useState(false)
  // enter/leave 成对计数，抵消鼠标经过子元素时的连续 leave
  const depth = useRef(0)
  // 用 ref 保存最新回调，effect 无需因回调变化重新绑定监听
  const callback = useRef(onFile)
  callback.current = onFile

  useEffect(() => {
    // 拖入文件（忽略拖入文本等非 Files 载荷）
    const onDragEnter = (e: DragEvent): void => {
      if (!e.dataTransfer?.types.includes('Files')) return
      e.preventDefault()
      depth.current += 1
      setDragging(true)
    }

    // 经过时持续阻止默认并显示复制光标
    const onDragOver = (e: DragEvent): void => {
      if (!e.dataTransfer?.types.includes('Files')) return
      // 必须阻止默认行为，否则 drop 不会触发
      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'
    }

    // 每离开一个元素减一，归零才隐藏提示
    const onDragLeave = (): void => {
      depth.current = Math.max(0, depth.current - 1)
      if (depth.current === 0) setDragging(false)
    }

    // 松手：重置状态并挑选第一个 PDF 回调
    const onDrop = (e: DragEvent): void => {
      e.preventDefault()
      depth.current = 0
      setDragging(false)
      const path = extractPdfPath(e.dataTransfer)
      if (path) callback.current(path)
    }

    // 挂在 window 上做全局捕获（冒泡阶段即可）
    window.addEventListener('dragenter', onDragEnter)
    window.addEventListener('dragover', onDragOver)
    window.addEventListener('dragleave', onDragLeave)
    window.addEventListener('drop', onDrop)

    return () => {
      // 卸载时解绑，防止窗口销毁后泄漏监听
      window.removeEventListener('dragenter', onDragEnter)
      window.removeEventListener('dragover', onDragOver)
      window.removeEventListener('dragleave', onDragLeave)
      window.removeEventListener('drop', onDrop)
    }
  }, [])

  return { dragging }
}
