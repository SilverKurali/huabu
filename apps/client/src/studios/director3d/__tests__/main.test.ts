import { Group } from 'three'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  mode: 'auto',
  app: null as null | { exportShot(): Promise<File> },
  createRenderer: vi.fn(),
  loadSilverHairedGirl: vi.fn(),
  renderShot: vi.fn(),
  renderMotionFrames: vi.fn(),
  uiHandlers: null as null | { onSubjectKind(kind: 'mannequin' | 'silverHairedGirl'): void },
  announceReady: vi.fn(),
  disposeBridge: vi.fn(),
  notify: vi.fn(),
  sendExport: vi.fn(),
  ui: {
    canvas: null as unknown as HTMLCanvasElement,
    frame: null as unknown as HTMLElement,
    sync: vi.fn(),
    setStatus: vi.fn(),
    setHistory: vi.fn(),
    setSave: vi.fn(),
    setBusy: vi.fn(),
    setRefs: vi.fn(),
    setBackend: vi.fn(),
    destroy: vi.fn(),
  },
}))

vi.mock('../runtime', () => ({
  createRenderer: (...args: unknown[]) => state.createRenderer(...args),
  rendererModeFromSearch: () => state.mode,
}))

vi.mock('../staticModel', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../staticModel')>()),
  loadSilverHairedGirl: (...args: unknown[]) => state.loadSilverHairedGirl(...args),
}))

vi.mock('../render', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../render')>()),
  renderShot: (...args: unknown[]) => state.renderShot(...args),
  renderMotionFrames: (...args: unknown[]) => state.renderMotionFrames(...args),
}))

vi.mock('../ui', () => ({
  createUI: (_root: HTMLElement, handlers: { onSubjectKind(kind: 'mannequin' | 'silverHairedGirl'): void }) => {
    state.uiHandlers = handlers
    return state.ui
  },
}))

vi.mock('../director3dBridge', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../director3dBridge')>()),
  installDirector3dBridge: (options: { app: { exportShot(): Promise<File> } }) => {
    state.app = options.app
    return {
      announceReady: state.announceReady,
      notify: state.notify,
      sendExport: state.sendExport,
      dispose: state.disposeBridge,
    }
  },
}))

beforeEach(() => {
  vi.resetModules()
  document.body.innerHTML = '<div id="app"></div>'
  window.localStorage.clear()
  window.history.replaceState({}, '', '/studio.html?webgl')
  state.mode = 'webgl'
  state.app = null
  state.createRenderer.mockReset()
  state.loadSilverHairedGirl.mockReset()
  state.loadSilverHairedGirl.mockResolvedValue(new Group())
  state.uiHandlers = null
  state.renderShot.mockReset()
  state.renderMotionFrames.mockReset()
  state.announceReady.mockReset()
  state.disposeBridge.mockReset()
  state.notify.mockReset()
  state.sendExport.mockReset()
  for (const value of Object.values(state.ui)) {
    if (typeof value === 'function' && 'mockReset' in value) (value as ReturnType<typeof vi.fn>).mockReset()
  }
  state.ui.canvas = document.createElement('canvas')
  state.ui.frame = document.createElement('div')
  vi.spyOn(state.ui.frame, 'getBoundingClientRect').mockReturnValue({
    width: 960,
    height: 540,
    left: 0,
    top: 0,
    right: 960,
    bottom: 540,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  })
})

