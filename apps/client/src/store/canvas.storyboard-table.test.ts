import { beforeEach, describe, expect, it, vi } from 'vitest'

import { saveCanvas } from '@/api/client'
import { useProjectStore } from '@/project/store'
import { MAX_SAVE_BYTES } from './canvasBudget'
import { canvasBinding, useCanvasStore, type CanvasGroup, type CanvasNode } from './canvas'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  saveCanvas: vi.fn(),
  getCanvas: vi.fn(),
  uploadImage: vi.fn(),
  uploadAudio: vi.fn(),
  uploadVideo: vi.fn(),
  validateAssets: vi.fn(async () => []),
}))

vi.mock('./identity', async (original) => ({
  ...await original<typeof import('./identity')>(),
  currentIdentity: () => ({ server: 'http://test:8000', userId: 'user-a' }),
}))

const node = (
  id: string,
  kind: CanvasNode['data']['kind'],
  patch: Partial<CanvasNode['data']> = {},
  position = { x: 0, y: 0 },
): CanvasNode => ({
  id,
  type: kind,
  position,
  data: { kind, title: id, status: 'idle', ...patch },
})

const edge = (source: string, target: string) => ({ id: `edge-${source}-${target}`, source, target })

const group = (id: string, memberIds: string[], name = `镜头 ${id}`): CanvasGroup => ({
  id, name, x: 0, y: 0, w: 420, h: 440, memberIds,
})

/** 一图一视频的镜头组：图片节点带统一设定长文本，视频节点带运动描述 */
const IMAGE_PROMPT = '统一设定：胶片颗粒、低饱和、雨夜巷口；人物：小满\n镜头：她停下脚步，把伞收了起来'
const VIDEO_PROMPT = '缓慢推进，雨水打在伞面上'

function reset(patch: {
  nodes?: CanvasNode[]
  edges?: ReturnType<typeof edge>[]
  groups?: CanvasGroup[]
} = {}) {
  const nodes = patch.nodes ?? [
    node('img', 'image', { prompt: IMAGE_PROMPT, modelId: 'model-image', refAssetIds: ['ref-1'] }, { x: 40, y: 60 }),
    node('vid', 'video', { prompt: VIDEO_PROMPT, modelId: 'model-video' }, { x: 480, y: 60 }),
  ]
  const edges = patch.edges ?? [edge('img', 'vid')]
  const groups = patch.groups ?? [group('g1', ['img', 'vid'])]
  useCanvasStore.setState({
    nodes, edges, groups, canvasId: 'canvas', version: 3, viewport: { x: 0, y: 0, zoom: 1 },
    dirty: false, saveStatus: 'saved', saveError: '', saveAttempts: 0, conflict: null,
    conflictBackup: null, conflictResolution: null, draftStatus: 'idle', draftError: '',
    draftOffer: null, canUndo: false, canRedo: false, clipboard: null,
    models: [], modelsLoaded: false,
  })
  // 历史与世代在 beginSession 时重置
  useCanvasStore.getState().beginSession()
  useProjectStore.setState({ canvasId: 'canvas', projectId: 'project' })
}

type PromptPatch = {
  groupId?: string
  members?: { image: string; video?: string }
  expected?: { image: string; video?: string }
  prompt?: { image: string; video?: string }
}

const input = (patch: PromptPatch = {}) => {
  const bind = canvasBinding()
  if (!bind) throw new Error('测试缺少画布绑定')
  return {
    binding: bind,
    groupId: 'g1',
    members: { image: 'img', video: 'vid' },
    expected: { image: IMAGE_PROMPT, video: VIDEO_PROMPT },
    prompt: { image: '新的图片提示词（含统一设定）', video: '新的视频提示词' },
    ...patch,
  }
}

const save = (patch: PromptPatch = {}) =>
  useCanvasStore.getState().saveStoryboardPrompts(input(patch))

const promptsOf = () => {
  const nodes = useCanvasStore.getState().nodes
  return {
    image: nodes.find((n) => n.id === 'img')?.data.prompt,
    video: nodes.find((n) => n.id === 'vid')?.data.prompt,
  }
}

beforeEach(() => {
  localStorage.clear()
  vi.mocked(saveCanvas).mockReset().mockResolvedValue({
    canvas_id: 'canvas', name: '画布', version: 4, viewport: {}, nodes: [], edges: [], groups: [],
  } as never)
  reset()
})

