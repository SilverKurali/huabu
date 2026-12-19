import { beforeEach, describe, expect, it } from 'vitest'

import type { ModelDto, OwnedAssetMeta } from '@/api/client'
import { canvasBinding, useCanvasStore, type CanvasGroup, type CanvasNode } from '@/store/canvas'
import { currentToken } from '@/store/identity'

import {
  AUDIO_BATCH_LIMIT,
  buildAudioBatchPlan,
  compareAudioBatchSnapshot,
  deriveAudioBatchSnapshot,
  planAudioBatch,
  validateAudioBatchSelection,
  type AudioBatchContext,
  type AudioBatchItem,
  type AudioBatchPlanInput,
  type AudioBatchSnapshot,
} from './audioBatch'

/**
 * 分镜配音批量生成的纯规划（R14）。
 *
 * 本轮边界（builder-check 已定）：server worker 朗读的是 `upstream_text or prompt`，
 * 所以批量**只处理无任何入边、无任何手动引用**的独立台词配音 —— 否则用户确认时
 * 看到的台词与实际听到的内容可能不是一回事。这里逐条钉住这条边界，以及
 * "无 audio 不自动造节点""默认只勾无产物""音色以真实目录为准"这些承诺。
 */

const tokenFor = (sub: string) => [
  btoa(JSON.stringify({ alg: 'none', typ: 'JWT' })),
  btoa(JSON.stringify({ sub })).replace(/=+$/, ''),
  'sig',
].join('.')

const imageModel = (patch: Partial<ModelDto> = {}): ModelDto => ({
  uid: 'uid-image-a',
  id: 'image-a',
  provider: 'prov',
  display_name: '图片模型 A',
  kind: 'image',
  credit_rate: 3,
  supports_reference: true,
  ...patch,
})

/** 真实目录里的配音模型：有两个真音色 */
const audioModel = (patch: Partial<ModelDto> = {}): ModelDto => ({
  uid: 'uid-audio-a',
  id: 'audio-a',
  provider: 'prov',
  display_name: '配音模型 A',
  kind: 'audio',
  credit_rate: 2,
  supports_reference: false,
  voices: [
    { id: 'v-male', label: '男声·沉稳' },
    { id: 'v-female', label: '女声·清亮' },
  ],
  ...patch,
})

/** 目录里没有音色列表的配音模型：不许编造音色 */
const plainAudioModel = (patch: Partial<ModelDto> = {}): ModelDto => ({
  uid: 'uid-audio-plain',
  id: 'audio-plain',
  provider: 'prov',
  display_name: '配音模型 无音色',
  kind: 'audio',
  credit_rate: 1,
  supports_reference: false,
  voices: [],
  ...patch,
})

const node = (
  id: string,
  kind: CanvasNode['data']['kind'],
  patch: Partial<CanvasNode['data']> = {},
  position = { x: 0, y: 0 },
): CanvasNode => ({ id, type: kind, position, data: { kind, title: id, status: 'idle', ...patch } })

const group = (id: string, memberIds: string[], position = { x: 0, y: 0 }): CanvasGroup => ({
  id, name: `镜头 ${id}`, x: position.x, y: position.y, w: 420, h: 440, memberIds,
})

/** 每个镜头一张图（合法镜头必须有恰好 1 个图片节点），可选一个音频节点 */
const shot = (
  index: number,
  audio: Partial<CanvasNode['data']> | null,
  imagePatch: Partial<CanvasNode['data']> = {},
): { nodes: CanvasNode[]; group: CanvasGroup } => {
  const y = index * 200
  const nodes: CanvasNode[] = [
    node(`img-${index}`, 'image', {
      prompt: `第 ${index} 镜画面`, modelId: 'uid-image-a',
      assetId: `asset-img-${index}`, status: 'succeeded', ...imagePatch,
    }, { x: 0, y }),
  ]
  if (audio) {
    nodes.push(node(`aud-${index}`, 'audio', {
      prompt: `第 ${index} 镜台词`, modelId: 'uid-audio-a', voice: 'v-male', ...audio,
    }, { x: 400, y }))
  }
  return {
    nodes,
    group: group(`g-${index}`, audio ? [`img-${index}`, `aud-${index}`] : [`img-${index}`], { x: 0, y }),
  }
}