describe('director3d main 后端失败与导出异常', () => {
  it('强制 WebGL2 启动失败会通知错误、说明导出不可用，且不宣告 ready', async () => {
    state.createRenderer.mockImplementation(() => {
      throw new Error('WebGL2 创建失败：驱动拒绝；未回退 CPU。预览与导出不可用')
    })

    await import('../main')

    await vi.waitFor(() => {
      expect(state.notify).toHaveBeenCalledWith(expect.stringContaining('WebGL2 创建失败'), 'error')
    })
    expect(state.ui.setBackend).toHaveBeenCalledWith(expect.stringContaining('导出不可用'), 'error')
    expect(state.announceReady).not.toHaveBeenCalled()
    expect(state.disposeBridge).toHaveBeenCalledTimes(1)
  })

  it('桥接 exportShot 的渲染 Promise 异常会被捕获、通知并继续 reject 给 RPC', async () => {
    state.createRenderer.mockReturnValue({
      backend: 'webgl',
      mode: 'webgl',
      label: 'GPU（WebGL2）',
      setSize: vi.fn(),
      render: vi.fn(),
      dispose: vi.fn(),
      setPixelRatio: vi.fn(),
    })
    state.renderShot.mockRejectedValue(new Error('PNG 编码爆炸'))

    await import('../main')
    expect(state.announceReady).toHaveBeenCalledTimes(1)
    expect(state.disposeBridge).not.toHaveBeenCalled()
    expect(state.app).not.toBeNull()
    await expect(state.app!.exportShot()).rejects.toThrow('PNG 编码爆炸')
    expect(state.notify).toHaveBeenCalledWith(expect.stringContaining('PNG 编码爆炸'), 'error')
    expect(state.ui.setStatus).toHaveBeenCalledWith(expect.stringContaining('导出失败'))
  })
})

describe('director3d 静态模型启动与恢复', () => {
  function renderer() {
    return {
      backend: 'webgl',
      mode: 'webgl',
      label: 'GPU（WebGL2）',
      setSize: vi.fn(),
      render: vi.fn(),
      dispose: vi.fn(),
      setPixelRatio: vi.fn(),
    }
  }

  it('模型失败显示真实原因、保留桥接，并阻止静态替身导出', async () => {
    const failure = new Error('银发少女模型加载失败：404 Not Found')
    state.createRenderer.mockReturnValue(renderer())
    state.loadSilverHairedGirl.mockRejectedValue(failure)
    state.renderShot.mockRejectedValue(failure)

    await import('../main')

    await vi.waitFor(() => {
      expect(state.ui.setStatus).toHaveBeenCalledWith(expect.stringContaining('404 Not Found'))
    })
    expect(state.announceReady).toHaveBeenCalledTimes(1)
    expect(state.disposeBridge).not.toHaveBeenCalled()
    expect(state.ui.setBackend).toHaveBeenCalledWith(expect.stringContaining('静态 GLB 导出不可用'), 'error')
    await expect(state.app!.exportShot()).rejects.toThrow('404 Not Found')
  })

  it('模型失败后显式切换关节人偶即可预览和导出', async () => {
    const failure = new Error('银发少女模型加载失败：404 Not Found')
    state.createRenderer.mockReturnValue(renderer())
    state.loadSilverHairedGirl.mockRejectedValue(failure)
    state.renderShot.mockImplementation((doc) => (
      doc.subjects[0]!.kind === 'mannequin'
        ? Promise.resolve(new File(['png'], 'mannequin.png', { type: 'image/png' }))
        : Promise.reject(failure)
    ))

    await import('../main')
    expect(state.uiHandlers?.onSubjectKind).toBeTypeOf('function')
    state.uiHandlers!.onSubjectKind('mannequin')

    await expect(state.app!.exportShot()).resolves.toMatchObject({ name: 'mannequin.png' })
    expect(state.renderShot.mock.calls.at(-1)?.[0].subjects[0].kind).toBe('mannequin')
    expect(state.ui.setStatus).toHaveBeenCalledWith(expect.stringContaining('关节示意人偶'))
  })

  it('CPU 后端明确标注无纹理贴图限制', async () => {
    state.createRenderer.mockImplementation((options) => {
      options.onChange({
        mode: 'cpu',
        backend: 'cpu',
        label: 'CPU 软件（Canvas2D · 无阴影）',
        warning: '已回退 CPU',
      })
      return { ...renderer(), backend: 'cpu', mode: 'cpu' }
    })

    await import('../main')

    expect(state.ui.setBackend).toHaveBeenCalledWith(expect.stringContaining('无纹理贴图'), 'warn')
  })
})
