/**
 * R13 宫格切分的批保存编排（Task 1 的 RED）。
 *
 * 覆盖 spec「保护和失败行为」里点名要先看到 RED 的几类：
 * - 顺序上传、fresh 归属复核、一次 insertLibraryAssets（一次 undo/redo 整批）；
 * - 双击/并发只跑一批，已保存批次不许重复；
 * - 第 2 张上传明确失败或关闭 → 整批零插入，已上传资产保留并明确数量；
 * - 未知网络 / 5xx 锁住整批不重传；只有 0 成功且提交前拒绝可重试；
 * - 每个 await 之后（目录/源归属/上传/新资产归属）绑定、身份、导航、源节点漂移都零写入；
 * - 原事务的预算/默认模型保护不绕过：目录会改写旧节点时旧节点零改动。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  ApiError,
  listModels,
  uploadImage,
  validateAssets,
  type ModelDto,
  type UploadResult,
} from '@/api/client'
import { useProjectStore } from '@/project/store'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'

import {
  claimPreview,
  createGridPreview,
  gridCells,
  type GridSize,
} from './gridSplit'
import {
  isGridSplitContextLive,
  isSameSourceSnapshot,
  readGridSplitContext,
  readSourceSnapshot,
  saveGridCellsAsNodes,
  type GridSaveResult,
  type GridSplitContext,
} from './saveGridSplit'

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

/** 3×3 异色合成图（非整除尺寸 901×802）对应的源节点 */
const DIMS = { width: 901, height: 802 }
const sourceImage: CanvasNode = {
  id: 'img-node',
  type: 'image',
  position: { x: 0, y: 0 },
  data: { kind: 'image', title: '分镜宫图', status: 'succeeded', assetId: 'asset-source', modelId: 'img-cheap' },
}

const nodes = () => useCanvasStore.getState().nodes

function seedCanvas(initial: CanvasNode[] = [sourceImage]) {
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

/** 按真几何造一份预览草稿：格子尺寸来自 gridCells，选择按格号升序 */
function previewOf(size: GridSize, selection: number[], dims = DIMS) {
  const rects = gridCells(dims.width, dims.height, size)
  const cells = selection.map((index) => ({
    index,
    number: index + 1,
    width: rects[index].width,
    height: rects[index].height,
    blob: pngBlob(),
  }))
  return createGridPreview({ size, selection, cells, seq: 1 })
}

const save = (
  ctx: GridSplitContext,
  preview: ReturnType<typeof previewOf>,
  overrides: { isCancelled?: () => boolean; dims?: typeof DIMS } = {},
): Promise<GridSaveResult> => saveGridCellsAsNodes({
  context: ctx,
  preview,
  dimensions: overrides.dims ?? DIMS,
  isCancelled: overrides.isCancelled ?? (() => false),
})

const insertSpy = () => vi.spyOn(useCanvasStore.getState(), 'insertLibraryAssets')

const uploadedFile = (call: number) => vi.mocked(uploadImage).mock.calls[call][0] as File

let uploadSeq = 0

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('huabu_token', 'token-a')
  seedCanvas()
  uploadSeq = 0
  vi.mocked(listModels).mockReset().mockResolvedValue([IMAGE_MODEL])
  vi.mocked(validateAssets)
    .mockReset()
    .mockImplementation(async (ids: string[]) => ids.map((id) => ({ id, kind: 'image' })))
  vi.mocked(uploadImage).mockReset().mockImplementation(async (): Promise<UploadResult> => {
    uploadSeq += 1
    return {
      asset_id: `asset-cell-${uploadSeq}`,
      kind: 'image',
      mime: 'image/png',
      bytes: PNG_BYTES.length,
      filename: `cell-${uploadSeq}.png`,
    }
  })
})

afterEach(() => {
  localStorage.clear()
  vi.restoreAllMocks()
})

