// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * HTML 安装器 / 卸载器界面（26B1V02 重发版）。
 *
 * 与主阅读器共用一份 Electron 渲染层，只在 URL 带 `?mode=installer|uninstall`
 * 时挂载；由 main.tsx 单独按需加载，不加载阅读器脚本。
 *
 * 界面是简单的浅蓝色天空配色 + 白色表单卡片（Windows 安装程序的常规布局），
 * 顶部与标题栏使用应用自身的图标，不再画一套与主程序不一致的装饰图形。
 * 所有文件、快捷方式与注册表操作都在主进程 installer-mode.ts 里完成，
 * 这里只负责展示与调用 IPC。
 */

import { useEffect, useState } from 'react'
import { APP_ICON_DATA_URL as appIcon } from './assets/app-icon'

interface InstallInfo {
  mode: 'installer' | 'uninstall'
  appName: string
  version: string
  publisher: string
  defaultDir: string
  installDir: string
  existing: boolean
  platform: string
}

interface InstallResult {
  ok: boolean
  error?: string
  path?: string
  warnings?: string[]
}

interface Progress {
  stage: string
  percent?: number
  text?: string
}

type Phase = 'form' | 'busy' | 'done'

const PUBLISHER_FALLBACK = '秋夕月拾旧'

export function InstallerUI({ mode }: { mode: 'installer' | 'uninstall' }): JSX.Element {
  const uninstall = mode === 'uninstall'
  const [info, setInfo] = useState<InstallInfo | null>(null)
  const [phase, setPhase] = useState<Phase>('form')
  const [targetDir, setTargetDir] = useState('')
  const [desktopShortcut, setDesktopShortcut] = useState(true)
  const [startMenuShortcut, setStartMenuShortcut] = useState(true)
  const [keepUserData, setKeepUserData] = useState(false)
  const [feedback, setFeedback] = useState('')
  const [contact, setContact] = useState('')
  const [progress, setProgress] = useState<Progress>({ stage: '', percent: 0, text: '' })
  const [error, setError] = useState('')
  const [resultPath, setResultPath] = useState('')
  const [warnings, setWarnings] = useState<string[]>([])
  const [launchAfter, setLaunchAfter] = useState(true)
  const [keptData, setKeptData] = useState(false)
  /** 26B1V04：安装界面里直接拉起已安装版本的卸载程序 */
  const [removingExisting, setRemovingExisting] = useState(false)
  const [removingExistingMsg, setRemovingExistingMsg] = useState('')

  useEffect(() => {
    document.documentElement.dataset.installer = mode
    let alive = true
    const api = window.pdfApp?.installer
    if (!api) {
      setError('安装界面桥未就绪，请重新运行安装包')
      return
    }
    void api
      .info()
      .then((next) => {
        if (!alive) return
        setInfo(next)
        setTargetDir(next.installDir || next.defaultDir)
      })
      .catch((err: unknown) => {
        if (alive) setError(err instanceof Error ? err.message : String(err))
      })
    const off = api.onProgress((p) => {
      setProgress((prev) => ({
        stage: p.stage || prev.stage,
        percent: typeof p.percent === 'number' ? p.percent : prev.percent,
        text: p.text ?? prev.text
      }))
    })
    return () => {
      alive = false
      off()
    }
  }, [mode])

  const pickDir = async (): Promise<void> => {
    const picked = await window.pdfApp.installer.pickDir(targetDir)
    if (picked) setTargetDir(picked)
  }

  const startInstall = async (): Promise<void> => {
    if (phase === 'busy') return
    const dir = targetDir.trim()
    if (!dir) {
      setError('请填写安装目录')
      return
    }
    setError('')
    setWarnings([])
    setPhase('busy')
    setProgress({ stage: 'prepare', percent: 0, text: '正在准备安装…' })
    const result: InstallResult = await window.pdfApp.installer.install({
      targetDir: dir,
      desktopShortcut,
      startMenuShortcut
    })
    if (result.ok) {
      setResultPath(result.path || dir)
      setWarnings(result.warnings ?? [])
      setPhase('done')
    } else {
      setError(result.error || '安装失败')
      setPhase('form')
    }
  }

  const uninstallExisting = async (): Promise<void> => {
    if (removingExisting || phase === 'busy') return
    setRemovingExisting(true)
    setRemovingExistingMsg('')
    setError('')
    try {
      const result = await window.pdfApp.installer.uninstallExisting()
      if (result.ok) {
        setRemovingExistingMsg('已启动卸载程序，请在弹出的窗口中完成卸载；卸载完成后再运行安装包即可。')
      } else {
        setError(result.error || '无法启动卸载程序')
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setRemovingExisting(false)
    }
  }

  const startUninstall = async (): Promise<void> => {
    if (phase === 'busy') return
    setError('')
    setKeptData(keepUserData)
    setPhase('busy')
    setProgress({ stage: 'prepare', percent: 0, text: '正在准备卸载…' })
    const result: InstallResult = await window.pdfApp.installer.uninstall({
      keepUserData,
      feedback,
      contact
    })
    if (result.ok) {
      setResultPath(result.path || info?.installDir || '')
      setWarnings(result.warnings ?? [])
      setPhase('done')
    } else {
      setError(result.error || '卸载失败')
      setPhase('form')
    }
  }

  const finish = async (): Promise<void> => {
    const api = window.pdfApp.installer
    if (!uninstall && phase === 'done' && launchAfter && resultPath) {
      await api.launch(resultPath).catch(() => false)
    }
    await api.finish()
  }

  const closeWindow = async (): Promise<void> => {
    if (phase === 'busy') return
    await window.pdfApp.installer.close()
  }

  const minimize = (): void => {
    void window.pdfApp.installer.minimize()
  }

  const percent = Math.max(0, Math.min(100, Math.round(progress.percent ?? 0)))
  const publisher = info?.publisher || PUBLISHER_FALLBACK
  const version = info?.version || '26B1V02'

  return (
    <div className="qx-install" data-installer-ui={mode}>
      <header className="qx-titlebar">
        <div className="qx-titlebar__brand">
          <img className="qx-titlebar__icon" src={appIcon} alt="" draggable={false} />
          <span className="qx-titlebar__name">
            秋夕-PDF阅读器 {uninstall ? '卸载程序' : '安装程序'}
          </span>
        </div>
        <div className="qx-winbtns">
          <button
            type="button"
            className="qx-winbtn"
            data-tb-id="installer-minimize"
            aria-label="最小化"
            title="最小化"
            onClick={minimize}
          >
            <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
              <path d="M2 6h8" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
            </svg>
          </button>
          <button
            type="button"
            className="qx-winbtn qx-winbtn--close"
            data-tb-id="installer-close"
            aria-label="关闭"
            title="关闭"
            disabled={phase === 'busy'}
            onClick={() => void closeWindow()}
          >
            <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
              <path d="M2.5 2.5l7 7M9.5 2.5l-7 7" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
            </svg>
          </button>
        </div>
      </header>

      <main className="qx-page">
        <div className="qx-head">
          <img className="qx-head__icon" src={appIcon} alt="" draggable={false} />
          <div className="qx-head__text">
            <h1 className="qx-head__title">
              {uninstall ? '卸载 秋夕-PDF阅读器' : '安装 秋夕-PDF阅读器'}
            </h1>
            <p className="qx-head__meta">
              版本 <span data-installer-version="1">{version}</span>
              <span className="qx-dot">·</span>
              发行商 <span data-installer-publisher="1">{publisher}</span>
            </p>
          </div>
        </div>

        {phase === 'busy' ? (
          <section className="qx-card qx-card--center" data-installer-phase="busy">
            <h2 className="qx-h2">{uninstall ? '正在卸载…' : '正在安装…'}</h2>
            <p className="qx-sub" data-installer-progress-text="1">
              {progress.text || (uninstall ? '正在清理…' : '正在写入程序文件…')}
            </p>
            <div
              className="qx-progress"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={percent}
            >
              <span className="qx-progress__fill" style={{ width: `${percent}%` }} />
            </div>
            <p className="qx-percent">{percent}%</p>
            <p className="qx-note">完成前请不要关闭窗口。</p>
          </section>
        ) : null}

        {phase === 'form' && !uninstall ? (
          <section className="qx-card" data-installer-phase="form">
            {info?.existing ? (
              <div className="qx-notice" data-installer-upgrade="1">
                <div>检测到已安装的旧版本，将覆盖升级，原有设置、主题、批注与最近文件会保留。</div>
                <div className="qx-notice__row">
                  <button
                    type="button"
                    className="qx-btn qx-btn--small"
                    data-tb-id="installer-uninstall-existing"
                    disabled={removingExisting}
                    onClick={() => void uninstallExisting()}
                  >
                    {removingExisting ? '正在启动…' : '卸载已安装的版本'}
                  </button>
                  {removingExistingMsg ? (
                    <span className="qx-hint-inline" data-installer-uninstall-existing-msg="1">
                      {removingExistingMsg}
                    </span>
                  ) : null}
                </div>
              </div>
            ) : null}

            <label className="qx-label" htmlFor="qx-install-dir">
              安装目录
            </label>
            <div className="qx-pathrow">
              <input
                id="qx-install-dir"
                className="qx-input qx-input--path"
                data-installer-dir="1"
                value={targetDir}
                spellCheck={false}
                placeholder="C:\Program Files\QXClass\PDFreader"
                onChange={(e) => setTargetDir(e.target.value)}
              />
              <button
                type="button"
                className="qx-btn"
                data-tb-id="installer-pick-dir"
                onClick={() => void pickDir()}
              >
                浏览…
              </button>
            </div>
            <p className="qx-hint">
              默认安装到 <code>C:\Program Files\QXClass\PDFreader</code>，需要管理员权限；程序文件约 366 MB。
            </p>

            <div className="qx-options">
              <label className="qx-check">
                <input
                  type="checkbox"
                  checked={desktopShortcut}
                  onChange={(e) => setDesktopShortcut(e.target.checked)}
                />
                <span>创建桌面快捷方式</span>
              </label>
              <label className="qx-check">
                <input
                  type="checkbox"
                  checked={startMenuShortcut}
                  onChange={(e) => setStartMenuShortcut(e.target.checked)}
                />
                <span>创建开始菜单快捷方式</span>
              </label>
            </div>

            {error ? (
              <div className="qx-alert" data-installer-error="1">
                {error}
              </div>
            ) : null}

            <div className="qx-actions">
              <button
                type="button"
                className="qx-btn"
                data-tb-id="installer-cancel"
                onClick={() => void closeWindow()}
              >
                取消
              </button>
              <button
                type="button"
                className="qx-btn qx-btn--primary"
                data-tb-id="installer-start"
                onClick={() => void startInstall()}
              >
                开始安装
              </button>
            </div>
          </section>
        ) : null}

        {phase === 'form' && uninstall ? (
          <section className="qx-card" data-installer-phase="form">
            <p className="qx-intro">
              将从 <code>{info?.installDir || '安装目录'}</code> 移除程序文件、快捷方式和卸载登记信息。
            </p>

            <label className="qx-check qx-check--box">
              <input
                type="checkbox"
                data-installer-keep="1"
                checked={keepUserData}
                onChange={(e) => setKeepUserData(e.target.checked)}
              />
              <span>
                <strong>保留用户配置</strong>
                <small>
                  设置、主题、最近文件、批注与插件都会保留；不勾选会一并清空，重装后会重新显示首次设置页和操作提示。
                </small>
              </span>
            </label>

            <label className="qx-label" htmlFor="qx-feedback">
              卸载反馈（可选）
            </label>
            <textarea
              id="qx-feedback"
              className="qx-textarea"
              data-installer-feedback="1"
              rows={3}
              maxLength={4000}
              placeholder="遇到 Bug 或有改进建议可以写在这里…"
              value={feedback}
              onChange={(e) => setFeedback(e.target.value)}
            />

            <label className="qx-label" htmlFor="qx-contact">
              联系方式（可选）
            </label>
            <input
              id="qx-contact"
              className="qx-input"
              data-installer-contact="1"
              maxLength={200}
              placeholder="QQ 或邮箱，方便回访"
              value={contact}
              onChange={(e) => setContact(e.target.value)}
            />
            <p className="qx-hint">填写反馈后会发送给 {publisher}，不填写不会联网。</p>

            {error ? (
              <div className="qx-alert" data-installer-error="1">
                {error}
              </div>
            ) : null}

            <div className="qx-actions">
              <button
                type="button"
                className="qx-btn"
                data-tb-id="installer-cancel"
                onClick={() => void closeWindow()}
              >
                取消
              </button>
              <button
                type="button"
                className="qx-btn qx-btn--danger"
                data-tb-id="installer-uninstall"
                onClick={() => void startUninstall()}
              >
                卸载
              </button>
            </div>
          </section>
        ) : null}

        {phase === 'done' && !uninstall ? (
          <section className="qx-card qx-card--center" data-installer-phase="done">
            <div className="qx-done-icon" aria-hidden="true">
              <svg width="26" height="26" viewBox="0 0 26 26">
                <path
                  d="M6 13.5l4.6 4.6L20 8.5"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.6"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </div>
            <h2 className="qx-h2">安装完成</h2>
            <p className="qx-sub">
              {version} 已安装到 <code>{resultPath}</code>
            </p>
            {warnings.length > 0 ? (
              <div className="qx-notice qx-notice--warn">
                {warnings.map((w) => (
                  <div key={w}>{w}</div>
                ))}
              </div>
            ) : null}
            {/*
              26B1V04：把卸载入口直接写在完成页，用户不用去猜在哪里卸载。
              三处入口（设置 → 应用 / 开始菜单 / 安装目录）都指向同一条卸载程序。
            */}
            <p className="qx-sub" data-installer-uninstall-hint="1">
              卸载方式：在 Windows「设置 → 应用」里选择「秋夕-PDF阅读器」点卸载，或打开开始菜单
              「秋夕-PDF阅读器 → 卸载 秋夕-PDF阅读器」，或双击安装目录里的「卸载程序」。
            </p>
            <label className="qx-check qx-check--inline">
              <input
                type="checkbox"
                data-installer-launch="1"
                checked={launchAfter}
                onChange={(e) => setLaunchAfter(e.target.checked)}
              />
              <span>立即运行 秋夕-PDF阅读器</span>
            </label>
            <div className="qx-actions qx-actions--center">
              <button
                type="button"
                className="qx-btn qx-btn--primary"
                data-tb-id="installer-done"
                onClick={() => void finish()}
              >
                完成
              </button>
            </div>
          </section>
        ) : null}

        {phase === 'done' && uninstall ? (
          <section className="qx-card qx-card--center" data-installer-phase="done">
            <div className="qx-done-icon" aria-hidden="true">
              <svg width="26" height="26" viewBox="0 0 26 26">
                <path
                  d="M6 13.5l4.6 4.6L20 8.5"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.6"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </div>
            <h2 className="qx-h2">卸载完成</h2>
            <p className="qx-sub">
              {keptData
                ? '程序文件已移除，用户配置已保留；重新安装后会沿用原来的设置与主题。'
                : '程序文件与用户配置已清空；重新安装后会重新显示首次设置页和操作提示。'}
            </p>
            {warnings.length > 0 ? (
              <div className="qx-notice qx-notice--warn" data-installer-warnings="1">
                {warnings.map((w) => (
                  <div key={w}>{w}</div>
                ))}
              </div>
            ) : null}
            <p className="qx-note">程序目录会在窗口关闭后自动删除。</p>
            <div className="qx-actions qx-actions--center">
              <button
                type="button"
                className="qx-btn qx-btn--primary"
                data-tb-id="installer-done"
                onClick={() => void finish()}
              >
                完成
              </button>
            </div>
          </section>
        ) : null}

        <p className="qx-foot">秋夕月拾旧 · {uninstall ? '卸载过程不会修改你的 PDF 文件' : '安装过程不会修改你的 PDF 文件'}</p>
      </main>
    </div>
  )
}
