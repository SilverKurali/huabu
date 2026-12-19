import { describe, expect, it } from 'vitest'

import type { ModelDto, OwnedAssetMeta } from '@/api/client'
import type { CanvasBinding, CanvasGroup, CanvasNode } from '@/store/canvas'

import {
  VIDEO_BATCH_LIMIT,
  buildVideoBatchPlan,
  compareVideoBatchSnapshot,
  deriveVideoBatchSnapshot,
  planVideoBatch,
  validateVideoBatchSelection,
  type VideoBatchContext,
  type VideoBatchItem,
  type VideoBatchPlanInput,
} from './videoBatch'

const node = (
  id: string,
  kind: CanvasNode['data']['kind'],
  patch: Partial<CanvasNode['data']> = {},
  position = { x: 0, y: 0 },
): CanvasNode => ({ id, type: kind, position, data: { kind, title: id, status: 'idle', ...patch } })

const group = (id: string, memberIds: string[], position = { x: 0, y: 0 }): CanvasGroup => ({
  id, name: `镜头 ${id}`, x: position.x, y: position.y, w: 420, h: 440, memberIds,
})

const edge = (source: string, target: string) => ({ id: `e-${source}-${target}`, source, target })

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

const videoModel = (patch: Partial<ModelDto> = {}): ModelDto => ({
  uid: 'uid-video-a',
  id: 'video-a',
  provider: 'prov',
  display_name: '视频模型 A',
  kind: 'video',
  credit_rate: 20,
  supports_reference: true,
  ...patch,
})

/**
 * 一个最小合法镜头：就绪的图片（已有产物）+ 视频节点 + 图片→视频连线。
 *
 * 视频批量的前提就是「图片已经就绪」，所以默认 fixture 直接给图片产物。
 */
type ShotPatch = {
  image?: Partial<CanvasNode['data']>
  video?: Partial<CanvasNode['data']>
  withVideo?: boolean
}
type ShotParts = { nodes: CanvasNode[]; groups: CanvasGroup[]; edges: ReturnType<typeof edge>[] }

function shot(id: string, patch: ShotPatch = {}): ShotParts {
  const withVideo = patch.withVideo ?? true
  const nodes: CanvasNode[] = [
    node(`img-${id}`, 'image', {
      prompt: `镜头 ${id} 的画面`,
      modelId: 'uid-image-a',
      assetId: `asset-img-${id}`,
      status: 'succeeded',
      ...patch.image,
    }),
  ]
  const groups: CanvasGroup[] = [group(`g-${id}`, [`img-${id}`])]
  const edges: ReturnType<typeof edge>[] = []
  if (withVideo) {
    nodes.push(node(`vid-${id}`, 'video', {
      prompt: `镜头 ${id} 的运镜`,
      modelId: 'uid-video-a',
      ...patch.video,
    }))
    groups[0] = group(`g-${id}`, [`img-${id}`, `vid-${id}`])
    edges.push(edge(`img-${id}`, `vid-${id}`))
  }
  return { nodes, groups, edges }
}

function context(
  parts: {
    nodes: CanvasNode[]
    groups: CanvasGroup[]
    edges?: ReturnType<typeof edge>[]
    models?: ModelDto[]
  },
  patch: Partial<VideoBatchContext> = {},
): VideoBatchContext {
  return {
    nodes: parts.nodes,
    groups: parts.groups,
    edges: parts.edges ?? [],
    models: parts.models ?? [imageModel(), videoModel()],
    credits: 100,
    freeCredits: 0,
    ...patch,
  }
}

const binding: CanvasBinding = {
  session: 'http://test:8000|user-a',
  canvasId: 'canvas-1',
  epoch: 1,
  canvasEpoch: 2,
}

const item = (id: string, patch: Partial<VideoBatchItem> = {}): VideoBatchItem => {
  const table = planVideoBatch(context(shot(id)))
  const first = table.items[0]
  if (!first) throw new Error(`没有派生出镜头 ${id}`)
  return { ...first, ...patch }
}

const assetOf = (id: string, kind: string): OwnedAssetMeta => ({ id, kind })

