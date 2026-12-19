import { describe, expect, it } from 'vitest'

import type { ModelDto, OwnedAssetMeta } from '@/api/client'
import type { CanvasBinding, CanvasGroup, CanvasNode } from '@/store/canvas'

import {
  IMAGE_BATCH_LIMIT,
  buildImageBatchPlan,
  compareImageBatchSnapshot,
  deriveImageBatchSnapshot,
  planImageBatch,
  validateImageBatchSelection,
  type ImageBatchContext,
  type ImageBatchItem,
} from './imageBatch'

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

const freeImageModel = (patch: Partial<ModelDto> = {}): ModelDto => imageModel({
  uid: 'uid-free',
  id: 'image-free',
  display_name: '免费图片模型',
  credit_rate: 0,
  is_free: true,
  free_credit_rate: 1,
  ...patch,
})

const textModel = (patch: Partial<ModelDto> = {}): ModelDto => ({
  uid: 'uid-text',
  id: 'text-a',
  provider: 'prov',
  display_name: '文本模型',
  kind: 'text',
  credit_rate: 2,
  supports_reference: false,
  ...patch,
})

/** 一个最小可执行镜头：图片节点 + 已保存提示词 + 可用模型 */
function shot(
  id: string,
  patch: Partial<CanvasNode['data']> = {},
): { nodes: CanvasNode[]; groups: CanvasGroup[] } {
  return {
    nodes: [node(`img-${id}`, 'image', { prompt: `镜头 ${id} 的画面`, modelId: 'uid-image-a', ...patch })],
    groups: [group(`g-${id}`, [`img-${id}`])],
  }
}

