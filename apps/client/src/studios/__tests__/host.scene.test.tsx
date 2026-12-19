/**
 * 导演台场景通道与分镜上下文的宿主侧回归。
 *
 * 三件事必须成立，否则会把数据写到错的画布上、或用默认场景覆盖用户的原布置：
 *   1. **写回有主**：`scene.get` 发起那一刻冻结画布绑定，响应落地前复核；
 *      工作台打开后画布被切走 / 重新装载，迟到的场景一律不写。
 *   2. **载入失败就停**：`scene.apply` 被拒绝或结果未知时，不编辑、不导出、不写回，
 *      直到用户安全恢复或明确放弃原档。
 *   3. **上下文逐字段对得上**：`shot.get` 的回读与送入的必须完全相同，参考身份走统一校验。
 *
 * 这里不 mock `@/store/canvas`：绑定、世代与 `loadFromServer` 的真实语义要端到端跑一遍。
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useProjectStore } from '@/project/store'
import { useCanvasStore } from '@/store/canvas'
import { createEmptyScene } from '@/studios/director3d/scene'
import type { Director3DSceneDoc } from '@/studios/director3d/types'
import type { DirectorShotContext, StudioExportArtifact } from '@/studios/types'

const probeMock = vi.fn()
vi.mock('@/studios/resources/availability', () => ({
  probeStudioResource: (...args: unknown[]) => probeMock(...args),
  studioEntryUrl: (kind?: string) =>
    `http://localhost:5173/studios/${kind === 'film' ? 'filmcraft' : 'photocraft'}/studio.html`,
  studioBaseUrl: () => 'http://localhost:5173/studios/photocraft/',
  missingResourceMessage: () => '缺少 studios/photocraft/studio.html，请运行 fetch-vendor',
}))

interface RpcStub {
  hello: ReturnType<typeof vi.fn>
  call: ReturnType<typeof vi.fn>
  dispose: ReturnType<typeof vi.fn>
  protocolVersion: number
  onEvent?: (event: { name: string; payload?: unknown }) => void
}

interface PendingHello {
  resolve: (value: unknown) => void
  reject: (error: unknown) => void
}

const pendingHellos: PendingHello[] = []
let lastRpc: RpcStub | null = null

vi.mock('@/studios/bridge/rpc', () => {
  class StudioRpc {
    hello = vi.fn(
      () => new Promise((resolve, reject) => { pendingHellos.push({ resolve, reject }) }),
    )
    call = vi.fn(async () => undefined)
    dispose = vi.fn()
    protocolVersion = 1
    originPolicy = { kind: 'same-origin', origin: 'http://localhost:5173' }
    onEvent?: (event: { name: string; payload?: unknown }) => void
    constructor(options: { onEvent?: (event: { name: string; payload?: unknown }) => void }) {
      this.onEvent = options.onEvent
      lastRpc = this as unknown as RpcStub
    }
  }
  class StudioRpcError extends Error {
    code = 'stub'
  }
  return { StudioRpc, StudioRpcError }
})

const { StudioHost } = await import('@/studios/host/StudioHost')

const ENTRY = 'http://localhost:5173/studios/director3d/studio.html'
const IMAGE = '11111111-1111-4111-8111-111111111111'
const REF_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const REF_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ALL_METHODS = ['hello', 'language.set', 'scene.get', 'scene.apply', 'shot.apply', 'shot.get']

function shotContext(): DirectorShotContext {
  return {
    shotId: 'group-1',
    groupId: 'group-1',
    title: '镜头 01',
    intent: '小满在雨夜收伞',
    videoPrompt: '缓慢推进',
    imageAssetId: IMAGE,
    referenceAssetIds: [REF_A, REF_B],
  }
}

function sceneDoc(revision = 1): Director3DSceneDoc {
  return { ...createEmptyScene(), revision }
}

/** canvasBinding 需要一个能解出 sub 的 JWT（只解析不校验签名）。 */
function jwt(sub: string): string {
  return `header.${btoa(JSON.stringify({ sub }))}.signature`
}

