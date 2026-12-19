/**
 * 桌面端增量自动更新的渲染层类型化桥接。
 *
 * 仅在 Electron 壳通过 preload.cjs 注入 `window.huabuDesktop.updater` 时可用；
 * 普通浏览器环境下返回 `null`，页面不渲染桌面更新入口，不产生任何报错。
 */

export type UpdaterFeedMode = 'auto' | 'enterprise' | 'github'

export type UpdaterStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'not-available'
  | 'downloading'
  | 'downloaded'
  | 'manual-download'
  | 'error'

export interface UpdaterConfigView {
  mode: UpdaterFeedMode
  enterpriseUrl: string
  githubOwner: string
  githubRepo: string
  /** 仅返回是否已配置令牌，永不把明文令牌传给渲染层 */
  hasGithubToken: boolean
}

export interface UpdaterConfigPatch {
  mode?: UpdaterFeedMode
  enterpriseUrl?: string
  githubOwner?: string
  githubRepo?: string
  githubToken?: string
  clearGithubToken?: boolean
}

export interface UpdaterState {
  status: UpdaterStatus
  currentVersion: string
  platform: string
  isPackaged: boolean
  incrementalSupported: boolean
  sourceKind: 'enterprise' | 'github'
  sourceLabel: string
  sourceUrl: string
  serverFeedUrl: string
  config: UpdaterConfigView
  version: string | null
  releaseDate: string | null
  releaseNotes: string | null
  downloadUrl: string | null
  percent: number | null
  transferred: number | null
  total: number | null
  bytesPerSecond: number | null
  reason: string | null
  message: string | null
  checkedAt: string | null
}

export interface UpdaterInstallResult {
  ok: boolean
  reason?: string
  state: UpdaterState
}

export interface UpdaterSyncResult {
  ok: boolean
  error?: string
  state: UpdaterState
}

export interface UpdaterOpenResult {
  ok: boolean
  url: string
}

export interface HuabuDesktopUpdaterBridge {
  getState: () => Promise<UpdaterState>
  check: () => Promise<UpdaterState>
  download: () => Promise<UpdaterState>
  install: () => Promise<UpdaterInstallResult>
  setConfig: (patch: UpdaterConfigPatch) => Promise<UpdaterState>
  syncServerFeed: (url: string) => Promise<UpdaterSyncResult>
  openManualDownload: (url?: string) => Promise<UpdaterOpenResult>
  onStateChange: (callback: (state: UpdaterState) => void) => () => void
}

export interface HuabuDesktopBridge {
  version?: string
  platform?: string
  updater?: HuabuDesktopUpdaterBridge
}

type DesktopHost = { huabuDesktop?: HuabuDesktopBridge }

export function getDesktopBridge(host?: DesktopHost): HuabuDesktopBridge | null {
  const target = host ?? (typeof window !== 'undefined' ? (window as unknown as DesktopHost) : undefined)
  const bridge = target?.huabuDesktop
  return bridge && typeof bridge === 'object' ? bridge : null
}

export function getDesktopUpdater(host?: DesktopHost): HuabuDesktopUpdaterBridge | null {
  const bridge = getDesktopBridge(host)
  const updater = bridge?.updater
  if (!updater || typeof updater.getState !== 'function' || typeof updater.check !== 'function') {
    return null
  }
  return updater
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const kb = bytes / 1024
  if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`
  const mb = kb / 1024
  if (mb < 1024) return `${mb.toFixed(mb >= 100 ? 1 : 2)} MB`
  const gb = mb / 1024
  return `${gb.toFixed(2)} GB`
}

export function formatSpeed(bytesPerSecond: number | null | undefined): string {
  if (bytesPerSecond == null || !Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) {
    return '计算中…'
  }
  return `${formatBytes(bytesPerSecond)}/s`
}

export function formatReleaseDate(iso: string | null | undefined): string {
  if (!iso) return ''
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return iso
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}
