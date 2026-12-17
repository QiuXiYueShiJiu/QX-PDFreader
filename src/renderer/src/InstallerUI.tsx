// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 秋夕月拾旧

/**
 * HTML 安装器 / 卸载器界面（26B1V02）。
 *
 * 与主阅读器共用一份 Electron 渲染层，只在 URL 带 `?mode=installer|uninstall`
 * 时挂载。界面完全由 HTML/CSS/JS 绘制，不经过任何系统安装向导模板：
 *   · 安装页：选择目录、桌面/开始菜单快捷方式、进度、完成并启动；
 *   · 卸载页：可选保留用户配置、填写反馈与联系方式、进度、完成。
 *
 * 所有文件操作都在主进程 installer-mode.ts 里做，这里只负责展示与调用 IPC。
 */

import { useEffect, useState } from 'react'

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
          <span className="qx-logo" aria-hidden="true">
            PDF
          </span>
          <span className="qx-titlebar__name">秋夕-PDF阅读器</span>
          <span className="qx-titlebar__tag">{uninstall ? '卸载程序' : '安装程序'}</span>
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
              <path d="M2 6h8" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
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
              <path d="M2.5 2.5l7 7M9.5 2.5l-7 7" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
            </svg>
          </button>
        </div>
      </header>

      <div className="qx-body">
        <aside className="qx-side">
          <div className="qx-side__glow" aria-hidden="true" />
          <div className="qx-side__icon" aria-hidden="true">
            <svg width="56" height="56" viewBox="0 0 56 56">
              <rect x="6" y="4" width="44" height="48" rx="10" fill="#fff8ea" />
              <path d="M18 18h20M18 26h20M18 34h13" stroke="#c9822a" strokeWidth="3" strokeLinecap="round" />
              <circle cx="40" cy="39" r="9" fill="#e8a33d" />
              <path d="M36.5 39.2l2.4 2.4 4.4-5" stroke="#fff" strokeWidth="2.2" fill="none" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </div>
          <p className="qx-side__eyebrow">{uninstall ? 'UNINSTALL' : 'SETUP'}</p>
          <h1 className="qx-side__title">
            {uninstall ? '卸载' : '安装'}
            <br />
            秋夕-PDF阅读器
          </h1>
          <p className="qx-side__desc">
            面向课堂一体机的本地 PDF 阅读、批注与内容编辑工具，全程离线运行。
          </p>
          <dl className="qx-meta">
            <div>
              <dt>版本</dt>
              <dd>
                <span className="qx-badge" data-installer-version="1">
                  {version}
                </span>
              </dd>
            </div>
            <div>
              <dt>发布者</dt>
              <dd data-installer-publisher="1">{publisher}</dd>
            </div>
            <div>
              <dt>平台</dt>
              <dd>Windows 10 / 11 x64</dd>
            </div>
          </dl>
          <p className="qx-side__foot">PolyForm 非商业许可 · 桌面与开始菜单快捷方式由本安装器创建</p>
        </aside>

        <main className="qx-main">
          {phase === 'busy' ? (
            <section className="qx-panel qx-panel--center" data-installer-phase="busy">
              <div className="qx-spinner" aria-hidden="true" />
              <h2 className="qx-h2">{uninstall ? '正在卸载秋夕-PDF阅读器…' : '正在安装秋夕-PDF阅读器…'}</h2>
              <p className="qx-sub" data-installer-progress-text="1">
                {progress.text || (uninstall ? '正在清理…' : '正在复制文件…')}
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
              <p className="qx-note">请稍候，安装过程完成前请不要关闭窗口。</p>
            </section>
          ) : null}

          {phase === 'form' && !uninstall ? (
            <section className="qx-panel" data-installer-phase="form">
              <div className="qx-panel__head">
                <span className="qx-step">1 / 1</span>
                <h2 className="qx-h2">选择安装位置</h2>
                <p className="qx-sub">
                  点击「开始安装」即可完成部署，安装过程不会修改你的 PDF 文件。
                </p>
              </div>

              {info?.existing ? (
                <div className="qx-alert qx-alert--info" data-installer-upgrade="1">
                  检测到已安装旧版本：将直接覆盖升级，原有设置、主题、最近文件与批注数据会保留。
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
                  className="qx-btn qx-btn--ghost"
                  data-tb-id="installer-pick-dir"
                  onClick={() => void pickDir()}
                >
                  更改…
                </button>
              </div>
              <p className="qx-hint">
                默认安装在 <code>C:\Program Files\QXClass\PDFreader</code>，需要管理员权限；程序文件约 366 MB。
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
                  <span>创建开始菜单快捷方式（并在「应用和功能」中登记卸载入口）</span>
                </label>
              </div>

              {error ? (
                <div className="qx-alert qx-alert--error" data-installer-error="1">
                  {error}
                </div>
              ) : null}

              <div className="qx-actions">
                <button
                  type="button"
                  className="qx-btn qx-btn--ghost"
                  data-tb-id="installer-cancel"
                  onClick={() => void closeWindow()}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="qx-btn qx-btn--primary qx-btn--lg"
                  data-tb-id="installer-start"
                  onClick={() => void startInstall()}
                >
                  开始安装
                </button>
              </div>
            </section>
          ) : null}

          {phase === 'form' && uninstall ? (
            <section className="qx-panel" data-installer-phase="form">
              <div className="qx-panel__head">
                <span className="qx-step">卸载确认</span>
                <h2 className="qx-h2">卸载秋夕-PDF阅读器</h2>
                <p className="qx-sub">
                  将从 <code>{info?.installDir || '安装目录'}</code> 移除程序文件、快捷方式与卸载注册信息。
                </p>
              </div>

              <label className="qx-check qx-check--card">
                <input
                  type="checkbox"
                  data-installer-keep="1"
                  checked={keepUserData}
                  onChange={(e) => setKeepUserData(e.target.checked)}
                />
                <span>
                  <strong>保留用户配置</strong>
                  <small>设置、主题、最近文件、批注与插件都会保留；不勾选则一并清空，重装后会重新显示首次设置页与操作提示。</small>
                </span>
              </label>

              <label className="qx-label" htmlFor="qx-feedback">
                卸载反馈（可选）
              </label>
              <textarea
                id="qx-feedback"
                className="qx-textarea"
                data-installer-feedback="1"
                rows={4}
                maxLength={4000}
                placeholder="遇到 Bug 或有改进建议，请写在这里，会随卸载发送给开发者…"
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
              <p className="qx-hint">仅当填写了反馈内容时才会发送给开发者（{publisher}），不填写不会联网。</p>

              {error ? (
                <div className="qx-alert qx-alert--error" data-installer-error="1">
                  {error}
                </div>
              ) : null}

              <div className="qx-actions">
                <button
                  type="button"
                  className="qx-btn qx-btn--ghost"
                  data-tb-id="installer-cancel"
                  onClick={() => void closeWindow()}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="qx-btn qx-btn--danger qx-btn--lg"
                  data-tb-id="installer-uninstall"
                  onClick={() => void startUninstall()}
                >
                  卸载
                </button>
              </div>
            </section>
          ) : null}

          {phase === 'done' && !uninstall ? (
            <section className="qx-panel qx-panel--center" data-installer-phase="done">
              <div className="qx-done-icon" aria-hidden="true">
                <svg width="38" height="38" viewBox="0 0 38 38">
                  <path d="M9 20l7 7 13-15" fill="none" stroke="currentColor" strokeWidth="3.4" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </div>
              <h2 className="qx-h2">安装完成</h2>
              <p className="qx-sub">
                {version} 已安装到 <code>{resultPath}</code>
              </p>
              {warnings.length > 0 ? (
                <div className="qx-alert qx-alert--info">
                  {warnings.map((w) => (
                    <div key={w}>{w}</div>
                  ))}
                </div>
              ) : null}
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
                  className="qx-btn qx-btn--primary qx-btn--lg"
                  data-tb-id="installer-done"
                  onClick={() => void finish()}
                >
                  完成
                </button>
              </div>
            </section>
          ) : null}

          {phase === 'done' && uninstall ? (
            <section className="qx-panel qx-panel--center" data-installer-phase="done">
              <div className="qx-done-icon qx-done-icon--plain" aria-hidden="true">
                <svg width="38" height="38" viewBox="0 0 38 38">
                  <path d="M9 20l7 7 13-15" fill="none" stroke="currentColor" strokeWidth="3.4" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </div>
              <h2 className="qx-h2">卸载完成</h2>
              <p className="qx-sub">
                {keptData
                  ? '程序文件已移除，用户配置已保留；重新安装后会沿用原来的设置与主题。'
                  : '程序文件与用户配置已清空；重新安装后会重新显示首次设置页与操作提示。'}
              </p>
              <p className="qx-hint">感谢使用秋夕-PDF阅读器。程序目录会在窗口关闭后自动删除。</p>
              <div className="qx-actions qx-actions--center">
                <button
                  type="button"
                  className="qx-btn qx-btn--primary qx-btn--lg"
                  data-tb-id="installer-done"
                  onClick={() => void finish()}
                >
                  完成
                </button>
              </div>
            </section>
          ) : null}
        </main>
      </div>
    </div>
  )
}