type Seed = {
  nodes?: CanvasNode[]
  edges?: { id: string; source: string; target: string }[]
  groups?: CanvasGroup[]
  models?: ModelDto[]
  credits?: number
  freeCredits?: number
}

const BASE_NODES: CanvasNode[] = [
  node('img-1', 'image', {
    prompt: '第一镜画面', modelId: 'uid-image-a', assetId: 'asset-img-1', status: 'succeeded',
  }, { x: 0, y: 0 }),
  node('aud-1', 'audio', {
    prompt: '第一镜台词', modelId: 'uid-audio-a', voice: 'v-male', // 无产物 → 默认勾选
  }, { x: 400, y: 0 }),
  node('img-2', 'image', {
    prompt: '第二镜画面', modelId: 'uid-image-a', assetId: 'asset-img-2', status: 'succeeded',
  }, { x: 0, y: 200 }),
  node('aud-2', 'audio', {
    prompt: '第二镜台词', modelId: 'uid-audio-a', voice: 'v-female',
    assetId: 'old-audio-2', status: 'succeeded', // 已有音频 → 必须显式勾选
  }, { x: 400, y: 200 }),
  // g-3：配音节点有上游正文入边（text → audio）→ 禁选
  node('img-3', 'image', {
    prompt: '第三镜画面', modelId: 'uid-image-a', assetId: 'asset-img-3', status: 'succeeded',
  }, { x: 0, y: 400 }),
  node('txt-3', 'text', { prompt: '上游旁白', modelId: 'uid-text', assetId: 'asset-txt-3', status: 'succeeded' }, { x: 800, y: 400 }),
  node('aud-3', 'audio', { prompt: '第三镜台词', modelId: 'uid-audio-a', voice: 'v-male' }, { x: 400, y: 400 }),
  // g-4：配音节点有手动引用 → 同样会被服务端当成正文 → 禁选
  node('img-4', 'image', {
    prompt: '第四镜画面', modelId: 'uid-image-a', assetId: 'asset-img-4', status: 'succeeded',
  }, { x: 0, y: 600 }),
  node('aud-4', 'audio', {
    prompt: '第四镜台词', modelId: 'uid-audio-a', voice: 'v-male', refAssetIds: ['asset-txt-4'],
  }, { x: 400, y: 600 }),
  // g-5：没有配音节点 → 列出但不可选，绝不自动创建
  node('img-5', 'image', {
    prompt: '第五镜画面', modelId: 'uid-image-a', assetId: 'asset-img-5', status: 'succeeded',
  }, { x: 0, y: 800 }),
  // g-6：台词为空
  node('img-6', 'image', {
    prompt: '第六镜画面', modelId: 'uid-image-a', assetId: 'asset-img-6', status: 'succeeded',
  }, { x: 0, y: 1000 }),
  node('aud-6', 'audio', { prompt: '   ', modelId: 'uid-audio-a', voice: 'v-male' }, { x: 400, y: 1000 }),
  // g-7：台词超过 2000 码点
  node('img-7', 'image', {
    prompt: '第七镜画面', modelId: 'uid-image-a', assetId: 'asset-img-7', status: 'succeeded',
  }, { x: 0, y: 1200 }),
  node('aud-7', 'audio', { prompt: '字'.repeat(2001), modelId: 'uid-audio-a', voice: 'v-male' }, { x: 400, y: 1200 }),
  // g-8：节点上的音色不在真实目录里
  node('img-8', 'image', {
    prompt: '第八镜画面', modelId: 'uid-image-a', assetId: 'asset-img-8', status: 'succeeded',
  }, { x: 0, y: 1400 }),
  node('aud-8', 'audio', { prompt: '第八镜台词', modelId: 'uid-audio-a', voice: 'v-ghost' }, { x: 400, y: 1400 }),
  // g-9：模型不是配音模型
  node('img-9', 'image', {
    prompt: '第九镜画面', modelId: 'uid-image-a', assetId: 'asset-img-9', status: 'succeeded',
  }, { x: 0, y: 1600 }),
  node('aud-9', 'audio', { prompt: '第九镜台词', modelId: 'uid-image-a', voice: 'v-male' }, { x: 400, y: 1600 }),
  // g-10：模型没有音色目录，节点上却存着旧音色
  node('img-10', 'image', {
    prompt: '第十镜画面', modelId: 'uid-image-a', assetId: 'asset-img-10', status: 'succeeded',
  }, { x: 0, y: 1800 }),
  node('aud-10', 'audio', { prompt: '第十镜台词', modelId: 'uid-audio-plain', voice: 'v-male' }, { x: 400, y: 1800 }),
  // g-11：配音正在生成中
  node('img-11', 'image', {
    prompt: '第十一镜画面', modelId: 'uid-image-a', assetId: 'asset-img-11', status: 'succeeded',
  }, { x: 0, y: 2000 }),
  node('aud-11', 'audio', {
    prompt: '第十一镜台词', modelId: 'uid-audio-a', voice: 'v-male', status: 'running', taskId: 'task-aud-11',
  }, { x: 400, y: 2000 }),
]

