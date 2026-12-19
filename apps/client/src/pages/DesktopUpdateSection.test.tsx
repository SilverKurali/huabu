import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type {
  HuabuDesktopBridge,
  HuabuDesktopUpdaterBridge,
  UpdaterState,
} from '@/desktop/updater'
import { useAppConfig } from '@/store/appConfig'
import { selectOption } from '@/test/selectHelpers'

import { DesktopUpdateSection } from './DesktopUpdateSection'

function makeState(overrides: Partial<UpdaterState> = {}): UpdaterState {
  return {
    status: 'idle',
    currentVersion: '0.3.0',
    platform: 'win32',
    isPackaged: true,
    incrementalSupported: true,
    sourceKind: 'github',
    sourceLabel: 'GitHub Releases',
    sourceUrl: 'https://github.com/SilverKurali/huabu/releases',
    serverFeedUrl: '',
    config: {
      mode: 'auto',
      enterpriseUrl: '',
      githubOwner: 'SilverKurali',
      githubRepo: 'huabu',
      hasGithubToken: false,
    },
    version: null,
    releaseDate: null,
    releaseNotes: null,
    downloadUrl: null,
    percent: null,
    transferred: null,
    total: null,
    bytesPerSecond: null,
    reason: null,
    message: null,
    checkedAt: null,
    ...overrides,
  }
}

interface MockDesktop {
  updater: HuabuDesktopUpdaterBridge
  emitState: (state: UpdaterState) => void
  getState: ReturnType<typeof vi.fn>
  check: ReturnType<typeof vi.fn>
  download: ReturnType<typeof vi.fn>
  install: ReturnType<typeof vi.fn>
  setConfig: ReturnType<typeof vi.fn>
  syncServerFeed: ReturnType<typeof vi.fn>
  openManualDownload: ReturnType<typeof vi.fn>
}

function installDesktopBridge(initialState: UpdaterState): MockDesktop {
  const listeners = new Set<(state: UpdaterState) => void>()
  const getState = vi.fn(async () => initialState)
  const check = vi.fn(async () => initialState)
  const download = vi.fn(async () => initialState)
  const install = vi.fn(async () => ({ ok: true, state: initialState }))
  const setConfig = vi.fn(async () => initialState)
  const syncServerFeed = vi.fn(async (url: string) => ({
    ok: true,
    state: url
      ? makeState({
          ...initialState,
          sourceKind: 'enterprise',
          sourceLabel: '企业云服务器',
          sourceUrl: url,
          serverFeedUrl: url,
        })
      : initialState,
  }))
  const openManualDownload = vi.fn(async () => ({
    ok: true,
    url: initialState.downloadUrl || 'https://github.com/SilverKurali/huabu/releases',
  }))

  const updater: HuabuDesktopUpdaterBridge = {
    getState,
    check,
    download,
    install,
    setConfig,
    syncServerFeed,
    openManualDownload,
    onStateChange: (cb) => {
      listeners.add(cb)
      return () => {
        listeners.delete(cb)
      }
    },
  }

  const bridge: HuabuDesktopBridge = {
    version: initialState.currentVersion,
    platform: initialState.platform,
    updater,
  }

  Object.defineProperty(window, 'huabuDesktop', {
    value: bridge,
    configurable: true,
    writable: true,
  })

  return {
    updater,
    emitState: (next) => {
      for (const listener of listeners) listener(next)
    },
    getState,
    check,
    download,
    install,
    setConfig,
    syncServerFeed,
    openManualDownload,
  }
}

