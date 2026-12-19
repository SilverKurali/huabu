/**
 * R12 视频截帧：源准备、guard 与 PNG 保存服务（Task 1 的 RED）。
 *
 * 覆盖 spec「验收」里点名要先看到 RED 的几类：
 * - 入口权限：kind / 源 asset / ready / task；
 * - 源 metadata：MIME 白名单、非空、<=500MiB、尺寸单边 8192 / 总 16,777,216；
 * - PNG：type、非空、服务端真实 10MiB 上限、PNG 魔数；
 * - 捕捉：未解码 / seek 未完成 / 非有限时间 / 解码错误 / 空 blob；
 * - 保存顺序：freeze → fresh 目录 → fresh 源归属 → upload → fresh 新资产归属 → insert；
 * - 失效：上传前失效零请求、上传后失效零写图、不自动重传、未知结果不重试；
 * - 双击同一份快照只 1 次 upload / 1 次 insert；
 * - 原事务保护：目录会改写旧节点时零写（不绕开 insertLibraryAssets 的默认模型保护）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  ApiError,
  listModels,
  uploadImage,
  validateAssets,
  type ModelDto,
  type OwnedAssetMeta,
} from '@/api/client'
import { useProjectStore } from '@/project/store'
import { canvasBinding, useCanvasStore, type CanvasNode } from '@/store/canvas'

import {
  FrameCaptureError,
  MAX_PNG_BYTES,
  MAX_SOURCE_VIDEO_BYTES,
  canCaptureFromNode,
  captureVideoFrame,
  checkPngBlob,
  checkSourceMetadata,
  checkVideoDimensions,
  claimSnapshot,
  createFrameDraft,
  formatCaptureTime,
  frameNodeTitle,
  isFrameCaptureContextLive,
  readFrameCaptureContext,
  readSourceSnapshot,
  releaseSnapshot,
  saveFrameAsImageNode,
} from './frameCapture'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  listModels: vi.fn(),
  validateAssets: vi.fn(),
  uploadImage: vi.fn(),
  generate: vi.fn(),
  operate: vi.fn(),
}))

/** 身份里的服务地址是现读 localStorage 的：切服务地址必须能被 guard 看到 */
vi.mock('@/store/identity', async (original) => ({
  ...await original<typeof import('@/store/identity')>(),
  currentIdentity: () => ({
    server: localStorage.getItem('huabu_server') ?? 'http://test:8000',
    userId: 'user-a',
  }),
}))

/** 一张真实的 1×1 PNG（服务端会按下头 8 字节魔数校验） */
const PNG_BYTES = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  ),
  (ch) => ch.charCodeAt(0),
)

const pngBlob = () => new Blob([PNG_BYTES], { type: 'image/png' })

const IMAGE_MODEL: ModelDto = {
  id: 'img-cheap', provider: 'mock', display_name: '图片', kind: 'image',
  credit_rate: 1, supports_reference: true,
}
const VIDEO_MODEL: ModelDto = {
  id: 'vid-1', provider: 'mock', display_name: '视频', kind: 'video',
  credit_rate: 2, supports_reference: false,
}

const sourceVideo: CanvasNode = {
  id: 'vid-node',
  type: 'video',
  position: { x: 0, y: 0 },
  data: {
    kind: 'video', title: '镜头 A', status: 'succeeded', assetId: 'asset-video', modelId: 'vid-1',
  },
}

const nodes = () => useCanvasStore.getState().nodes

function seedCanvas(initial: CanvasNode[] = [sourceVideo]) {
  useCanvasStore.setState({
    nodes: initial,
    edges: [],
    groups: [],
    canvasId: 'canvas-1',
    version: 1,
    viewport: { x: 0, y: 0, zoom: 1 },
    dirty: false,
    saveStatus: 'saved',
    saveError: '',
    saveAttempts: 0,
    conflict: null,
    conflictBackup: null,
    conflictResolution: null,
    draftStatus: 'idle',
    draftError: '',
    draftOffer: null,
    canUndo: false,
    canRedo: false,
    clipboard: null,
    models: [],
    modelsLoaded: false,
    connectionNotice: '',
  })
  useCanvasStore.getState().beginSession()
  useProjectStore.setState({ canvasId: 'canvas-1', projectId: 'project-1' })
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('huabu_token', 'token-a')
  seedCanvas()
  vi.mocked(listModels).mockReset().mockResolvedValue([IMAGE_MODEL, VIDEO_MODEL])
  vi.mocked(validateAssets)
    .mockReset()
    .mockImplementation(async (ids: string[]) => ids.map((id) => ({
      id,
      kind: id === sourceVideo.data.assetId ? 'video' : 'image',
    })))
  vi.mocked(uploadImage).mockReset().mockResolvedValue({
    asset_id: 'asset-frame', kind: 'image', mime: 'image/png', bytes: PNG_BYTES.length, filename: 'frame.png',
  })
})

