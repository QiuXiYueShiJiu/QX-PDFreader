// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

import { useViewer } from '../store'

/**
 * 官网下载页地址（更新只做提示，不再由程序拉取安装包）。
 * 域名与官网 PDF 阅读器介绍/下载页保持一致。
 */
export const OFFICIAL_DOWNLOAD_URL = 'https://xn--6rso4u4lc86ad09c.top/pdf/'

/**
 * 更新提示（居中弹框）。
 *
 * 26B1V01 起改为「只提示、不下载」：
 *   · 主进程仍会在启动后检查一次是否有新版本，但不再下载、登记或静默安装；
 *   · 用户点「前往官网下载」时打开官网下载页，自己下载并安装；
 *   · 其余三个按钮（七天不通知 / 跳过这个版本 / 不再通知）只写设置，不发任何网络请求。
 */
export function UpdateDialog(): JSX.Element | null {
  const info = useViewer((s) => s.updateInfo)
  const dismissed = useViewer((s) => s.updateDismissed)
  const dismiss = useViewer((s) => s.dismissUpdate)

  if (!info?.newer || dismissed) return null

  /** 写更新提醒偏好 */
  const patch = (p: Record<string, unknown>): void => {
    void useViewer.getState().patchSettings(p)
  }

  /** 打开官网下载页并收起提示（应用本身不下载安装包） */
  const openOfficialDownload = (): void => {
    void window.pdfApp.open.url(OFFICIAL_DOWNLOAD_URL)
    dismiss()
  }

  /** 七天不提醒：记录当前时间 +7 天的时间戳后关闭弹框。 */
  const snooze7 = (): void => {
    patch({ updateSnoozeUntil: Date.now() + 7 * 24 * 60 * 60 * 1000 })
    dismiss()
  }
  /** 跳过这个版本：记录版本号后关闭弹框。 */
  const skipVersion = (): void => {
    patch({ updateSkipVersion: info.latest })
    dismiss()
  }
  /** 不再通知：关闭后续所有自动更新提示。 */
  const neverAgain = (): void => {
    patch({ updateNotify: 'never' })
    dismiss()
  }

  return (
    <div className="upd-mask" role="dialog" aria-modal="true" aria-labelledby="upd-title">
      <div className="upd-card" data-update-dialog="1">
        <h2 className="upd-title" id="upd-title">
          <span aria-hidden="true">🔔</span> 发现新版本 v{info.latest}
        </h2>
        <p className="upd-sub">
          当前 v{info.current}
          {info.source ? ` · ${info.source === 'special' ? '来自部署服务器' : info.source === 'github' ? '来自 GitHub' : '来自镜像站'}` : ''}
        </p>

        <p className="upd-hint">
          新版本已在官网发布。本程序不再自动下载或安装更新，请前往官网下载页手动下载安装。
        </p>

        <div className="upd-actions">
          <button
            type="button"
            className="upd-btn upd-btn--primary"
            data-tb-id="update-now"
            onClick={openOfficialDownload}
          >
            前往官网下载
          </button>
          <button type="button" className="upd-btn" data-tb-id="update-snooze" onClick={snooze7}>
            七天不通知
          </button>
          <button type="button" className="upd-btn" data-tb-id="update-skip" onClick={skipVersion}>
            跳过这个版本
          </button>
          <button type="button" className="upd-btn" data-tb-id="update-never" onClick={neverAgain}>
            不再通知
          </button>
        </div>

        <p className="upd-note">
          这些选项以后都能在「设置 → 更新」里改回来。安装新版本前建议先导出未保存的批注。
        </p>
      </div>
    </div>
  )
}