const BASE_GROUPS: CanvasGroup[] = [
  group('g-1', ['img-1', 'aud-1'], { x: 0, y: 0 }),
  group('g-2', ['img-2', 'aud-2'], { x: 0, y: 200 }),
  group('g-3', ['img-3', 'aud-3'], { x: 0, y: 400 }),
  group('g-4', ['img-4', 'aud-4'], { x: 0, y: 600 }),
  group('g-5', ['img-5'], { x: 0, y: 800 }),
  group('g-6', ['img-6', 'aud-6'], { x: 0, y: 1000 }),
  group('g-7', ['img-7', 'aud-7'], { x: 0, y: 1200 }),
  group('g-8', ['img-8', 'aud-8'], { x: 0, y: 1400 }),
  group('g-9', ['img-9', 'aud-9'], { x: 0, y: 1600 }),
  group('g-10', ['img-10', 'aud-10'], { x: 0, y: 1800 }),
  group('g-11', ['img-11', 'aud-11'], { x: 0, y: 2000 }),
]

const BASE_EDGES = [{ id: 'e-3', source: 'txt-3', target: 'aud-3' }]

function seed(patch: Seed = {}) {
  useCanvasStore.setState({
    nodes: patch.nodes ?? BASE_NODES,
    edges: patch.edges ?? BASE_EDGES,
    groups: patch.groups ?? BASE_GROUPS,
    canvasId: 'canvas-1',
    version: 3,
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
    models: patch.models ?? [imageModel(), audioModel(), plainAudioModel(), {
      uid: 'uid-text', id: 'text-a', provider: 'prov', display_name: '文本模型',
      kind: 'text', credit_rate: 1, supports_reference: false,
    }],
    modelsLoaded: true,
    credits: patch.credits ?? 100,
    freeCredits: patch.freeCredits ?? 0,
  })
  useCanvasStore.getState().beginSession()
}

function context(overrides: Partial<AudioBatchContext> = {}): AudioBatchContext {
  const state = useCanvasStore.getState()
  return {
    nodes: state.nodes,
    edges: state.edges,
    groups: state.groups,
    models: state.models,
    credits: state.credits,
    freeCredits: state.freeCredits,
    ...overrides,
  }
}

const itemOf = (items: readonly AudioBatchItem[], groupId: string): AudioBatchItem => {
  const found = items.find((item) => item.groupId === groupId)
  if (!found) throw new Error(`候选里没有 ${groupId}`)
  return found
}

const ownedOf = (state: ReturnType<typeof useCanvasStore.getState>): OwnedAssetMeta[] => {
  const out: OwnedAssetMeta[] = []
  for (const one of state.nodes) {
    if (!one.data.assetId) continue
    out.push({ id: one.data.assetId, kind: one.data.kind === 'transcribe' ? 'text' : one.data.kind })
  }
  return out
}

function buildPlan(
  selected: readonly string[] = ['g-1'],
  patch: Partial<AudioBatchPlanInput> = {},
): ReturnType<typeof buildAudioBatchPlan> {
  const ctx = context()
  const table = planAudioBatch(ctx)
  const chosen = table.items.filter((item) => selected.includes(item.groupId))
  const binding = canvasBinding()
  if (!binding) throw new Error('测试需要真实画布绑定')
  return buildAudioBatchPlan({
    context: ctx,
    items: chosen,
    binding,
    token: currentToken(),
    navigation: 'canvas-1',
    freshModels: ctx.models,
    ownedAssets: ownedOf(useCanvasStore.getState()),
    balances: { credits: ctx.credits, freeCredits: ctx.freeCredits },
    ...patch,
  })
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('huabu_token', tokenFor('user-a'))
  localStorage.setItem('huabu_server', 'http://test:8000')
  seed()
})