afterEach(() => {
  localStorage.clear()
})

describe('入口权限：kind / 源 asset / ready / task', () => {
  it('video + 已有产物 + idle：可以截帧', () => {
    expect(canCaptureFromNode({ kind: 'video', status: 'idle', assetId: 'a' })).toEqual({ ok: true })
    expect(canCaptureFromNode({ kind: 'video', status: 'succeeded', assetId: 'a' })).toEqual({ ok: true })
  })

  it('其它节点类型不开放：image / audio / text 一律拒绝', () => {
    for (const kind of ['image', 'audio', 'text', 'edit', 'script', 'director', 'transcribe'] as const) {
      const result = canCaptureFromNode({ kind, status: 'succeeded', assetId: 'a' })
      expect(result.ok).toBe(false)
    }
  })

  it('没有视频产物：拒绝并说明还没有视频', () => {
    const result = canCaptureFromNode({ kind: 'video', status: 'idle' })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toContain('视频')
  })

  it('排队/生成中（有 task）不开放：不能截旧帧', () => {
    for (const status of ['queued', 'running'] as const) {
      expect(canCaptureFromNode({ kind: 'video', status, assetId: 'a' }).ok).toBe(false)
      expect(canCaptureFromNode({ kind: 'video', status, assetId: 'a', taskId: 'task-1' }).ok).toBe(false)
    }
  })

  it('status 说 idle 但还挂着 taskId：仍然算忙，不开放', () => {
    expect(canCaptureFromNode({ kind: 'video', status: 'idle', assetId: 'a', taskId: 'task-9' }).ok).toBe(false)
  })

  it('未知/将来新增的 status：显式白名单外，不放行', () => {
    for (const status of ['archived', 'paused', 'partial', '', 'SUCCEEDED']) {
      expect(canCaptureFromNode({ kind: 'video', status, assetId: 'a' }).ok).toBe(false)
    }
  })

  it('生成失败：不开放（没有可信的当前产物）', () => {
    expect(canCaptureFromNode({ kind: 'video', status: 'failed', assetId: 'a' }).ok).toBe(false)
  })
})

describe('源 metadata：MIME / 非空 / <=500MiB', () => {
  it('服务端会落库的三种容器都接受', () => {
    for (const mime of ['video/mp4', 'video/quicktime', 'video/webm']) {
      expect(checkSourceMetadata({ mime, bytes: 1024 })).toEqual({ ok: true })
    }
  })

  it('别名按服务端规则归一：video/x-m4v、application/mp4', () => {
    expect(checkSourceMetadata({ mime: 'video/x-m4v', bytes: 10 }).ok).toBe(true)
    expect(checkSourceMetadata({ mime: 'application/mp4', bytes: 10 }).ok).toBe(true)
  })

  it('不是视频 MIME：拒绝（服务端也不收）', () => {
    for (const mime of ['image/png', 'audio/mpeg', 'video/mpeg', 'video/x-matroska', 'application/octet-stream', '']) {
      expect(checkSourceMetadata({ mime, bytes: 10 }).ok).toBe(false)
    }
  })

  it('空文件：拒绝', () => {
    const result = checkSourceMetadata({ mime: 'video/mp4', bytes: 0 })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toContain('空')
  })

  it('500MiB 边界：等于上限接受，超出拒绝', () => {
    expect(checkSourceMetadata({ mime: 'video/mp4', bytes: MAX_SOURCE_VIDEO_BYTES }).ok).toBe(true)
    const over = checkSourceMetadata({ mime: 'video/mp4', bytes: MAX_SOURCE_VIDEO_BYTES + 1 })
    expect(over.ok).toBe(false)
    if (!over.ok) expect(over.reason).toContain('500')
  })
})