describe('打开时的上下文快照与每步复核', () => {
  it('对可用的图片节点读出完整上下文（绑定 + 导航 + 身份 + 源快照）', () => {
    const ctx = readGridSplitContext('img-node')
    expect(ctx).not.toBeNull()
    expect(ctx?.source).toEqual({
      nodeId: 'img-node', kind: 'image', title: '分镜宫图', assetId: 'asset-source',
      status: 'succeeded', taskId: null,
    })
    expect(ctx?.binding.canvasId).toBe('canvas-1')
    expect(ctx?.navCanvasId).toBe('canvas-1')
    expect(ctx?.identity).toContain('user-a')
  })

  it('节点不存在 / 不是 image / 没有产物：读不出上下文', () => {
    expect(readGridSplitContext('missing')).toBeNull()
    useCanvasStore.setState({
      nodes: [{ ...sourceImage, data: { ...sourceImage.data, kind: 'video' } }],
    })
    expect(readGridSplitContext('img-node')).toBeNull()
    useCanvasStore.setState({ nodes: [{ ...sourceImage, data: { ...sourceImage.data, assetId: undefined } }] })
    expect(readGridSplitContext('img-node')).toBeNull()
  })

  it('刚读出时是活的', () => {
    expect(isGridSplitContextLive(readGridSplitContext('img-node')!)).toBe(true)
  })

  it('导航目标变了（切画布间隙）：立刻失效', () => {
    const ctx = readGridSplitContext('img-node')!
    useProjectStore.setState({ canvasId: 'canvas-2' })
    expect(isGridSplitContextLive(ctx)).toBe(false)
  })

  it('画布世代变了（同图重新装载 / 重新登录）：失效', () => {
    const ctx = readGridSplitContext('img-node')!
    useCanvasStore.getState().beginSession()
    expect(isGridSplitContextLive(ctx)).toBe(false)
  })

  it('token 原文换了（同账号重新登录）：失效', () => {
    const ctx = readGridSplitContext('img-node')!
    localStorage.setItem('huabu_token', 'token-b')
    expect(isGridSplitContextLive(ctx)).toBe(false)
  })

  it('服务地址换了：失效', () => {
    const ctx = readGridSplitContext('img-node')!
    localStorage.setItem('huabu_server', 'http://other:9000')
    expect(isGridSplitContextLive(ctx)).toBe(false)
    localStorage.removeItem('huabu_server')
  })

  it('源节点换了产物 / 变忙 / 被删 / 改名：失效', () => {
    const drift = [
      { ...sourceImage, data: { ...sourceImage.data, assetId: 'asset-source-2' } },
      { ...sourceImage, data: { ...sourceImage.data, status: 'running' as const, taskId: 'task-9' } },
      { ...sourceImage, data: { ...sourceImage.data, title: '改名了' } },
    ]
    for (const node of drift) {
      const ctx = readGridSplitContext('img-node')!
      useCanvasStore.setState({ nodes: [node] })
      expect(isGridSplitContextLive(ctx)).toBe(false)
      useCanvasStore.setState({ nodes: [sourceImage] })
    }
    const ctx = readGridSplitContext('img-node')!
    useCanvasStore.setState({ nodes: [] })
    expect(isGridSplitContextLive(ctx)).toBe(false)
  })

  it('源快照逐字段比对：status / taskId / 标题变化都算漂移', () => {
    const frozen = readSourceSnapshot([sourceImage], 'img-node')!
    expect(isSameSourceSnapshot(frozen, frozen)).toBe(true)
    expect(isSameSourceSnapshot(null, frozen)).toBe(false)
    expect(isSameSourceSnapshot({ ...frozen, status: 'idle' }, frozen)).toBe(false)
    expect(isSameSourceSnapshot({ ...frozen, taskId: 't' }, frozen)).toBe(false)
    expect(isSameSourceSnapshot({ ...frozen, title: 'x' }, frozen)).toBe(false)
    expect(readSourceSnapshot([sourceImage], 'img-node')?.taskId).toBeNull()
  })
})