describe('候选：只从合法镜头派生，绝不自动建节点', () => {
  it('没有视频节点的镜头仍列出，但不可选并说明不会自动建 video', () => {
    const table = planVideoBatch(context(shot('only-image', { withVideo: false })))
    expect(table.items).toHaveLength(1)
    const [only] = table.items
    expect(only.videoNodeId).toBeNull()
    expect(only.selectable).toBe(false)
    expect(only.defaultSelected).toBe(false)
    expect(only.blockedReason).toContain('没有视频节点')
    expect(only.blockedReason).toContain('不会自动')
    expect(table.selectableCount).toBe(0)
  })

  it('缺图片→视频连线、两个图片节点等非法分组不进候选（不猜、不改画布）', () => {
    const table = planVideoBatch(context({
      nodes: [
        node('img-1', 'image', { prompt: '画面', modelId: 'uid-image-a', assetId: 'a1', status: 'succeeded' }),
        node('vid-1', 'video', { prompt: '运镜', modelId: 'uid-video-a' }),
        node('img-2', 'image', { prompt: '画面 2', modelId: 'uid-image-a' }),
      ],
      edges: [],
      groups: [group('g-no-edge', ['img-1', 'vid-1']), group('g-two-images', ['img-1', 'img-2'])],
    }))
    expect(table.items).toEqual([])
    expect(table.selectableCount).toBe(0)
  })

  it('每镜带真实视频模型名与价格；未选模型/模型下架如实说明', () => {
    const table = planVideoBatch(context({
      nodes: [
        node('img-a', 'image', { prompt: 'A', modelId: 'uid-image-a', assetId: 'aa', status: 'succeeded' }, { x: 0, y: 0 }),
        node('vid-a', 'video', { prompt: 'VA', modelId: 'uid-video-a' }, { x: 400, y: 0 }),
        node('img-b', 'image', { prompt: 'B', modelId: 'uid-image-a', assetId: 'ab', status: 'succeeded' }, { x: 0, y: 300 }),
        node('vid-b', 'video', { prompt: 'VB' }, { x: 400, y: 300 }),
        node('img-c', 'image', { prompt: 'C', modelId: 'uid-image-a', assetId: 'ac', status: 'succeeded' }, { x: 0, y: 600 }),
        node('vid-c', 'video', { prompt: 'VC', modelId: 'stale-video' }, { x: 400, y: 600 }),
      ],
      edges: [
        edge('img-a', 'vid-a'), edge('img-b', 'vid-b'), edge('img-c', 'vid-c'),
      ],
      groups: [
        group('g-a', ['img-a', 'vid-a'], { x: 0, y: 0 }),
        group('g-b', ['img-b', 'vid-b'], { x: 0, y: 300 }),
        group('g-c', ['img-c', 'vid-c'], { x: 0, y: 600 }),
      ],
    }))
    const [a, b, c] = table.items
    expect(a.model?.displayName).toBe('视频模型 A')
    expect(a.model?.kind).toBe('video')
    expect(a.priceLabel).toBe('20 付费积分/次')
    expect(a.wallet).toBe('paid')
    expect(a.selectable).toBe(true)
    expect(b.selectable).toBe(false)
    expect(b.blockedReason).toContain('没有选视频模型')
    expect(c.blockedReason).toContain('不在')
  })

  it('免费视频模型按免费钱包与免费单价展示，不冒充付费价', () => {
    const table = planVideoBatch(context(
      shot('free', { video: { modelId: 'uid-video-free' } }),
      {
        models: [imageModel(), videoModel({
          uid: 'uid-video-free', id: 'video-free', display_name: '免费视频模型',
          credit_rate: 0, is_free: true, free_credit_rate: 1,
        })],
      },
    ))
    const [only] = table.items
    expect(only.wallet).toBe('free')
    expect(only.priceLabel).toBe('1 免费积分/次')
  })
})