describe('画面尺寸：单边 8192 / 总 16,777,216 像素', () => {
  it('1080p 与 4K 都接受（4K 必须支持）', () => {
    expect(checkVideoDimensions({ width: 1920, height: 1080 })).toEqual({ ok: true })
    expect(checkVideoDimensions({ width: 3840, height: 2160 })).toEqual({ ok: true })
  })

  it('总像素恰好等于上限：接受（边界）', () => {
    expect(checkVideoDimensions({ width: 8192, height: 2048 })).toEqual({ ok: true })
  })

  it('单边超 8192：拒绝', () => {
    expect(checkVideoDimensions({ width: 8193, height: 1000 }).ok).toBe(false)
    expect(checkVideoDimensions({ width: 1000, height: 9000 }).ok).toBe(false)
  })

  it('总像素超上限：拒绝（不隐式缩放）', () => {
    const result = checkVideoDimensions({ width: 8192, height: 2049 })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toMatch(/像素|尺寸/)
  })

  it('零 / 负数 / 非有限 / 非整数：拒绝', () => {
    for (const patch of [
      { width: 0, height: 1080 },
      { width: 1920, height: 0 },
      { width: -1920, height: 1080 },
      { width: Number.NaN, height: 1080 },
      { width: 1920, height: Number.POSITIVE_INFINITY },
      { width: 1920.5, height: 1080 },
    ]) {
      expect(checkVideoDimensions(patch).ok).toBe(false)
    }
  })
})

describe('PNG 快照：type / 非空 / 真实服务端上限 / 魔数', () => {
  it('真 PNG：接受', async () => {
    await expect(checkPngBlob(pngBlob())).resolves.toEqual({ ok: true })
  })

  it('不是 image/png：拒绝', async () => {
    const wrong = new Blob([PNG_BYTES], { type: 'image/jpeg' })
    const result = await checkPngBlob(wrong)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toContain('PNG')
  })

  it('空 blob：拒绝', async () => {
    expect((await checkPngBlob(new Blob([], { type: 'image/png' }))).ok).toBe(false)
  })

  it('声明 image/png 但内容不是 PNG：拒绝（服务端也会拒）', async () => {
    const fake = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0])], { type: 'image/png' })
    const result = await checkPngBlob(fake)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toContain('PNG')
  })

  it('超过服务端 10MiB 上限：拒绝（不隐式缩放）', async () => {
    const big = new Blob([PNG_BYTES, new Uint8Array(MAX_PNG_BYTES)], { type: 'image/png' })
    const result = await checkPngBlob(big)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toContain('10')
  })
})

interface FakeVideo {
  readyState: number
  seeking: boolean
  videoWidth: number
  videoHeight: number
  currentTime: number
}

const fakeVideo = (patch: Partial<FakeVideo> = {}): FakeVideo => ({
  readyState: 2,
  seeking: false,
  videoWidth: 1920,
  videoHeight: 1080,
  currentTime: 1.5,
  ...patch,
})

/** 假 canvas：记录 drawImage 的真实参数与 toBlob 的 mime，便于断言"按原尺寸画" */
function fakeCanvas(options: {
  blob?: Blob | null
  onToBlob?: (callback: BlobCallback, type?: string) => void
  drawError?: Error
} = {}) {
  const calls: { drawImage?: unknown[]; toBlobType?: string; width?: number; height?: number } = {}
  const canvas = {
    width: 0,
    height: 0,
    getContext: (kind: string) => (kind === '2d'
      ? {
        drawImage: (...args: unknown[]) => {
          if (options.drawError) throw options.drawError
          calls.drawImage = args
        },
      }
      : null),
    toBlob: (callback: BlobCallback, type?: string) => {
      calls.toBlobType = type
      calls.width = canvas.width
      calls.height = canvas.height
      if (options.onToBlob) { options.onToBlob(callback, type); return }
      callback(options.blob === undefined ? pngBlob() : options.blob)
    },
  }
  return { canvas, calls }
}

const capture = (
  video: FakeVideo,
  extra: { frozenTime?: number; fake?: ReturnType<typeof fakeCanvas> } = {},
) => {
  const fake = extra.fake ?? fakeCanvas()
  return captureVideoFrame({
    video: video as unknown as HTMLVideoElement,
    frozenTime: extra.frozenTime ?? 2.75,
    createCanvas: () => fake.canvas as unknown as HTMLCanvasElement,
  }).then((value) => ({ value, calls: fake.calls }))
}