describe('分镜表原子保存：一行两个提示词', () => {
  it('一次写入图片与视频提示词，并且只留一条历史（撤销/重做各一次）', () => {
    const result = save()
    expect(result).toEqual({ ok: true, changed: true })
    expect(promptsOf()).toEqual({ image: '新的图片提示词（含统一设定）', video: '新的视频提示词' })
    expect(useCanvasStore.getState().dirty).toBe(true)

    useCanvasStore.getState().undo()
    expect(promptsOf()).toEqual({ image: IMAGE_PROMPT, video: VIDEO_PROMPT })
    expect(useCanvasStore.getState().canUndo).toBe(false)
    expect(useCanvasStore.getState().canRedo).toBe(true)

    useCanvasStore.getState().redo()
    expect(promptsOf()).toEqual({ image: '新的图片提示词（含统一设定）', video: '新的视频提示词' })
  })

  it('保留模型、参考图、任务、素材、位置与分组连线等所有其他字段', () => {
    useCanvasStore.setState({
      nodes: [
        node('img', 'image', {
          prompt: IMAGE_PROMPT, modelId: 'model-image', refAssetIds: ['ref-1'],
          assetId: 'asset-image', status: 'succeeded',
        }, { x: 40, y: 60 }),
        node('vid', 'video', {
          prompt: VIDEO_PROMPT, modelId: 'model-video', assetId: 'asset-video', status: 'succeeded',
        }, { x: 480, y: 60 }),
      ],
    })
    expect(save().ok).toBe(true)
    const state = useCanvasStore.getState()
    const image = state.nodes.find((n) => n.id === 'img')!
    const video = state.nodes.find((n) => n.id === 'vid')!
    expect(image.data).toMatchObject({
      kind: 'image', modelId: 'model-image', refAssetIds: ['ref-1'],
      assetId: 'asset-image', status: 'succeeded',
    })
    expect(image.position).toEqual({ x: 40, y: 60 })
    expect(video.data).toMatchObject({
      modelId: 'model-video', assetId: 'asset-video', status: 'succeeded',
    })
    expect(video.position).toEqual({ x: 480, y: 60 })
    expect(state.groups).toEqual([group('g1', ['img', 'vid'])])
    expect(state.edges).toEqual([edge('img', 'vid')])
  })

  it('仅图片的镜头只写图片提示词', () => {
    reset({ nodes: [node('img', 'image', { prompt: IMAGE_PROMPT })], edges: [], groups: [group('g1', ['img'])] })
    const result = save({
      members: { image: 'img' },
      expected: { image: IMAGE_PROMPT },
      prompt: { image: '只改图片' },
    })
    expect(result).toEqual({ ok: true, changed: true })
    expect(promptsOf()).toEqual({ image: '只改图片', video: undefined })
  })

  it('内容没有变化时不写、也不产生历史', () => {
    const result = save({ prompt: { image: IMAGE_PROMPT, video: VIDEO_PROMPT } })
    expect(result).toEqual({ ok: true, changed: false })
    expect(useCanvasStore.getState().canUndo).toBe(false)
    expect(useCanvasStore.getState().dirty).toBe(false)
  })

  it('超长中文提示词按原样完整写入（不截断、不拆解）', () => {
    const long = `统一设定：${'雨夜巷口的霓虹与湿地面反光，'.repeat(400)}\n镜头：她回头`
    expect(save({ prompt: { image: long, video: VIDEO_PROMPT } }).ok).toBe(true)
    expect(promptsOf().image).toBe(long)
  })

  it('保存后清掉输入合并窗口：紧接着在节点里改同一个 prompt 会另起一条历史', () => {
    useCanvasStore.getState().updateNodeData('img', { prompt: '画布上手改 A' })
    expect(useCanvasStore.getState().canUndo).toBe(true)

    expect(save({ expected: { image: '画布上手改 A', video: VIDEO_PROMPT } }).ok).toBe(true)

    // 1.5 秒内的连续输入：若合并窗口没被清掉，这一步不会入栈
    useCanvasStore.getState().updateNodeData('img', { prompt: '画布上手改 B' })
    expect(promptsOf().image).toBe('画布上手改 B')

    useCanvasStore.getState().undo()
    expect(promptsOf()).toEqual({ image: '新的图片提示词（含统一设定）', video: '新的视频提示词' })
    useCanvasStore.getState().undo()
    expect(promptsOf()).toEqual({ image: '画布上手改 A', video: VIDEO_PROMPT })
  })
})