describe('源图片就绪：failed / 忙 / 带任务 / 无产物都阻塞', () => {
  it('源图没有产物时不可选，并指回图片批量', () => {
    const [only] = planVideoBatch(context(shot('no-asset', { image: { assetId: undefined, status: 'idle' } }))).items
    expect(only.selectable).toBe(false)
    expect(only.sourceReady).toBe(false)
    expect(only.blockedReason).toContain('还没有产物')
  })

  it('源图 failed 即使还挂着旧图也阻塞', () => {
    const [only] = planVideoBatch(context(shot('failed', { image: { status: 'failed', assetId: 'old-img' } }))).items
    expect(only.selectable).toBe(false)
    expect(only.sourceReady).toBe(false)
    expect(only.blockedReason).toContain('失败')
  })

  it('源图 queued / running 阻塞（不用旧图顶替）', () => {
    for (const status of ['queued', 'running'] as const) {
      const [only] = planVideoBatch(context(shot(`busy-${status}`, { image: { status, assetId: 'old-img' } }))).items
      expect(only.selectable).toBe(false)
      expect(only.blockedReason).toContain('本镜图片')
    }
  })

  it('源图还挂着 taskId 时即使状态是 idle 也阻塞', () => {
    const [only] = planVideoBatch(context(shot('task', { image: { status: 'idle', taskId: 'task-img' } }))).items
    expect(only.selectable).toBe(false)
    expect(only.blockedReason).toContain('任务')
  })

  it('图片与视频节点里只要有节点在跑，都保守阻塞并说明原因', () => {
    const [videoBusy] = planVideoBatch(context(shot('vbusy', { video: { status: 'running' } }))).items
    expect(videoBusy.selectable).toBe(false)
    expect(videoBusy.blockedReason).toContain('正在生成中')

    const audioBusy = shot('abusy')
    audioBusy.nodes.push(node('aud-1', 'audio', { prompt: '台词', status: 'queued' }))
    audioBusy.groups[0] = group('g-abusy', ['img-abusy', 'vid-abusy', 'aud-1'])
    const [blocked] = planVideoBatch(context(audioBusy)).items
    expect(blocked.selectable).toBe(false)
    expect(blocked.blockedReason).toContain('生成中')
  })
})

describe('模型与引用：只认真实 video 模型 + 权威素材类型', () => {
  it('所选模型不是视频模型、或不支持图片参考时都不可选', () => {
    const wrongKind = planVideoBatch(
      context(shot('wrong', { video: { modelId: 'uid-image-a' } })),
    ).items[0]
    expect(wrongKind.selectable).toBe(false)
    expect(wrongKind.blockedReason).toContain('不是视频模型')

    const noReference = planVideoBatch(
      context(
        shot('noref', { video: { modelId: 'uid-video-noref' } }),
        { models: [imageModel(), videoModel({ uid: 'uid-video-noref', supports_reference: false })] },
      ),
    ).items[0]
    expect(noReference.selectable).toBe(false)
    expect(noReference.blockedReason).toContain('不支持图片参考')
  })

  it('collectInputs(视频) 必须包含本镜图片产物', () => {
    const [only] = planVideoBatch(context(shot('refs'))).items
    expect(only.referenceIds).toContain('asset-img-refs')
    expect(only.snapshot?.referenceIds).toContain('asset-img-refs')
    expect(only.snapshot?.inputs.map((one) => one.sourceId)).toContain('img-refs')
  })

  it('本镜图片没进入视频输入（比如手动引用把连接顶掉）时不可选', () => {
    // 伪造一个"连线还在、但输入里不含本镜图片"的状态：视频节点手动选了 3 份素材
    const [only] = planVideoBatch(context(shot('swapped', {
      video: { refAssetIds: ['ref-a', 'ref-b', 'ref-c'] },
    }))).items
    expect(only.selectable).toBe(false)
    expect(only.blockedReason).toContain('上游未就绪')
  })

  it('权威 kind：audio/video 引用拒绝，text 允许，只有 image 要求参考能力', () => {
    const kinds = new Map<string, string>([
      ['asset-img-ref', 'image'],
      ['asset-img-with-audio', 'image'],
      ['asset-img-with-text', 'image'],
      ['asset-img-missing', 'image'],
      ['asset-text', 'text'],
      ['asset-audio', 'audio'],
    ])
    const withAudio = shot('with-audio', { video: { refAssetIds: ['asset-audio'] } })
    const [rejected] = planVideoBatch(context(withAudio), kinds).items
    expect(rejected.selectable).toBe(false)
    expect(rejected.blockedReason).toContain('不能引用')

    const withText = shot('with-text', { video: { refAssetIds: ['asset-text'] } })
    const [textOk] = planVideoBatch(context(withText), kinds).items
    expect(textOk.selectable).toBe(true)
    expect(textOk.textReferenceIds).toEqual(['asset-text'])

    // 引用素材不属于当前账号：也算硬阻塞（只有拿到权威 kinds 才能判定）
    const missing = new Map<string, string>([['asset-img-missing', 'image']])
    const [lost] = planVideoBatch(context(shot('missing', { video: { refAssetIds: ['asset-ghost'] } })), missing).items
    expect(lost.selectable).toBe(false)
    expect(lost.blockedReason).toContain('不属于当前账号')
  })

  it('权威 kind 说本镜源素材不是图片：候选就阻塞，不给默认勾选', () => {
    // 源图节点本地看是 image，但服务端权威说它的产物是 text：
    // assessReferences 会把它当 text 放行，所以候选阶段必须单独卡住源图本身。
    const kinds = new Map<string, string>([['asset-img-source-text', 'text']])
    const table = planVideoBatch(context(shot('source-text')), kinds)
    const [only] = table.items
    expect(only.sourceAssetId).toBe('asset-img-source-text')
    expect(only.selectable).toBe(false)
    expect(only.defaultSelected).toBe(false)
    expect(only.blockedReason).toContain('本镜图片')
    expect(only.blockedReason).toContain('不是图片')
    expect(table.defaultSelected).toEqual([])

    // 权威说不属于当前账号/文件已丢，同样不能默认勾选
    const lost = planVideoBatch(context(shot('source-lost')), new Map<string, string>())
    expect(lost.items[0].selectable).toBe(false)
    expect(lost.items[0].blockedReason).toContain('不属于当前账号')
  })

  it('源图是权威 image、另加一份 text 引用：仍然可选（只要求源图必须是图片）', () => {
    const kinds = new Map<string, string>([
      ['asset-img-with-note', 'image'],
      ['asset-text', 'text'],
    ])
    const table = planVideoBatch(context(shot('with-note', { video: { refAssetIds: ['asset-text'] } })), kinds)
    const [only] = table.items
    expect(only.selectable).toBe(true)
    expect(only.blockedReason).toBe('')
    expect(only.defaultSelected).toBe(true)
    expect(only.imageReferenceIds).toEqual(['asset-img-with-note'])
    expect(only.textReferenceIds).toEqual(['asset-text'])
  })

  it('没有提示词但有合法图片输入，按原节点能力允许', () => {
    const [only] = planVideoBatch(context(shot('no-prompt', { video: { prompt: '' } }))).items
    expect(only.selectable).toBe(true)
    expect(only.blockedReason).toBe('')
  })
})