describe('捕捉当前可解码画面', () => {
  it('按视频本身宽高建画布并 drawImage（不是页面缩放尺寸）', async () => {
    const { value, calls } = await capture(fakeVideo({ videoWidth: 3840, videoHeight: 2160 }))
    expect(value.width).toBe(3840)
    expect(value.height).toBe(2160)
    expect(calls.width).toBe(3840)
    expect(calls.height).toBe(2160)
    // drawImage(video, 0, 0, 3840, 2160)：按原尺寸铺满画布
    expect(calls.drawImage?.slice(1)).toEqual([0, 0, 3840, 2160])
    expect(calls.toBlobType).toBe('image/png')
    expect(value.blob.type).toBe('image/png')
  })

  it('还没解码出画面（readyState < 2）：明确拒绝，不画黑图报成功', async () => {
    await expect(capture(fakeVideo({ readyState: 1 }))).rejects.toMatchObject({
      code: 'not-ready',
    })
  })

  it('seek 还没完成：拒绝（不能截到旧帧却标成新时间）', async () => {
    await expect(capture(fakeVideo({ seeking: true }))).rejects.toMatchObject({ code: 'seeking' })
  })

  it('冻结时间不是有限数：拒绝', async () => {
    for (const frozenTime of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      await expect(capture(fakeVideo(), { frozenTime })).rejects.toMatchObject({ code: 'time' })
    }
  })

  it('画面尺寸超边界：拒绝（不做隐式缩放）', async () => {
    await expect(capture(fakeVideo({ videoWidth: 9000, videoHeight: 1000 }))).rejects.toMatchObject({
      code: 'dimensions',
    })
  })

  it('toBlob 返回 null：给真实编码错误，不伪造空图', async () => {
    const fake = fakeCanvas({ blob: null })
    await expect(capture(fakeVideo(), { fake })).rejects.toMatchObject({ code: 'encode' })
  })

  it('drawImage 抛错（解码不可用）：报解码错误', async () => {
    const fake = fakeCanvas({ drawError: new Error('InvalidStateError') })
    const error = await capture(fakeVideo(), { fake }).catch((err: unknown) => err)
    expect(error).toBeInstanceOf(FrameCaptureError)
    expect((error as FrameCaptureError).code).toBe('decode')
  })
})

describe('时间文案与节点标题', () => {
  it('0 / 2.75 / 65.5 秒分别显示 0:00.00 / 0:02.75 / 1:05.50', () => {
    expect(formatCaptureTime(0)).toBe('0:00.00')
    expect(formatCaptureTime(2.75)).toBe('0:02.75')
    expect(formatCaptureTime(65.5)).toBe('1:05.50')
    expect(formatCaptureTime(0.256)).toBe('0:00.26')
  })

  it('标题含源标题与所选时间', () => {
    expect(frameNodeTitle('镜头 A', 2.75)).toBe('镜头 A · 0:02.75')
    expect(frameNodeTitle('   ', 1)).toBe('截帧 · 0:01.00')
  })
})

describe('快照草稿：同一份只允许保存一次', () => {
  const draft = () => createFrameDraft({ png: pngBlob(), time: 2.75, width: 1920, height: 1080 }, 1)

  it('新建的草稿可保存；第一个 claim 成功，第二个（连点）失败', () => {
    const one = draft()
    expect(claimSnapshot(one)).toBe(true)
    expect(claimSnapshot(one)).toBe(false)
  })

  it('释放为 fresh 才能重试（服务端明确拒绝的那次）；终态一律不可再存', () => {
    const one = draft()
    expect(claimSnapshot(one)).toBe(true)
    releaseSnapshot(one, 'fresh')
    expect(claimSnapshot(one)).toBe(true)

    for (const terminal of ['saved', 'upload-unknown', 'insert-failed', 'orphaned'] as const) {
      const other = draft()
      claimSnapshot(other)
      releaseSnapshot(other, terminal)
      expect(claimSnapshot(other)).toBe(false)
    }
  })
})