/** 给宿主一张"有身份、有导航目标"的画布。 */
function bindCanvas(canvasId = 'canvas-1') {
  localStorage.setItem('huabu_token', jwt('u1'))
  useCanvasStore.setState({ canvasId, studioScenes: {}, studioBlocked: '' })
  act(() => useProjectStore.setState({ canvasId }))
}

/** 真实切画布：导航目标先变，随后才 GET 并 loadFromServer。 */
function switchCanvasTo(canvasId: string) {
  act(() => useProjectStore.setState({ canvasId }))
  act(() => useCanvasStore.getState().loadFromServer({
    canvas_id: canvasId, name: canvasId, version: 1,
    viewport: { x: 0, y: 0, zoom: 1 }, nodes: [], edges: [], groups: [],
  } as never))
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

interface OpenOptions {
  shotContext?: DirectorShotContext
  /** scene.apply 的行为；缺省成功 */
  applyScene?: () => Promise<unknown>
  /** scene.get：第几次调用返回什么（缺省一份合法场景） */
  readScene?: (call: number) => unknown | Promise<unknown>
  /** shot.get 的回读；缺省原样返回送入的上下文 */
  readShot?: () => unknown
  onExported?: (artifact: StudioExportArtifact) => Promise<{ ok: boolean }>
}

const onClose = vi.fn()

/** 握手序列里最后一个桥接调用是 language.set：它出现即说明 scene/shot 步骤都已走完。 */
const HELLO_DONE = () => {
  expect(lastRpc!.call.mock.calls.some(([method]) => method === 'language.set')).toBe(true)
}

async function openDirector(options: OpenOptions = {}) {
  probeMock.mockResolvedValue({
    status: 'ready',
    baseUrl: 'http://localhost:5173/studios/director3d/',
    entryUrl: ENTRY,
  })
  const utils = render(
    <StudioHost
      kind="director3d"
      onClose={onClose}
      autoImportSeeds={false}
      {...(options.shotContext ? { shotContext: options.shotContext } : {})}
      {...(options.onExported ? { onExported: options.onExported } : {})}
    />,
  )
  await armRpc(options)
  return utils
}

/** 让当前这一个 RPC 以协议 2 就绪：按 options 应答 scene/shot，并兑现 hello。 */
async function armRpc(options: OpenOptions = {}) {
  // jsdom 不会自己加载 iframe：手动触发 load，宿主才会在 onFrameLoad 里建桥
  await waitFor(() => expect(iframe()).not.toBeNull())
  act(() => { iframe().dispatchEvent(new Event('load')) })
  await waitFor(() => expect(lastRpc).not.toBeNull())
  const rpc = lastRpc!
  rpc.protocolVersion = 2
  let reads = 0
  rpc.call.mockImplementation(async (method: string) => {
    if (method === 'scene.apply') return options.applyScene ? options.applyScene() : { ok: true }
    if (method === 'scene.get') return options.readScene ? options.readScene(reads++) : { scene: sceneDoc() }
    if (method === 'shot.get') return { shot: options.readShot ? options.readShot() : (options.shotContext ?? null) }
    return { ok: true }
  })
  await waitFor(() => expect(pendingHellos.length).toBeGreaterThan(0))
  for (const pending of pendingHellos.splice(0)) {
    pending.resolve({
      studio: 'director3d',
      version: '0.1.0',
      protocolVersion: 2,
      capabilities: ['import.files', 'export.capture'],
      methods: options.shotContext ? ALL_METHODS : ALL_METHODS.filter((m) => !m.startsWith('shot.')),
      limitations: [],
    })
  }
}

function emit(name: string, payload?: unknown) {
  act(() => { lastRpc!.onEvent?.({ name, payload }) })
}

function exportEvent(shot?: unknown) {
  emit('export-captured', {
    file: { blob: new Blob(['png'], { type: 'image/png' }), name: 'shot.png', type: 'image/png' },
    ...(shot === undefined ? {} : { shot }),
  })
}

function storedScene(): unknown {
  return useCanvasStore.getState().studioScenes.director3d?.scene
}

function sceneGetCalls(): unknown[][] {
  return lastRpc!.call.mock.calls.filter(([method]) => method === 'scene.get')
}

const iframe = () => document.querySelector('iframe')!

beforeEach(() => {
  lastRpc = null
  pendingHellos.length = 0
  probeMock.mockReset()
  onClose.mockReset()
  localStorage.clear()
  useCanvasStore.setState({
    canvasId: null, nodes: [], edges: [], groups: [], studioScenes: {}, studioBlocked: '',
  })
  useProjectStore.setState({ canvasId: null })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('导演台 shot 通道：回读逐字段比较与统一校验', () => {
  it('shot.get 回读与送入的上下文逐字段相同才算载入成功', async () => {
    await openDirector({ shotContext: shotContext() })
    await waitFor(HELLO_DONE)

    expect(screen.queryByText(/镜头上下文没有载入/)).toBeNull()
    expect(iframe()).not.toHaveAttribute('inert')
  })

  it('回读的意图被改写：明确失败并指出哪个字段不一致，不带着错的上下文继续', async () => {
    await openDirector({
      shotContext: shotContext(),
      readShot: () => ({ ...shotContext(), intent: '被页面改写的意图' }),
    })

    const failure = (await screen.findByText(/镜头上下文没有载入/)).parentElement!
    expect(failure).toHaveTextContent('intent')
    // 失败后不再把语言同步等后续步骤跑下去
    expect(lastRpc!.call.mock.calls.some(([method]) => method === 'language.set')).toBe(false)
  })

  it('回读的参考身份顺序不同也不算成功', async () => {
    await openDirector({
      shotContext: shotContext(),
      readShot: () => ({ ...shotContext(), referenceAssetIds: [REF_B, REF_A] }),
    })

    const failure = (await screen.findByText(/镜头上下文没有载入/)).parentElement!
    expect(failure).toHaveTextContent('referenceAssetIds')
  })

  it('回读少了一个参考身份也不算成功（不静默接受残缺上下文）', async () => {
    await openDirector({
      shotContext: shotContext(),
      readShot: () => ({ ...shotContext(), referenceAssetIds: [REF_A] }),
    })

    expect(await screen.findByText(/镜头上下文没有载入/)).toBeInTheDocument()
  })

  it('当前机位没有绑定分镜（回读为 null）时明确失败', async () => {
    await openDirector({ shotContext: shotContext(), readShot: () => null })

    expect(await screen.findByText(/镜头上下文没有载入/)).toBeInTheDocument()
  })

  it('入参参考身份不是素材 UUID：不发送 shot.apply，明确失败', async () => {
    await openDirector({ shotContext: { ...shotContext(), referenceAssetIds: [`image-${REF_A}`] } })

    expect(await screen.findByText(/镜头上下文没有载入/)).toBeInTheDocument()
    expect(lastRpc!.call.mock.calls.some(([method]) => method === 'shot.apply')).toBe(false)
  })

  it('导出元数据里重复的参考身份去重后进入回存', async () => {
    const onExported = vi.fn(async (_artifact: StudioExportArtifact) => ({ ok: true }))
    await openDirector({ shotContext: shotContext(), onExported })
    await waitFor(HELLO_DONE)

    exportEvent({
      shotId: 'S07-02', sourceGroupId: 'group-1', intent: '雨夜',
      referenceAssetIds: [REF_A, REF_B, REF_A.toLowerCase()],
    })
    await waitFor(() => expect(screen.getByTestId('studio-save-export')).toBeInTheDocument())
    fireEvent.click(screen.getByTestId('studio-save-export'))

    await waitFor(() => expect(onExported).toHaveBeenCalledTimes(1))
    expect(onExported.mock.calls[0]![0].shot?.referenceAssetIds).toEqual([REF_A, REF_B])
  })

  it('导出元数据里的参考身份是节点 id：拒绝整张导出，不进入待回存队列', async () => {
    const onExported = vi.fn(async (_artifact: StudioExportArtifact) => ({ ok: true }))
    await openDirector({ shotContext: shotContext(), onExported })
    await waitFor(HELLO_DONE)

    exportEvent({ shotId: 'S07-02', sourceGroupId: 'group-1', intent: '雨夜', referenceAssetIds: [`image-${REF_A}`] })

    expect(await screen.findByText(/无法识别的导出文件/)).toBeInTheDocument()
    expect(screen.queryByTestId('studio-capture')).toBeNull()
    expect(onExported).not.toHaveBeenCalled()
  })

  it('未绑定分镜的导出不带 shot，照常进入待回存队列', async () => {
    const onExported = vi.fn(async (_artifact: StudioExportArtifact) => ({ ok: true }))
    await openDirector({ onExported })
    await waitFor(HELLO_DONE)

    exportEvent()
    await waitFor(() => expect(screen.getByTestId('studio-capture')).toBeInTheDocument())
    fireEvent.click(screen.getByTestId('studio-save-export'))

    await waitFor(() => expect(onExported).toHaveBeenCalledTimes(1))
    expect(onExported.mock.calls[0]![0].shot).toBeUndefined()
  })
})

describe('导演台场景通道：载入失败 fail closed', () => {
  const ORIGINAL = sceneDoc(41)

  async function openRejected(applyScene: () => Promise<unknown>) {
    useCanvasStore.setState({
      studioScenes: { director3d: { minClient: 3, scene: ORIGINAL } },
    })
    await openDirector({ applyScene })
    return screen.findByTestId('studio-scene-blocked')
  }

  it('scene.apply 尚未成功时不写回也不接导出；失败后继续保持闭锁', async () => {
    const applying = deferred<{ ok: boolean }>()
    const writeScene = vi.spyOn(useCanvasStore.getState(), 'setStudioScene')
    useCanvasStore.setState({
      studioScenes: { director3d: { minClient: 3, scene: ORIGINAL } },
    })
    await openDirector({ applyScene: () => applying.promise })
    await waitFor(() => {
      expect(lastRpc!.call.mock.calls.some(([method]) => method === 'scene.apply')).toBe(true)
    })

    emit('scene.changed')
    exportEvent()

    expect(sceneGetCalls()).toHaveLength(0)
    expect(writeScene).not.toHaveBeenCalled()
    expect(screen.queryByTestId('studio-capture')).toBeNull()
    expect(iframe()).toHaveAttribute('inert')

    applying.reject(new Error('场景仍然无法载入'))
    const overlay = await screen.findByTestId('studio-scene-blocked')
    expect(overlay).toHaveTextContent('场景仍然无法载入')
    expect(iframe()).toHaveAttribute('inert')
    expect(sceneGetCalls()).toHaveLength(0)
    expect(writeScene).not.toHaveBeenCalled()
    expect(storedScene()).toEqual(ORIGINAL)
  })

  it('scene.apply 成功才解锁，并保持 shot.apply / shot.get 的初始化顺序', async () => {
    const applying = deferred<{ ok: boolean }>()
    useCanvasStore.setState({
      studioScenes: { director3d: { minClient: 3, scene: ORIGINAL } },
    })
    await openDirector({ shotContext: shotContext(), applyScene: () => applying.promise })
    await waitFor(() => {
      expect(lastRpc!.call.mock.calls.some(([method]) => method === 'scene.apply')).toBe(true)
    })

    expect(iframe()).toHaveAttribute('inert')
    expect(lastRpc!.call.mock.calls.some(([method]) => method === 'shot.apply')).toBe(false)

    applying.resolve({ ok: true })
    await waitFor(HELLO_DONE)

    expect(iframe()).not.toHaveAttribute('inert')
    const methods = lastRpc!.call.mock.calls.map(([method]) => method)
    expect(methods.indexOf('scene.apply')).toBeLessThan(methods.indexOf('shot.apply'))
    expect(methods.indexOf('shot.apply')).toBeLessThan(methods.indexOf('shot.get'))
    expect(methods.indexOf('shot.get')).toBeLessThan(methods.indexOf('language.set'))
  })

  it('scene.apply 被页面拒绝：暂停编辑与导出、不写回；重新加载后重试成功', async () => {
    const overlay = await openRejected(async () => {
      throw new Error('场景 shots[0].distance 不能大于 200')
    })

    expect(overlay).toHaveTextContent('场景 shots[0].distance 不能大于 200')
    expect(iframe()).toHaveAttribute('inert')

    // 暂停期间到达的导出与场景变化一律不接
    exportEvent()
    expect(await screen.findByText(/已忽略/)).toBeInTheDocument()
    expect(screen.queryByTestId('studio-capture')).toBeNull()
    emit('scene.changed')
    expect(sceneGetCalls()).toHaveLength(0)
    expect(storedScene()).toEqual(ORIGINAL)

    // 重新加载：这一次页面接纳了画布里的场景
    fireEvent.click(within(overlay).getByRole('button', { name: '重新加载' }))
    await armRpc()
    await waitFor(() => expect(screen.queryByTestId('studio-scene-blocked')).toBeNull())
    expect(iframe()).not.toHaveAttribute('inert')
    expect(lastRpc!.call.mock.calls.some(([method]) => method === 'scene.apply')).toBe(true)
  })

  it('显式放弃画布里的原场景后才恢复，并以当前画面为准写回', async () => {
    const overlay = await openRejected(async () => {
      throw new Error('场景版本 9 不认识')
    })

    fireEvent.click(within(overlay).getByRole('button', { name: /放弃画布里的原场景/ }))

    await waitFor(() => expect(screen.queryByTestId('studio-scene-blocked')).toBeNull())
    expect(iframe()).not.toHaveAttribute('inert')
    await waitFor(() => expect(storedScene()).toEqual(sceneDoc()))
    expect(storedScene()).not.toEqual(ORIGINAL)
  })

  it('场景等级高于本机：不载入、不允许放弃、不写回', async () => {
    const blocked = '这份画布里的 3D 场景由更新的版本写入（需要客户端等级 9，本机支持 3）。'
    useCanvasStore.setState({ studioScenes: {}, studioBlocked: blocked })
    await openDirector()

    const overlay = await screen.findByTestId('studio-scene-blocked')
    expect(overlay).toHaveTextContent('客户端等级 9')
    expect(within(overlay).queryByRole('button', { name: /放弃/ })).toBeNull()
    expect(lastRpc!.call.mock.calls.some(([method]) => method === 'scene.apply')).toBe(false)
    emit('scene.changed')
    expect(sceneGetCalls()).toHaveLength(0)
  })

  it('scene.apply 结果未知（超时）同样暂停，不拿默认场景覆盖原档', async () => {
    const timeout = Object.assign(new Error('工作台在 15s 内没有响应（scene.apply）'), { code: 'timeout' })
    const overlay = await openRejected(async () => { throw timeout })

    expect(overlay).toHaveTextContent('没有响应')
    expect(storedScene()).toEqual(ORIGINAL)
  })

  it('暂停期间关闭工作台：不写回、直接关闭', async () => {
    const overlay = await openRejected(async () => { throw new Error('读不出来') })

    fireEvent.click(within(overlay).getByRole('button', { name: '关闭工作台' }))

    expect(onClose).toHaveBeenCalledTimes(1)
    expect(sceneGetCalls()).toHaveLength(0)
    expect(storedScene()).toEqual(ORIGINAL)
  })
})

describe('导演台场景通道：scene.get 竞态与关闭保存', () => {
  it('页面报告场景变化后宿主取回并写进画布', async () => {
    await openDirector({ readScene: () => ({ scene: sceneDoc(7) }) })
    await waitFor(HELLO_DONE)

    emit('scene.changed')

    await waitFor(() => expect(storedScene()).toEqual(sceneDoc(7)))
    expect(useCanvasStore.getState().studioScenes.director3d?.minClient).toBe(3)
  })

  it('一次在飞时再来变化只排队一次；先发后到的旧场景不覆盖较新的本机副本', async () => {
    const first = deferred<{ scene: unknown }>()
    await openDirector({ readScene: (call) => (call === 0 ? first.promise : { scene: sceneDoc(5) }) })
    await waitFor(HELLO_DONE)

    emit('scene.changed')
    expect(sceneGetCalls()).toHaveLength(1)
    emit('scene.changed')
    emit('scene.changed')
    // 仍有请求在飞：不叠新的请求
    expect(sceneGetCalls()).toHaveLength(1)

    first.resolve({ scene: sceneDoc(1) })
    await waitFor(() => expect(storedScene()).toEqual(sceneDoc(5)))
    expect(sceneGetCalls()).toHaveLength(2)
  })

  it('在飞的 scene.get 切画布之后才回来：不写进新画布', async () => {
    bindCanvas('canvas-1')
    const late = deferred<{ scene: unknown }>()
    await openDirector({ readScene: () => late.promise })
    await waitFor(HELLO_DONE)

    emit('scene.changed')
    expect(sceneGetCalls()).toHaveLength(1)
    switchCanvasTo('canvas-2')
    late.resolve({ scene: sceneDoc(9) })
    await act(async () => { await Promise.resolve() })

    expect(useCanvasStore.getState().canvasId).toBe('canvas-2')
    expect(storedScene()).toBeUndefined()
  })

  it('重载后新 scene.apply 尚未成功时，旧世代 scene.get 响应不得写回', async () => {
    const original = sceneDoc(41)
    bindCanvas('canvas-1')
    useCanvasStore.setState({
      studioScenes: { director3d: { minClient: 3, scene: original } },
    })
    const late = deferred<{ scene: unknown }>()
    await openDirector({ readScene: () => late.promise })
    await waitFor(HELLO_DONE)
    emit('scene.changed')
    expect(sceneGetCalls()).toHaveLength(1)

    fireEvent.click(screen.getByRole('button', { name: '重新加载' }))
    const nextApply = deferred<{ ok: boolean }>()
    await armRpc({ applyScene: () => nextApply.promise })
    await waitFor(() => {
      expect(lastRpc!.call.mock.calls.some(([method]) => method === 'scene.apply')).toBe(true)
    })

    late.resolve({ scene: sceneDoc(99) })
    await act(async () => { await Promise.resolve() })
    expect(storedScene()).toEqual(original)

    nextApply.resolve({ ok: true })
    await waitFor(HELLO_DONE)
    // 解锁发生在整条 apply 链落地之后，而 HELLO_DONE 只等 language.set 被调过：
    // 直接断言 inert 会在"已握手、未解锁"那一瞬执行，并发压力下偶发失败
    // （2026-12-01 全量跑出现过一次，单跑与串行重跑均绿）。这里显式等解锁。
    await waitFor(() => expect(iframe()).not.toHaveAttribute('inert'))
    expect(storedScene()).toEqual(original)
  })

  it('点关闭：先把场景取回画布，再执行关闭', async () => {
    const pull = deferred<{ scene: unknown }>()
    await openDirector({ readScene: () => pull.promise })
    await waitFor(HELLO_DONE)

    fireEvent.click(screen.getByTestId('studio-close'))
    // 场景还没回来：关闭先不执行
    expect(onClose).not.toHaveBeenCalled()
    expect(await screen.findByText(/正在把场景/)).toBeInTheDocument()

    pull.resolve({ scene: sceneDoc(3) })
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(storedScene()).toEqual(sceneDoc(3))
  })

  it('卸载时在飞的 scene.get 落地之后才 dispose 桥接', async () => {
    const pull = deferred<{ scene: unknown }>()
    const { unmount } = await openDirector({ readScene: () => pull.promise })
    await waitFor(HELLO_DONE)
    emit('scene.changed')
    const rpc = lastRpc!
    expect(sceneGetCalls()).toHaveLength(1)

    unmount()
    // 卸载不立刻拆桥：否则在飞的那一次会被取消，最新场景就丢了
    expect(rpc.dispose).not.toHaveBeenCalled()

    pull.resolve({ scene: sceneDoc(12) })
    await waitFor(() => expect(rpc.dispose).toHaveBeenCalledTimes(1))
    expect(storedScene()).toEqual(sceneDoc(12))
  })

  it('关闭时在飞的那次没带上最后的改动：把排队的那次也等完、写回后再关', async () => {
    const first = deferred<{ scene: unknown }>()
    await openDirector({ readScene: (call) => (call === 0 ? first.promise : { scene: sceneDoc(8) }) })
    await waitFor(HELLO_DONE)

    emit('scene.changed')
    // 第一次还没回来，页面又改了一次
    emit('scene.changed')
    fireEvent.click(screen.getByTestId('studio-close'))
    expect(onClose).not.toHaveBeenCalled()

    first.resolve({ scene: sceneDoc(1) })
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))

    expect(sceneGetCalls()).toHaveLength(2)
    // 关闭执行时画布里已是最后那次改动，不是先回来的旧场景
    expect(storedScene()).toEqual(sceneDoc(8))
  })

  it('回传的场景解析不了：不写进画布并提示', async () => {
    await openDirector({ readScene: () => ({ scene: { hello: 'not a scene' } }) })
    await waitFor(HELLO_DONE)

    emit('scene.changed')

    expect(await screen.findByText(/场景无法解析/)).toBeInTheDocument()
    expect(storedScene()).toBeUndefined()
  })

  it('工作台打开后画布被切走：iframe 不跟着换画布，工作台暂停', async () => {
    bindCanvas('canvas-1')
    const { container } = await openDirector()
    await waitFor(HELLO_DONE)
    expect(container.querySelector('iframe')!.getAttribute('src')).toContain('canvas=canvas-1')

    switchCanvasTo('canvas-2')

    expect(container.querySelector('iframe')!.getAttribute('src')).toContain('canvas=canvas-1')
    const overlay = await screen.findByTestId('studio-scene-blocked')
    expect(overlay).toHaveTextContent('画布已变化')
    expect(iframe()).toHaveAttribute('inert')
    // 暂停后不再向（已经换掉的）画布取场景，也不接导出
    const before = sceneGetCalls().length
    emit('scene.changed')
    exportEvent()
    expect(sceneGetCalls()).toHaveLength(before)
    expect(screen.queryByTestId('studio-capture')).toBeNull()
    expect(storedScene()).toBeUndefined()
  })

  it('同一张画布被重新装载后：不再写回，并暂停', async () => {
    bindCanvas('canvas-1')
    await openDirector({ readScene: () => ({ scene: sceneDoc(2) }) })
    await waitFor(HELLO_DONE)

    act(() => useCanvasStore.getState().loadFromServer({
      canvas_id: 'canvas-1', name: '同一张', version: 2,
      viewport: { x: 0, y: 0, zoom: 1 }, nodes: [], edges: [], groups: [],
    } as never))
    emit('scene.changed')

    expect(await screen.findByTestId('studio-scene-blocked')).toHaveTextContent('画布已变化')
    expect(storedScene()).toBeUndefined()
  })
})