describe('保存：claim → 本地复核 → fresh 目录 → fresh 源归属 → 顺序上传 → fresh 新资产 → 一次插入', () => {
  it('成功：按格号顺序上传，一次插入全部所选格，标题带格号，原图/边/组不动，一次撤销整批', async () => {
    const before = nodes().map((node) => ({ id: node.id, data: { ...node.data } }))
    const ctx = readGridSplitContext('img-node')!
    const preview = previewOf(3, [8, 0, 4])
    const result = await save(ctx, preview)

    expect(result.status).toBe('saved')
    expect(result.uploadedCount).toBe(3)
    expect(uploadImage).toHaveBeenCalledTimes(3)
    // 上传顺序 = 格号顺序（0 / 4 / 8），不是点击顺序
    expect(vi.mocked(uploadImage).mock.calls).toHaveLength(3)
    for (let call = 0; call < 3; call += 1) {
      const file = uploadedFile(call)
      expect(file.type).toBe('image/png')
    }
    expect(uploadedFile(0).name).toContain('第 1 格')
    expect(uploadedFile(1).name).toContain('第 5 格')
    expect(uploadedFile(2).name).toContain('第 9 格')

    // 一次插入：新增 3 个 image 节点，标题带格号，状态 idle，预填本次目录的默认模型
    expect(nodes()).toHaveLength(4)
    const added = nodes().slice(1)
    expect(added.map((node) => node.data.title)).toEqual([
      '分镜宫图 · 第 1 格', '分镜宫图 · 第 5 格', '分镜宫图 · 第 9 格',
    ])
    expect(added.every((node) => node.data.kind === 'image' && node.data.status === 'idle')).toBe(true)
    expect(added.map((node) => node.data.assetId)).toEqual(['asset-cell-1', 'asset-cell-2', 'asset-cell-3'])
    expect(added.every((node) => node.data.modelId === 'img-cheap')).toBe(true)

    // 原节点逐字段不动、没有新连线、没有分组
    expect(nodes()[0].data).toEqual(before[0].data)
    expect(useCanvasStore.getState().edges).toHaveLength(0)
    expect(useCanvasStore.getState().groups).toHaveLength(0)

    // 一次撤销移除整批、重做恢复整批
    useCanvasStore.getState().undo()
    expect(nodes().map((node) => node.id)).toEqual(['img-node'])
    expect(nodes()[0].data).toEqual(before[0].data)
    useCanvasStore.getState().redo()
    expect(nodes()).toHaveLength(4)

    // 已保存批次禁重复
    const again = await save(ctx, preview)
    expect(again.status).toBe('busy')
    expect(uploadImage).toHaveBeenCalledTimes(3)
  })

  it('双击/并发只跑一批：第二个调用立刻 busy，不重复上传', async () => {
    const ctx = readGridSplitContext('img-node')!
    const preview = previewOf(2, [0, 3])
    const [first, second] = await Promise.all([save(ctx, preview), save(ctx, preview)])

    expect([first.status, second.status].sort()).toEqual(['busy', 'saved'])
    expect(uploadImage).toHaveBeenCalledTimes(2)
    expect(nodes()).toHaveLength(3)
  })

  it('空选择：直接拒绝，一个请求都不发', async () => {
    const ctx = readGridSplitContext('img-node')!
    const preview = previewOf(2, [])
    const result = await save(ctx, preview)
    expect(result.status).toBe('rejected')
    expect(uploadImage).not.toHaveBeenCalled()
    expect(listModels).not.toHaveBeenCalled()
    expect(nodes()).toHaveLength(1)
    expect(claimPreview(preview)).toBe(true)
  })

  it('格子 PNG 非法（不是 PNG）：拒绝，零请求零写入，本批可重试', async () => {
    const ctx = readGridSplitContext('img-node')!
    const rects = gridCells(DIMS.width, DIMS.height, 2)
    const preview = createGridPreview({
      size: 2,
      selection: [0, 1],
      cells: [
        { index: 0, number: 1, width: rects[0].width, height: rects[0].height, blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }) },
        { index: 1, number: 2, width: rects[1].width, height: rects[1].height, blob: pngBlob() },
      ],
      seq: 1,
    })
    const result = await save(ctx, preview)
    expect(result.status).toBe('rejected')
    expect(uploadImage).not.toHaveBeenCalled()
    expect(listModels).not.toHaveBeenCalled()
    expect(nodes()).toHaveLength(1)
    expect(claimPreview(preview)).toBe(true)
  })

  it('格子尺寸与真几何不符（草稿来自别的图）：拒绝，不上传', async () => {
    const ctx = readGridSplitContext('img-node')!
    const preview = createGridPreview({
      size: 2,
      selection: [0],
      cells: [{ index: 0, number: 1, width: 1, height: 1, blob: pngBlob() }],
      seq: 1,
    })
    const result = await save(ctx, preview)
    expect(result.status).toBe('rejected')
    expect(uploadImage).not.toHaveBeenCalled()
  })

  it('模型目录读不出来：零上传零写入，本批可重试', async () => {
    vi.mocked(listModels).mockRejectedValueOnce(new ApiError('error', '目录服务不可用', 500))
    const ctx = readGridSplitContext('img-node')!
    const preview = previewOf(2, [0, 1])
    const result = await save(ctx, preview)

    expect(result.status).toBe('rejected')
    expect(result.message).toContain('模型目录')
    expect(uploadImage).not.toHaveBeenCalled()
    expect(nodes()).toHaveLength(1)
    expect(claimPreview(preview)).toBe(true)
  })

  it('源图归属本次已变（不在我名下 / 不是 image）：不上传', async () => {
    vi.mocked(validateAssets).mockResolvedValueOnce([{ id: 'asset-source', kind: 'video' }])
    const ctx = readGridSplitContext('img-node')!
    const preview = previewOf(2, [0, 1])
    const result = await save(ctx, preview)

    expect(result.status).toBe('rejected')
    expect(result.message).toContain('原图')
    expect(uploadImage).not.toHaveBeenCalled()
    expect(nodes()).toHaveLength(1)
  })
})