describe('打开时的上下文快照与每步复核', () => {
  it('对可用的视频节点读出完整上下文（绑定 + 导航 + 身份 + 源快照）', () => {
    const ctx = readFrameCaptureContext('vid-node')
    expect(ctx).not.toBeNull()
    expect(ctx?.source).toEqual({
      nodeId: 'vid-node', kind: 'video', title: '镜头 A', assetId: 'asset-video',
      status: 'succeeded', taskId: null,
    })
    expect(ctx?.binding.canvasId).toBe('canvas-1')
    expect(ctx?.navCanvasId).toBe('canvas-1')
    expect(ctx?.identity).toContain('user-a')
  })

  it('节点不存在 / 不是 video / 没有产物：读不出上下文', () => {
    expect(readFrameCaptureContext('missing')).toBeNull()
    useCanvasStore.setState({
      nodes: [{ ...sourceVideo, data: { ...sourceVideo.data, kind: 'image' } }],
    })
    expect(readFrameCaptureContext('vid-node')).toBeNull()
    useCanvasStore.setState({ nodes: [{ ...sourceVideo, data: { ...sourceVideo.data, assetId: undefined } }] })
    expect(readFrameCaptureContext('vid-node')).toBeNull()
  })

  it('刚读出时是活的', () => {
    const ctx = readFrameCaptureContext('vid-node')!
    expect(isFrameCaptureContextLive(ctx)).toBe(true)
  })

  it('导航目标变了（切画布间隙）：立刻失效', () => {
    const ctx = readFrameCaptureContext('vid-node')!
    useProjectStore.setState({ canvasId: 'canvas-2' })
    expect(isFrameCaptureContextLive(ctx)).toBe(false)
  })

  it('画布世代变了（同图重新装载 / 重新登录）：失效', () => {
    const ctx = readFrameCaptureContext('vid-node')!
    useCanvasStore.getState().beginSession()
    expect(isFrameCaptureContextLive(ctx)).toBe(false)
  })

  it('token 原文换了（同账号重新登录）：失效', () => {
    const ctx = readFrameCaptureContext('vid-node')!
    localStorage.setItem('huabu_token', 'token-b')
    expect(isFrameCaptureContextLive(ctx)).toBe(false)
  })

  it('服务地址换了：失效', () => {
    const ctx = readFrameCaptureContext('vid-node')!
    localStorage.setItem('huabu_server', 'http://other:9000')
    expect(isFrameCaptureContextLive(ctx)).toBe(false)
    localStorage.removeItem('huabu_server')
  })

  it('源节点换了产物（ABA / 重新生成）：失效', () => {
    const ctx = readFrameCaptureContext('vid-node')!
    useCanvasStore.setState({
      nodes: [{ ...sourceVideo, data: { ...sourceVideo.data, assetId: 'asset-video-2' } }],
    })
    expect(isFrameCaptureContextLive(ctx)).toBe(false)
  })

  it('源节点变忙（新任务）：失效', () => {
    const ctx = readFrameCaptureContext('vid-node')!
    useCanvasStore.setState({
      nodes: [{ ...sourceVideo, data: { ...sourceVideo.data, status: 'running', taskId: 'task-9' } }],
    })
    expect(isFrameCaptureContextLive(ctx)).toBe(false)
  })

  it('源节点被删 / 标题或状态变了：失效', () => {
    const ctx = readFrameCaptureContext('vid-node')!
    useCanvasStore.setState({ nodes: [{ ...sourceVideo, data: { ...sourceVideo.data, title: '改名了' } }] })
    expect(isFrameCaptureContextLive(ctx)).toBe(false)
    useCanvasStore.setState({ nodes: [] })
    expect(isFrameCaptureContextLive(ctx)).toBe(false)
  })

  it('源快照比对逐字段：status 从 succeeded 变 idle 也算漂移', () => {
    const ctx = readFrameCaptureContext('vid-node')!
    expect(ctx.source.status).toBe('succeeded')
    useCanvasStore.setState({
      nodes: [{ ...sourceVideo, data: { ...sourceVideo.data, status: 'idle' } }],
    })
    expect(isFrameCaptureContextLive(ctx)).toBe(false)
    expect(readSourceSnapshot(nodes(), 'vid-node')).toMatchObject({
      assetId: 'asset-video', status: 'idle', taskId: null,
    })
  })
})

