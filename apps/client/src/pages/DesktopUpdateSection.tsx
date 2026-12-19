import { useCallback, useEffect, useRef, useState } from 'react'

import { Select, type SelectOption } from '@/components/Select'
import {
  formatBytes,
  formatReleaseDate,
  formatSpeed,
  getDesktopBridge,
  getDesktopUpdater,
  type UpdaterFeedMode,
  type UpdaterState,
} from '@/desktop/updater'
import { useAppConfig } from '@/store/appConfig'

import './DesktopUpdateSection.css'

const MODE_OPTIONS: SelectOption[] = [
  { value: 'auto', label: '自动（优先跟随当前服务器）' },
  { value: 'enterprise', label: '企业自定义服务器' },
  { value: 'github', label: 'GitHub Releases' },
]

function errText(cause: unknown, fallback: string): string {
  return cause instanceof Error && cause.message ? cause.message : fallback
}

/**
 * 桌面客户端块级增量自动更新面板（挂载于个人中心「概览」）。
 *
 * - 在普通浏览器环境（无 `window.huabuDesktop.updater`）下直接返回 `null`，不占任何空间；
 * - 在 Electron 桌面客户端下自动同步当前服务器的 `desktop_update_url`，支持检查、差分下载、
 *   实时进度与速度、一键重启生效、未签名 macOS 优雅降级手动下载，以及折叠式更新源设置。
 */