describe('候选：谁能批量生成配音', () => {
  it('默认只勾"没有音频产物、现在可执行"的镜头；已有音频的必须显式勾选', () => {
    const table = planAudioBatch(context())
    expect(table.defaultSelected).toEqual(['g-1'])
    const existing = itemOf(table.items, 'g-2')
    expect(existing.selectable).toBe(true)
    expect(existing.defaultSelected).toBe(false)
    expect(existing.hasAsset).toBe(true)
  })

  it('每镜显示真实模型/音色/价格/状态与台词预览（不拼说话人）', () => {
    const table = planAudioBatch(context())
    const first = itemOf(table.items, 'g-1')
    expect(first.model?.displayName).toBe('配音模型 A')
    expect(first.voiceText).toBe('男声·沉稳')
    expect(first.priceLabel).toContain('2')
    expect(first.wallet).toBe('paid')
    expect(first.status).toBe('idle')
    // 台词是节点已保存的 prompt 原文
    expect(first.prompt).toBe('第一镜台词')
    expect(first.snapshot?.prompt).toBe('第一镜台词')
  })

  it('说话人只进节点标题，绝不拼进朗读正文', () => {
    useCanvasStore.getState().updateNodeData('aud-1', { title: '张三 · 配音' })
    const table = planAudioBatch(context())
    const first = itemOf(table.items, 'g-1')
    expect(first.prompt).toBe('第一镜台词')
    expect(first.snapshot?.prompt).toBe('第一镜台词')
  })

  it('没有配音节点的镜头照样列出，但明确禁选且说明不会自动创建', () => {
    const table = planAudioBatch(context())
    const noAudio = itemOf(table.items, 'g-5')
    expect(noAudio.audioNodeId).toBeNull()
    expect(noAudio.selectable).toBe(false)
    expect(noAudio.blockedReason).toContain('没有配音节点')
    expect(noAudio.blockedReason).toContain('不会自动创建')
    expect(noAudio.snapshot).toBeNull()
  })

  it('配音节点有上游文字入边：禁选，并引导到原配音节点确认（不自动删引用）', () => {
    const table = planAudioBatch(context())
    const blocked = itemOf(table.items, 'g-3')
    expect(blocked.selectable).toBe(false)
    expect(blocked.hasBodyReference).toBe(true)
    // 面向用户的文案：说清"这段配音不是独立台词"、去哪确认，不用实现术语
    expect(blocked.blockedReason).toContain('上游文字')
    expect(blocked.blockedReason).toContain('原配音节点')
    expect(blocked.blockedReason).toContain('移除引用')
    expect(blocked.blockedReason).not.toContain('服务端')
    // 快照里也如实留着这条入边：执行器不可能把它当成"独立台词"
    expect(blocked.snapshot?.inboundSourceIds).toEqual(['txt-3'])
  })

  it('配音节点有手动引用：同样禁选（服务端会用引用正文朗读）', () => {
    const table = planAudioBatch(context())
    const blocked = itemOf(table.items, 'g-4')
    expect(blocked.selectable).toBe(false)
    expect(blocked.hasBodyReference).toBe(true)
    expect(blocked.blockedReason).toContain('引用素材')
    expect(blocked.snapshot?.manualRefIds).toEqual(['asset-txt-4'])
  })

  it('台词为空或超过 2000 码点：禁选并说清原因', () => {
    const table = planAudioBatch(context())
    const empty = itemOf(table.items, 'g-6')
    expect(empty.selectable).toBe(false)
    expect(empty.blockedReason).toContain('台词')
    const tooLong = itemOf(table.items, 'g-7')
    expect(tooLong.selectable).toBe(false)
    expect(tooLong.blockedReason).toContain('2000')
  })

  it('音色不在真实目录里：禁选，不静默换一个音色去付费', () => {
    const table = planAudioBatch(context())
    const ghost = itemOf(table.items, 'g-8')
    expect(ghost.selectable).toBe(false)
    expect(ghost.blockedReason).toContain('音色')
    expect(ghost.blockedReason).toContain('v-ghost')
  })

  it('模型没有音色目录、节点却存着旧音色：禁选（不编造音色）', () => {
    const table = planAudioBatch(context())
    const plain = itemOf(table.items, 'g-10')
    expect(plain.selectable).toBe(false)
    expect(plain.blockedReason).toContain('没有音色')
    expect(plain.snapshot?.voiceIds).toEqual([])
  })

  it('模型类型不对（图片模型）：禁选', () => {
    const table = planAudioBatch(context())
    const wrong = itemOf(table.items, 'g-9')
    expect(wrong.selectable).toBe(false)
    expect(wrong.blockedReason).toContain('不是配音模型')
  })

  it('同组配音正在生成：禁选并说明等它结束', () => {
    const table = planAudioBatch(context())
    const busy = itemOf(table.items, 'g-11')
    expect(busy.selectable).toBe(false)
    expect(busy.blockedReason).toContain('生成中')
  })

  it('上游图片在生成也算这一镜忙（同组任一 busy 都不提交）', () => {
    useCanvasStore.getState().updateNodeData('img-1', { status: 'running', taskId: 'task-img-1' })
    const table = planAudioBatch(context())
    const busy = itemOf(table.items, 'g-1')
    expect(busy.selectable).toBe(false)
    expect(busy.blockedReason).toContain('图片')
  })

  it('一次最多 12 个：可执行镜头多于 12 时默认只勾前 12 个', () => {
    const nodes: CanvasNode[] = []
    const groups: CanvasGroup[] = []
    for (let index = 1; index <= 13; index++) {
      const one = shot(index, { prompt: `第 ${index} 镜台词` })
      nodes.push(...one.nodes)
      groups.push(one.group)
    }
    seed({ nodes, groups, edges: [] })
    const table = planAudioBatch(context())
    expect(table.selectableCount).toBe(13)
    expect(table.defaultSelected).toHaveLength(AUDIO_BATCH_LIMIT)
    expect(table.defaultSelected).toEqual(
      table.items.filter((item) => item.defaultSelected).slice(0, 12).map((item) => item.groupId),
    )
  })
})