describe('默认勾选：只勾"没有视频产物且能执行"的镜头', () => {
  it('已有视频的镜头必须显式勾选，并标记会重新生成', () => {
    const table = planVideoBatch(context({
      nodes: [
        node('img-new', 'image', { prompt: '新', modelId: 'uid-image-a', assetId: 'an', status: 'succeeded' }, { x: 0, y: 0 }),
        node('vid-new', 'video', { prompt: '运镜', modelId: 'uid-video-a' }, { x: 400, y: 0 }),
        node('img-old', 'image', { prompt: '旧', modelId: 'uid-image-a', assetId: 'ao', status: 'succeeded' }, { x: 0, y: 300 }),
        node('vid-old', 'video', {
          prompt: '运镜', modelId: 'uid-video-a', assetId: 'asset-old-video', status: 'succeeded',
        }, { x: 400, y: 300 }),
      ],
      edges: [edge('img-new', 'vid-new'), edge('img-old', 'vid-old')],
      groups: [
        group('g-new', ['img-new', 'vid-new'], { x: 0, y: 0 }),
        group('g-old', ['img-old', 'vid-old'], { x: 0, y: 300 }),
      ],
    }))
    expect(table.defaultSelected).toEqual(['g-new'])
    const old = table.items.find((one) => one.groupId === 'g-old')
    expect(old?.hasVideo).toBe(true)
    expect(old?.selectable).toBe(true)
    expect(old?.defaultSelected).toBe(false)
  })

  it('默认最多 12 个，按分镜顺序', () => {
    const nodes: CanvasNode[] = []
    const groups: CanvasGroup[] = []
    const edges: ReturnType<typeof edge>[] = []
    for (let index = 1; index <= 14; index++) {
      nodes.push(node(`img-${index}`, 'image', {
        prompt: `第 ${index} 镜`, modelId: 'uid-image-a', assetId: `a-${index}`, status: 'succeeded',
      }, { x: 0, y: index * 100 }))
      nodes.push(node(`vid-${index}`, 'video', { prompt: '运镜', modelId: 'uid-video-a' }, { x: 400, y: index * 100 }))
      groups.push(group(`g-${index}`, [`img-${index}`, `vid-${index}`], { x: 0, y: index * 100 }))
      edges.push(edge(`img-${index}`, `vid-${index}`))
    }
    const table = planVideoBatch(context({ nodes, groups, edges }))
    expect(table.items).toHaveLength(14)
    expect(table.defaultSelected).toHaveLength(VIDEO_BATCH_LIMIT)
    expect(table.defaultSelected).toEqual(
      Array.from({ length: VIDEO_BATCH_LIMIT }, (_, index) => `g-${index + 1}`),
    )
    expect(table.items.every((one) => one.selectable)).toBe(true)
  })
})