describe('部分上传 / 未知回执 / 取消：整批零插入，已上传资产保留', () => {
  it('第 2 张明确失败（400）：停止后续、零插入、明确已上传 1 张、终态不重传', async () => {
    vi.mocked(uploadImage)
      .mockReset()
      .mockResolvedValueOnce({ asset_id: 'asset-cell-1', kind: 'image', mime: 'image/png', bytes: 1, filename: 'a.png' })
      .mockRejectedValueOnce(new ApiError('too_large', '文件不能超过 10MB', 400))
      .mockResolvedValue({ asset_id: 'asset-cell-9', kind: 'image', mime: 'image/png', bytes: 1, filename: 'c.png' })
    const ctx = readGridSplitContext('img-node')!
    const preview = previewOf(3, [0, 1, 2])
    const result = await save(ctx, preview)

    expect(result.status).toBe('partial')
    expect(result.uploadedCount).toBe(1)
    expect(result.assetIds).toEqual(['asset-cell-1'])
    expect(result.message).toContain('素材中心')
    expect(result.message).toContain('1')
    // 只传了前两张，第三张没有再发
    expect(uploadImage).toHaveBeenCalledTimes(2)
    expect(nodes()).toHaveLength(1)
    expect(useCanvasStore.getState().canUndo).toBe(false)
    // 终态：不许再传一次
    expect(claimPreview(preview)).toBe(false)
    const again = await save(ctx, preview)
    expect(again.status).toBe('busy')
    expect(uploadImage).toHaveBeenCalledTimes(2)
  })

  it('第 1 张网络中断（未知）：整批锁住，0 插入，不自动重传', async () => {
    vi.mocked(uploadImage).mockRejectedValueOnce(new TypeError('Failed to fetch'))
    const ctx = readGridSplitContext('img-node')!
    const preview = previewOf(2, [0, 1])
    const result = await save(ctx, preview)

    expect(result.status).toBe('upload-unknown')
    expect(result.uploadedCount).toBe(0)
    expect(result.message).toContain('未知')
    expect(uploadImage).toHaveBeenCalledTimes(1)
    expect(nodes()).toHaveLength(1)
    expect(claimPreview(preview)).toBe(false)
  })

  it.each([500, 502, 504])('网关 %i：按结果未知处理，整批不插入、不重传', async (status) => {
    vi.mocked(uploadImage).mockRejectedValueOnce(new ApiError('error', `请求失败（${status}）`, status))
    const ctx = readGridSplitContext('img-node')!
    const preview = previewOf(2, [0, 1])
    const result = await save(ctx, preview)

    expect(result.status).toBe('upload-unknown')
    expect(result.message).toContain(String(status))
    expect(result.message).toContain('未知')
    expect(nodes()).toHaveLength(1)
    expect(claimPreview(preview)).toBe(false)
  })

  it('只有 0 成功且提交前拒绝可重试：第二次重跑同一批能成功', async () => {
    vi.mocked(uploadImage)
      .mockReset()
      .mockRejectedValueOnce(new ApiError('too_large', '文件不能超过 10MB', 413))
      .mockImplementation(async () => {
        uploadSeq += 1
        return { asset_id: `asset-retry-${uploadSeq}`, kind: 'image', mime: 'image/png', bytes: 1, filename: 'r.png' }
      })
    const ctx = readGridSplitContext('img-node')!
    const preview = previewOf(2, [0, 1])
    const first = await save(ctx, preview)
    expect(first.status).toBe('rejected')
    // 回到 fresh（可重试）；不要用 claimPreview 断言——它会把状态改成 saving
    expect(preview.state).toBe('fresh')

    const second = await save(ctx, preview)
    expect(second.status).toBe('saved')
    expect(nodes()).toHaveLength(3)
  })

  it('上传成功 2 张后关闭（取消）：停止后续上传、零插入、明确保留数量', async () => {
    let cancelled = false
    vi.mocked(uploadImage).mockImplementation(async () => {
      uploadSeq += 1
      if (uploadSeq === 2) cancelled = true
      return { asset_id: `asset-cell-${uploadSeq}`, kind: 'image', mime: 'image/png', bytes: 1, filename: 'x.png' }
    })
    const ctx = readGridSplitContext('img-node')!
    const preview = previewOf(3, [0, 1, 2, 3])
    const result = await save(ctx, preview, { isCancelled: () => cancelled })

    expect(result.status).toBe('aborted')
    expect(result.uploadedCount).toBe(2)
    expect(result.message).toContain('素材中心')
    expect(uploadImage).toHaveBeenCalledTimes(2)
    expect(nodes()).toHaveLength(1)
    expect(claimPreview(preview)).toBe(false)
  })

  it('上传前取消：一个请求都不发，本批回到可重试', async () => {
    const ctx = readGridSplitContext('img-node')!
    const preview = previewOf(2, [0, 1])
    const result = await save(ctx, preview, { isCancelled: () => true })

    expect(result.status).toBe('aborted')
    expect(uploadImage).not.toHaveBeenCalled()
    expect(nodes()).toHaveLength(1)
    expect(claimPreview(preview)).toBe(true)
  })

  it('最终归属复核缺一张：零插入、素材保留、终态', async () => {
    vi.mocked(validateAssets).mockImplementation(async (ids: string[]) => (
      ids.includes('asset-cell-2') ? [] : ids.map((id) => ({ id, kind: 'image' }))
    ))
    const ctx = readGridSplitContext('img-node')!
    const preview = previewOf(2, [0, 1])
    const result = await save(ctx, preview)

    expect(result.status).toBe('not-inserted')
    expect(result.uploadedCount).toBe(2)
    expect(result.message).toContain('素材中心')
    expect(nodes()).toHaveLength(1)
    expect(claimPreview(preview)).toBe(false)
  })

  it('新资产被认成别的类型：同样零插入', async () => {
    vi.mocked(validateAssets).mockImplementation(async (ids: string[]) => (
      ids.includes('asset-cell-1') ? [{ id: 'asset-cell-1', kind: 'video' }] : ids.map((id) => ({ id, kind: 'image' }))
    ))
    const ctx = readGridSplitContext('img-node')!
    const preview = previewOf(2, [0, 1])
    const result = await save(ctx, preview)
    expect(result.status).toBe('not-inserted')
    expect(nodes()).toHaveLength(1)
  })

  it('上传返回的资产 id 重复：零插入、终态（不让同一份资产被插两次）', async () => {
    vi.mocked(uploadImage).mockResolvedValue({
      asset_id: 'asset-dup', kind: 'image', mime: 'image/png', bytes: 1, filename: 'd.png',
    })
    const ctx = readGridSplitContext('img-node')!
    const preview = previewOf(2, [0, 1])
    const result = await save(ctx, preview)

    expect(result.status).toBe('not-inserted')
    expect(result.message).toContain('重复')
    expect(nodes()).toHaveLength(1)
    expect(claimPreview(preview)).toBe(false)
  })

  it('insert 被预算/落地校验拒绝：零写入、素材保留并说明数量', async () => {
    const spy = insertSpy().mockReturnValueOnce({ ok: false, added: 0, message: '画布节点数已达上限，未加入任何素材' })
    const ctx = readGridSplitContext('img-node')!
    const preview = previewOf(2, [0, 1])
    const result = await save(ctx, preview)

    expect(result.status).toBe('not-inserted')
    expect(result.uploadedCount).toBe(2)
    expect(result.message).toContain('画布节点数已达上限')
    expect(result.message).toContain('素材中心')
    expect(nodes()).toHaveLength(1)
    expect(claimPreview(preview)).toBe(false)
    spy.mockRestore()
  })
})