describe('勾选校验：1..12、都在表里、都还能执行', () => {
  it('一个都没选 / 超过 12 个 / 选了不能生成的镜头都明确阻止', () => {
    const table = planAudioBatch(context())
    expect(validateAudioBatchSelection(table.items, []).ok).toBe(false)

    // 一次只能选 12 个：13 个真实可执行的镜头也必须被挡住，不自动截断
    const nodes: CanvasNode[] = []
    const groups: CanvasGroup[] = []
    for (let index = 1; index <= 13; index++) {
      const one = shot(index, { prompt: `第 ${index} 镜台词` })
      nodes.push(...one.nodes)
      groups.push(one.group)
    }
    seed({ nodes, groups, edges: [] })
    const wide = planAudioBatch(context())
    const tooMany = validateAudioBatchSelection(wide.items, groups.map((one) => one.id))
    expect(tooMany.ok).toBe(false)
    if (!tooMany.ok) expect(tooMany.message).toContain('12')

    const blocked = validateAudioBatchSelection(table.items, ['g-1', 'g-3'])
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) expect(blocked.message).toContain('g-3')
  })

  it('合法选择按表内顺序返回（执行顺序＝确认窗口里看到的顺序）', () => {
    const table = planAudioBatch(context())
    const result = validateAudioBatchSelection(table.items, ['g-2', 'g-1'])
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.chosen.map((item) => item.groupId)).toEqual(['g-1', 'g-2'])
  })

  it('选择里有已不在表里的 id：整体阻止，不静默丢一个', () => {
    const table = planAudioBatch(context())
    const result = validateAudioBatchSelection(table.items, ['g-1', 'g-404'])
    expect(result.ok).toBe(false)
  })
})