function context(
  parts: {
    nodes: CanvasNode[]
    groups: CanvasGroup[]
    edges?: ReturnType<typeof edge>[]
    models?: ModelDto[]
  },
  patch: Partial<ImageBatchContext> = {},
): ImageBatchContext {
  return {
    nodes: parts.nodes,
    groups: parts.groups,
    edges: parts.edges ?? [],
    models: parts.models ?? [imageModel()],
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

const item = (id: string, patch: Partial<ImageBatchItem> = {}): ImageBatchItem => {
  const table = planImageBatch(context(shot(id)))
  const first = table.items[0]
  return { ...first, ...patch }
}

describe('候选：只从合法镜头派生，不改画布', () => {
  it('派生规则之外的旧分组不进候选', () => {
    const table = planImageBatch(context({
      nodes: [
        node('img-1', 'image', { prompt: '画面', modelId: 'uid-image-a' }),
        // 组内两个图片节点：不是合法镜头
        node('img-2', 'image', { prompt: '画面', modelId: 'uid-image-a' }),
        // 组内只有视频节点
        node('vid-1', 'video'),
      ],
      groups: [group('g-bad', ['img-1', 'img-2']), group('g-video', ['vid-1'])],
    }))
    expect(table.items).toEqual([])
    expect(table.selectableCount).toBe(0)
  })

  it('每镜带上真实模型名与价格，未选模型时如实说明', () => {
    const table = planImageBatch(context({
      nodes: [
        node('img-a', 'image', { prompt: 'A', modelId: 'uid-image-a' }, { x: 0, y: 0 }),
        node('img-b', 'image', { prompt: 'B' }, { x: 0, y: 200 }),
        node('img-c', 'image', { prompt: 'C', modelId: 'stale-model' }, { x: 0, y: 400 }),
      ],
      groups: [group('g-a', ['img-a']), group('g-b', ['img-b']), group('g-c', ['img-c'])],
    }))
    const [a, b, c] = table.items
    expect(a.model?.displayName).toBe('图片模型 A')
    expect(a.priceLabel).toBe('3 付费积分/次')
    expect(a.wallet).toBe('paid')
    expect(a.selectable).toBe(true)
    expect(b.selectable).toBe(false)
    expect(b.blockedReason).toContain('没有选')
    expect(c.blockedReason).toContain('不在')
  })

  it('免费模型显示免费价格与免费钱包，不冒充付费总价', () => {
    const table = planImageBatch(context(shot('free', { modelId: 'uid-free' }), { models: [freeImageModel()] }))
    const [only] = table.items
    expect(only.wallet).toBe('free')
    expect(only.priceLabel).toBe('1 免费积分/次')
  })
})

describe('默认勾选', () => {
  it('默认只勾没有图片产物且可执行的镜头', () => {
    const table = planImageBatch(context({
      nodes: [
        node('img-new', 'image', { prompt: '新', modelId: 'uid-image-a' }, { x: 0, y: 0 }),
        node('img-old', 'image', { prompt: '旧', modelId: 'uid-image-a', assetId: 'asset-old' }, { x: 0, y: 200 }),
        node('img-busy', 'image', { prompt: '忙', modelId: 'uid-image-a', status: 'running' }, { x: 0, y: 400 }),
      ],
      groups: [group('g-new', ['img-new']), group('g-old', ['img-old']), group('g-busy', ['img-busy'])],
    }))
    expect(table.defaultSelected).toEqual(['g-new'])
    const old = table.items.find((one) => one.groupId === 'g-old')
    expect(old?.hasAsset).toBe(true)
    expect(old?.selectable).toBe(true)
    expect(old?.defaultSelected).toBe(false)
  })

  it('默认最多 12 个，按表内顺序，不偷偷截断后面的合法性', () => {
    const nodes: CanvasNode[] = []
    const groups: CanvasGroup[] = []
    for (let index = 1; index <= 14; index++) {
      nodes.push(node(`img-${index}`, 'image', { prompt: `第 ${index} 镜`, modelId: 'uid-image-a' }, { x: 0, y: index * 100 }))
      groups.push(group(`g-${index}`, [`img-${index}`], { x: 0, y: index * 100 }))
    }
    const table = planImageBatch(context({ nodes, groups }))
    expect(table.items).toHaveLength(14)
    expect(table.defaultSelected).toHaveLength(IMAGE_BATCH_LIMIT)
    expect(table.defaultSelected).toEqual(
      Array.from({ length: IMAGE_BATCH_LIMIT }, (_, index) => `g-${index + 1}`),
    )
    expect(table.items.every((one) => one.selectable)).toBe(true)
  })
})

describe('选择校验', () => {
  it('0 个选择给出中文原因，不提交', () => {
    const table = planImageBatch(context(shot('a')))
    const result = validateImageBatchSelection(table.items, [])
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.message).toContain('至少选择 1 个')
  })

  it('超过 12 个明确阻止并说明当前数量，不自动截断', () => {
    const nodes: CanvasNode[] = []
    const groups: CanvasGroup[] = []
    for (let index = 1; index <= 13; index++) {
      nodes.push(node(`img-${index}`, 'image', { prompt: '画面', modelId: 'uid-image-a' }, { x: 0, y: index * 100 }))
      groups.push(group(`g-${index}`, [`img-${index}`], { x: 0, y: index * 100 }))
    }
    const table = planImageBatch(context({ nodes, groups }))
    const result = validateImageBatchSelection(
      table.items,
      table.items.map((one) => one.groupId),
    )
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.message).toContain(`${IMAGE_BATCH_LIMIT}`)
      expect(result.message).toContain('13')
    }
  })

  it('12 个选择按表内顺序通过，且不可执行项被点名', () => {
    const nodes: CanvasNode[] = []
    const groups: CanvasGroup[] = []
    for (let index = 1; index <= 12; index++) {
      nodes.push(node(`img-${index}`, 'image', { prompt: '画面', modelId: 'uid-image-a' }, { x: 0, y: index * 100 }))
      groups.push(group(`g-${index}`, [`img-${index}`], { x: 0, y: index * 100 }))
    }
    const table = planImageBatch(context({ nodes, groups }))
    const ok = validateImageBatchSelection(table.items, table.items.map((one) => one.groupId))
    expect(ok.ok).toBe(true)
    if (ok.ok) expect(ok.chosen.map((one) => one.groupId)).toEqual(table.defaultSelected)

    const blocked = validateImageBatchSelection(
      [item('a'), item('b', { selectable: false, blockedReason: '正在生成中' })],
      ['g-a', 'g-b'],
    )
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) expect(blocked.message).toContain('正在生成中')
  })
})

