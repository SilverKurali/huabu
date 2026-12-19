import { BoxGeometry, Group, Mesh, MeshBasicMaterial } from 'three'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { DirectorShotContext } from '@/studios/types'

import { motionFrameTimes } from '../motion'
import { createEmptyScene } from '../scene'
import type { Director3DApp } from '../director3dBridge'
import type { Director3DSceneDoc } from '../types'
import type { Director3DUIHandlers } from '../ui'

const state = vi.hoisted(() => ({
  app: null as Director3DApp | null,
  uiHandlers: null as Director3DUIHandlers | null,
  createRenderer: vi.fn(),
  loadSilverHairedGirl: vi.fn(),
  importModelFiles: vi.fn(),
  restoreImportedModel: vi.fn(),
  renderShot: vi.fn(),
  renderShotBatch: vi.fn(),
  renderMotionFrames: vi.fn(),
  guideOpen: vi.fn(),
  guideDispose: vi.fn(),
  announceReady: vi.fn(),
  notify: vi.fn(),
  sendExport: vi.fn(),
  sceneChanged: vi.fn(),
  disposeBridge: vi.fn(),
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
    setModelStatus: vi.fn(),
    destroy: vi.fn(),
  },
}))

vi.mock('../runtime', () => ({
  createRenderer: (...args: unknown[]) => state.createRenderer(...args),
  rendererModeFromSearch: () => 'webgl',
}))

vi.mock('../staticModel', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../staticModel')>()),
  loadSilverHairedGirl: (...args: unknown[]) => state.loadSilverHairedGirl(...args),
}))

vi.mock('../modelImport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../modelImport')>()),
  importModelFiles: (...args: unknown[]) => state.importModelFiles(...args),
  restoreImportedModel: (...args: unknown[]) => state.restoreImportedModel(...args),
}))

vi.mock('../render', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../render')>()),
  renderShot: (...args: unknown[]) => state.renderShot(...args),
  renderShotBatch: (...args: unknown[]) => state.renderShotBatch(...args),
  renderMotionFrames: (...args: unknown[]) => state.renderMotionFrames(...args),
}))

vi.mock('../guide', () => ({
  createDirectorGuide: () => ({ open: state.guideOpen, close: vi.fn(), dispose: state.guideDispose }),
}))

vi.mock('../ui', () => ({
  createUI: (_root: HTMLElement, handlers: Director3DUIHandlers) => {
    state.uiHandlers = handlers
    return state.ui
  },
}))

vi.mock('../director3dBridge', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../director3dBridge')>()),
  installDirector3dBridge: (options: { app: Director3DApp }) => {
    state.app = options.app
    return {
      announceReady: state.announceReady,
      notify: state.notify,
      sendExport: state.sendExport,
      sceneChanged: state.sceneChanged,
      dispose: state.disposeBridge,
    }
  },
}))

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

function imported(modelId: string) {
  const template = new Group()
  template.add(new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial()))
  return {
    modelId,
    fileName: `${modelId}.obj`,
    format: 'obj' as const,
    template,
    persistence: { mode: 'session' as const, persistent: false as const, reason: '仅当前会话' },
    dispose: vi.fn(),
  }
}

function scene(): Director3DSceneDoc {
  return state.app!.getScene() as Director3DSceneDoc
}

const IMAGE = '11111111-1111-4111-8111-111111111111'
const REF_CHARACTER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const REF_STYLE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const CONTEXT: DirectorShotContext = {
  shotId: 'S07-02',
  groupId: 'group-rain',
  title: '雨夜收伞',
  intent: '小满在雨夜收伞，回头望向灯光',
  videoPrompt: '固定机位，雨丝清晰',
  imageAssetId: IMAGE,
  referenceAssetIds: [REF_CHARACTER, REF_STYLE],
}

function png(name: string): File {
  return new File(['png'], name, { type: 'image/png' })
}

function pressShortcut(target: EventTarget, init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  target.dispatchEvent(event)
  return event
}

function dispatchPageTransition(type: 'pagehide' | 'pageshow', persisted: boolean): void {
  const event = new Event(type) as PageTransitionEvent
  Object.defineProperty(event, 'persisted', { value: persisted })
  window.dispatchEvent(event)
}

function mockFrameSize(width: number, height: number): void {
  vi.mocked(state.ui.frame.getBoundingClientRect).mockReturnValue({
    width,
    height,
    left: 0,
    top: 0,
    right: width,
    bottom: height,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  })
}

function mockResizeObserver() {
  const observe = vi.fn()
  const disconnect = vi.fn()
  let callback: ResizeObserverCallback | undefined
  let instance: ResizeObserver | undefined
  const Observer = vi.fn((nextCallback: ResizeObserverCallback) => {
    callback = nextCallback
    instance = { observe, disconnect, unobserve: vi.fn() } as unknown as ResizeObserver
    return instance
  })
  vi.stubGlobal('ResizeObserver', Observer)
  return {
    observe,
    disconnect,
    get callback() { return callback },
    get instance() { return instance },
  }
}