describe('确认：同一来源与真实音色', () => {
  it('正常确认：冻结真实台词/音色/模型，提交内容原样', () => {
    const result = buildPlan(['g-1', 'g-2'])
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.plan.items.map((item) => item.audioNodeId)).toEqual(['aud-1', 'aud-2'])
    expect(result.plan.items[0].prompt).toBe('第一镜台词')
    expect(result.plan.items[0].voice).toBe('v-male')
    expect(result.plan.items[1].voice).toBe('v-female')
    expect(result.plan.items[0].model.key).toBe('uid-audio-a')
    expect(result.plan.items[0].snapshot.voiceIds).toEqual(['v-male', 'v-female'])
  })

  it('确认前台词被改：整批 0 提交', () => {
    const ctx = context()
    const table = planAudioBatch(ctx)
    const chosen = table.items.filter((item) => item.groupId === 'g-1')
    useCanvasStore.getState().updateNodeData('aud-1', { prompt: '偷偷改过的台词' })
    const binding = canvasBinding()
    if (!binding) throw new Error('需要真实绑定')
    const result = buildAudioBatchPlan({
      context: context(),
      items: chosen,
      binding,
      token: currentToken(),
      navigation: 'canvas-1',
      freshModels: ctx.models,
      ownedAssets: [],
      balances: { credits: 100, freeCredits: 0 },
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.message).toContain('台词已改变')
  })

  it('确认期间音色被改：整批 0 提交', () => {
    const ctx = context()
    const table = planAudioBatch(ctx)
    const chosen = table.items.filter((item) => item.groupId === 'g-1')
    useCanvasStore.getState().updateNodeData('aud-1', { voice: 'v-female' })
    const binding = canvasBinding()
    if (!binding) throw new Error('需要真实绑定')
    const result = buildAudioBatchPlan({
      context: context(),
      items: chosen,
      binding,
      token: currentToken(),
      navigation: 'canvas-1',
      freshModels: ctx.models,
      ownedAssets: [],
      balances: { credits: 100, freeCredits: 0 },
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.message).toContain('音色已改变')
  })

  it('确认期间给配音节点加了上游正文入边：整批 0 提交（绝不按旧台词付费）', () => {
    const ctx = context()
    const table = planAudioBatch(ctx)
    const chosen = table.items.filter((item) => item.groupId === 'g-1')
    useCanvasStore.setState({
      edges: [...useCanvasStore.getState().edges, { id: 'e-new', source: 'txt-3', target: 'aud-1' }],
    })
    const binding = canvasBinding()
    if (!binding) throw new Error('需要真实绑定')
    const result = buildAudioBatchPlan({
      context: context(),
      items: chosen,
      binding,
      token: currentToken(),
      navigation: 'canvas-1',
      freshModels: ctx.models,
      ownedAssets: [],
      balances: { credits: 100, freeCredits: 0 },
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.message).toContain('上游文字')
      expect(result.message).toContain('移除引用')
    }
  })

  it('fresh 目录里音色没了：整批 0 提交并说明音色失效（不静默换音色）', () => {
    const ctx = context()
    const table = planAudioBatch(ctx)
    const chosen = table.items.filter((item) => item.groupId === 'g-1')
    const binding = canvasBinding()
    if (!binding) throw new Error('需要真实绑定')
    const fresh = ctx.models.map((model) => (
      model.uid === 'uid-audio-a'
        ? { ...model, voices: [{ id: 'v-female', label: '女声·清亮' }] }
        : model
    ))
    const result = buildAudioBatchPlan({
      context: ctx,
      items: chosen,
      binding,
      token: currentToken(),
      navigation: 'canvas-1',
      freshModels: fresh,
      ownedAssets: [],
      balances: { credits: 100, freeCredits: 0 },
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.message).toContain('音色')
  })

  it('fresh 目录新增/删除了别的音色：整批 0 提交（不能为另一套音色付费）', () => {
    const ctx = context()
    const table = planAudioBatch(ctx)
    const chosen = table.items.filter((item) => item.groupId === 'g-1')
    const binding = canvasBinding()
    if (!binding) throw new Error('需要真实绑定')
    const build = (voices: { id: string; label: string }[]) => buildAudioBatchPlan({
      context: ctx,
      items: chosen,
      binding,
      token: currentToken(),
      navigation: 'canvas-1',
      freshModels: ctx.models.map((model) => (
        model.uid === 'uid-audio-a' ? { ...model, voices } : model
      )),
      ownedAssets: [],
      balances: { credits: 100, freeCredits: 0 },
    })

    const added = build([
      { id: 'v-male', label: '男声·沉稳' },
      { id: 'v-female', label: '女声·清亮' },
      { id: 'v-child', label: '童声' },
    ])
    expect(added.ok).toBe(false)
    if (!added.ok) expect(added.message).toContain('音色列表已变化')

    const removed = build([{ id: 'v-male', label: '男声·沉稳' }])
    expect(removed.ok).toBe(false)
    if (!removed.ok) expect(removed.message).toContain('音色列表已变化')

    // 同一个音色的展示名变了也是"另一套音色"，用户看到的名字与扣费时的不一致
    const relabeled = build([
      { id: 'v-male', label: '男声·磁性' },
      { id: 'v-female', label: '女声·清亮' },
    ])
    expect(relabeled.ok).toBe(false)
    if (!relabeled.ok) expect(relabeled.message).toContain('音色列表已变化')
  })

  it('fresh 目录只是顺序不同：不算变化，照常确认', () => {
    const ctx = context()
    const table = planAudioBatch(ctx)
    const chosen = table.items.filter((item) => item.groupId === 'g-1')
    const binding = canvasBinding()
    if (!binding) throw new Error('需要真实绑定')
    const result = buildAudioBatchPlan({
      context: ctx,
      items: chosen,
      binding,
      token: currentToken(),
      navigation: 'canvas-1',
      freshModels: ctx.models.map((model) => (
        model.uid === 'uid-audio-a'
          ? {
            ...model,
            voices: [
              { id: 'v-female', label: '女声·清亮' },
              { id: 'v-male', label: '男声·沉稳' },
            ],
          }
          : model
      )),
      ownedAssets: [],
      balances: { credits: 100, freeCredits: 0 },
    })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.plan.items[0].voice).toBe('v-male')
  })

  it('fresh 目录里价格变了：整批 0 提交', () => {
    const ctx = context()
    const table = planAudioBatch(ctx)
    const chosen = table.items.filter((item) => item.groupId === 'g-1')
    const binding = canvasBinding()
    if (!binding) throw new Error('需要真实绑定')
    const fresh = ctx.models.map((model) => (
      model.uid === 'uid-audio-a' ? { ...model, credit_rate: 9 } : model
    ))
    const result = buildAudioBatchPlan({
      context: ctx,
      items: chosen,
      binding,
      token: currentToken(),
      navigation: 'canvas-1',
      freshModels: fresh,
      ownedAssets: [],
      balances: { credits: 100, freeCredits: 0 },
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.message).toContain('价格')
  })

  it('钱包欠款（付费通道）或免费额度不足：整批 0 提交', () => {
    const paid = buildPlan(['g-1'], { balances: { credits: -3, freeCredits: 40 } })
    expect(paid.ok).toBe(false)
    if (!paid.ok) expect(paid.message).toContain('欠')

    const ctx = context()
    const freeModels = ctx.models.map((model) => (
      model.uid === 'uid-audio-a' ? { ...model, is_free: true, free_credit_rate: 2 } : model
    ))
    seed({ models: freeModels, credits: 100, freeCredits: 0 })
    // 免费额度不足但付费够兜底：整批可提交（服务端同规则）
    const free = buildPlan(['g-1'], { balances: { credits: 100, freeCredits: 0 } })
    expect(free.ok).toBe(true)
    // 付费余额连兜底（ceil(2/2)=1）都不够：整批 0 提交
    const freeBroke = buildPlan(['g-1'], { balances: { credits: 0, freeCredits: 0 } })
    expect(freeBroke.ok).toBe(false)
    if (!freeBroke.ok) expect(freeBroke.message).toContain('不够兜底')
  })

  it('多个镜头指向同一个配音节点 / 重复镜头：整批 0 提交', () => {
    const ctx = context()
    const table = planAudioBatch(ctx)
    const first = itemOf(table.items, 'g-1')
    const binding = canvasBinding()
    if (!binding) throw new Error('需要真实绑定')
    const duplicated = buildAudioBatchPlan({
      context: ctx,
      items: [first, first],
      binding,
      token: currentToken(),
      navigation: 'canvas-1',
      freshModels: ctx.models,
      ownedAssets: [],
      balances: { credits: 100, freeCredits: 0 },
    })
    expect(duplicated.ok).toBe(false)

    const sameNode = buildAudioBatchPlan({
      context: ctx,
      items: [first, { ...first, groupId: 'g-x', name: '别的镜头' }],
      binding,
      token: currentToken(),
      navigation: 'canvas-1',
      freshModels: ctx.models,
      ownedAssets: [],
      balances: { credits: 100, freeCredits: 0 },
    })
    expect(sameNode.ok).toBe(false)
    if (!sameNode.ok) expect(sameNode.message).toContain('同一个配音节点')
  })

  it('选 0 个 / 超过 12 个：明确拒绝', () => {
    const empty = buildPlan([])
    expect(empty.ok).toBe(false)
    if (!empty.ok) expect(empty.message).toContain('至少')

    const nodes: CanvasNode[] = []
    const groups: CanvasGroup[] = []
    for (let index = 1; index <= 13; index++) {
      const one = shot(index, { prompt: `第 ${index} 镜台词` })
      nodes.push(...one.nodes)
      groups.push(one.group)
    }
    seed({ nodes, groups, edges: [] })
    const many = buildPlan(groups.map((one) => one.id))
    expect(many.ok).toBe(false)
    if (!many.ok) expect(many.message).toContain('12')
  })

  it('没有配音节点的候选不能被确认（0 提交）', () => {
    const ctx = context()
    const table = planAudioBatch(ctx)
    const binding = canvasBinding()
    if (!binding) throw new Error('需要真实绑定')
    const result = buildAudioBatchPlan({
      context: ctx,
      items: [itemOf(table.items, 'g-5')],
      binding,
      token: currentToken(),
      navigation: 'canvas-1',
      freshModels: ctx.models,
      ownedAssets: [],
      balances: { credits: 100, freeCredits: 0 },
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.message).toContain('没有配音节点')
  })
})

describe('快照对照', () => {
  const base = (): AudioBatchSnapshot => {
    const derived = deriveAudioBatchSnapshot({
      groupId: 'g-1',
      audioNodeId: 'aud-1',
      nodes: useCanvasStore.getState().nodes,
      edges: useCanvasStore.getState().edges,
      groups: useCanvasStore.getState().groups,
      voices: [{ id: 'v-male', label: '男声·沉稳' }, { id: 'v-female', label: '女声·清亮' }],
    })
    if (!derived.ok) throw new Error(derived.reason)
    return derived.snapshot
  }

  it('完全相同：null；每个字段变了都有中文原因', () => {
    const snapshot = base()
    expect(compareAudioBatchSnapshot(snapshot, base())).toBeNull()
    expect(compareAudioBatchSnapshot(snapshot, { ...base(), prompt: '别的台词' })).toContain('台词')
    expect(compareAudioBatchSnapshot(snapshot, { ...base(), voice: 'v-female' })).toContain('音色')
    expect(compareAudioBatchSnapshot(
      snapshot,
      { ...base(), voiceIds: ['v-female'] },
    )).toContain('音色列表')
    expect(compareAudioBatchSnapshot(
      snapshot,
      { ...base(), inboundSourceIds: ['txt-3'] },
    )).toContain('上游文字')
    expect(compareAudioBatchSnapshot(
      snapshot,
      { ...base(), manualRefIds: ['asset-txt-4'] },
    )).toContain('上游文字')
    expect(compareAudioBatchSnapshot(snapshot, { ...base(), members: ['img-1'] })).toContain('成员')
    expect(compareAudioBatchSnapshot(snapshot, { ...base(), assetId: 'other' })).toContain('产物')
  })

  it('分组成员/节点类型变了：派生就失败，不是拿旧快照硬提交', () => {
    useCanvasStore.setState({ groups: [group('g-1', ['img-1'], { x: 0, y: 0 })] })
    const derived = deriveAudioBatchSnapshot({
      groupId: 'g-1',
      audioNodeId: 'aud-1',
      nodes: useCanvasStore.getState().nodes,
      edges: useCanvasStore.getState().edges,
      groups: useCanvasStore.getState().groups,
    })
    expect(derived.ok).toBe(false)
  })
})