describe('每镜的阻塞原因', () => {
  it('正在生成中的镜头不可选', () => {
    const running = planImageBatch(context(shot('r', { status: 'running' })))
    expect(running.items[0].blockedReason).toContain('正在生成中')
    const queued = planImageBatch(context(shot('q', { status: 'queued', taskId: 't1' })))
    expect(queued.items[0].blockedReason).toContain('正在生成中')
  })

  it('目录里没有图片模型时不可选', () => {
    const table = planImageBatch(context(shot('a'), { models: [textModel()] }))
    expect(table.items[0].blockedReason).toContain('不在')
    expect(table.items[0].selectable).toBe(false)
  })

  it('选了非图片类型的模型不可选', () => {
    const table = planImageBatch(context(shot('a'), { models: [textModel({ uid: 'uid-image-a' })] }))
    expect(table.items[0].blockedReason).toContain('不是图片模型')
  })

  it('上游未就绪时给出阻塞原因，不自动跑上游', () => {
    const table = planImageBatch(context(
      {
        nodes: [
          node('vid-up', 'video', { status: 'running' }),
          node('img-1', 'image', { prompt: '画面', modelId: 'uid-image-a' }),
        ],
        groups: [group('g-1', ['img-1'])],
        edges: [edge('vid-up', 'img-1')],
      },
    ))
    expect(table.items[0].selectable).toBe(false)
    expect(table.items[0].blockedReason).toContain('上游')
  })

  it('既没有提示词也没有参考素材时不可选', () => {
    const table = planImageBatch(context(shot('a', { prompt: '' })))
    expect(table.items[0].blockedReason).toContain('提示词')
  })

  it('text 产物不算图片参考：模型不支持参考图也能选', () => {
    const table = planImageBatch(context(
      {
        nodes: [
          node('txt', 'text', { status: 'succeeded', assetId: 'asset-text' }),
          node('img-1', 'image', { prompt: '', modelId: 'uid-image-a' }),
        ],
        groups: [group('g-1', ['img-1'])],
        edges: [edge('txt', 'img-1')],
      },
      { models: [imageModel({ supports_reference: false })] },
    ))
    const [only] = table.items
    expect(only.referenceIds).toEqual(['asset-text'])
    expect(only.imageReferenceIds).toEqual([])
    expect(only.textReferenceIds).toEqual(['asset-text'])
    expect(only.selectable).toBe(true)
  })

  it('本地推测的图片参考只提示，不当硬阻塞（kind 还没复核）', () => {
    const table = planImageBatch(context(
      {
        nodes: [
          node('ref', 'image', { status: 'succeeded', assetId: 'asset-image' }),
          node('img-1', 'image', { prompt: '画面', modelId: 'uid-image-a' }),
        ],
        groups: [group('g-1', ['img-1'])],
        edges: [edge('ref', 'img-1')],
      },
      { models: [imageModel({ supports_reference: false })] },
    ))
    expect(table.referenceKindsKnown).toBe(false)
    expect(table.items[0].imageReferenceIds).toEqual(['asset-image'])
    // 推测不等于权威：还能选，确认时按服务端 kind 再判
    expect(table.items[0].selectable).toBe(true)
    expect(table.items[0].referenceHint).toContain('复核')
  })

  it('权威 kind 确认是图片、模型不支持参考图 → 不可选', () => {
    const table = planImageBatch(
      context(
        {
          nodes: [
            node('ref', 'image', { status: 'succeeded', assetId: 'asset-image' }),
            node('img-1', 'image', { prompt: '画面', modelId: 'uid-image-a' }),
          ],
          groups: [group('g-1', ['img-1'])],
          edges: [edge('ref', 'img-1')],
        },
        { models: [imageModel({ supports_reference: false })] },
      ),
      new Map([['asset-image', 'image']]),
    )
    expect(table.referenceKindsKnown).toBe(true)
    expect(table.items[0].imageReferenceIds).toEqual(['asset-image'])
    expect(table.items[0].selectable).toBe(false)
    expect(table.items[0].blockedReason).toContain('不支持')
  })

  it('image 节点产物实际是 text：不算图片参考，不误拦不支持参考图的模型', () => {
    const table = planImageBatch(
      context(
        {
          nodes: [
            node('ref', 'image', { status: 'succeeded', assetId: 'asset-text-really' }),
            node('img-1', 'image', { prompt: '画面', modelId: 'uid-image-a' }),
          ],
          groups: [group('g-1', ['img-1'])],
          edges: [edge('ref', 'img-1')],
        },
        { models: [imageModel({ supports_reference: false })] },
      ),
      new Map([['asset-text-really', 'text']]),
    )
    expect(table.items[0].imageReferenceIds).toEqual([])
    expect(table.items[0].textReferenceIds).toEqual(['asset-text-really'])
    expect(table.items[0].selectable).toBe(true)
  })

  it('权威 kind 是 audio/video 的引用直接拒绝', () => {
    for (const kind of ['audio', 'video']) {
      const table = planImageBatch(
        context({
          nodes: [
            node('txt', 'text', { status: 'succeeded', assetId: 'asset-weird' }),
            node('img-1', 'image', { prompt: '画面', modelId: 'uid-image-a' }),
          ],
          groups: [group('g-1', ['img-1'])],
          edges: [edge('txt', 'img-1')],
        }),
        new Map([['asset-weird', kind]]),
      )
      expect(table.items[0].selectable).toBe(false)
      expect(table.items[0].blockedReason).toContain('不能引用')
    }
  })

  it('手动参考图也按权威 kind 判定', () => {
    const ctx = context(
      shot('a', { prompt: '画面', refAssetIds: ['manual-1'] }),
      { models: [imageModel({ supports_reference: false })] },
    )
    const guessed = planImageBatch(ctx)
    expect(guessed.items[0].imageReferenceIds).toEqual(['manual-1'])
    expect(guessed.items[0].selectable).toBe(true)

    const authoritative = planImageBatch(ctx, new Map([['manual-1', 'image']]))
    expect(authoritative.items[0].selectable).toBe(false)
    expect(authoritative.items[0].blockedReason).toContain('不支持')

    // 手动挑的其实是文本：不算图片输入
    const asText = planImageBatch(ctx, new Map([['manual-1', 'text']]))
    expect(asText.items[0].selectable).toBe(true)
    expect(asText.items[0].textReferenceIds).toEqual(['manual-1'])
  })
})