beforeEach(() => {
  vi.resetModules()
  document.body.innerHTML = '<div id="app"></div><dialog id="d3d-guide"></dialog>'
  window.localStorage.clear()
  window.history.replaceState({}, '', '/studio.html?webgl')
  state.app = null
  state.uiHandlers = null
  state.createRenderer.mockReset().mockReturnValue(renderer())
  state.loadSilverHairedGirl.mockReset().mockResolvedValue(new Group())
  state.importModelFiles.mockReset()
  state.restoreImportedModel.mockReset()
  state.renderShot.mockReset().mockResolvedValue(new File(['png'], 'frame.png', { type: 'image/png' }))
  state.renderShotBatch.mockReset().mockImplementation(
    (_doc: unknown, requests: readonly { shotId: string }[]) => Promise.resolve(
      requests.map((request) => png(`${request.shotId}.png`)),
    ),
  )
  state.renderMotionFrames.mockReset().mockResolvedValue([
    new File(['0'], 'frame-0.png', { type: 'image/png' }),
    new File(['1'], 'frame-1.png', { type: 'image/png' }),
    new File(['2'], 'frame-2.png', { type: 'image/png' }),
  ])
  state.guideOpen.mockReset()
  state.guideDispose.mockReset()
  state.announceReady.mockReset()
  state.notify.mockReset()
  state.sendExport.mockReset()
  state.sceneChanged.mockReset()
  state.disposeBridge.mockReset()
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

afterEach(() => {
  window.dispatchEvent(new Event('pagehide'))
})

describe('统一模型恢复与导入生命周期', () => {
  it('恢复 importedModel 并明确提示 session-only 能力', async () => {
    const doc = createEmptyScene()
    doc.subjects[0] = {
      ...doc.subjects[0]!,
      kind: 'importedModel',
      modelId: 'custom-session',
      fileName: 'custom.obj',
      format: 'obj',
    }
    window.localStorage.setItem('huabu.studio.scene.director3d.unsaved', JSON.stringify(doc))
    state.restoreImportedModel.mockResolvedValue(imported('custom-session'))

    await import('../main')

    expect(state.restoreImportedModel).toHaveBeenCalledWith('custom-session')
    await vi.waitFor(() => {
      expect(state.ui.setModelStatus).toHaveBeenCalledWith(expect.stringContaining('当前会话'), 'warn')
    })
  })

  it('恢复失败显示真实原因，不让静态替身继续导出', async () => {
    const doc = createEmptyScene()
    doc.subjects[0] = {
      ...doc.subjects[0]!,
      kind: 'importedModel',
      modelId: 'missing-model',
      fileName: 'missing.fbx',
      format: 'fbx',
    }
    window.localStorage.setItem('huabu.studio.scene.director3d.unsaved', JSON.stringify(doc))
    const failure = new Error('IndexedDB 中找不到 missing.fbx')
    state.restoreImportedModel.mockRejectedValue(failure)
    state.renderShot.mockRejectedValue(failure)

    await import('../main')

    await vi.waitFor(() => {
      expect(state.ui.setModelStatus).toHaveBeenCalledWith(expect.stringContaining('找不到 missing.fbx'), 'error')
    })
    await expect(state.app!.exportShot()).rejects.toThrow('找不到 missing.fbx')
  })

  it('后完成的旧导入不能覆盖新选择，替换时 dispose 旧模板', async () => {
    let resolveFirst!: (value: ReturnType<typeof imported>) => void
    let resolveSecond!: (value: ReturnType<typeof imported>) => void
    const first = imported('first')
    const second = imported('second')
    state.importModelFiles
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSecond = resolve }))

    await import('../main')
    state.uiHandlers!.onModelFiles([new File(['a'], 'first.obj')])
    state.uiHandlers!.onModelFiles([new File(['b'], 'second.obj')])
    resolveSecond(second)
    await vi.waitFor(() => expect(scene().subjects[0]!.modelId).toBe('second'))
    resolveFirst(first)
    await vi.waitFor(() => expect(first.dispose).toHaveBeenCalledTimes(1))
    expect(scene().subjects[0]!.modelId).toBe('second')

    const third = imported('third')
    state.importModelFiles.mockResolvedValue(third)
    state.uiHandlers!.onModelFiles([new File(['c'], 'third.obj')])
    await vi.waitFor(() => expect(scene().subjects[0]!.modelId).toBe('third'))
    expect(second.dispose).toHaveBeenCalledTimes(1)
  })
})

