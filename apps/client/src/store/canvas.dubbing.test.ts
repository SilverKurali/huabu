import { beforeEach, describe, expect, it, vi } from 'vitest'

import { generate, saveCanvas, type ModelDto } from '@/api/client'
import { useProjectStore } from '@/project/store'
import { MAX_CANVAS_NODES } from './canvasBudget'
import {
  STORYBOARD_DUBBING_SPEAKER_LIMIT,
  STORYBOARD_DUBBING_TEXT_LIMIT,
  canvasBinding,
  useCanvasStore,
  type CanvasGroup,
  type CanvasNode,
  type StoryboardDubbingInput,
} from './canvas'

/**
 * R8 分镜配音的写入合同：**一次事务**里新建一个 audio 节点并加进本镜 memberIds。
 *
 * 这条测试只碰 store（不渲染窗口），因为要验的是"哪些情况下必须零写"：
 * 成员变了、跨组认领、已经有一个配音、原组忙、台词/模型/音色不合法、目录发布
 * 会改写旧节点、超预算、导航/会话/世代变化 —— 任何一条不满足都不许留半成品，
 * 也不许留一条空历史。
 */
vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  saveCanvas: vi.fn(),
  getCanvas: vi.fn(),
  uploadImage: vi.fn(),
  uploadAudio: vi.fn(),
  uploadVideo: vi.fn(),
  validateAssets: vi.fn(async () => []),
  generate: vi.fn(),
}))

vi.mock('./identity', async (original) => ({
  ...await original<typeof import('./identity')>(),
  currentIdentity: () => ({ server: 'http://test:8000', userId: 'user-a' }),
}))

const CATALOG: ModelDto[] = [
  {
    id: 'aud-a', provider: 'mock', display_name: '旁白模型', kind: 'audio',
    credit_rate: 2, supports_reference: false,
    voices: [{ id: 'v-calm', label: '沉稳' }, { id: 'v-bright', label: '清亮' }],
  },
  { id: 'aud-b', provider: 'mock', display_name: '便宜配音', kind: 'audio', credit_rate: 1, supports_reference: false },
  { id: 'model-image', provider: 'mock', display_name: '图片', kind: 'image', credit_rate: 1, supports_reference: true },
]

const IMAGE_PROMPT = '统一设定：雨夜巷口\n镜头：她停下脚步'
const VIDEO_PROMPT = '缓慢推进'
const IMAGE_Y = 60
const IMAGE_X = 40
const VIDEO_X = 480
const NODE_W = 350

const node = (
  id: string,
  kind: CanvasNode['data']['kind'],
  patch: Partial<CanvasNode['data']> = {},
  position = { x: 0, y: 0 },
): CanvasNode => ({ id, type: kind, position, data: { kind, title: id, status: 'idle', ...patch } })

const edge = (source: string, target: string) => ({ id: `edge-${source}-${target}`, source, target })
const group = (id: string, memberIds: string[], name = `镜头 ${id}`): CanvasGroup => ({
  id, name, x: 0, y: 0, w: 420, h: 440, memberIds,
})

function reset(patch: {
  nodes?: CanvasNode[]
  edges?: ReturnType<typeof edge>[]
  groups?: CanvasGroup[]
  models?: ModelDto[]
} = {}) {
  useCanvasStore.setState({
    nodes: patch.nodes ?? [
      node('img', 'image', { prompt: IMAGE_PROMPT, modelId: 'model-image' }, { x: IMAGE_X, y: IMAGE_Y }),
      node('vid', 'video', { prompt: VIDEO_PROMPT, modelId: 'model-video' }, { x: VIDEO_X, y: IMAGE_Y }),
    ],
    edges: patch.edges ?? [edge('img', 'vid')],
    groups: patch.groups ?? [group('g1', ['img', 'vid'])],
    canvasId: 'canvas', version: 3, viewport: { x: 0, y: 0, zoom: 1 },
    dirty: false, saveStatus: 'saved', saveError: '', saveAttempts: 0, conflict: null,
    conflictBackup: null, conflictResolution: null, draftStatus: 'idle', draftError: '',
    draftOffer: null, canUndo: false, canRedo: false, clipboard: null,
    models: patch.models ?? [], modelsLoaded: false,
  })
  useCanvasStore.getState().beginSession()
  useProjectStore.setState({ canvasId: 'canvas', projectId: 'project' })
}