describe('快照与漂移', () => {
  const base = context({
    nodes: [
      node('img-1', 'image', { prompt: '画面', modelId: 'uid-image-a', assetId: 'asset-old', status: 'succeeded' }),
      node('txt', 'text', { status: 'succeeded', assetId: 'asset-text' }),
    ],
    groups: [group('g-1', ['img-1'])],
    edges: [edge('txt', 'img-1')],
  })

  it('派生完整快照（含成员、参数、上游产物）', () => {
    const derived = deriveImageBatchSnapshot({ groupId: 'g-1', imageNodeId: 'img-1', ...base })
    expect(derived.ok).toBe(true)
    if (!derived.ok) return
    expect(derived.snapshot.members).toEqual(['img-1'])
    expect(derived.snapshot.modelId).toBe('uid-image-a')
    expect(derived.snapshot.prompt).toBe('画面')
    expect(derived.snapshot.assetId).toBe('asset-old')
    expect(derived.snapshot.referenceIds).toEqual(['asset-text'])
    expect(derived.snapshot.inputs).toEqual([{ sourceId: 'txt', assetId: 'asset-text' }])
  })

  it('参数、成员、上游产物任一改变都算漂移', () => {
    const derived = deriveImageBatchSnapshot({ groupId: 'g-1', imageNodeId: 'img-1', ...base })
    if (!derived.ok) throw new Error(derived.reason)
    expect(compareImageBatchSnapshot(derived.snapshot, derived.snapshot)).toBeNull()

    const changedPrompt = deriveImageBatchSnapshot({
      groupId: 'g-1',
      imageNodeId: 'img-1',
      groups: [group('g-1', ['img-1'])],
      edges: [edge('txt', 'img-1')],
      nodes: [
        node('img-1', 'image', { prompt: '改过的画面', modelId: 'uid-image-a', assetId: 'asset-old', status: 'succeeded' }),
        node('txt', 'text', { status: 'succeeded', assetId: 'asset-text' }),
      ],
    })
    expect(changedPrompt.ok).toBe(true)
    if (changedPrompt.ok) {
      expect(compareImageBatchSnapshot(derived.snapshot, changedPrompt.snapshot)).toContain('提示词')
    }

    const extraMember = deriveImageBatchSnapshot({
      groupId: 'g-1',
      imageNodeId: 'img-1',
      nodes: [
        node('img-1', 'image', { prompt: '画面', modelId: 'uid-image-a', assetId: 'asset-old', status: 'succeeded' }),
        node('txt', 'text', { status: 'succeeded', assetId: 'asset-text' }),
        node('aud', 'audio'),
      ],
      groups: [group('g-1', ['img-1', 'aud'])],
      edges: [edge('txt', 'img-1')],
    })
    expect(extraMember.ok).toBe(true)
    if (extraMember.ok) {
      expect(compareImageBatchSnapshot(derived.snapshot, extraMember.snapshot)).toContain('成员')
    }

    const upstreamChanged = deriveImageBatchSnapshot({
      groupId: 'g-1',
      imageNodeId: 'img-1',
      nodes: [
        node('img-1', 'image', { prompt: '画面', modelId: 'uid-image-a', assetId: 'asset-old', status: 'succeeded' }),
        node('txt', 'text', { status: 'succeeded', assetId: 'asset-text-new' }),
      ],
      groups: [group('g-1', ['img-1'])],
      edges: [edge('txt', 'img-1')],
    })
    expect(upstreamChanged.ok).toBe(true)
    if (upstreamChanged.ok) {
      expect(compareImageBatchSnapshot(derived.snapshot, upstreamChanged.snapshot)).toContain('上游')
    }
  })

  it('镜头分组已消失时给出真实原因', () => {
    const derived = deriveImageBatchSnapshot({
      groupId: 'g-gone', imageNodeId: 'img-1', nodes: base.nodes, groups: base.groups, edges: base.edges,
    })
    expect(derived.ok).toBe(false)
    if (!derived.ok) expect(derived.reason).toContain('分组')
  })
})