describe('勾选校验：1..12、表内唯一、失效不许偷偷截断', () => {
  it('0 个 / 13 个 / 已失效都有明确阻止文案', () => {
    const items = [item('1'), item('2')]
    expect(validateVideoBatchSelection(items, []).ok).toBe(false)
    const many = Array.from({ length: 13 }, (_, index) => item(String(index + 1)))
    const overLimit = validateVideoBatchSelection(many, many.map((one) => one.groupId))
    expect(overLimit.ok).toBe(false)
    expect(overLimit.ok === false && overLimit.message).toContain('12')

    const blocked = [{ ...item('3'), selectable: false, blockedReason: '本镜图片还没有产物' }]
    const invalid = validateVideoBatchSelection(blocked, ['g-3'])
    expect(invalid.ok).toBe(false)
    expect(invalid.ok === false && invalid.message).toContain('本镜图片还没有产物')
  })

  it('按表内顺序返回，而不是点击顺序', () => {
    const table = planVideoBatch(context({
      nodes: [
        node('img-1', 'image', { prompt: '1', modelId: 'uid-image-a', assetId: 'a1', status: 'succeeded' }, { x: 0, y: 0 }),
        node('vid-1', 'video', { prompt: 'v1', modelId: 'uid-video-a' }, { x: 400, y: 0 }),
        node('img-2', 'image', { prompt: '2', modelId: 'uid-image-a', assetId: 'a2', status: 'succeeded' }, { x: 0, y: 300 }),
        node('vid-2', 'video', { prompt: 'v2', modelId: 'uid-video-a' }, { x: 400, y: 300 }),
      ],
      edges: [edge('img-1', 'vid-1'), edge('img-2', 'vid-2')],
      groups: [group('g-1', ['img-1', 'vid-1'], { x: 0, y: 0 }), group('g-2', ['img-2', 'vid-2'], { x: 0, y: 300 })],
    }))
    const result = validateVideoBatchSelection(table.items, ['g-2', 'g-1'])
    expect(result.ok).toBe(true)
    expect(result.ok === true && result.chosen.map((one) => one.groupId)).toEqual(['g-1', 'g-2'])
  })
})

describe('快照：冻结源图、目标视频与全部输入', () => {
  it('派生出来的快照包含源图状态、目标视频参数和输入连接', () => {
    const parts = shot('snap')
    const derived = deriveVideoBatchSnapshot({
      groupId: 'g-snap', videoNodeId: 'vid-snap', ...parts,
    })
    expect(derived.ok).toBe(true)
    if (!derived.ok) return
    expect(derived.snapshot.videoNodeId).toBe('vid-snap')
    expect(derived.snapshot.imageNodeId).toBe('img-snap')
    expect(derived.snapshot.sourceAssetId).toBe('asset-img-snap')
    expect(derived.snapshot.sourceStatus).toBe('succeeded')
    expect(derived.snapshot.modelId).toBe('uid-video-a')
    expect(derived.snapshot.prompt).toBe('镜头 snap 的运镜')
    expect(derived.snapshot.inputs).toEqual([{ sourceId: 'img-snap', assetId: 'asset-img-snap' }])
  })

  it('分组不再是合法镜头 / 目标节点变了都直接失败，不返回半份快照', () => {
    const parts = shot('gone')
    const noGroup = deriveVideoBatchSnapshot({ groupId: 'g-missing', videoNodeId: 'vid-gone', ...parts })
    expect(noGroup.ok).toBe(false)

    const wrongNode = deriveVideoBatchSnapshot({ groupId: 'g-gone', videoNodeId: 'vid-other', ...parts })
    expect(wrongNode.ok).toBe(false)
    expect(wrongNode.ok === false && wrongNode.reason).toContain('视频节点')
  })

  it('漂移原因按"用户最可能做了什么"排序，且逐字段可比', () => {
    const parts = shot('drift')
    const base = deriveVideoBatchSnapshot({ groupId: 'g-drift', videoNodeId: 'vid-drift', ...parts })
    expect(base.ok).toBe(true)
    if (!base.ok) return
    const same = deriveVideoBatchSnapshot({ groupId: 'g-drift', videoNodeId: 'vid-drift', ...parts })
    expect(same.ok && compareVideoBatchSnapshot(base.snapshot, same.snapshot)).toBe(null)

    const moved = (patch: ShotPatch) => {
      const next = shot('drift', patch)
      const derived = deriveVideoBatchSnapshot({ groupId: 'g-drift', videoNodeId: 'vid-drift', ...next })
      if (!derived.ok) return derived
      return { ok: true as const, reason: compareVideoBatchSnapshot(base.snapshot, derived.snapshot) }
    }
    expect(moved({ image: { assetId: 'asset-new' } }).reason).toContain('本镜图片')
    expect(moved({ image: { status: 'running' } }).reason).toContain('本镜图片')
    expect(moved({ video: { modelId: 'uid-video-b' } }).reason).toContain('模型')
    expect(moved({ video: { prompt: '改了运镜' } }).reason).toContain('提示词')
    expect(moved({ video: { assetId: 'asset-video-old' } }).reason).toContain('产物')
    expect(moved({ video: { refAssetIds: ['extra-ref'] } }).reason).toContain('参考素材')
  })
})