describe('导入模型进入页内撤销栈（审查 M5）', () => {
  it('异步导入成功只产生一条历史，重复 begin/commit 后可一步撤销与重做', async () => {
    state.importModelFiles.mockResolvedValue(imported('history-model'))
    state.restoreImportedModel.mockResolvedValue(imported('history-model'))
    await import('../main')
    const before = scene()

    state.uiHandlers!.onModelFiles([new File(['model'], 'history.obj')])
    await vi.waitFor(() => expect(scene().subjects[0]!.modelId).toBe('history-model'))
    const afterImport = scene()
    expect(state.ui.setHistory).toHaveBeenLastCalledWith(true, false)

    state.uiHandlers!.onSubjectKind('importedModel')
    state.uiHandlers!.onSubjectKind('importedModel')
    state.uiHandlers!.onCommit()
    state.uiHandlers!.onCommit()

    state.uiHandlers!.onUndo()
    expect(scene()).toEqual(before)
    expect(state.ui.setHistory).toHaveBeenLastCalledWith(false, true)

    state.uiHandlers!.onRedo()
    expect(scene()).toEqual(afterImport)
    expect(state.ui.setHistory).toHaveBeenLastCalledWith(true, false)
    await vi.waitFor(() => expect(state.restoreImportedModel).toHaveBeenCalledWith('history-model'))
  })

  it('replaceStageAssets 抛错时回滚文档与舞台、释放新模板且不留下悬挂历史', async () => {
    const initialTemplate = new Group()
    initialTemplate.name = 'initial-silver-before-stage-failure'
    state.loadSilverHairedGirl.mockResolvedValue(initialTemplate)
    const current = imported('stage-failure')
    current.template.name = 'imported-model:stage-failure'
    vi.spyOn(current.template, 'clone').mockImplementation(() => {
      throw new Error('replaceStageAssets exploded')
    })
    state.importModelFiles.mockResolvedValue(current)
    await import('../main')
    expect(lastPreviewScene().getObjectByName(initialTemplate.name)).toBeDefined()
    const before = scene()

    state.uiHandlers!.onModelFiles([new File(['bad'], 'stage-failure.obj')])
    await vi.waitFor(() => {
      expect(state.ui.setStatus).toHaveBeenCalledWith(expect.stringContaining('模型导入失败：replaceStageAssets exploded'))
    })
    window.dispatchEvent(new Event('resize'))

    expect(scene()).toEqual(before)
    expect(current.dispose).toHaveBeenCalledTimes(1)
    expect(lastPreviewScene().getObjectByName(initialTemplate.name)).toBeDefined()
    expect(lastPreviewScene().getObjectByName(current.template.name)).toBeUndefined()

    state.uiHandlers!.onCommit()
    expect(state.ui.setHistory).toHaveBeenLastCalledWith(false, false)
    state.uiHandlers!.onUndo()
    expect(scene()).toEqual(before)
    expect(state.ui.setHistory).toHaveBeenLastCalledWith(false, false)
  })

  it('ui.sync 抛错时回滚文档与舞台、释放新模板且不留下悬挂历史', async () => {
    const initialTemplate = new Group()
    initialTemplate.name = 'initial-silver-before-sync-failure'
    state.loadSilverHairedGirl.mockResolvedValue(initialTemplate)
    const current = imported('sync-failure')
    current.template.name = 'imported-model:sync-failure'
    state.importModelFiles.mockResolvedValue(current)
    await import('../main')
    expect(lastPreviewScene().getObjectByName(initialTemplate.name)).toBeDefined()
    const before = scene()
    state.ui.sync.mockImplementationOnce(() => {
      throw new Error('ui.sync exploded')
    })

    state.uiHandlers!.onModelFiles([new File(['bad'], 'sync-failure.obj')])
    await vi.waitFor(() => {
      expect(state.ui.setStatus).toHaveBeenCalledWith(expect.stringContaining('模型导入失败：ui.sync exploded'))
    })
    window.dispatchEvent(new Event('resize'))

    expect(scene()).toEqual(before)
    expect(current.dispose).toHaveBeenCalledTimes(1)
    expect(lastPreviewScene().getObjectByName(initialTemplate.name)).toBeDefined()
    expect(lastPreviewScene().getObjectByName(current.template.name)).toBeUndefined()

    state.uiHandlers!.onCommit()
    expect(state.ui.setHistory).toHaveBeenLastCalledWith(false, false)
    state.uiHandlers!.onUndo()
    expect(scene()).toEqual(before)
    expect(state.ui.setHistory).toHaveBeenLastCalledWith(false, false)
  })

  it('失败与过期导入不产生脏历史', async () => {
    const stale = imported('stale-model')
    const current = imported('current-model')
    let finishStale!: (value: ReturnType<typeof imported>) => void
    state.importModelFiles.mockRejectedValueOnce(new Error('损坏的模型'))
    await import('../main')
    const before = scene()

    state.uiHandlers!.onModelFiles([new File(['bad'], 'bad.obj')])
    await vi.waitFor(() => {
      expect(state.ui.setStatus).toHaveBeenCalledWith(expect.stringContaining('模型导入失败：损坏的模型'))
    })
    state.uiHandlers!.onCommit()
    state.uiHandlers!.onUndo()
    expect(scene()).toEqual(before)
    expect(state.ui.setHistory).toHaveBeenLastCalledWith(false, false)

    state.importModelFiles
      .mockImplementationOnce(() => new Promise((resolve) => { finishStale = resolve }))
      .mockResolvedValueOnce(current)
    state.restoreImportedModel.mockResolvedValue(imported('current-model'))
    state.uiHandlers!.onModelFiles([new File(['stale'], 'stale.obj')])
    state.uiHandlers!.onModelFiles([new File(['current'], 'current.obj')])
    await vi.waitFor(() => expect(scene().subjects[0]!.modelId).toBe('current-model'))
    const afterImport = scene()

    finishStale(stale)
    await vi.waitFor(() => expect(stale.dispose).toHaveBeenCalledTimes(1))
    state.uiHandlers!.onCommit()
    state.uiHandlers!.onCommit()
    expect(scene()).toEqual(afterImport)
    expect(state.ui.setHistory).toHaveBeenLastCalledWith(true, false)

    state.uiHandlers!.onUndo()
    expect(scene()).toEqual(before)
    expect(state.ui.setHistory).toHaveBeenLastCalledWith(false, true)

    state.uiHandlers!.onRedo()
    expect(scene()).toEqual(afterImport)
    await vi.waitFor(() => expect(state.restoreImportedModel).toHaveBeenCalledWith('current-model'))
  })
})