describe('确认前的计划：fresh 目录 + 素材归属 + 钱包', () => {
  const collect = (ctx: ImageBatchContext, selected: string[]) => {
    const table = planImageBatch(ctx)
    return {
      table,
      chosen: table.items.filter((one) => selected.includes(one.groupId)),
    }
  }

  const owned = (...ids: string[]): OwnedAssetMeta[] => ids.map((id) => ({ id, kind: 'text' }))

  function planOf(
    ctx: ImageBatchContext,
    chosen: ImageBatchItem[],
    patch: Partial<Parameters<typeof buildImageBatchPlan>[0]> = {},
  ) {
    return buildImageBatchPlan({
      context: ctx,
      items: chosen,
      binding,
      token: 'token-a',
      navigation: 'canvas-1',
      freshModels: ctx.models as ModelDto[],
      ownedAssets: [],
      balances: { credits: ctx.credits, freeCredits: ctx.freeCredits },
      ...patch,
    })
  }

  it('fresh 目录里模型消失时整批 0 提交', () => {
    const ctx = context(shot('a'))
    const { chosen } = collect(ctx, ['g-a'])
    const result = planOf(ctx, chosen, { freshModels: [imageModel({ uid: 'other' })] })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.message).toContain('未生成任何图片')
  })

  it('价格或通道改变时整批 0 提交', () => {
    const ctx = context(shot('a'))
    const { chosen } = collect(ctx, ['g-a'])
    const result = planOf(ctx, chosen, { freshModels: [imageModel({ credit_rate: 9 })] })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.message).toContain('价格')
  })

  it('引用素材丢失时不提交', () => {
    const ctx = context({
      nodes: [
        node('txt', 'text', { status: 'succeeded', assetId: 'asset-text' }),
        node('img-1', 'image', { prompt: '画面', modelId: 'uid-image-a' }),
      ],
      groups: [group('g-1', ['img-1'])],
      edges: [edge('txt', 'img-1')],
    })
    const { chosen } = collect(ctx, ['g-1'])
    const missing = planOf(ctx, chosen, { ownedAssets: [] })
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.message).toContain('素材')
    const ok = planOf(ctx, chosen, { ownedAssets: owned('asset-text') })
    expect(ok.ok).toBe(true)
  })

  it('权威 kind 是 text 时不当成图片参考；权威 kind 是 image 时按能力复核', () => {
    const ctx = context({
      nodes: [
        node('txt', 'text', { status: 'succeeded', assetId: 'asset-mix' }),
        node('img-1', 'image', { prompt: '', modelId: 'uid-image-a' }),
      ],
      groups: [group('g-1', ['img-1'])],
      edges: [edge('txt', 'img-1')],
      models: [imageModel({ supports_reference: false })],
    })
    const { chosen } = collect(ctx, ['g-1'])
    const asText = planOf(ctx, chosen, { ownedAssets: owned('asset-mix') })
    expect(asText.ok).toBe(true)

    const asImage = planOf(ctx, chosen, {
      ownedAssets: [{ id: 'asset-mix', kind: 'image' }],
    })
    expect(asImage.ok).toBe(false)
    if (!asImage.ok) expect(asImage.message).toContain('参考')
  })

  it('免费不足但付费够兜底：可提交；连兜底都不够才整批 0 提交（服务端同规则）', () => {
    const ctx = context(shot('free', { modelId: 'uid-free' }), { models: [freeImageModel()], freeCredits: 0 })
    const { chosen } = collect(ctx, ['g-free'])
    // 免费单价 1 → 兜底 1；付费余额足够时放行
    const fallbackOk = planOf(ctx, chosen, { balances: { credits: 100, freeCredits: 0 } })
    expect(fallbackOk.ok).toBe(true)
    const broke = planOf(ctx, chosen, { balances: { credits: 0, freeCredits: 0 } })
    expect(broke.ok).toBe(false)
    if (!broke.ok) expect(broke.message).toContain('不够兜底')
  })

  it('fresh 目录返回前模型被改（m1→m2）：整批 0 提交，不用旧校验套新状态', () => {
    const ctx = context(shot('a'))
    const { chosen } = collect(ctx, ['g-a'])
    const drifted = context(shot('a', { modelId: 'uid-image-b' }), {
      models: [imageModel(), imageModel({ uid: 'uid-image-b', id: 'image-b', display_name: '图片模型 B' })],
    })
    const result = planOf(drifted, chosen, { freshModels: ctx.models as ModelDto[] })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.message).toContain('未生成任何图片')
      expect(result.message).toContain('模型')
    }
  })

  it('fresh 返回前提示词/参考/成员/上游产物变了：整批 0 提交', () => {
    const base = {
      nodes: [
        node('txt', 'text', { status: 'succeeded', assetId: 'asset-text' }),
        node('img-1', 'image', { prompt: '画面', modelId: 'uid-image-a' }),
      ],
      groups: [group('g-1', ['img-1'])],
      edges: [edge('txt', 'img-1')],
    }
    const frozen = context(base)
    const { chosen } = collect(frozen, ['g-1'])

    const cases = [
      // 提示词被改
      { nodes: [base.nodes[0], node('img-1', 'image', { prompt: '改过的画面', modelId: 'uid-image-a' })], groups: base.groups, edges: base.edges, want: '提示词' },
      // 新增手动参考
      { nodes: [base.nodes[0], node('img-1', 'image', { prompt: '画面', modelId: 'uid-image-a', refAssetIds: ['new-ref'] })], groups: base.groups, edges: base.edges, want: '参考' },
      // 上游产物被重新生成
      { nodes: [node('txt', 'text', { status: 'succeeded', assetId: 'asset-text-new' }), base.nodes[1]], groups: base.groups, edges: base.edges, want: '上游' },
      // 分组多了成员
      { nodes: [base.nodes[0], base.nodes[1], node('aud', 'audio')], groups: [group('g-1', ['img-1', 'aud'])], edges: base.edges, want: '成员' },
    ]
    for (const one of cases) {
      const live = context({ nodes: one.nodes, groups: one.groups, edges: one.edges })
      const result = planOf(live, chosen, {
        ownedAssets: [{ id: 'asset-text', kind: 'text' }],
        freshModels: live.models as ModelDto[],
      })
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.message).toContain('未生成任何图片')
        expect(result.message).toContain(one.want)
      }
    }
  })

  it('text 上游的产物实际是 video：不放过', () => {
    const ctx = context({
      nodes: [
        node('txt', 'text', { status: 'succeeded', assetId: 'asset-weird' }),
        node('img-1', 'image', { prompt: '画面', modelId: 'uid-image-a' }),
      ],
      groups: [group('g-1', ['img-1'])],
      edges: [edge('txt', 'img-1')],
    })
    const { chosen } = collect(ctx, ['g-1'])
    const result = planOf(ctx, chosen, { ownedAssets: [{ id: 'asset-weird', kind: 'video' }] })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.message).toContain('不能引用')
  })

  it('image 节点上游产物实际是 text：不误拦不支持参考图的模型', () => {
    const ctx = context({
      nodes: [
        node('ref', 'image', { status: 'succeeded', assetId: 'asset-text-really' }),
        node('img-1', 'image', { prompt: '画面', modelId: 'uid-image-a' }),
      ],
      groups: [group('g-1', ['img-1'])],
      edges: [edge('ref', 'img-1')],
      models: [imageModel({ supports_reference: false })],
    })
    const { chosen } = collect(ctx, ['g-1'])
    const result = planOf(ctx, chosen, { ownedAssets: [{ id: 'asset-text-really', kind: 'text' }] })
    expect(result.ok).toBe(true)
  })

  it('入口也挡 13 个 / 重复镜头 / 同一个图片节点', () => {
    const nodes: CanvasNode[] = []
    const groups: CanvasGroup[] = []
    for (let index = 1; index <= 13; index++) {
      nodes.push(node(`img-${index}`, 'image', { prompt: '画面', modelId: 'uid-image-a' }, { x: 0, y: index * 100 }))
      groups.push(group(`g-${index}`, [`img-${index}`], { x: 0, y: index * 100 }))
    }
    const ctx = context({ nodes, groups })
    const table = planImageBatch(ctx)
    const tooMany = planOf(ctx, table.items)
    expect(tooMany.ok).toBe(false)
    if (!tooMany.ok) expect(tooMany.message).toContain('12')

    const one = table.items[0]
    const duplicate = planOf(ctx, [one, { ...one }])
    expect(duplicate.ok).toBe(false)
    if (!duplicate.ok) expect(duplicate.message).toContain('重复')

    const sameNode = planOf(ctx, [one, { ...table.items[1], imageNodeId: one.imageNodeId }])
    expect(sameNode.ok).toBe(false)
    if (!sameNode.ok) expect(sameNode.message).toContain('同一个图片节点')
  })

  it('fresh/归属等待期间这一镜开始生成：整批 0 提交', () => {
    const ctx = context(shot('a'))
    const { chosen } = collect(ctx, ['g-a'])
    const running = context(shot('a', { status: 'running', taskId: 'other' }))
    const result = planOf(running, chosen)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.message).toContain('正在生成中')
      expect(result.message).toContain('未生成任何图片')
    }
  })

  it('fresh 等待期间上游变成未就绪：整批 0 提交', () => {
    const base = {
      nodes: [
        node('txt', 'text', { status: 'succeeded', assetId: 'asset-text' }),
        node('img-1', 'image', { prompt: '', modelId: 'uid-image-a' }),
      ],
      groups: [group('g-1', ['img-1'])],
      edges: [edge('txt', 'img-1')],
    }
    const frozen = context(base)
    const { chosen } = collect(frozen, ['g-1'])
    const live = context({
      nodes: [node('txt', 'text', { status: 'running' }), base.nodes[1]],
      groups: base.groups,
      edges: base.edges,
    })
    const result = planOf(live, chosen, { ownedAssets: [{ id: 'asset-text', kind: 'text' }] })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      // 上游变忙既可能表现为"上游产物已变化"，也可能表现为"上游未就绪"：
      // 两种都必须整批 0 提交，不能拿旧上游付费
      expect(result.message).toContain('未生成任何图片')
      expect(result.message).toContain('上游')
    }
  })

  it('通过后给出冻结快照与模型信息，顺序与选择一致', () => {
    const ctx = context({
      nodes: [
        node('img-1', 'image', { prompt: 'A', modelId: 'uid-image-a' }, { x: 0, y: 0 }),
        node('img-2', 'image', { prompt: 'B', modelId: 'uid-image-a' }, { x: 0, y: 200 }),
      ],
      groups: [group('g-1', ['img-1']), group('g-2', ['img-2'])],
    })
    const { chosen } = collect(ctx, ['g-2', 'g-1'])
    const result = planOf(ctx, chosen)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.plan.items.map((one) => one.groupId)).toEqual(['g-1', 'g-2'])
    expect(result.plan.binding).toEqual(binding)
    expect(result.plan.token).toBe('token-a')
    expect(result.plan.navigation).toBe('canvas-1')
    expect(result.plan.items[0].snapshot.prompt).toBe('A')
    expect(result.plan.items[0].model.key).toBe('uid-image-a')
  })
})