describe('DesktopUpdateSection', () => {
  beforeEach(() => {
    delete (window as unknown as { huabuDesktop?: unknown }).huabuDesktop
    useAppConfig.setState({
      loaded: true,
      feature_video: false,
      feature_recharge: true,
      client_notice: '',
      desktop_update_url: '',
      noticeDismissed: false,
    })
  })

  afterEach(() => {
    delete (window as unknown as { huabuDesktop?: unknown }).huabuDesktop
  })

  it('普通浏览器环境（无 huabuDesktop.updater）下不渲染任何内容', () => {
    const loadSpy = vi.fn(async () => {})
    useAppConfig.setState({ loaded: false, load: loadSpy })

    const { container } = render(<DesktopUpdateSection />)
    expect(container.firstChild).toBeNull()
    expect(loadSpy).not.toHaveBeenCalled()
  })

  it('桌面端挂载时自动同步服务端 desktop_update_url 并展示企业云服务器源徽章', async () => {
    useAppConfig.setState({
      loaded: true,
      desktop_update_url: 'https://updates.corp.example.com/huabu',
    })
    const mock = installDesktopBridge(makeState())

    render(<DesktopUpdateSection />)

    await waitFor(() =>
      expect(mock.syncServerFeed).toHaveBeenCalledWith('https://updates.corp.example.com/huabu'),
    )
    expect(await screen.findByTestId('du-current-version')).toHaveTextContent('v0.3.0')
    expect(screen.getByTestId('du-source-badge')).toHaveTextContent('企业云服务器')
    expect(screen.getByTestId('du-incremental-badge')).toHaveTextContent('支持增量差分更新')
  })

  it('完整流程：检查更新 -> 展示版本与更新日志 -> 下载实时进度 -> 一键重启并安装更新', async () => {
    const mock = installDesktopBridge(makeState())
    const availState = makeState({
      status: 'available',
      version: '0.4.0',
      releaseDate: '2026-12-20T08:00:00.000Z',
      releaseNotes: '新增块级增量更新\n修复画布缩放抖动',
      downloadUrl: 'https://github.com/SilverKurali/huabu/releases/tag/v0.4.0',
    })
    mock.check.mockResolvedValueOnce(availState)

    render(<DesktopUpdateSection />)
    await screen.findByTestId('du-check-btn')

    fireEvent.click(screen.getByTestId('du-check-btn'))
    expect(await screen.findByTestId('du-available-card')).toBeInTheDocument()
    expect(screen.getByText('发现新版本 v0.4.0')).toBeInTheDocument()
    expect(screen.getByTestId('du-release-notes')).toHaveTextContent('新增块级增量更新')

    // 触发下载并通过主进程广播实时进度
    mock.download.mockImplementationOnce(async () => {
      return makeState({
        status: 'downloading',
        version: '0.4.0',
        percent: 58,
        transferred: 5_800_000,
        total: 10_000_000,
        bytesPerSecond: 2_097_152,
      })
    })
    fireEvent.click(screen.getByTestId('du-download-btn'))

    expect(await screen.findByTestId('du-downloading-card')).toBeInTheDocument()
    expect(screen.getByTestId('du-progress-percent')).toHaveTextContent('58%')
    expect(screen.getByTestId('du-progress-speed')).toHaveTextContent('2.00 MB/s')
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '58')

    // 主进程广播下载完成 -> 一键重启安装
    act(() => {
      mock.emitState(makeState({ status: 'downloaded', version: '0.4.0', percent: 100 }))
    })
    expect(await screen.findByTestId('du-downloaded-card')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('du-install-btn'))
    await waitFor(() => expect(mock.install).toHaveBeenCalledTimes(1))
  })

  it('未签名 macOS 降级 manual-download 时展示原因并支持前往下载安装包', async () => {
    const manualState = makeState({
      status: 'manual-download',
      platform: 'darwin',
      incrementalSupported: false,
      version: '0.4.0',
      downloadUrl: 'https://github.com/SilverKurali/huabu/releases/tag/v0.4.0',
      reason: '当前 macOS 版本未进行 Apple 公证签名，请手动下载覆盖安装。',
    })
    const mock = installDesktopBridge(manualState)

    render(<DesktopUpdateSection />)

    expect(await screen.findByTestId('du-manual-card')).toBeInTheDocument()
    expect(screen.getByTestId('du-incremental-badge')).toHaveTextContent('需手动下载更新')
    expect(screen.getByTestId('du-manual-reason')).toHaveTextContent('Apple 公证签名')

    fireEvent.click(screen.getByTestId('du-manual-download-btn'))
    await waitFor(() => expect(mock.openManualDownload).toHaveBeenCalledTimes(1))
  })

  it('更新源设置：支持切换企业自定义服务器与 GitHub Releases（密码掩码令牌）并保存', async () => {
    const mock = installDesktopBridge(makeState())
    render(<DesktopUpdateSection />)
    await screen.findByTestId('du-settings-details')

    // 切换到企业自定义服务器（使用自绘 Select，禁止原生 <select>）
    expect(document.querySelector('select')).toBeNull()
    selectOption('du-mode-select', 'enterprise')

    const urlInput = screen.getByTestId('du-enterprise-url')
    fireEvent.change(urlInput, { target: { value: 'https://updates.enterprise.example/huabu' } })
    mock.setConfig.mockResolvedValueOnce(
      makeState({
        sourceKind: 'enterprise',
        sourceLabel: '企业云服务器',
        sourceUrl: 'https://updates.enterprise.example/huabu',
        config: {
          mode: 'enterprise',
          enterpriseUrl: 'https://updates.enterprise.example/huabu',
          githubOwner: 'SilverKurali',
          githubRepo: 'huabu',
          hasGithubToken: false,
        },
      }),
    )

    fireEvent.click(screen.getByTestId('du-save-config-btn'))
    await waitFor(() =>
      expect(mock.setConfig).toHaveBeenCalledWith({
        mode: 'enterprise',
        enterpriseUrl: 'https://updates.enterprise.example/huabu',
        githubOwner: 'SilverKurali',
        githubRepo: 'huabu',
      }),
    )
    expect(await screen.findByTestId('du-tip')).toHaveTextContent('更新源设置已保存')

    // 切换到 GitHub Releases 并保存私有仓库令牌
    selectOption('du-mode-select', 'github')
    const tokenInput = screen.getByTestId('du-gh-token') as HTMLInputElement
    expect(tokenInput.type).toBe('password')
    fireEvent.change(tokenInput, { target: { value: 'ghp_testTokenMaskOnly123' } })

    mock.setConfig.mockResolvedValueOnce(
      makeState({
        config: {
          mode: 'github',
          enterpriseUrl: 'https://updates.enterprise.example/huabu',
          githubOwner: 'SilverKurali',
          githubRepo: 'huabu',
          hasGithubToken: true,
        },
      }),
    )
    fireEvent.click(screen.getByTestId('du-save-config-btn'))
    await waitFor(() =>
      expect(mock.setConfig).toHaveBeenLastCalledWith({
        mode: 'github',
        enterpriseUrl: 'https://updates.enterprise.example/huabu',
        githubOwner: 'SilverKurali',
        githubRepo: 'huabu',
        githubToken: 'ghp_testTokenMaskOnly123',
      }),
    )
    expect(await screen.findByTestId('du-clear-token-btn')).toBeInTheDocument()
    expect((screen.getByTestId('du-gh-token') as HTMLInputElement).value).toBe('')
  })
})