const input = (patch: Partial<StoryboardDubbingInput> = {}): StoryboardDubbingInput => {
  const bind = canvasBinding()
  if (!bind) throw new Error('测试缺少画布绑定')
  return {
    binding: bind,
    groupId: 'g1',
    members: { image: 'img', video: 'vid' },
    text: '雨停之前，你先别走。',
    speaker: '小满',
    modelId: 'aud-a',
    voice: 'v-calm',
    validatedModels: CATALOG,
    ...patch,
  }
}

const save = (patch: Partial<StoryboardDubbingInput> = {}) =>
  useCanvasStore.getState().saveStoryboardDubbing(input(patch))

const audioNodes = () => useCanvasStore.getState().nodes.filter((n) => n.data.kind === 'audio')
const state = () => useCanvasStore.getState()
const nodesById = (id: string) => state().nodes.find((n) => n.id === id)

beforeEach(() => {
  localStorage.clear()
  vi.mocked(saveCanvas).mockReset().mockResolvedValue({
    canvas_id: 'canvas', name: '画布', version: 4, viewport: {}, nodes: [], edges: [], groups: [],
  } as never)
  vi.mocked(generate).mockReset()
  reset()
})

describe('新增配音：一个节点 + 一条成员关系、一条历史', () => {
  it('新 audio 节点是 idle 空壳：台词进 prompt、模型音色同一事务预填、不生成不扣费', () => {
    const before = { img: { ...nodesById('img')!.data }, vid: { ...nodesById('vid')!.data } }
    const result = save()
    expect(result.ok).toBe(true)
    if (!result.ok) return

    const added = state().nodes.find((n) => n.id === result.nodeId)!
    expect(added.type).toBe('audio')
    expect(added.data).toMatchObject({
      kind: 'audio',
      status: 'idle',
      prompt: '雨停之前，你先别走。',
      modelId: 'aud-a',
      voice: 'v-calm',
      title: '小满 · 配音',
    })
    // 只建空壳：没有任务、没有伪造产物、说话人绝不拼进朗读文本
    expect(added.data.taskId).toBeUndefined()
    expect(added.data.assetId).toBeUndefined()
    expect(added.data.prompt).not.toContain('小满')

    // 成员关系一次到位
    expect(state().groups).toEqual([{ ...group('g1', ['img', 'vid', result.nodeId]) }])
    // 原图/视频节点、边逐字段不变
    expect(nodesById('img')!.data).toEqual(before.img)
    expect(nodesById('vid')!.data).toEqual(before.vid)
    expect(state().edges).toEqual([edge('img', 'vid')])

    expect(generate).not.toHaveBeenCalled()
    expect(state().dirty).toBe(true)
  })

  it('新节点摆在本组原成员右侧（本组最右边界 + 间距），y 对齐图片节点', () => {
    const result = save()
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const added = state().nodes.find((n) => n.id === result.nodeId)!
    const right = Math.max(IMAGE_X + NODE_W, VIDEO_X + NODE_W)
    expect(added.position.x).toBe(right + 40)
    expect(added.position.y).toBe(IMAGE_Y)
  })

  it('一次撤销把节点和成员一起退回，一次重做一起恢复', () => {
    const result = save()
    expect(result.ok).toBe(true)
    if (!result.ok) return

    state().undo()
    expect(state().nodes).toHaveLength(2)
    expect(state().groups).toEqual([group('g1', ['img', 'vid'])])
    expect(state().canUndo).toBe(false)
    expect(state().canRedo).toBe(true)

    state().redo()
    expect(state().nodes).toHaveLength(3)
    expect(state().groups).toEqual([group('g1', ['img', 'vid', result.nodeId])])
  })

  it('仅图片的镜头也能加配音（不需要视频/连线）', () => {
    reset({
      nodes: [node('img', 'image', { prompt: IMAGE_PROMPT, modelId: 'model-image' })],
      edges: [],
      groups: [group('g1', ['img'])],
    })
    const result = save({ members: { image: 'img' } })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(state().groups[0].memberIds).toEqual(['img', result.nodeId])
  })

  it('发布本次复核过的目录，重挂面板不会再补写默认值', () => {
    expect(state().models).toEqual([])
    const result = save()
    expect(result.ok).toBe(true)
    expect(state().models).toEqual(CATALOG)
    expect(state().modelsLoaded).toBe(true)
  })

  it('没有音色的模型：不选音色就正常成功，且不写 voice（不编造）', () => {
    const result = save({ modelId: 'aud-b', voice: undefined })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const added = state().nodes.find((n) => n.id === result.nodeId)!
    expect(added.data.voice).toBeUndefined()
    expect(added.data.modelId).toBe('aud-b')
  })

  it('说话人按码点裁剪进标题，台词原样保存不截断', () => {
    const longText = '台'.repeat(STORYBOARD_DUBBING_TEXT_LIMIT)
    const result = save({ text: longText, speaker: '配'.repeat(STORYBOARD_DUBBING_SPEAKER_LIMIT + 10) })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const added = state().nodes.find((n) => n.id === result.nodeId)!
    expect(added.data.prompt).toBe(longText)
    expect(Array.from(added.data.title!).length).toBeGreaterThan(STORYBOARD_DUBBING_SPEAKER_LIMIT)
    expect(added.data.title!.startsWith('配'.repeat(STORYBOARD_DUBBING_SPEAKER_LIMIT))).toBe(true)
  })
})