describe('保存：freeze → fresh → upload → freshproof → insert', () => {
  const draftAt = (time = 2.75) => createFrameDraft(
    { png: pngBlob(), time, width: 1920, height: 1080 },
    1,
  )

  const save = (ctx: ReturnType<typeof readFrameCaptureContext>, draft: ReturnType<typeof draftAt>) =>
    saveFrameAsImageNode({
      context: ctx!,
      draft,
      isCancelled: () => false,
    })

  it('成功：只新增一个 image 节点，标题含源标题和时间，一次撤销只退这一个', async () => {
    const before = nodes().map((node) => ({ id: node.id, data: { ...node.data } }))
    const ctx = readFrameCaptureContext('vid-node')
    const result = await save(ctx, draftAt())

    expect(result.status).toBe('saved')
    expect(nodes()).toHaveLength(2)
    const added = nodes()[1]
    expect(added.type).toBe('image')
    expect(added.data.kind).toBe('image')
    expect(added.data.title).toBe('镜头 A · 0:02.75')
    expect(added.data.assetId).toBe('asset-frame')
    expect(added.data.status).toBe('idle')
    // 原视频节点逐字段不动、也没有新连线
    expect(nodes()[0].data).toEqual(before[0].data)
    expect(useCanvasStore.getState().edges).toHaveLength(0)

    // 上传的是一份 PNG File，名字与标题一致
    expect(uploadImage).toHaveBeenCalledTimes(1)
    const file = vi.mocked(uploadImage).mock.calls[0][0] as File
    expect(file.type).toBe('image/png')
    expect(file.name).toContain('镜头 A')

    // 新节点预填了本次新鲜目录里的图片模型（同一事务）
    expect(added.data.modelId).toBe('img-cheap')

    useCanvasStore.getState().undo()
    expect(nodes().map((node) => node.id)).toEqual(['vid-node'])
    expect(nodes()[0].data).toEqual(before[0].data)

    useCanvasStore.getState().redo()
    expect(nodes().map((node) => node.id)).toContain('vid-node')
    expect(nodes()).toHaveLength(2)
  })

  it('保存动作自身不让快照二次上传：同一 draft 并发调用只 1 次 upload / 1 次 insert', async () => {
    const ctx = readFrameCaptureContext('vid-node')
    const draft = draftAt()
    const [first, second] = await Promise.all([save(ctx, draft), save(ctx, draft)])

    expect([first.status, second.status].sort()).toEqual(['busy', 'saved'])
    expect(uploadImage).toHaveBeenCalledTimes(1)
    expect(nodes()).toHaveLength(2)
    expect(vi.mocked(validateAssets).mock.calls.filter((call) => call[0].includes('asset-frame'))).toHaveLength(1)
  })

  it('快照 PNG 非法：直接拒绝，一个请求都不发', async () => {
    const ctx = readFrameCaptureContext('vid-node')
    const draft = createFrameDraft(
      { png: new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }), time: 1, width: 10, height: 10 },
      2,
    )
    const result = await save(ctx, draft)
    expect(result.status).toBe('rejected')
    expect(uploadImage).not.toHaveBeenCalled()
    expect(listModels).not.toHaveBeenCalled()
    expect(nodes()).toHaveLength(1)
  })

  it('模型目录读不出来：零请求上传、零写图，快照可重试', async () => {
    vi.mocked(listModels).mockRejectedValueOnce(new ApiError('error', '目录服务不可用', 500))
    const ctx = readFrameCaptureContext('vid-node')
    const draft = draftAt()
    const result = await save(ctx, draft)

    expect(result.status).toBe('rejected')
    expect(result.message).toContain('模型目录')
    expect(uploadImage).not.toHaveBeenCalled()
    expect(nodes()).toHaveLength(1)
    expect(claimSnapshot(draft)).toBe(true)
  })

  it('源视频归属本次已变（不再是 video / 不在我名下）：不上传', async () => {
    vi.mocked(validateAssets).mockResolvedValueOnce([])
    const ctx = readFrameCaptureContext('vid-node')
    const result = await save(ctx, draftAt())

    expect(result.status).toBe('rejected')
    expect(result.message).toContain('原视频')
    expect(uploadImage).not.toHaveBeenCalled()
    expect(nodes()).toHaveLength(1)
  })

  it('读完目录后上下文失效（切画布）：不再上传', async () => {
    vi.mocked(listModels).mockImplementationOnce(async () => {
      useProjectStore.setState({ canvasId: 'canvas-2' })
      return [IMAGE_MODEL]
    })
    const ctx = readFrameCaptureContext('vid-node')
    const result = await save(ctx, draftAt())

    expect(result.status).toBe('aborted')
    expect(uploadImage).not.toHaveBeenCalled()
    expect(nodes()).toHaveLength(1)
  })

  it('源归属复核期间上下文失效：不再上传', async () => {
    vi.mocked(validateAssets).mockImplementationOnce(async (ids: string[]) => {
      useCanvasStore.setState({
        nodes: [{ ...sourceVideo, data: { ...sourceVideo.data, assetId: 'asset-video-2' } }],
      })
      return ids.map((id) => ({ id, kind: 'video' }))
    })
    const ctx = readFrameCaptureContext('vid-node')
    const result = await save(ctx, draftAt())

    expect(result.status).toBe('aborted')
    expect(uploadImage).not.toHaveBeenCalled()
    expect(nodes()).toHaveLength(1)
  })

  it('上传成功后上下文失效：不写图、不重传，明确素材已上传但未加入画布', async () => {
    vi.mocked(uploadImage).mockImplementationOnce(async () => {
      useProjectStore.setState({ canvasId: 'canvas-2' })
      return { asset_id: 'asset-frame', kind: 'image', mime: 'image/png', bytes: PNG_BYTES.length, filename: 'f.png' }
    })
    const ctx = readFrameCaptureContext('vid-node')
    const draft = draftAt()
    const result = await save(ctx, draft)

    expect(result.status).toBe('aborted')
    expect(result.message).toContain('素材中心')
    expect(result.assetId).toBe('asset-frame')
    expect(uploadImage).toHaveBeenCalledTimes(1)
    expect(nodes()).toHaveLength(1)
    // 终态：这份快照不许再上传一次
    expect(claimSnapshot(draft)).toBe(false)
    expect(uploadImage).toHaveBeenCalledTimes(1)
  })

  it('新资产归属复核失败：不发 insert、零写图、素材保留且不重传', async () => {
    vi.mocked(validateAssets).mockImplementation(async (ids: string[]) => (
      ids.includes('asset-frame') ? [] : ids.map((id) => ({ id, kind: 'video' }))
    ))
    const ctx = readFrameCaptureContext('vid-node')
    const draft = draftAt()
    const result = await save(ctx, draft)

    expect(result.status).toBe('not-inserted')
    expect(result.message).toContain('素材中心')
    expect(nodes()).toHaveLength(1)
    expect(claimSnapshot(draft)).toBe(false)
  })

  it('新资产被服务端认成别的类型：同样零写图', async () => {
    vi.mocked(validateAssets).mockImplementation(async (ids: string[]) => (
      ids.includes('asset-frame') ? [{ id: 'asset-frame', kind: 'video' }] : [{ id: 'asset-video', kind: 'video' }]
    ))
    const ctx = readFrameCaptureContext('vid-node')
    const result = await save(ctx, draftAt())
    expect(result.status).toBe('not-inserted')
    expect(nodes()).toHaveLength(1)
  })

  it('服务端明确拒绝上传（400）：零写图，快照可重试，不自动重传', async () => {
    vi.mocked(uploadImage).mockRejectedValueOnce(new ApiError('too_large', '文件不能超过 10MB', 400))
    const ctx = readFrameCaptureContext('vid-node')
    const draft = draftAt()
    const result = await save(ctx, draft)

    expect(result.status).toBe('rejected')
    expect(result.message).toBe('文件不能超过 10MB')
    expect(nodes()).toHaveLength(1)
    expect(uploadImage).toHaveBeenCalledTimes(1)
    expect(claimSnapshot(draft)).toBe(true)
  })

  it('上传结果未知（网络中断）：不自动重传、不假装成功，快照进终态', async () => {
    vi.mocked(uploadImage).mockRejectedValueOnce(new TypeError('Failed to fetch'))
    const ctx = readFrameCaptureContext('vid-node')
    const draft = draftAt()
    const result = await save(ctx, draft)

    expect(result.status).toBe('upload-unknown')
    expect(result.message).toContain('未知')
    expect(nodes()).toHaveLength(1)
    expect(uploadImage).toHaveBeenCalledTimes(1)
    expect(claimSnapshot(draft)).toBe(false)
  })

  it.each([500, 502, 504])('上游/网关 %i：按结果未知处理，快照锁住不重传', async (status) => {
    vi.mocked(uploadImage).mockRejectedValueOnce(new ApiError('error', `请求失败（${status}）`, status))
    const ctx = readFrameCaptureContext('vid-node')
    const draft = draftAt()
    const result = await save(ctx, draft)

    expect(result.status).toBe('upload-unknown')
    expect(result.message).toContain('未知')
    expect(result.message).toContain(String(status))
    expect(nodes()).toHaveLength(1)
    expect(claimSnapshot(draft)).toBe(false)
    // 再点一次也不会发出第二次上传
    const again = await save(ctx, draft)
    expect(again.status).toBe('busy')
    expect(uploadImage).toHaveBeenCalledTimes(1)
  })

  it('insert 失败（预算/落地校验拒绝）：零写图、素材保留、不重传', async () => {
    const spy = vi.spyOn(useCanvasStore.getState(), 'insertLibraryAssets')
      .mockReturnValueOnce({ ok: false, added: 0, message: '画布节点数已达上限，未加入任何素材' })
    const ctx = readFrameCaptureContext('vid-node')
    const draft = draftAt()
    const result = await save(ctx, draft)

    expect(result.status).toBe('not-inserted')
    expect(result.message).toContain('画布节点数已达上限')
    expect(result.message).toContain('素材中心')
    expect(nodes()).toHaveLength(1)
    expect(claimSnapshot(draft)).toBe(false)
    spy.mockRestore()
  })

  it('新目录会改写旧节点时：交给原事务拒绝，旧节点零改动', async () => {
    const oldText: CanvasNode = {
      id: 'text-old',
      type: 'text',
      position: { x: 0, y: 300 },
      data: { kind: 'text', title: '旧文案', status: 'succeeded', modelId: 'text-legacy' },
    }
    seedCanvas([sourceVideo, oldText])
    useCanvasStore.setState({
      models: [{ id: 'text-legacy', provider: 'mock', display_name: '旧文本', kind: 'text', credit_rate: 1, supports_reference: false }],
      modelsLoaded: true,
    })
    const fresh: ModelDto[] = [
      IMAGE_MODEL,
      { id: 'text-new', provider: 'mock', display_name: '新文本', kind: 'text', credit_rate: 1, supports_reference: false },
    ]
    vi.mocked(listModels).mockResolvedValue(fresh)
    const before = nodes().map((node) => ({ id: node.id, data: { ...node.data } }))

    const ctx = readFrameCaptureContext('vid-node')!
    const result = await save(ctx, draftAt())

    expect(result.status).toBe('not-inserted')
    expect(result.message).toContain('素材中心')
    expect(nodes().map((node) => ({ id: node.id, data: { ...node.data } }))).toEqual(before)
    expect(useCanvasStore.getState().canUndo).toBe(false)
  })

  it('新节点用本次新鲜目录，不读 store 里过期的旧目录', async () => {
    useCanvasStore.setState({
      models: [{ ...IMAGE_MODEL, id: 'img-stale' }],
      modelsLoaded: true,
    })
    const ctx = readFrameCaptureContext('vid-node')
    await save(ctx, draftAt())
    expect(nodes()[1].data.modelId).toBe('img-cheap')
  })

  it('关闭/取消后不再 upload：isCancelled 立刻生效', async () => {
    const ctx = readFrameCaptureContext('vid-node')
    const draft = draftAt()
    const result = await saveFrameAsImageNode({
      context: ctx!,
      draft,
      isCancelled: () => true,
    })
    expect(result.status).toBe('aborted')
    expect(uploadImage).not.toHaveBeenCalled()
    expect(nodes()).toHaveLength(1)
  })

  it('绑定伪造（上下文来自另一张图）：零写', () => {
    const ctx = readFrameCaptureContext('vid-node')!
    const forged = { ...ctx, binding: { ...ctx.binding, canvasId: 'canvas-x' } }
    expect(isFrameCaptureContextLive(forged)).toBe(false)
  })
})