describe('每 await 之后的守卫：身份 / 导航 / 绑定 / 源节点', () => {
  it('读完目录后切画布：不再上传', async () => {
    vi.mocked(listModels).mockImplementationOnce(async () => {
      useProjectStore.setState({ canvasId: 'canvas-2' })
      return [IMAGE_MODEL]
    })
    const ctx = readGridSplitContext('img-node')!
    const preview = previewOf(2, [0, 1])
    const result = await save(ctx, preview)

    expect(result.status).toBe('aborted')
    expect(uploadImage).not.toHaveBeenCalled()
    expect(nodes()).toHaveLength(1)
  })

  it('源归属复核期间源图被替换：不再上传', async () => {
    vi.mocked(validateAssets).mockImplementationOnce(async (ids: string[]) => {
      useCanvasStore.setState({
        nodes: [{ ...sourceImage, data: { ...sourceImage.data, assetId: 'asset-source-2' } }],
      })
      return ids.map((id) => ({ id, kind: 'image' }))
    })
    const ctx = readGridSplitContext('img-node')!
    const preview = previewOf(2, [0, 1])
    const result = await save(ctx, preview)

    expect(result.status).toBe('aborted')
    expect(uploadImage).not.toHaveBeenCalled()
    expect(nodes()).toHaveLength(1)
  })

  it('第 1 张上传后换账号（token 原文变）：不再发第 2 张、零插入，已上传保留', async () => {
    vi.mocked(uploadImage).mockImplementationOnce(async () => {
      localStorage.setItem('huabu_token', 'token-b')
      return { asset_id: 'asset-cell-1', kind: 'image', mime: 'image/png', bytes: 1, filename: 'a.png' }
    })
    const ctx = readGridSplitContext('img-node')!
    const preview = previewOf(3, [0, 1, 2])
    const result = await save(ctx, preview)

    expect(result.status).toBe('aborted')
    expect(result.uploadedCount).toBe(1)
    expect(uploadImage).toHaveBeenCalledTimes(1)
    expect(nodes()).toHaveLength(1)
    expect(claimPreview(preview)).toBe(false)
  })

  it('新资产归属复核期间切画布：不插入', async () => {
    vi.mocked(validateAssets).mockImplementation(async (ids: string[]) => {
      if (ids.includes('asset-cell-1')) {
        useProjectStore.setState({ canvasId: 'canvas-9' })
      }
      return ids.map((id) => ({ id, kind: 'image' }))
    })
    const ctx = readGridSplitContext('img-node')!
    const preview = previewOf(2, [0, 1])
    const result = await save(ctx, preview)

    expect(result.status).toBe('not-inserted')
    expect(result.uploadedCount).toBe(2)
    expect(nodes()).toHaveLength(1)
  })

  it('绑定伪造（上下文来自另一张图）：零写', () => {
    const ctx = readGridSplitContext('img-node')!
    const forged = { ...ctx, binding: { ...ctx.binding, canvasId: 'canvas-x' } }
    expect(isGridSplitContextLive(forged)).toBe(false)
  })
})