export function DesktopUpdateSection() {
  const updater = getDesktopUpdater()
  const bridge = getDesktopBridge()

  const cfgLoaded = useAppConfig((s) => s.loaded)
  const serverUpdateUrl = useAppConfig((s) => s.desktop_update_url)
  const loadAppConfig = useAppConfig((s) => s.load)

  const [state, setState] = useState<UpdaterState | null>(null)
  const [busyAction, setBusyAction] = useState<'check' | 'download' | 'install' | 'save' | null>(
    null,
  )
  const [tip, setTip] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)

  const [modeDraft, setModeDraft] = useState<UpdaterFeedMode>('auto')
  const [enterpriseDraft, setEnterpriseDraft] = useState('')
  const [ownerDraft, setOwnerDraft] = useState('SilverKurali')
  const [repoDraft, setRepoDraft] = useState('huabu')
  const [tokenDraft, setTokenDraft] = useState('')
  const [formSynced, setFormSynced] = useState(false)

  const aliveRef = useRef(true)

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const applyState = useCallback((next: UpdaterState, forceFormSync = false) => {
    setState(next)
    if (forceFormSync || !formSynced) {
      setModeDraft(next.config.mode)
      setEnterpriseDraft(next.config.enterpriseUrl)
      setOwnerDraft(next.config.githubOwner)
      setRepoDraft(next.config.githubRepo)
      setFormSynced(true)
    }
  }, [formSynced])

  // 仅在桌面端挂载时读取初始状态并订阅主进程广播
  useEffect(() => {
    if (!updater) return
    let active = true
    void updater
      .getState()
      .then((initial) => {
        if (!active || !aliveRef.current) return
        setState(initial)
        setModeDraft(initial.config.mode)
        setEnterpriseDraft(initial.config.enterpriseUrl)
        setOwnerDraft(initial.config.githubOwner)
        setRepoDraft(initial.config.githubRepo)
        setFormSynced(true)
      })
      .catch(() => {
        // 读取初始状态失败时等待用户手动检查
      })
    const unsubscribe = updater.onStateChange((next) => {
      if (!active || !aliveRef.current) return
      setState(next)
    })
    return () => {
      active = false
      unsubscribe()
    }
  }, [updater])

  // 若服务端公开配置尚未拉取，桌面端补拉一次以获取企业更新源地址
  useEffect(() => {
    if (!updater) return
    if (!cfgLoaded) {
      void loadAppConfig()
    }
  }, [updater, cfgLoaded, loadAppConfig])

  // 将当前连接服务器的 desktop_update_url 同步给主进程更新器
  useEffect(() => {
    if (!updater || !cfgLoaded) return
    let active = true
    void updater
      .syncServerFeed(serverUpdateUrl || '')
      .then((res) => {
        if (!active || !aliveRef.current) return
        if (res && res.state) setState(res.state)
      })
      .catch(() => {
        // 同步失败不影响界面操作
      })
    return () => {
      active = false
    }
  }, [updater, cfgLoaded, serverUpdateUrl])

  if (!updater) return null

  const currentVersion =
    state?.currentVersion || bridge?.version || (typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.3.0')
  const status = state?.status ?? 'idle'
  const sourceLabel = state?.sourceLabel ?? 'GitHub Releases'
  const incrementalSupported = state?.incrementalSupported ?? true
  const percent = state?.percent != null ? Math.max(0, Math.min(100, Math.round(state.percent))) : 0

  async function handleCheck() {
    if (!updater || busyAction) return
    setBusyAction('check')
    setTip(null)
    try {
      const next = await updater.check()
      if (aliveRef.current && next) setState(next)
    } catch (cause) {
      if (aliveRef.current) setTip({ kind: 'err', text: errText(cause, '检查更新失败，请稍后重试') })
    } finally {
      if (aliveRef.current) setBusyAction(null)
    }
  }

  async function handleDownload() {
    if (!updater || busyAction) return
    setBusyAction('download')
    setTip(null)
    try {
      const next = await updater.download()
      if (aliveRef.current && next) setState(next)
    } catch (cause) {
      if (aliveRef.current) setTip({ kind: 'err', text: errText(cause, '下载更新失败，请稍后重试') })
    } finally {
      if (aliveRef.current) setBusyAction(null)
    }
  }

  async function handleInstall() {
    if (!updater || busyAction) return
    setBusyAction('install')
    setTip(null)
    try {
      const res = await updater.install()
      if (aliveRef.current && res?.state) setState(res.state)
      if (aliveRef.current && res && !res.ok && res.reason !== 'manual-download') {
        setTip({ kind: 'err', text: '更新包尚未就绪，请先完成下载后再安装' })
      }
    } catch (cause) {
      if (aliveRef.current) setTip({ kind: 'err', text: errText(cause, '启动更新安装失败') })
    } finally {
      if (aliveRef.current) setBusyAction(null)
    }
  }

  async function handleOpenManual() {
    if (!updater) return
    setTip(null)
    try {
      await updater.openManualDownload()
    } catch (cause) {
      if (aliveRef.current) setTip({ kind: 'err', text: errText(cause, '无法打开下载链接') })
    }
  }

  async function handleSaveConfig() {
    if (!updater || busyAction) return
    setBusyAction('save')
    setTip(null)
    try {
      const patch = {
        mode: modeDraft,
        enterpriseUrl: enterpriseDraft.trim(),
        githubOwner: ownerDraft.trim() || 'SilverKurali',
        githubRepo: repoDraft.trim() || 'huabu',
        ...(tokenDraft.trim() ? { githubToken: tokenDraft.trim() } : {}),
      }
      const next = await updater.setConfig(patch)
      if (aliveRef.current) {
        applyState(next, true)
        setTokenDraft('')
        setTip({ kind: 'ok', text: '更新源设置已保存' })
      }
    } catch (cause) {
      if (aliveRef.current) setTip({ kind: 'err', text: errText(cause, '保存更新源设置失败') })
    } finally {
      if (aliveRef.current) setBusyAction(null)
    }
  }

  async function handleClearToken() {
    if (!updater || busyAction) return
    setBusyAction('save')
    setTip(null)
    try {
      const next = await updater.setConfig({ clearGithubToken: true })
      if (aliveRef.current) {
        applyState(next, true)
        setTokenDraft('')
        setTip({ kind: 'ok', text: '已清除 GitHub 访问令牌' })
      }
    } catch (cause) {
      if (aliveRef.current) setTip({ kind: 'err', text: errText(cause, '清除令牌失败') })
    } finally {
      if (aliveRef.current) setBusyAction(null)
    }
  }

  const isChecking = status === 'checking' || busyAction === 'check'
  const isDownloading = status === 'downloading' || busyAction === 'download'

  return (
    <section
      className="pv-group"
      aria-labelledby="pv-group-desktop-update"
      data-testid="desktop-update-section"
    >
      <div className="du-header">
        <div className="du-meta">
          <h2 className="pv-group-title" id="pv-group-desktop-update">
            桌面客户端更新
          </h2>
          <span className="du-version" data-testid="du-current-version">
            v{currentVersion.replace(/^v/i, '')}
          </span>
          <span className="du-badge" data-testid="du-source-badge">
            {sourceLabel}
          </span>
          <span
            className={
              incrementalSupported
                ? 'du-badge du-badge--incremental'
                : 'du-badge du-badge--manual'
            }
            data-testid="du-incremental-badge"
          >
            {incrementalSupported ? '支持增量差分更新' : '需手动下载更新'}
          </span>
        </div>

        <button
          type="button"
          className="pv-btn"
          onClick={() => void handleCheck()}
          disabled={isChecking || isDownloading}
          data-testid="du-check-btn"
        >
          {isChecking ? '检查中…' : '检查更新'}
        </button>
      </div>

      <div className="pv-hint">
        {incrementalSupported
          ? '升级时自动通过 .blockmap 仅下载变更数据块，下载完成后一键重启即可生效，无需重新运行安装向导。'
          : '当前运行环境不支持原地自动覆盖，发现新版本后可直接跳转下载最新版安装包。'}
      </div>

      {status === 'not-available' && (
        <div className="du-status-line" role="status" data-testid="du-not-available">
          当前已是最新版本（v{currentVersion.replace(/^v/i, '')}）。
        </div>
      )}

      {status === 'available' && state && (
        <div className="du-card" data-testid="du-available-card">
          <div className="du-card-head">
            <span className="du-card-title">
              发现新版本 v{(state.version ?? '').replace(/^v/i, '')}
            </span>
            <span className="du-card-sub">
              {state.releaseDate ? `发布于 ${formatReleaseDate(state.releaseDate)} · ` : ''}
              来源：{state.sourceLabel}
            </span>
          </div>
          {state.releaseNotes && (
            <pre className="du-notes" data-testid="du-release-notes">
              {state.releaseNotes}
            </pre>
          )}
          <div className="pv-field-row">
            <button
              type="button"
              className="pv-btn pv-btn--cta"
              onClick={() => void handleDownload()}
              disabled={busyAction !== null}
              data-testid="du-download-btn"
            >
              下载更新
            </button>
            {state.downloadUrl && (
              <button
                type="button"
                className="pv-btn"
                onClick={() => void handleOpenManual()}
                data-testid="du-open-release-btn"
              >
                打开发行页
              </button>
            )}
          </div>
        </div>
      )}

      {status === 'downloading' && state && (
        <div className="du-card" data-testid="du-downloading-card">
          <div className="du-card-head">
            <span className="du-card-title">
              正在下载更新{state.version ? ` v${state.version.replace(/^v/i, '')}` : ''}…
            </span>
            <span className="du-card-sub" data-testid="du-progress-percent">
              {percent}%
            </span>
          </div>
          <div
            className="du-progress-track"
            role="progressbar"
            aria-label="更新下载进度"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
          >
            <div className="du-progress-fill" style={{ width: `${percent}%` }} />
          </div>
          <div className="du-progress-stats">
            <span data-testid="du-progress-bytes">
              {formatBytes(state.transferred)} / {formatBytes(state.total)}
            </span>
            <span data-testid="du-progress-speed">{formatSpeed(state.bytesPerSecond)}</span>
          </div>
        </div>
      )}

      {status === 'downloaded' && state && (
        <div className="du-card du-card--ready" data-testid="du-downloaded-card">
          <div className="du-card-head">
            <span className="du-card-title">
              新版本 v{(state.version ?? '').replace(/^v/i, '')} 已下载就绪
            </span>
            <span className="du-card-sub">退出时也会自动应用更新</span>
          </div>
          <div className="pv-hint">点击下方按钮立即重启画布并完成增量替换。</div>
          <div className="pv-field-row">
            <button
              type="button"
              className="pv-btn pv-btn--cta"
              onClick={() => void handleInstall()}
              disabled={busyAction !== null}
              data-testid="du-install-btn"
            >
              重启并安装更新
            </button>
          </div>
        </div>
      )}

      {status === 'manual-download' && state && (
        <div className="du-card du-card--manual" data-testid="du-manual-card">
          <div className="du-card-head">
            <span className="du-card-title">
              {state.version
                ? `请手动下载新版本 v${state.version.replace(/^v/i, '')}`
                : '请手动下载新版安装包'}
            </span>
          </div>
          <div className="pv-hint" data-testid="du-manual-reason">
            {state.reason || '当前系统环境不支持自动替换，请前往下载安装包手动覆盖安装。'}
          </div>
          {state.downloadUrl && (
            <div className="pv-field-row">
              <button
                type="button"
                className="pv-btn pv-btn--cta"
                onClick={() => void handleOpenManual()}
                data-testid="du-manual-download-btn"
              >
                前往下载安装包
              </button>
            </div>
          )}
        </div>
      )}

      {status === 'error' && state?.message && (
        <div className="pv-error" role="alert" data-testid="du-error">
          {state.message}
        </div>
      )}

      <details className="du-settings" data-testid="du-settings-details">
        <summary className="du-settings-summary">更新源设置</summary>
        <div className="du-settings-body">
          <div className="pv-field">
            <span className="pv-label" id="du-mode-label">
              更新源模式
            </span>
            <Select
              value={modeDraft}
              options={MODE_OPTIONS}
              onChange={(value) => {
                setModeDraft(value as UpdaterFeedMode)
                setTip(null)
              }}
              ariaLabel="更新源模式"
              testId="du-mode-select"
            />
          </div>

          {modeDraft === 'auto' && (
            <div className="pv-hint" data-testid="du-auto-hint">
              {state?.serverFeedUrl
                ? `当前已跟随服务器配置的企业更新源：${state.serverFeedUrl}`
                : '当前服务器未配置企业更新源，自动回退至 GitHub Releases。'}
            </div>
          )}

          {modeDraft === 'enterprise' && (
            <div className="pv-field">
              <label className="pv-label" htmlFor="du-enterprise-url">
                企业更新服务器地址
              </label>
              <input
                id="du-enterprise-url"
                className="pv-input"
                value={enterpriseDraft}
                onChange={(e) => {
                  setEnterpriseDraft(e.target.value)
                  setTip(null)
                }}
                placeholder="https://updates.example.com/huabu"
                spellCheck={false}
                data-testid="du-enterprise-url"
              />
              <div className="pv-hint">
                需指向托管 latest*.yml 与 .blockmap 文件的 HTTPS 目录（本机调试允许 http://localhost）。
              </div>
            </div>
          )}

          {modeDraft === 'github' && (
            <>
              <div className="du-grid-2">
                <div className="pv-control-group">
                  <label className="pv-label" htmlFor="du-gh-owner">
                    仓库归属（Owner）
                  </label>
                  <input
                    id="du-gh-owner"
                    className="pv-input"
                    value={ownerDraft}
                    onChange={(e) => setOwnerDraft(e.target.value)}
                    placeholder="SilverKurali"
                    spellCheck={false}
                    data-testid="du-gh-owner"
                  />
                </div>
                <div className="pv-control-group">
                  <label className="pv-label" htmlFor="du-gh-repo">
                    仓库名称（Repo）
                  </label>
                  <input
                    id="du-gh-repo"
                    className="pv-input"
                    value={repoDraft}
                    onChange={(e) => setRepoDraft(e.target.value)}
                    placeholder="huabu"
                    spellCheck={false}
                    data-testid="du-gh-repo"
                  />
                </div>
              </div>

              <div className="pv-field">
                <label className="pv-label" htmlFor="du-gh-token">
                  GitHub 访问令牌（可选，仅私有仓库需要）
                </label>
                <div className="pv-field-row">
                  <input
                    id="du-gh-token"
                    type="password"
                    className="pv-input"
                    value={tokenDraft}
                    onChange={(e) => setTokenDraft(e.target.value)}
                    placeholder={
                      state?.config.hasGithubToken
                        ? '已保存访问令牌（留空则保持不变）'
                        : '公开仓库留空；私有仓库填写只读 PAT'
                    }
                    autoComplete="off"
                    spellCheck={false}
                    data-testid="du-gh-token"
                  />
                  {state?.config.hasGithubToken && (
                    <button
                      type="button"
                      className="pv-btn"
                      onClick={() => void handleClearToken()}
                      disabled={busyAction !== null}
                      data-testid="du-clear-token-btn"
                    >
                      清除令牌
                    </button>
                  )}
                </div>
                <div className="pv-hint">
                  令牌仅保存在本机用户配置目录中，不会上传到画布服务器或出现在日志与报错里。
                </div>
              </div>
            </>
          )}

          <div className="pv-field-row">
            <button
              type="button"
              className="pv-btn pv-btn--primary"
              onClick={() => void handleSaveConfig()}
              disabled={busyAction !== null}
              data-testid="du-save-config-btn"
            >
              {busyAction === 'save' ? '保存中…' : '保存更新源设置'}
            </button>
          </div>
        </div>
      </details>

      {tip && (
        <div
          className={tip.kind === 'ok' ? 'pv-tip pv-tip--ok' : 'pv-tip pv-tip--err'}
          role={tip.kind === 'err' ? 'alert' : 'status'}
          data-testid="du-tip"
        >
          {tip.text}
        </div>
      )}
    </section>
  )
}