describe('配音写入前的核对：任何一处不符都零写、无空历史', () => {
  it('台词为空或纯空白', () => {
    expect(save({ text: '' })).toMatchObject({ ok: false, reason: 'text' })
    expect(save({ text: ' \n\t ' })).toMatchObject({ ok: false, reason: 'text' })
    expect(audioNodes()).toEqual([])
    expect(state().canUndo).toBe(false)
  })

  it(`台词超过 ${STORYBOARD_DUBBING_TEXT_LIMIT} 码点`, () => {
    const result = save({ text: '台'.repeat(STORYBOARD_DUBBING_TEXT_LIMIT + 1) })
    expect(result).toMatchObject({ ok: false, reason: 'text' })
    expect(audioNodes()).toEqual([])
    expect(state().groups).toEqual([group('g1', ['img', 'vid'])])
  })

  it('模型不在本次复核的目录里', () => {
    expect(save({ modelId: 'aud-gone' })).toMatchObject({ ok: false, reason: 'model' })
    expect(audioNodes()).toEqual([])
    expect(state().models).toEqual([])
  })

  it('模型不是音频类型也不能凑合', () => {
    expect(save({ modelId: 'model-image' })).toMatchObject({ ok: false, reason: 'model' })
    expect(audioNodes()).toEqual([])
  })

  it('音色不属于所选模型', () => {
    expect(save({ voice: 'v-bright' }).ok).toBe(true)
    reset()
    expect(save({ voice: 'v-missing' })).toMatchObject({ ok: false, reason: 'model' })
    expect(audioNodes()).toEqual([])
  })

  it('曾明确选过的音色在复核目录里消失（该模型 voices 变空）：拒绝，不静默丢掉', () => {
    const shrunk = [{ ...CATALOG[0], voices: [] }, CATALOG[1]]
    const result = save({ validatedModels: shrunk, voice: 'v-calm' })
    expect(result).toMatchObject({ ok: false, reason: 'model' })
    expect(audioNodes()).toEqual([])
    expect(state().groups).toEqual([group('g1', ['img', 'vid'])])
    // 目录没有被发布，旧节点也没被顺手改写
    expect(state().models).toEqual([])
    expect(state().canUndo).toBe(false)
  })

  it('音色字段整个缺失也算失效（不只是空列表）', () => {
    const { voices: _omit, ...noVoices } = CATALOG[0]
    const result = save({ validatedModels: [noVoices, CATALOG[1]], voice: 'v-calm' })
    expect(result).toMatchObject({ ok: false, reason: 'model' })
    expect(audioNodes()).toEqual([])
  })

  it('模型有音色却没选音色：拒绝，不替用户猜一个', () => {
    expect(save({ modelId: 'aud-a', voice: undefined })).toMatchObject({ ok: false, reason: 'model' })
    expect(audioNodes()).toEqual([])
    expect(state().canUndo).toBe(false)
  })

  it('这一镜已经有配音节点：拒绝第二份', () => {
    reset({
      nodes: [
        node('img', 'image', { prompt: IMAGE_PROMPT }),
        node('aud0', 'audio', { prompt: '旧台词', modelId: 'aud-a', voice: 'v-calm' }),
      ],
      edges: [],
      groups: [group('g1', ['img', 'aud0'])],
    })
    const result = save({ members: { image: 'img', audio: 'aud0' } })
    expect(result).toMatchObject({ ok: false, reason: 'duplicate' })
    expect(audioNodes()).toHaveLength(1)
    expect(state().groups).toEqual([group('g1', ['img', 'aud0'])])
    expect(state().canUndo).toBe(false)
  })

  it('第一次加完后再提交（快照带上了 audio）仍然是 duplicate、不会出现第二个节点', () => {
    const first = save()
    expect(first.ok).toBe(true)
    if (!first.ok) return
    const second = save({ members: { image: 'img', video: 'vid', audio: first.nodeId } })
    expect(second).toMatchObject({ ok: false, reason: 'duplicate' })
    expect(audioNodes()).toHaveLength(1)
    expect(state().groups[0].memberIds).toEqual(['img', 'vid', first.nodeId])
  })

  it('分组成员变了（视频被移出）', () => {
    useCanvasStore.setState({ groups: [group('g1', ['img'])] })
    expect(save()).toMatchObject({ ok: false, reason: 'group' })
    expect(audioNodes()).toEqual([])
  })

  it('配音节点同时被另一个分组认领（歧义）', () => {
    useCanvasStore.setState({ groups: [group('g1', ['img', 'vid']), group('g2', ['img'])] })
    expect(save()).toMatchObject({ ok: false, reason: 'group' })
    expect(audioNodes()).toEqual([])
  })

  it('节点类型被换掉', () => {
    useCanvasStore.setState({
      nodes: [node('img', 'image', { prompt: IMAGE_PROMPT }), node('vid', 'audio', { prompt: VIDEO_PROMPT })],
    })
    expect(save()).toMatchObject({ ok: false, reason: 'node' })
    expect(audioNodes()).toHaveLength(1) // 只有那个被换类型的节点，没有新节点
    expect(state().groups).toEqual([group('g1', ['img', 'vid'])])
  })

  it('图片→视频连线被断开', () => {
    useCanvasStore.setState({ edges: [] })
    expect(save()).toMatchObject({ ok: false, reason: 'edge' })
    expect(audioNodes()).toEqual([])
  })

  it('原组任一成员正在生成时拒绝（视频在跑也算）', () => {
    useCanvasStore.setState({
      nodes: state().nodes.map((n) => (
        n.id === 'vid' ? { ...n, data: { ...n.data, status: 'running', taskId: 'task-v' } } : n
      )),
    })
    expect(save()).toMatchObject({ ok: false, reason: 'busy' })
    expect(audioNodes()).toEqual([])
  })

  it('节点数超上限时按合并后的画布拒绝', () => {
    const filler: CanvasNode[] = Array.from({ length: MAX_CANVAS_NODES - 2 }, (_, index) => (
      node(`filler-${index}`, 'image', {})
    ))
    useCanvasStore.setState({ nodes: [...state().nodes, ...filler] })
    expect(state().nodes).toHaveLength(MAX_CANVAS_NODES)
    const result = save()
    expect(result).toMatchObject({ ok: false, reason: 'budget' })
    expect(state().nodes).toHaveLength(MAX_CANVAS_NODES)
    expect(audioNodes()).toEqual([])
    expect(state().groups).toEqual([group('g1', ['img', 'vid'])])
  })

  it('发布新目录会改写已有节点的模型/音色时整批拒绝（R7 目录保护）', () => {
    const oldAudio = node('aud-old', 'audio', { prompt: '旧配音', modelId: 'gone-model', voice: 'v-old' })
    reset({ nodes: [...state().nodes, oldAudio] })
    const before = nodesById('aud-old')!.data
    const result = save()
    expect(result).toMatchObject({ ok: false, reason: 'catalog' })
    expect(audioNodes()).toHaveLength(1)
    expect(nodesById('aud-old')!.data).toEqual(before)
    expect(state().models).toEqual([])
    expect(state().groups).toEqual([group('g1', ['img', 'vid'])])
  })

  it('切到别的画布（导航目标已变）时拒绝', () => {
    const payload = input()
    useProjectStore.setState({ canvasId: 'canvas-2' })
    expect(state().saveStoryboardDubbing(payload)).toMatchObject({ ok: false, reason: 'navigation' })
    expect(audioNodes()).toEqual([])
  })

  it('同一张图上重新登录（世代变了）时拒绝', () => {
    const payload = input()
    state().beginSession()
    expect(state().saveStoryboardDubbing(payload)).toMatchObject({ ok: false, reason: 'binding' })
    expect(audioNodes()).toEqual([])
  })

  it('同一张图被重新装载（画布世代变了）时拒绝', () => {
    const payload = input()
    state().loadFromServer({
      canvas_id: 'canvas', name: '画布', version: 9, viewport: { x: 0, y: 0, zoom: 1 },
      nodes: [], edges: [], groups: [],
    } as never)
    expect(state().saveStoryboardDubbing(payload)).toMatchObject({ ok: false, reason: 'binding' })
  })
})