describe('保存前核对：任何一处不符都零写入', () => {
  it('分组成员变了（视频被移出分组）', () => {
    useCanvasStore.setState({ groups: [group('g1', ['img'])] })
    const result = save()
    expect(result).toMatchObject({ ok: false, reason: 'group' })
    expect(promptsOf()).toEqual({ image: IMAGE_PROMPT, video: VIDEO_PROMPT })
    expect(useCanvasStore.getState().canUndo).toBe(false)
  })

  it('节点类型被换掉', () => {
    useCanvasStore.setState({
      nodes: [
        node('img', 'image', { prompt: IMAGE_PROMPT }),
        node('vid', 'image', { prompt: VIDEO_PROMPT }),
      ],
    })
    const result = save()
    expect(result).toMatchObject({ ok: false, reason: 'node' })
    expect(promptsOf()).toEqual({ image: IMAGE_PROMPT, video: VIDEO_PROMPT })
  })

  it('图片→视频连线被断开', () => {
    useCanvasStore.setState({ edges: [] })
    const result = save()
    expect(result).toMatchObject({ ok: false, reason: 'edge' })
    expect(promptsOf()).toEqual({ image: IMAGE_PROMPT, video: VIDEO_PROMPT })
  })

  it('提示词已在别处被改：拒绝覆盖外部修改并保留对方内容', () => {
    useCanvasStore.setState({
      nodes: useCanvasStore.getState().nodes.map((n) => (
        n.id === 'img' ? { ...n, data: { ...n.data, prompt: '别处刚改过' } } : n
      )),
    })
    const result = save()
    expect(result).toMatchObject({ ok: false, reason: 'snapshot' })
    expect(promptsOf().image).toBe('别处刚改过')
  })

  it('节点正在生成（taskId/queued/running）时拒绝写入', () => {
    useCanvasStore.setState({
      nodes: useCanvasStore.getState().nodes.map((n) => (
        n.id === 'vid' ? { ...n, data: { ...n.data, status: 'running', taskId: 'task-9' } } : n
      )),
    })
    const result = save()
    expect(result).toMatchObject({ ok: false, reason: 'busy' })
    expect(promptsOf()).toEqual({ image: IMAGE_PROMPT, video: VIDEO_PROMPT })
    expect(useCanvasStore.getState().canUndo).toBe(false)
  })

  it('中文超长提示词越过保存上限时拒绝（按 UTF-8 字节算）', () => {
    const huge = '中'.repeat(Math.ceil(MAX_SAVE_BYTES / 3) + 10_000)
    // 码元数没超，但 UTF-8 字节数超了：预算必须按真实字节判断
    expect(huge.length).toBeLessThan(MAX_SAVE_BYTES)
    const result = save({ prompt: { image: huge, video: VIDEO_PROMPT } })
    expect(result).toMatchObject({ ok: false, reason: 'budget' })
    expect(promptsOf().image).toBe(IMAGE_PROMPT)
    expect(useCanvasStore.getState().canUndo).toBe(false)
  })

  it('切到别的画布（导航目标与画布 store 都换了）时拒绝', () => {
    const payload = input()
    useCanvasStore.setState({ canvasId: 'canvas-2' })
    useProjectStore.setState({ canvasId: 'canvas-2' })
    const result = useCanvasStore.getState().saveStoryboardPrompts(payload)
    expect(result).toMatchObject({ ok: false, reason: 'navigation' })
    expect(promptsOf()).toEqual({ image: IMAGE_PROMPT, video: VIDEO_PROMPT })
  })

  it('同一张图上重新登录（世代变了）时拒绝', () => {
    const payload = input()
    // beginSession 让会话世代 +1：画布没变，但旧绑定的写入必须作废
    useCanvasStore.getState().beginSession()
    const result = useCanvasStore.getState().saveStoryboardPrompts(payload)
    expect(result).toMatchObject({ ok: false, reason: 'binding' })
    expect(promptsOf()).toEqual({ image: IMAGE_PROMPT, video: VIDEO_PROMPT })
  })

  it('导航目标已换画布、旧图还没卸载的间隙也拒绝', () => {
    // project/store 先改 canvasId，画布 store 仍是旧图：canvasId 比对必须能拦住
    useProjectStore.setState({ canvasId: 'canvas-2' })
    const result = save()
    expect(result).toMatchObject({ ok: false, reason: 'navigation' })
    expect(promptsOf()).toEqual({ image: IMAGE_PROMPT, video: VIDEO_PROMPT })
    expect(useCanvasStore.getState().canUndo).toBe(false)
  })

  it('镜头节点被另一个分组也认领时拒绝（store 自己挡，不靠界面）', () => {
    // g1 一点没变，外部新建了 g2 也认领同一个图片节点：这张图上的"镜头"已经歧义
    useCanvasStore.setState({ groups: [group('g1', ['img', 'vid']), group('g2', ['img'])] })
    const result = save()
    expect(result).toMatchObject({ ok: false, reason: 'group' })
    expect(promptsOf()).toEqual({ image: IMAGE_PROMPT, video: VIDEO_PROMPT })
    expect(useCanvasStore.getState().canUndo).toBe(false)
  })

  it('分组已被删除', () => {
    useCanvasStore.setState({ groups: [] })
    expect(save()).toMatchObject({ ok: false, reason: 'group' })
  })
})