describe('页面卸载资源清理', () => {
  it('bfCache 恢复观察器与模型，最终卸载才完整销毁页面资源', async () => {
    const observer = mockResizeObserver()
    dispatchPageTransition('pagehide', false)
    observer.observe.mockClear()
    observer.disconnect.mockClear()
    state.disposeBridge.mockClear()
    state.ui.destroy.mockClear()
    state.guideDispose.mockClear()
    const current = imported('bfcache-model')
    const restored = imported('bfcache-restored')
    current.template.name = 'imported-model:bfcache-current'
    restored.template.name = 'imported-model:bfcache-restored'
    state.importModelFiles.mockResolvedValue(current)
    state.restoreImportedModel.mockImplementation(async (modelId: string) => (
      modelId === 'bfcache-model' ? restored : imported(`other-${modelId}`)
    ))
    try {
      await import('../main')
      state.uiHandlers!.onModelFiles([new File(['model'], 'bfcache.obj')])
      await vi.waitFor(() => expect(scene().subjects[0]!.modelId).toBe('bfcache-model'))
      const previewRenderer = state.createRenderer.mock.results.at(-1)?.value as ReturnType<typeof renderer>
      expect(observer.observe).toHaveBeenCalledTimes(1)
      state.restoreImportedModel.mockClear()

      dispatchPageTransition('pagehide', true)

      expect(observer.disconnect).toHaveBeenCalledTimes(1)
      expect(current.dispose).toHaveBeenCalledTimes(1)
      expect(previewRenderer.dispose).not.toHaveBeenCalled()
      expect(state.disposeBridge).not.toHaveBeenCalled()
      expect(state.ui.destroy).not.toHaveBeenCalled()

      dispatchPageTransition('pageshow', true)

      await vi.waitFor(() => expect(state.restoreImportedModel).toHaveBeenCalledWith('bfcache-model'))
      await vi.waitFor(() => {
        expect(lastPreviewScene().getObjectByName(restored.template.name)).toBeDefined()
      })
      expect(observer.observe).toHaveBeenCalledTimes(2)
      expect(scene().subjects[0]!.modelId).toBe('bfcache-model')
      expect(previewRenderer.dispose).not.toHaveBeenCalled()
      expect(state.disposeBridge).not.toHaveBeenCalled()
      expect(state.ui.destroy).not.toHaveBeenCalled()

      dispatchPageTransition('pagehide', false)

      expect(observer.disconnect).toHaveBeenCalledTimes(2)
      expect(restored.dispose).toHaveBeenCalledTimes(1)
      expect(previewRenderer.dispose).toHaveBeenCalledTimes(1)
      expect(state.disposeBridge).toHaveBeenCalledTimes(1)
      expect(state.ui.destroy).toHaveBeenCalledTimes(1)
      expect(state.guideDispose).toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('pagehide 释放当前自定义模板并关闭教程资源', async () => {
    const current = imported('unload-model')
    state.importModelFiles.mockResolvedValue(current)
    await import('../main')
    state.uiHandlers!.onModelFiles([new File(['o'], 'unload.obj')])
    await vi.waitFor(() => expect(scene().subjects[0]!.modelId).toBe('unload-model'))

    window.dispatchEvent(new Event('pagehide'))

    expect(current.dispose).toHaveBeenCalledTimes(1)
    expect(state.guideDispose).toHaveBeenCalled()
  })
})

describe('shot context 与导出元数据', () => {
  it('apply/get 使用固定契约，当前帧和运镜三帧都附完整元数据', async () => {
    await import('../main')
    expect(state.app!.applyShotContext!(CONTEXT)).toEqual({ ok: true })
    expect(state.app!.getShotContext!()).toEqual(CONTEXT)

    state.uiHandlers!.onExport()
    await vi.waitFor(() => expect(state.sendExport).toHaveBeenCalledTimes(1))
    expect(state.sendExport.mock.calls[0]![1]).toMatchObject({
      shotId: CONTEXT.shotId,
      sourceGroupId: CONTEXT.groupId,
      intent: CONTEXT.intent,
      referenceAssetIds: CONTEXT.referenceAssetIds,
    })

    state.uiHandlers!.onMotion('orbit')
    state.uiHandlers!.onExportMotion()
    await vi.waitFor(() => expect(state.sendExport).toHaveBeenCalledTimes(4))
    const active = scene().shots.find((shot) => shot.id === scene().activeShotId)!
    const times = motionFrameTimes(active.motion)
    expect(state.sendExport.mock.calls.slice(1).map((call) => call[1])).toEqual(
      times.map((timeSec) => expect.objectContaining({
        shotId: CONTEXT.shotId,
        sourceGroupId: CONTEXT.groupId,
        intent: CONTEXT.intent,
        motionPreset: 'orbit',
        timeSec,
        referenceAssetIds: CONTEXT.referenceAssetIds,
      })),
    )
  })

  it('超过宿主参考身份上限的上下文被拒绝，不改当前场景', async () => {
    await import('../main')
    const before = scene()
    const outcome = state.app!.applyShotContext!({
      ...CONTEXT,
      referenceAssetIds: [
        REF_CHARACTER, REF_STYLE,
        'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      ],
    })

    expect(outcome.ok).toBe(false)
    expect(outcome.message).toContain('最多 3 个')
    expect(scene()).toEqual(before)
  })

  it('参考身份不是素材 UUID（节点 id / 任意字符串）时整份拒绝，不悄悄丢掉那一张', async () => {
    await import('../main')
    const before = scene()
    for (const bad of [[`image-${REF_CHARACTER}`], ['asset-character'], ['']]) {
      const outcome = state.app!.applyShotContext!({ ...CONTEXT, referenceAssetIds: bad })
      expect(outcome.ok).toBe(false)
    }
    expect(scene()).toEqual(before)
  })

  it('未绑定分镜的机位导出不带 shot 元数据，不伪造分组身份', async () => {
    await import('../main')
    expect(state.app!.getShotContext!()).toBeNull()

    state.uiHandlers!.onExport()
    await vi.waitFor(() => expect(state.sendExport).toHaveBeenCalledTimes(1))
    expect(state.sendExport.mock.calls[0]![0].name).toBe('frame.png')
    expect(state.sendExport.mock.calls[0]![1]).toBeUndefined()

    state.uiHandlers!.onExportAll()
    await vi.waitFor(() => expect(state.sendExport).toHaveBeenCalledTimes(5))
    expect(state.sendExport.mock.calls.slice(1).map((call) => call[1])).toEqual([undefined, undefined, undefined, undefined])
  })
})

describe('全部导出的模型复用（审查 M1）', () => {
  it('真实入口整批只恢复一次模型', async () => {
    const actual = await vi.importActual<typeof import('../render')>('../render')
    state.renderShot.mockImplementation(actual.renderShot)
    state.renderShotBatch.mockImplementation(actual.renderShotBatch)
    const doc = createEmptyScene()
    doc.subjects[0] = {
      ...doc.subjects[0]!,
      kind: 'importedModel',
      modelId: 'batch-model',
      fileName: 'batch-model.obj',
      format: 'obj',
    }
    window.localStorage.setItem('huabu.studio.scene.director3d.unsaved', JSON.stringify(doc))
    state.restoreImportedModel.mockImplementation(async () => imported('batch-model'))
    const toBlob = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(((
      callback: BlobCallback,
    ) => callback(new Blob(['png'], { type: 'image/png' }))) as typeof HTMLCanvasElement.prototype.toBlob)

    try {
      await import('../main')
      state.restoreImportedModel.mockClear()

      state.uiHandlers!.onExportAll()
      await vi.waitFor(() => expect(state.sendExport).toHaveBeenCalledTimes(4))

      expect(state.restoreImportedModel).toHaveBeenCalledTimes(1)
      expect(state.sendExport.mock.calls.map((call) => call[0].name)).toEqual([
        '机位-S01-01-16x9-960x540.png',
        '机位-S01-02-16x9-960x540.png',
        '机位-S01-03-16x9-960x540.png',
        '机位-S01-04-16x9-960x540.png',
      ])
    } finally {
      toBlob.mockRestore()
    }
  })
})

describe('异步导出冻结快照：PNG 与元数据来自同一份文档', () => {
  it('单帧导出：渲染期间切到另一镜，元数据仍是渲染那一镜的', async () => {
    await import('../main')
    expect(state.app!.applyShotContext!(CONTEXT)).toEqual({ ok: true })
    let rendered: { shotId: string } | null = null
    let finishRender!: (file: File) => void
    state.renderShot.mockImplementationOnce((_doc: unknown, shotId: string) => {
      rendered = { shotId }
      return new Promise<File>((resolve) => { finishRender = resolve })
    })

    state.uiHandlers!.onExport()
    expect(rendered).toEqual({ shotId: CONTEXT.shotId })
    // 渲染还没回来，用户已经加了一镜并切过去
    state.uiHandlers!.onAddShot()
    expect(scene().activeShotId).not.toBe(CONTEXT.shotId)
    finishRender(png('frame.png'))

    await vi.waitFor(() => expect(state.sendExport).toHaveBeenCalledTimes(1))
    const [file, metadata] = state.sendExport.mock.calls[0]!
    expect(file.name).toBe('frame.png')
    expect(metadata).toMatchObject({ shotId: CONTEXT.shotId, sourceGroupId: CONTEXT.groupId, intent: CONTEXT.intent })
  })

  it('单帧导出：渲染期间改了当前镜头的意图，回传的仍是点击那一刻的意图', async () => {
    await import('../main')
    state.app!.applyShotContext!(CONTEXT)
    let finishRender!: (file: File) => void
    state.renderShot.mockImplementationOnce(() => new Promise<File>((resolve) => { finishRender = resolve }))

    state.uiHandlers!.onExport()
    state.uiHandlers!.onShot({ intent: '渲染期间才改的意图' })
    finishRender(png('frame.png'))

    await vi.waitFor(() => expect(state.sendExport).toHaveBeenCalledTimes(1))
    expect(state.sendExport.mock.calls[0]![1].intent).toBe(CONTEXT.intent)
  })

  it('全部回传：整批共用同一份快照，中途修改不混进后面的帧', async () => {
    await import('../main')
    state.app!.applyShotContext!(CONTEXT)
    // 机位顺序：默认镜 S01-01 在前，绑定分镜的 S07-02 第二，再按预设顺序补 S01-02、S01-03
    const renderedDocs: unknown[] = []
    const renderedIds: string[] = []
    let finishRender!: (files: File[]) => void
    state.renderShotBatch.mockImplementationOnce((
      doc: unknown,
      requests: readonly { shotId: string }[],
    ) => {
      renderedDocs.push(doc)
      renderedIds.push(...requests.map((request) => request.shotId))
      return new Promise<File[]>((resolve) => { finishRender = resolve })
    })

    state.uiHandlers!.onExportAll()
    expect(renderedIds).toEqual(['S01-01', 'S07-02', 'S01-02', 'S01-03'])
    state.uiHandlers!.onShot({ intent: '渲染期间才改的意图' })
    finishRender([png('first.png'), png('second.png'), png('third.png'), png('fourth.png')])

    await vi.waitFor(() => expect(state.sendExport).toHaveBeenCalledTimes(4))
    expect(renderedDocs).toHaveLength(1)
    expect(state.sendExport.mock.calls.map((call) => call[0].name)).toEqual([
      'first.png', 'second.png', 'third.png', 'fourth.png',
    ])
    // 第二张是绑定分镜的那一镜：意图仍是点击那一刻的
    expect(state.sendExport.mock.calls[1]![1]).toMatchObject({
      shotId: CONTEXT.shotId, sourceGroupId: CONTEXT.groupId, intent: CONTEXT.intent,
    })
    // 其余三镜没有绑定分镜：不带元数据
    expect([0, 2, 3].map((index) => state.sendExport.mock.calls[index]![1])).toEqual([undefined, undefined, undefined])
  })

  it('运镜三帧：渲染期间换掉运镜，回传的 motionPreset/timeSec 仍是原来那条运镜的', async () => {
    await import('../main')
    state.app!.applyShotContext!(CONTEXT)
    state.uiHandlers!.onMotion('orbit')
    const before = scene().shots.find((shot) => shot.id === CONTEXT.shotId)!
    let finishRender!: (files: File[]) => void
    state.renderMotionFrames.mockImplementationOnce(() => new Promise<File[]>((resolve) => { finishRender = resolve }))

    state.uiHandlers!.onExportMotion()
    state.uiHandlers!.onMotion('push-in')
    finishRender([png('a.png'), png('b.png'), png('c.png')])

    await vi.waitFor(() => expect(state.sendExport).toHaveBeenCalledTimes(3))
    const presets = state.sendExport.mock.calls.map((call) => call[1])
    expect(presets.map((item) => item.motionPreset)).toEqual(['orbit', 'orbit', 'orbit'])
    expect(presets.map((item) => item.timeSec)).toEqual(motionFrameTimes(before.motion))
  })
})

describe('教程入口', () => {
  it('使用教程按钮调用 guide.open', async () => {
    await import('../main')

    state.uiHandlers!.onGuide()

    expect(state.guideOpen).toHaveBeenCalledTimes(1)
  })
})

describe('场景变化主动同步：画布是场景的正本', () => {
  const DEBOUNCE = 450

  /** 前面的用例留下的去抖定时器会在这里触发（同一个共享 spy）：先排干再计数。 */
  async function importDrained() {
    await import('../main')
    await new Promise((resolve) => setTimeout(resolve, DEBOUNCE))
    state.sceneChanged.mockClear()
  }

  it('用户编辑去抖后报告 scene.changed；连续编辑合并成一次', async () => {
    await importDrained()

    state.uiHandlers!.onMotion('orbit')
    state.uiHandlers!.onShot({ distance: 4 })
    // 去抖窗口内还没报
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(state.sceneChanged).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(state.sceneChanged).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, DEBOUNCE))
    expect(state.sceneChanged).toHaveBeenCalledTimes(1)
  })

  it('宿主送来的画布场景落地时不回声：那不是用户改动，宿主手里已经有这一份', async () => {
    await importDrained()

    expect(state.app!.applyScene!(createEmptyScene())).toEqual({ ok: true })
    await new Promise((resolve) => setTimeout(resolve, DEBOUNCE))

    expect(state.sceneChanged).not.toHaveBeenCalled()
  })

  it('分镜上下文绑定到镜头后报告一次（画布要知道这一镜已经绑定）', async () => {
    await importDrained()

    state.app!.applyShotContext!(CONTEXT)

    await vi.waitFor(() => expect(state.sceneChanged).toHaveBeenCalledTimes(1))
  })

  it('清空场景立即报告，不等去抖', async () => {
    await importDrained()

    state.uiHandlers!.onClearScene()

    expect(state.sceneChanged).toHaveBeenCalledTimes(1)
  })
})

/** 与真实渲染器一致：创建时就经 onChange 上报后端信息（后端徽标靠它）。 */
function rendererThatReportsBackend() {
  state.createRenderer.mockImplementation((options: { onChange?: (change: unknown) => void }) => {
    options.onChange?.({ mode: 'webgl', backend: 'webgl', label: 'GPU（WebGL2）' })
    return renderer()
  })
}

/** 渲染器最后一次拿到的场景（预览画面就是它）。 */
function lastPreviewScene(): { getObjectByName(name: string): unknown } {
  const renderer = state.createRenderer.mock.results.at(-1)?.value as { render: ReturnType<typeof vi.fn> }
  return renderer.render.mock.calls.at(-1)?.[0]
}

describe('撤销与场景切换后的模型重新解析（审查 I1 / I2）', () => {
  it('切到关节人偶后撤销：预览重新加载原人物，而不是静默显示替身', async () => {
    await import('../main')
    state.uiHandlers!.onSubjectKind('mannequin')
    expect(state.ui.setModelStatus).toHaveBeenLastCalledWith(expect.stringContaining('关节示意人偶'), 'ok')

    state.uiHandlers!.onUndo()

    await vi.waitFor(() => expect(state.loadSilverHairedGirl).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => {
      const scene = lastPreviewScene()
      expect(scene.getObjectByName('static-model:A')).toBeDefined()
      expect(scene.getObjectByName('static-fallback:A')).toBeUndefined()
    })
  })

  it('导入模型 → 切人偶 → 撤销：重新恢复那个导入的模型', async () => {
    state.importModelFiles.mockResolvedValue(imported('undo-model'))
    await import('../main')
    state.uiHandlers!.onModelFiles([new File(['a'], 'undo.obj')])
    await vi.waitFor(() => expect(scene().subjects[0]!.modelId).toBe('undo-model'))

    state.uiHandlers!.onSubjectKind('mannequin')
    state.restoreImportedModel.mockResolvedValue(imported('undo-model'))
    state.uiHandlers!.onUndo()

    await vi.waitFor(() => expect(state.restoreImportedModel).toHaveBeenCalledWith('undo-model'))
    expect(scene().subjects[0]!.modelId).toBe('undo-model')
  })

  it('人物没变时撤销不重新加载模型（避免每一步撤销都重建模板）', async () => {
    state.importModelFiles.mockResolvedValue(imported('stable-model'))
    await import('../main')
    state.uiHandlers!.onModelFiles([new File(['a'], 'stable.obj')])
    await vi.waitFor(() => expect(scene().subjects[0]!.modelId).toBe('stable-model'))
    state.uiHandlers!.onMotion('orbit')
    const restores = state.restoreImportedModel.mock.calls.length

    state.uiHandlers!.onUndo()

    await vi.waitFor(() => expect(scene().shots[0]!.motion).toBeUndefined())
    expect(state.restoreImportedModel.mock.calls.length).toBe(restores)
    expect(scene().subjects[0]!.modelId).toBe('stable-model')
  })

  it('上一个场景的模型错误不会写进下一个场景：换场景后清掉错误状态与后端徽标', async () => {
    const doc = createEmptyScene()
    doc.subjects[0] = { ...doc.subjects[0]!, kind: 'importedModel', modelId: 'missing-model', fileName: 'missing.fbx', format: 'fbx' }
    window.localStorage.setItem('huabu.studio.scene.director3d.unsaved', JSON.stringify(doc))
    state.restoreImportedModel.mockRejectedValue(new Error('IndexedDB 中找不到 missing.fbx'))
    rendererThatReportsBackend()
    await import('../main')
    await vi.waitFor(() => {
      expect(state.ui.setBackend).toHaveBeenCalledWith(expect.stringContaining('导出不可用'), 'error')
    })
    state.notify.mockClear()

    // 宿主送来另一份场景：人物是默认少女，这次能加载
    expect(state.app!.applyScene(createEmptyScene())).toEqual({ ok: true })

    await vi.waitFor(() => {
      expect(state.ui.setBackend).toHaveBeenLastCalledWith(expect.not.stringContaining('导出不可用'), 'ok')
    })
    expect(state.notify).not.toHaveBeenCalledWith(expect.stringContaining('missing.fbx'), 'error')
    // 载入提示说过一次；之后状态行会被正常的预览信息替换，但绝不能再是上一份场景的残留错误
    expect(state.ui.setStatus).toHaveBeenCalledWith(expect.stringContaining('已从画布载入场景'))
    expect(state.ui.setStatus).toHaveBeenLastCalledWith(expect.not.stringContaining('missing.fbx'))
    expect(state.ui.setStatus).toHaveBeenLastCalledWith(expect.stringContaining('预览'))
  })

  it('模型加载失败后显式切到关节人偶：后端徽标恢复，不再说"导出不可用"', async () => {
    rendererThatReportsBackend()
    const failure = new Error('银发少女模型加载失败：404 Not Found')
    state.loadSilverHairedGirl.mockRejectedValue(failure)
    await import('../main')
    await vi.waitFor(() => {
      expect(state.ui.setBackend).toHaveBeenCalledWith(expect.stringContaining('导出不可用'), 'error')
    })

    state.uiHandlers!.onSubjectKind('mannequin')

    expect(state.ui.setBackend).toHaveBeenLastCalledWith(expect.not.stringContaining('导出不可用'), 'ok')
  })

  it('模型加载失败后重新导入成功：清掉错误提示', async () => {
    rendererThatReportsBackend()
    const failure = new Error('银发少女模型加载失败：404 Not Found')
    state.loadSilverHairedGirl.mockRejectedValue(failure)
    await import('../main')
    await vi.waitFor(() => {
      expect(state.ui.setBackend).toHaveBeenCalledWith(expect.stringContaining('导出不可用'), 'error')
    })
    state.importModelFiles.mockResolvedValue(imported('recovered'))

    state.uiHandlers!.onModelFiles([new File(['a'], 'recovered.obj')])

    await vi.waitFor(() => {
      expect(state.ui.setBackend).toHaveBeenLastCalledWith(expect.not.stringContaining('导出不可用'), 'ok')
    })
    // 级别取决于模型能否持久化（会话级是 warn）；关键是错误文案已经不在了
    expect(state.ui.setModelStatus).toHaveBeenLastCalledWith(expect.not.stringContaining('404'), expect.not.stringMatching(/^error$/))
  })
})

describe('导出沿用预览的后端（审查 I6）', () => {
  it('把预览当前的后端交给导出：导出不再自己按 URL 选一遍', async () => {
    rendererThatReportsBackend()
    await import('../main')
    state.uiHandlers!.onMotion('orbit')

    state.uiHandlers!.onExport()
    state.uiHandlers!.onExportAll()
    state.uiHandlers!.onExportMotion()

    await vi.waitFor(() => expect(state.sendExport).toHaveBeenCalledTimes(8))
    expect(state.renderShotBatch).toHaveBeenCalledTimes(1)
    for (const call of [
      ...state.renderShot.mock.calls,
      ...state.renderShotBatch.mock.calls,
      ...state.renderMotionFrames.mock.calls,
    ]) {
      expect(call.at(-1)).toEqual({ backend: 'webgl' })
    }
  })
})

describe('模型恢复失败时三个导出入口都不会回传（审查 M6：用真实渲染路径）', () => {
  it('恢复失败 → 当前帧 / 全部回传 / 运镜三帧都报错且不 sendExport', async () => {
    // 这里刻意用真实渲染函数：把渲染函数本身 mock 成 reject 测不出真实入口
    const actual = await vi.importActual<typeof import('../render')>('../render')
    state.renderShot.mockImplementation(actual.renderShot)
    state.renderShotBatch.mockImplementation(actual.renderShotBatch)
    state.renderMotionFrames.mockImplementation(actual.renderMotionFrames)
    const doc = createEmptyScene()
    doc.subjects[0] = { ...doc.subjects[0]!, kind: 'importedModel', modelId: 'missing-model', fileName: 'missing.fbx', format: 'fbx' }
    window.localStorage.setItem('huabu.studio.scene.director3d.unsaved', JSON.stringify(doc))
    state.restoreImportedModel.mockRejectedValue(new Error('找不到已保存的模型 missing-model'))
    await import('../main')
    await vi.waitFor(() => {
      expect(state.ui.setModelStatus).toHaveBeenCalledWith(expect.stringContaining('missing-model'), 'error')
    })
    state.sendExport.mockClear()
    state.notify.mockClear()

    state.uiHandlers!.onExport()
    await vi.waitFor(() => expect(state.notify).toHaveBeenCalledWith(expect.stringContaining('missing-model'), 'error'))
    state.uiHandlers!.onMotion('orbit')
    state.uiHandlers!.onExportAll()
    state.uiHandlers!.onExportMotion()
    await new Promise((resolve) => setTimeout(resolve, 200))

    expect(state.sendExport).not.toHaveBeenCalled()
    expect(state.ui.setStatus).toHaveBeenLastCalledWith(expect.stringContaining('导出失败'))
  })
})

describe('场景快捷键的原生编辑边界', () => {
  const cases = [
    { name: 'input 中的 Ctrl+Z', tag: 'input', chord: { key: 'z', ctrlKey: true }, redo: false },
    { name: 'textarea 中的 Cmd+Z', tag: 'textarea', chord: { key: 'z', metaKey: true }, redo: false },
    { name: 'select 中的 Ctrl+Shift+Z', tag: 'select', chord: { key: 'z', ctrlKey: true, shiftKey: true }, redo: true },
    { name: 'contenteditable 中的 Cmd+Shift+Z', tag: 'div', chord: { key: 'z', metaKey: true, shiftKey: true }, redo: true },
    { name: 'input 中的 Ctrl+Y', tag: 'input', chord: { key: 'y', ctrlKey: true }, redo: true },
  ]

  it.each(cases)('$name 不截获原生编辑，也不改变已有历史对应的场景', async ({ tag, chord, redo }) => {
    await import('../main')
    state.uiHandlers!.onShot({ intent: `shortcut-${tag}-${chord.key}` })
    state.uiHandlers!.onCommit()
    if (redo) state.uiHandlers!.onUndo()
    const before = scene()
    const editor = document.createElement(tag)
    if (tag === 'div') {
      editor.setAttribute('contenteditable', 'true')
      editor.tabIndex = -1
    }
    document.body.append(editor)
    editor.focus()

    const event = pressShortcut(editor, chord)

    expect(event.defaultPrevented).toBe(false)
    expect(scene()).toEqual(before)
  })

  it('guide dialog 打开时所有场景快捷键都不修改背景场景', async () => {
    await import('../main')
    state.uiHandlers!.onShot({ intent: 'guide 打开前的场景' })
    state.uiHandlers!.onCommit()
    const before = scene()
    const dialog = document.getElementById('d3d-guide') as HTMLDialogElement
    dialog.open = true

    for (const { chord } of cases) {
      pressShortcut(dialog, chord)
      expect(scene()).toEqual(before)
    }
  })

  it('非编辑区保留 Ctrl/Cmd+Z、Shift+Z 与 Ctrl+Y 的场景撤销重做', async () => {
    await import('../main')
    state.uiHandlers!.onShot({ intent: '非编辑区快捷键' })
    state.uiHandlers!.onCommit()
    const activeIntent = () => {
      const current = scene()
      return current.shots.find((shot) => shot.id === current.activeShotId)?.intent
    }

    expect(pressShortcut(document.body, { key: 'z', metaKey: true }).defaultPrevented).toBe(true)
    expect(activeIntent()).not.toBe('非编辑区快捷键')
    expect(pressShortcut(document.body, { key: 'z', metaKey: true, shiftKey: true }).defaultPrevented).toBe(true)
    expect(activeIntent()).toBe('非编辑区快捷键')
    expect(pressShortcut(document.body, { key: 'z', ctrlKey: true }).defaultPrevented).toBe(true)
    expect(activeIntent()).not.toBe('非编辑区快捷键')
    expect(pressShortcut(document.body, { key: 'y', ctrlKey: true }).defaultPrevented).toBe(true)
    expect(activeIntent()).toBe('非编辑区快捷键')
  })
})

describe('预览使用真实容器尺寸', () => {
  it.each([
    { name: '193px 宽容器不再强制 240px', width: 193, height: 540, expectedWidth: 193, expectedHeight: 109 },
    { name: '非零受限高度不再强制 160px', width: 193, height: 80, expectedWidth: 142, expectedHeight: 80 },
    { name: '零尺寸仍保留原回退', width: 0, height: 0, expectedWidth: 960, expectedHeight: 540 },
  ])('$name', async ({ width, height, expectedWidth, expectedHeight }) => {
    mockFrameSize(width, height)

    await import('../main')

    expect(state.ui.canvas.style.width).toBe(`${expectedWidth}px`)
    expect(state.ui.canvas.style.height).toBe(`${expectedHeight}px`)
    const previewRenderer = state.createRenderer.mock.results.at(-1)?.value as ReturnType<typeof renderer>
    expect(previewRenderer.setSize).toHaveBeenCalledWith(expectedWidth, expectedHeight, false)
  })

  it('ResizeObserver 在 window.innerWidth 不变时按容器从 193px 到 550px 重排 canvas', async () => {
    const observer = mockResizeObserver()
    mockFrameSize(193, 540)
    const initialWindowWidth = window.innerWidth
    try {
      await import('../main')
      expect(state.ui.canvas.style.width).toBe('193px')
      expect(observer.observe).toHaveBeenCalledWith(state.ui.frame)
      expect(observer.callback).toBeTypeOf('function')

      mockFrameSize(550, 540)
      observer.callback!([], observer.instance!)

      expect(window.innerWidth).toBe(initialWindowWidth)
      expect(state.ui.canvas.style.width).toBe('550px')
      expect(state.ui.canvas.style.height).toBe('309px')
      const previewRenderer = state.createRenderer.mock.results.at(-1)?.value as ReturnType<typeof renderer>
      expect(previewRenderer.setSize).toHaveBeenLastCalledWith(550, 309, false)
    } finally {
      window.dispatchEvent(new Event('pagehide'))
      vi.unstubAllGlobals()
    }
  })

  it('pagehide 断开 frame ResizeObserver', async () => {
    const observer = mockResizeObserver()
    try {
      await import('../main')
      expect(observer.observe).toHaveBeenCalledWith(state.ui.frame)

      window.dispatchEvent(new Event('pagehide'))

      expect(observer.disconnect).toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