describe('原事务保护与 API 面', () => {
  it('新目录会改写旧节点时：交给原事务拒绝，旧节点零改动、无历史', async () => {
    const oldText: CanvasNode = {
      id: 'text-old',
      type: 'text',
      position: { x: 0, y: 300 },
      data: { kind: 'text', title: '旧文案', status: 'succeeded', modelId: 'text-legacy' },
    }
    seedCanvas([sourceImage, oldText])
    useCanvasStore.setState({
      models: [{ id: 'text-legacy', provider: 'mock', display_name: '旧文本', kind: 'text', credit_rate: 1, supports_reference: false }],
      modelsLoaded: true,
    })
    vi.mocked(listModels).mockResolvedValue([
      IMAGE_MODEL,
      { id: 'text-new', provider: 'mock', display_name: '新文本', kind: 'text', credit_rate: 1, supports_reference: false },
    ])
    const before = nodes().map((node) => ({ id: node.id, data: { ...node.data } }))

    const ctx = readGridSplitContext('img-node')!
    const result = await save(ctx, previewOf(2, [0]))

    expect(result.status).toBe('not-inserted')
    expect(nodes().map((node) => ({ id: node.id, data: { ...node.data } }))).toEqual(before)
    expect(useCanvasStore.getState().canUndo).toBe(false)
  })

  it('新节点用本次新鲜目录的默认模型，不读 store 里过期的旧目录', async () => {
    useCanvasStore.setState({ models: [{ ...IMAGE_MODEL, id: 'img-stale' }], modelsLoaded: true })
    const ctx = readGridSplitContext('img-node')!
    await save(ctx, previewOf(2, [0]))
    expect(nodes()[1].data.modelId).toBe('img-cheap')
  })

  it('只用 uploadImage / validateAssets / listModels：不碰生成、不建连线、不加分组、不扣费字段', async () => {
    const ctx = readGridSplitContext('img-node')!
    await save(ctx, previewOf(3, [0, 4, 8]))

    expect(useCanvasStore.getState().edges).toHaveLength(0)
    expect(useCanvasStore.getState().groups).toHaveLength(0)
    for (const node of nodes()) {
      expect(node.data.taskId).toBeUndefined()
      expect((node.data as { credits?: unknown }).credits).toBeUndefined()
    }
    // 原图节点仍指向原来的资产，没有被改写/移动
    expect(nodes()[0]).toMatchObject({ id: 'img-node', position: { x: 0, y: 0 } })
    expect(nodes()[0].data.assetId).toBe('asset-source')
  })
})