describe('源快照 helper', () => {
  it('缺节点 / 缺 kind / 缺 asset：返回 null', () => {
    expect(readSourceSnapshot([], 'vid-node')).toBeNull()
    expect(readSourceSnapshot([{ ...sourceVideo, data: { ...sourceVideo.data, kind: 'image' } }], 'vid-node')).toBeNull()
    expect(readSourceSnapshot([{ ...sourceVideo, data: { ...sourceVideo.data, assetId: undefined } }], 'vid-node')).toBeNull()
  })

  it('taskId 归一成 null（缺省与空串等价）', () => {
    expect(readSourceSnapshot([sourceVideo], 'vid-node')?.taskId).toBeNull()
    expect(readSourceSnapshot(
      [{ ...sourceVideo, data: { ...sourceVideo.data, taskId: '' } }],
      'vid-node',
    )?.taskId).toBeNull()
  })
})

describe('API 没有被改宽', () => {
  it('保存只用 uploadImage / validateAssets / listModels：不碰 generate / operate、不建连线', async () => {
    const client = await import('@/api/client')
    const ctx = readFrameCaptureContext('vid-node')
    await saveFrameAsImageNode({
      context: ctx!,
      draft: createFrameDraft({ png: pngBlob(), time: 1, width: 8, height: 8 }, 3),
    })
    expect(client.generate).not.toHaveBeenCalled()
    expect(client.operate).not.toHaveBeenCalled()
    expect(useCanvasStore.getState().edges).toHaveLength(0)
  })
})