describe('确认：fresh 前后任一漂移整批 0 提交', () => {
  function planInput(patch: Partial<VideoBatchPlanInput> = {}): VideoBatchPlanInput {
    const parts = shot('ok')
    const ctx = context(parts)
    const table = planVideoBatch(ctx)
    const chosen = table.items.filter((one) => one.groupId === 'g-ok')
    return {
      context: ctx,
      items: chosen,
      binding,
      token: 'token-a',
      navigation: 'canvas-1',
      freshModels: ctx.models,
      ownedAssets: [assetOf('asset-img-ok', 'image')],
      balances: { credits: 100, freeCredits: 0 },
      ...patch,
    }
  }

  it('合法镜头可以确认，提交内容只有视频节点的真实参数与输入', () => {
    const result = buildVideoBatchPlan(planInput())
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.plan.items).toHaveLength(1)
    const [only] = result.plan.items
    expect(only.videoNodeId).toBe('vid-ok')
    expect(only.imageNodeId).toBe('img-ok')
    expect(only.prompt).toBe('镜头 ok 的运镜')
    expect(only.model.key).toBe('uid-video-a')
    expect(only.referenceIds).toEqual(['asset-img-ok'])
    expect(result.plan.token).toBe('token-a')
  })

  it('确认等待期间成员/源图/视频参数/连线变化都整批 0 提交', () => {
    const changes: Array<[string, ShotPatch, string]> = [
      ['源图重新生成', { image: { assetId: 'asset-regenerated' } }, '本镜图片'],
      ['源图变成失败', { image: { status: 'failed' } }, '本镜图片'],
      ['视频提示词被改', { video: { prompt: '新运镜' } }, '提示词'],
      ['视频模型被换', { video: { modelId: 'uid-video-b' } }, '模型'],
      ['已有视频产物变化', { video: { assetId: 'asset-video-1', status: 'succeeded' } }, '产物'],
      ['参考素材被改', { video: { refAssetIds: ['other-ref'] } }, '参考素材'],
    ]
    for (const [label, patch, expected] of changes) {
      const input = planInput()
      // 冻结候选之后，画布上的状态变了（fresh 的 await 期间用户改了东西）
      const next = shot('ok', patch)
      const result = buildVideoBatchPlan({
        ...input,
        context: { ...input.context, nodes: next.nodes, edges: next.edges, groups: next.groups },
      })
      expect(result.ok, label).toBe(false)
      expect(result.ok === false && result.message).toContain('未生成任何视频')
      expect(result.ok === false && result.message).toContain(expected)
    }
  })

  it('删掉图片→视频连线、或分组成员变了，也整批 0 提交', () => {
    const input = planInput()
    const noEdge = {
      ...input,
      context: { ...input.context, edges: [] },
    }
    const result = buildVideoBatchPlan(noEdge)
    expect(result.ok).toBe(false)
    expect(result.ok === false && result.message).toContain('合法镜头')

    const next = shot('ok')
    next.groups = [group('g-ok', ['img-ok', 'vid-ok', 'aud-x'])]
    next.nodes.push(node('aud-x', 'audio', { prompt: '台词' }))
    const memberChanged = buildVideoBatchPlan({ ...input, context: { ...input.context, nodes: next.nodes, groups: next.groups } })
    expect(memberChanged.ok).toBe(false)
    expect(memberChanged.ok === false && memberChanged.message).toContain('分组成员')
  })

  it('确认时视频已经跑起来、或源图刚变成忙，都不提交（避免重复扣费）', () => {
    const input = planInput()
    const busyVideo = shot('ok', { video: { status: 'running', taskId: 'task-v' } })
    const result = buildVideoBatchPlan({
      ...input,
      context: { ...input.context, nodes: busyVideo.nodes },
    })
    expect(result.ok).toBe(false)
    expect(result.ok === false && result.message).toContain('正在生成中')

    const busySource = shot('ok', { image: { status: 'queued', taskId: 'task-i' } })
    const second = buildVideoBatchPlan({ ...input, context: { ...input.context, nodes: busySource.nodes } })
    expect(second.ok).toBe(false)
    expect(second.ok === false && second.message).toContain('本镜图片')
  })

  it('fresh 目录里模型涨价/换通道/下架/改 kind 都拒绝这张钱', () => {
    const noModel = buildVideoBatchPlan(planInput({ freshModels: [imageModel()] }))
    expect(noModel.ok).toBe(false)
    expect(noModel.ok === false && noModel.message).toContain('不在最新模型目录')

    const kindChanged = buildVideoBatchPlan(planInput({
      freshModels: [imageModel(), videoModel({ kind: 'image' })],
    }))
    expect(kindChanged.ok).toBe(false)
    expect(kindChanged.ok === false && kindChanged.message).toContain('视频模型')

    const priceChanged = buildVideoBatchPlan(planInput({
      freshModels: [imageModel(), videoModel({ credit_rate: 30 })],
    }))
    expect(priceChanged.ok).toBe(false)
    expect(priceChanged.ok === false && priceChanged.message).toContain('价格')

    const noReference = buildVideoBatchPlan(planInput({
      freshModels: [imageModel(), videoModel({ supports_reference: false })],
    }))
    expect(noReference.ok).toBe(false)

    const freeChanged = buildVideoBatchPlan(planInput({
      freshModels: [imageModel(), videoModel({ is_free: true, free_credit_rate: 2, credit_rate: 0 })],
    }))
    expect(freeChanged.ok).toBe(false)
    expect(freeChanged.ok === false && freeChanged.message).toContain('价格')
  })

  it('权威源图必须是 image，且必须仍属于当前账号', () => {
    const notImage = buildVideoBatchPlan(planInput({ ownedAssets: [assetOf('asset-img-ok', 'video')] }))
    expect(notImage.ok).toBe(false)
    expect(notImage.ok === false && notImage.message).toContain('本镜图片')

    const missing = buildVideoBatchPlan(planInput({ ownedAssets: [] }))
    expect(missing.ok).toBe(false)
    expect(missing.ok === false && missing.message).toContain('不属于当前账号')

    // 其它引用按权威类型判定：audio 直接拒绝
    const withAudio = shot('ok', { video: { refAssetIds: ['asset-audio'] } })
    const input = planInput()
    const rejected = buildVideoBatchPlan({
      ...input,
      context: { ...input.context, nodes: withAudio.nodes },
      items: planVideoBatch({ ...input.context, nodes: withAudio.nodes }).items.filter((one) => one.groupId === 'g-ok'),
      ownedAssets: [assetOf('asset-img-ok', 'image'), assetOf('asset-audio', 'audio')],
    })
    expect(rejected.ok).toBe(false)
    expect(rejected.ok === false && rejected.message).toContain('不能引用')

    // text 引用不需要参考图能力
    const withText = shot('ok', { video: { refAssetIds: ['asset-text'] } })
    const textOk = buildVideoBatchPlan({
      ...input,
      context: { ...input.context, nodes: withText.nodes },
      items: planVideoBatch({ ...input.context, nodes: withText.nodes }).items.filter((one) => one.groupId === 'g-ok'),
      ownedAssets: [assetOf('asset-img-ok', 'image'), assetOf('asset-text', 'text')],
    })
    expect(textOk.ok).toBe(true)
  })

  it('余额不足按该模型通道判定；免费用完按半价兜底，连兜底都不够才拦', () => {
    const debt = buildVideoBatchPlan(planInput({ balances: { credits: -3, freeCredits: 0 } }))
    expect(debt.ok).toBe(false)
    expect(debt.ok === false && debt.message).toContain('欠')

    // 免费通道：免费额度不够时不许拿付费积分顶替
    const spareModels = [imageModel(), videoModel({
      uid: 'uid-video-free', id: 'video-free', is_free: true, free_credit_rate: 2, credit_rate: 0,
    })]
    const freeContext = context(shot('ok', { video: { modelId: 'uid-video-free' } }), { models: spareModels })
    const freeInput = planInput({
      context: freeContext,
      freshModels: spareModels,
      balances: { credits: 100, freeCredits: 1 },
    })
    const freeResult = buildVideoBatchPlan({
      ...freeInput,
      items: planVideoBatch(freeContext).items.filter((one) => one.groupId === 'g-ok'),
    })
    // 免费不足但付费够兜底：整批可提交（服务端同规则）
    expect(freeResult.ok).toBe(true)
    // 连兜底（ceil(2/2)=1）都不够：整批 0 提交
    const brokeInput = planInput({
      context: freeContext,
      freshModels: spareModels,
      balances: { credits: 0, freeCredits: 1 },
    })
    const brokeResult = buildVideoBatchPlan({
      ...brokeInput,
      items: planVideoBatch(freeContext).items.filter((one) => one.groupId === 'g-ok'),
    })
    expect(brokeResult.ok).toBe(false)
    expect(brokeResult.ok === false && brokeResult.message).toContain('不够兜底')
  })

  it('确认等待期间这一镜的配音开始生成：整批 0 提交（与候选同一口径）', () => {
    // 候选时的这一镜带一个 idle 的配音节点；两个 await 之间它开始生成
    const parts = shot('ok')
    parts.nodes.push(node('aud-ok', 'audio', { prompt: '台词', status: 'idle' }, { x: -400, y: 0 }))
    parts.groups = [group('g-ok', ['img-ok', 'vid-ok', 'aud-ok'])]
    const ctx = context(parts)
    const table = planVideoBatch(ctx)
    expect(table.items[0].selectable).toBe(true)

    const busy = shot('ok')
    busy.nodes.push(node('aud-ok', 'audio', {
      prompt: '台词', status: 'running', taskId: 'task-aud', assetId: 'asset-aud-old',
    }, { x: -400, y: 0 }))
    busy.groups = [group('g-ok', ['img-ok', 'vid-ok', 'aud-ok'])]
    const result = buildVideoBatchPlan({
      context: { ...ctx, nodes: busy.nodes, groups: busy.groups },
      items: table.items,
      binding,
      token: 'token-a',
      navigation: 'canvas-1',
      freshModels: ctx.models,
      ownedAssets: [assetOf('asset-img-ok', 'image')],
      balances: { credits: 100, freeCredits: 0 },
    })
    expect(result.ok).toBe(false)
    expect(result.ok === false && result.message).toContain('未生成任何视频')
    expect(result.ok === false && result.message).toContain('配音')
  })

  it('重复分组 / 重复视频节点 / 空选择都拒绝', () => {
    const input = planInput()
    expect(buildVideoBatchPlan({ ...input, items: [] }).ok).toBe(false)
    expect(buildVideoBatchPlan({ ...input, items: [input.items[0], input.items[0]] }).ok).toBe(false)
  })
})

describe('纯函数：不改画布', () => {
  it('规划与确认都不写 store（输入数组保持原样）', () => {
    const parts = shot('pure')
    const before = JSON.stringify({ nodes: parts.nodes, edges: parts.edges, groups: parts.groups })
    const ctx = context(parts)
    planVideoBatch(ctx)
    const table = planVideoBatch(ctx)
    buildVideoBatchPlan({
      context: ctx,
      items: table.items,
      binding,
      token: null,
      navigation: null,
      freshModels: ctx.models,
      ownedAssets: [assetOf('asset-img-pure', 'image')],
      balances: { credits: 100, freeCredits: 0 },
    })
    expect(JSON.stringify({ nodes: parts.nodes, edges: parts.edges, groups: parts.groups })).toBe(before)
  })
})