describe('已有配音的镜头：原提示词保存仍然工作', () => {
  it('带 audio 成员保存两个提示词成功，audio 节点一个字段都不动', () => {
    const first = save()
    expect(first.ok).toBe(true)
    if (!first.ok) return
    const audioBefore = nodesById(first.nodeId)!.data

    const bind = canvasBinding()!
    const result = state().saveStoryboardPrompts({
      binding: bind,
      groupId: 'g1',
      members: { image: 'img', video: 'vid', audio: first.nodeId },
      expected: { image: IMAGE_PROMPT, video: VIDEO_PROMPT },
      prompt: { image: '新的图片提示词', video: '新的视频提示词' },
    })
    expect(result).toEqual({ ok: true, changed: true })
    expect(nodesById('img')!.data.prompt).toBe('新的图片提示词')
    expect(nodesById('vid')!.data.prompt).toBe('新的视频提示词')
    expect(nodesById(first.nodeId)!.data).toEqual(audioBefore)
  })

  it('带了 audio 的成员快照必须精确：少/多一个 audio 都拒绝', () => {
    const first = save()
    expect(first.ok).toBe(true)
    if (!first.ok) return
    const bind = canvasBinding()!

    // 少 audio（旧窗口打开时还没有配音）→ 成员不一致
    expect(state().saveStoryboardPrompts({
      binding: bind,
      groupId: 'g1',
      members: { image: 'img', video: 'vid' },
      expected: { image: IMAGE_PROMPT, video: VIDEO_PROMPT },
      prompt: { image: '不该写进去', video: VIDEO_PROMPT },
    })).toMatchObject({ ok: false, reason: 'group' })
    expect(nodesById('img')!.data.prompt).toBe(IMAGE_PROMPT)

    // 多一个 audio（不是本组那个）→ 成员不一致
    expect(state().saveStoryboardPrompts({
      binding: bind,
      groupId: 'g1',
      members: { image: 'img', video: 'vid', audio: 'aud-x' },
      expected: { image: IMAGE_PROMPT, video: VIDEO_PROMPT },
      prompt: { image: '不该写进去', video: VIDEO_PROMPT },
    })).toMatchObject({ ok: false, reason: 'group' })
    expect(nodesById('img')!.data.prompt).toBe(IMAGE_PROMPT)
  })

  it('配音在生成中时原提示词保存也拒绝（原组忙）', () => {
    const first = save()
    expect(first.ok).toBe(true)
    if (!first.ok) return
    useCanvasStore.setState({
      nodes: state().nodes.map((n) => (
        n.id === first.nodeId ? { ...n, data: { ...n.data, status: 'running', taskId: 'task-aud' } } : n
      )),
    })
    const bind = canvasBinding()!
    expect(state().saveStoryboardPrompts({
      binding: bind,
      groupId: 'g1',
      members: { image: 'img', video: 'vid', audio: first.nodeId },
      expected: { image: IMAGE_PROMPT, video: VIDEO_PROMPT },
      prompt: { image: '不该写进去', video: VIDEO_PROMPT },
    })).toMatchObject({ ok: false, reason: 'busy' })
    expect(nodesById('img')!.data.prompt).toBe(IMAGE_PROMPT)
  })
})
