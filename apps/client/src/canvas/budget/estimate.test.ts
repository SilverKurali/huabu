import type { Edge } from '@xyflow/react'
import { describe, expect, it } from 'vitest'

import type { ModelDto } from '@/api/client'
import { deriveRows, type StoryboardTableModel } from '@/canvas/storyboard-table/rows'
import type { CanvasGroup, CanvasNode } from '@/store/canvas'

import { estimateStoryboardBudget, type CostChannel } from './estimate'

/**
 * 契约 §2 的八条规则逐条至少一例。输入一律经**真实的 `deriveRows`** 派生，
 * 不手搓 `StoryboardTableRow`：手搓出来的是"我以为的行形状"，真实派生器少一个字段
 * 这里也照样绿，那就等于没测。
 */

const modelDto = (
  id: string,
  kind: string,
  credit: number,
  patch: Partial<ModelDto> = {},
): ModelDto => ({
  id,
  provider: 'mock',
  display_name: id,
  kind,
  credit_rate: credit,
  supports_reference: false,
  ...patch,
})

const node = (
  id: string,
  kind: CanvasNode['data']['kind'],
  patch: Partial<CanvasNode['data']> = {},
  y = 0,
): CanvasNode => ({
  id,
  type: kind,
  position: { x: 0, y },
  data: { kind, title: id, status: 'idle', ...patch },
})

const edge = (source: string, target: string): Edge => ({
  id: `edge-${source}-${target}`,
  source,
  target,
})

const group = (id: string, memberIds: string[], y = 0): CanvasGroup => ({
  id,
  name: `镜头 ${id}`,
  x: 0,
  y,
  w: 420,
  h: 440,
  memberIds,
})

interface Shot {
  id: string
  /** 图片节点上有产物 = 这一镜的图已经生成过 */
  imageAssetId?: string
  /** 不给 = 这一镜没有视频节点 */
  video?: { assetId?: string }
  /** 不给 = 这一镜没有配音节点 */
  audio?: { assetId?: string; modelId?: string }
}

/**
 * 一个镜头 = 分组里 1 张图 +（可选）1 个视频 +（可选）1 个音频；
 * 视频必须有一条 image → video 连线，否则 `deriveRows` 会整组跳过。
 */
function tableOf(shots: Shot[]): StoryboardTableModel {
  const nodes: CanvasNode[] = []
  const edges: Edge[] = []
  const groups: CanvasGroup[] = []

  shots.forEach((shot, index) => {
    const y = index * 120
    const imageId = `img-${shot.id}`
    nodes.push(node(imageId, 'image', { assetId: shot.imageAssetId }, y))
    const members = [imageId]

    if (shot.video) {
      const videoId = `vid-${shot.id}`
      nodes.push(node(videoId, 'video', { assetId: shot.video.assetId }, y))
      edges.push(edge(imageId, videoId))
      members.push(videoId)
    }
    if (shot.audio) {
      const audioId = `aud-${shot.id}`
      nodes.push(node(audioId, 'audio', {
        assetId: shot.audio.assetId,
        modelId: shot.audio.modelId,
      }, y))
      members.push(audioId)
    }
    groups.push(group(`g-${shot.id}`, members, y))
  })

  return deriveRows({ nodes, edges, groups })
}

/** 按节点 id 取模型：模拟调用方从 store 里取节点上记着的 modelId */
const modelOfMap = (map: Record<string, string>) => (nodeId: string) => map[nodeId]

/** 通道按契约顺序取出来，避免每条断言都写一遍 `channels[1]` 的下标含义 */
const channelOf = (estimate: ReturnType<typeof estimateStoryboardBudget>, channel: CostChannel) => {
  const found = estimate.channels.find((one) => one.channel === channel)
  if (!found) throw new Error(`缺少通道 ${channel}`)
  return found
}

/** 深冻结：任何一处写回都会在严格模式下抛错，用来证明纯函数不改入参 */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    const bag = value as unknown as Record<string, unknown>
    for (const key of Object.keys(bag)) deepFreeze(bag[key])
    Object.freeze(value)
  }
  return value
}

describe('规则 1/2/6：条目口径与通道顺序', () => {
  const threeShots = (): Shot[] => [
    { id: 'a' }, // 只有图片
    { id: 'b', video: {} }, // 图片 + 视频
    { id: 'c', video: {}, audio: { modelId: 'aud-voice' } }, // 图片 + 视频 + 配音
  ]
  const catalog: ModelDto[] = [
    modelDto('img-cheap', 'image', 2),
    modelDto('vid-cheap', 'video', 3),
    modelDto('aud-cheap', 'audio', 1),
    modelDto('aud-voice', 'audio', 1),
  ]

  it('三个通道各自只算"有节点且还没生成"的镜头', () => {
    const estimate = estimateStoryboardBudget(tableOf(threeShots()), catalog)

    expect(estimate.channels.map((one) => one.channel)).toEqual(['image', 'video', 'audio'])
    expect(channelOf(estimate, 'image')).toEqual({
      channel: 'image', count: 3, credits: 6, metered: false, missing: 0, freeItems: 0, fallbackItems: 0,
    })
    expect(channelOf(estimate, 'video')).toEqual({
      channel: 'video', count: 2, credits: 6, metered: false, missing: 0, freeItems: 0, fallbackItems: 0,
    })
    expect(channelOf(estimate, 'audio')).toEqual({
      channel: 'audio', count: 1, credits: 1, metered: false, missing: 0, freeItems: 0, fallbackItems: 0,
    })
    expect(estimate.total).toBe(13)
    expect(estimate.paid).toBe(13)
    expect(estimate.freeItems).toBe(0)
    expect(estimate.freeCredits).toBe(0)
    expect(estimate.missing).toBe(0)
  })

  it('已有产物的条目不进对应通道（三种通道分别判断）', () => {
    const shots: Shot[] = [
      { id: 'a', imageAssetId: 'asset-a' },
      { id: 'b', video: { assetId: 'asset-b' } },
      { id: 'c', video: {}, audio: { assetId: 'asset-c', modelId: 'aud-voice' } },
    ]
    const estimate = estimateStoryboardBudget(tableOf(shots), catalog)

    // a 的图已生成、b 的视频已生成、c 的配音已生成 → 各自都不再付一次
    expect(channelOf(estimate, 'image')).toEqual({
      channel: 'image', count: 2, credits: 4, metered: false, missing: 0, freeItems: 0, fallbackItems: 0,
    })
    expect(channelOf(estimate, 'video')).toEqual({
      channel: 'video', count: 1, credits: 3, metered: false, missing: 0, freeItems: 0, fallbackItems: 0,
    })
    expect(channelOf(estimate, 'audio')).toEqual({
      channel: 'audio', count: 0, credits: 0, metered: false, missing: 0, freeItems: 0, fallbackItems: 0,
    })
    expect(estimate.total).toBe(7)
  })

  it('空模型里三个通道都在、count 全为 0（界面按位置渲染）', () => {
    const estimate = estimateStoryboardBudget(tableOf([]), catalog)
    expect(estimate.channels).toHaveLength(3)
    expect(estimate.channels.map((one) => one.channel)).toEqual(['image', 'video', 'audio'])
    for (const channel of estimate.channels) {
      expect(channel.count).toBe(0)
      expect(channel.credits).toBe(0)
      expect(channel.missing).toBe(0)
      expect(channel.metered).toBe(false)
    }
    expect(estimate).toEqual({
      channels: [
        { channel: 'image', count: 0, credits: 0, metered: false, missing: 0, freeItems: 0, fallbackItems: 0 },
        { channel: 'video', count: 0, credits: 0, metered: false, missing: 0, freeItems: 0, fallbackItems: 0 },
        { channel: 'audio', count: 0, credits: 0, metered: false, missing: 0, freeItems: 0, fallbackItems: 0 },
      ],
      total: 0,
      missing: 0,
      freeItems: 0,
      paid: 0,
      freeCredits: 0,
      fallbackItems: 0,
      fallbackPaid: 0,
    })
  })

  it('空模型目录：条目照样计数，但全部判成缺模型（不按 0 算）', () => {
    const estimate = estimateStoryboardBudget(tableOf(threeShots()), [])
    expect(channelOf(estimate, 'image').count).toBe(3)
    expect(channelOf(estimate, 'image').credits).toBe(0)
    expect(channelOf(estimate, 'image').missing).toBe(3)
    expect(channelOf(estimate, 'video').missing).toBe(2)
    expect(channelOf(estimate, 'audio').missing).toBe(1)
    expect(estimate.missing).toBe(6)
    expect(estimate.total).toBe(0)
  })
})

describe('规则 3：模型选择（条目自己的 → 目录默认 → missing）', () => {
  it('modelOf 给的模型按条目算；没给的条目落到目录默认模型', () => {
    const catalog = [modelDto('img-cheap', 'image', 2), modelDto('img-pricey', 'image', 5)]
    const table = tableOf([{ id: 'a' }, { id: 'b' }])
    const estimate = estimateStoryboardBudget(table, catalog, {
      modelOf: modelOfMap({ 'img-a': 'img-pricey' }),
    })

    // a 显式选了 5 分模型，b 没有 → 目录最便宜的 2 分
    expect(channelOf(estimate, 'image')).toEqual({
      channel: 'image', count: 2, credits: 7, metered: false, missing: 0, freeItems: 0, fallbackItems: 0,
    })
    expect(estimate.paid).toBe(7)
  })

  it('不传 modelOf 时全部按目录默认模型估（不是 missing）', () => {
    const catalog = [modelDto('img-cheap', 'image', 2), modelDto('img-pricey', 'image', 5)]
    const estimate = estimateStoryboardBudget(tableOf([{ id: 'a' }, { id: 'b' }]), catalog)
    expect(channelOf(estimate, 'image').credits).toBe(4)
    expect(estimate.missing).toBe(0)
  })

  it('条目记着的模型下架了 → 退回目录默认模型，不算缺模型', () => {
    const catalog = [modelDto('img-cheap', 'image', 2)]
    const estimate = estimateStoryboardBudget(tableOf([{ id: 'a' }]), catalog, {
      modelOf: modelOfMap({ 'img-a': 'img-gone' }),
    })
    expect(channelOf(estimate, 'image').credits).toBe(2)
    expect(estimate.missing).toBe(0)
  })

  it('目录里连默认模型都没有 → missing++，该条目不贡献积分', () => {
    // 只有音频目录：图片与视频通道无从估价，配音照常能算
    const catalog = [modelDto('aud-cheap', 'audio', 1)]
    const estimate = estimateStoryboardBudget(tableOf([
      { id: 'a', video: {} },
      { id: 'b', audio: { modelId: 'aud-cheap' } },
    ]), catalog)

    expect(channelOf(estimate, 'image')).toMatchObject({ count: 2, credits: 0, missing: 2 })
    expect(channelOf(estimate, 'video')).toMatchObject({ count: 1, credits: 0, missing: 1 })
    expect(estimate.missing).toBe(3)
    // total = 只有配音那 1 分；两张图 + 一条视频一点都没算进去
    expect(estimate.total).toBe(1)
  })

  it('missing > 0 时 total 是下限：3 张图缺模型，估算 1 明显小于"真实至少 13"', () => {
    const catalog = [modelDto('aud-cheap', 'audio', 1)]
    const estimate = estimateStoryboardBudget(tableOf([
      { id: 'a' },
      { id: 'b' },
      { id: 'c', audio: { modelId: 'aud-cheap' } },
    ]), catalog)

    // 三个镜头各有一张图，目录里没有图片模型 → 三张都算不出来
    expect(estimate.missing).toBe(3)
    expect(channelOf(estimate, 'image')).toMatchObject({ count: 3, credits: 0, missing: 3 })
    expect(estimate.total).toBe(1)
    // 图片按 4 分/张补上后真实值不低于 1 + 3×4；估算值只可能更小
    expect(estimate.total).toBeLessThan(1 + 3 * 4)
  })

  it('默认模型按积分升序 → id 升序：积分低者优先，同价时 id 小者优先', () => {
    // 同价 2 分，但只有 zzz 是按量结算：默认若挑中它，metered 就会是 true
    const tieAsc = [
      modelDto('aaa-fixed', 'image', 2),
      modelDto('zzz-metered', 'image', 2, { cost_unit: 'per_1m_token' }),
    ]
    expect(channelOf(estimateStoryboardBudget(tableOf([{ id: 'a' }]), tieAsc), 'image').metered)
      .toBe(false)

    // 换成按量那条 id 更小 → 默认落在它身上
    const tieAscOther = [
      modelDto('aaa-metered', 'image', 2, { cost_unit: 'per_1m_token' }),
      modelDto('zzz-fixed', 'image', 2),
    ]
    const otherDefault = estimateStoryboardBudget(tableOf([{ id: 'a' }]), tieAscOther)
    expect(channelOf(otherDefault, 'image').metered).toBe(true)

    // 积分优先于 id：id 靠后的便宜模型仍然胜出
    const cheapLater = [
      modelDto('aaa-pricey', 'image', 5),
      modelDto('zzz-cheap', 'image', 2),
    ]
    expect(channelOf(estimateStoryboardBudget(tableOf([{ id: 'a' }]), cheapLater), 'image').credits)
      .toBe(2)
  })

  it('模型标识优先 uid、兼容只存过 id 的旧节点', () => {
    const catalog = [
      modelDto('shared', 'image', 2, { uid: 'u-1' }),
      modelDto('shared', 'image', 7, { uid: 'u-2' }),
    ]
    const byUid = estimateStoryboardBudget(tableOf([{ id: 'a' }]), catalog, {
      modelOf: modelOfMap({ 'img-a': 'u-2' }),
    })
    expect(channelOf(byUid, 'image').credits).toBe(7)

    // 旧节点存的是裸 id：落到该 id 的第一条，而不是被判成"下架"再用默认价重算
    const byId = estimateStoryboardBudget(tableOf([{ id: 'a' }]), catalog, {
      modelOf: modelOfMap({ 'img-a': 'shared' }),
    })
    expect(channelOf(byId, 'image').credits).toBe(2)
  })

  it('配音优先用行上的 audioModelId，行上没有才问 modelOf', () => {
    const catalog = [modelDto('aud-row', 'audio', 4), modelDto('aud-store', 'audio', 9)]
    const fromRow = estimateStoryboardBudget(
      tableOf([{ id: 'a', audio: { modelId: 'aud-row' } }]),
      catalog,
      { modelOf: modelOfMap({ 'aud-a': 'aud-store' }) },
    )
    expect(channelOf(fromRow, 'audio').credits).toBe(4)

    const fromStore = estimateStoryboardBudget(
      tableOf([{ id: 'a', audio: {} }]),
      catalog,
      { modelOf: modelOfMap({ 'aud-a': 'aud-store' }) },
    )
    expect(channelOf(fromStore, 'audio').credits).toBe(9)
  })
})

describe('规则 4：免费通道不进 paid', () => {
  it('免费模型按 free_credit_rate 计免费积分，不扣付费钱包', () => {
    const catalog = [
      modelDto('img-free', 'image', 9, { is_free: true, free_credit_rate: 2 }),
      modelDto('aud-free', 'audio', 9, { is_free: true, free_credit_rate: 3 }),
      modelDto('vid-paid', 'video', 3),
    ]
    const estimate = estimateStoryboardBudget(
      tableOf([
        { id: 'a', audio: { modelId: 'aud-free' } },
        { id: 'b', video: {}, audio: { modelId: 'aud-free' } },
      ]),
      catalog,
      { modelOf: modelOfMap({ 'img-a': 'img-free', 'img-b': 'img-free' }) },
    )

    // 免费模型的 credit_rate 是 9，一分钱都不能进 paid
    expect(channelOf(estimate, 'image')).toEqual({
      channel: 'image', count: 2, credits: 4, metered: false, missing: 0, freeItems: 2, fallbackItems: 0,
    })
    expect(channelOf(estimate, 'audio')).toEqual({
      channel: 'audio', count: 2, credits: 6, metered: false, missing: 0, freeItems: 2, fallbackItems: 0,
    })
    expect(estimate.freeItems).toBe(4)
    expect(estimate.freeCredits).toBe(10)
    expect(estimate.paid).toBe(3) // 只有那条视频
    expect(estimate.total).toBe(13) // 通道之和 = paid + freeCredits
  })

  it('free_credit_rate 缺失时按 1 算', () => {
    const catalog = [modelDto('img-free', 'image', 0, { is_free: true })]
    const estimate = estimateStoryboardBudget(tableOf([{ id: 'a' }]), catalog)
    expect(estimate.freeCredits).toBe(1)
    expect(estimate.freeItems).toBe(1)
    expect(estimate.paid).toBe(0)
  })
})

describe('规则 5：按用量结算只打标，预扣值仍计入', () => {
  it('per_1m_token 的通道 metered = true，预扣积分照算', () => {
    const catalog = [modelDto('aud-metered', 'audio', 4, { cost_unit: 'per_1m_token' })]
    const estimate = estimateStoryboardBudget(
      tableOf([{ id: 'a', audio: { modelId: 'aud-metered' } }]),
      catalog,
    )
    expect(channelOf(estimate, 'audio')).toEqual({
      channel: 'audio', count: 1, credits: 4, metered: true, missing: 0, freeItems: 0, fallbackItems: 0,
    })
    expect(estimate.paid).toBe(4)
  })

  it('别的计量单位（per_1k_char / 空）在服务端是固定价，不标 metered', () => {
    const charBilled = [modelDto('aud-char', 'audio', 4, { cost_unit: 'per_1k_char' })]
    const noUnit = [modelDto('aud-nounit', 'audio', 4)]
    const charEstimate = estimateStoryboardBudget(
      tableOf([{ id: 'a', audio: { modelId: 'aud-char' } }]),
      charBilled,
    )
    const noUnitEstimate = estimateStoryboardBudget(
      tableOf([{ id: 'a', audio: { modelId: 'aud-nounit' } }]),
      noUnit,
    )
    expect(channelOf(charEstimate, 'audio').metered).toBe(false)
    expect(channelOf(charEstimate, 'audio').credits).toBe(4)
    expect(channelOf(noUnitEstimate, 'audio').metered).toBe(false)
  })

  it('免费通道不会因为残留 cost_unit 被打成 metered（服务端走 free_call）', () => {
    const catalog = [
      modelDto('img-free', 'image', 0, {
        is_free: true, free_credit_rate: 1, cost_unit: 'per_1m_token',
      }),
    ]
    const estimate = estimateStoryboardBudget(tableOf([{ id: 'a' }]), catalog)
    expect(channelOf(estimate, 'image').metered).toBe(false)
    expect(channelOf(estimate, 'image').credits).toBe(1)
    expect(estimate.paid).toBe(0)
  })

  it('同一通道里只要有一条按量就整条打标', () => {
    const catalog = [
      modelDto('aud-fixed', 'audio', 1),
      modelDto('aud-metered', 'audio', 4, { cost_unit: 'per_1m_token' }),
    ]
    const estimate = estimateStoryboardBudget(
      tableOf([
        { id: 'a', audio: { modelId: 'aud-fixed' } },
        { id: 'b', audio: { modelId: 'aud-metered' } },
      ]),
      catalog,
    )
    expect(channelOf(estimate, 'audio')).toEqual({
      channel: 'audio', count: 2, credits: 5, metered: true, missing: 0, freeItems: 0, fallbackItems: 0,
    })
  })
})

describe('preferFree：只影响兜底，不覆盖已定的模型', () => {
  // 免费模型同时带非零 credit_rate（促销 / 历史目录）：逐分比价会挑到付费那条
  const catalog = [
    modelDto('img-free', 'image', 6, { is_free: true, free_credit_rate: 2 }),
    modelDto('img-paid', 'image', 2),
  ]

  it('默认（preferFree 未传）= true：未定模型的条目按免费通道估', () => {
    const estimate = estimateStoryboardBudget(tableOf([{ id: 'a' }]), catalog)
    expect(channelOf(estimate, 'image')).toEqual({
      channel: 'image', count: 1, credits: 2, metered: false, missing: 0, freeItems: 1, fallbackItems: 0,
    })
    expect(estimate.freeItems).toBe(1)
    expect(estimate.freeCredits).toBe(2)
    expect(estimate.paid).toBe(0)
  })

  it('preferFree: false 关掉免费优先，回到严格的积分升序默认模型', () => {
    const estimate = estimateStoryboardBudget(tableOf([{ id: 'a' }]), catalog, {
      preferFree: false,
    })
    expect(channelOf(estimate, 'image').credits).toBe(2)
    expect(estimate.freeItems).toBe(0)
    expect(estimate.freeCredits).toBe(0)
    expect(estimate.paid).toBe(2)
  })

  it('条目自己选了付费模型时，preferFree 默认值也覆盖不了它', () => {
    const estimate = estimateStoryboardBudget(tableOf([{ id: 'a' }]), catalog, {
      modelOf: modelOfMap({ 'img-a': 'img-paid' }),
    })
    expect(estimate.paid).toBe(2)
    expect(estimate.freeItems).toBe(0)
  })

  it('条目自己选了免费模型时，preferFree: false 也照它算', () => {
    const estimate = estimateStoryboardBudget(tableOf([{ id: 'a' }]), catalog, {
      preferFree: false,
      modelOf: modelOfMap({ 'img-a': 'img-free' }),
    })
    expect(estimate.freeCredits).toBe(2)
    expect(estimate.paid).toBe(0)
  })

  it('目录里没有免费模型时 preferFree 无差别', () => {
    const paidOnly = [modelDto('img-a', 'image', 3), modelDto('img-b', 'image', 5)]
    const prefer = estimateStoryboardBudget(tableOf([{ id: 'a' }]), paidOnly)
    const strict = estimateStoryboardBudget(tableOf([{ id: 'a' }]), paidOnly, {
      preferFree: false,
    })
    expect(prefer).toEqual(strict)
    expect(prefer.paid).toBe(3)
  })
})

describe('规则 8：纯函数', () => {
  it('深冻结的分镜表与模型目录照样能算，且一个字段都没被改写', () => {
    const catalog = [
      modelDto('img-cheap', 'image', 2),
      modelDto('vid-free', 'video', 0, { is_free: true, free_credit_rate: 1 }),
      modelDto('aud-metered', 'audio', 4, { cost_unit: 'per_1m_token' }),
    ]
    const table = tableOf([
      { id: 'a', video: {}, audio: { modelId: 'aud-metered' } },
      { id: 'b', video: {} },
    ])
    const beforeTable = JSON.stringify(table)
    const beforeCatalog = JSON.stringify(catalog)

    deepFreeze(table)
    deepFreeze(catalog)

    const estimate = estimateStoryboardBudget(table, catalog)

    expect(estimate.missing).toBe(0)
    // 图 2×2 付费 + 视频免费 1×2 + 配音 4 付费
    expect(estimate.total).toBe(4 + 2 + 4)
    expect(JSON.stringify(table)).toBe(beforeTable)
    expect(JSON.stringify(catalog)).toBe(beforeCatalog)
  })

  it('同一输入连续两次结果相同（没有藏起来的可变状态）', () => {
    const catalog = [modelDto('img-cheap', 'image', 2), modelDto('aud-cheap', 'audio', 1)]
    const table = tableOf([{ id: 'a', audio: { modelId: 'aud-cheap' } }])
    expect(estimateStoryboardBudget(table, catalog)).toEqual(
      estimateStoryboardBudget(table, catalog),
    )
  })
})

// ---------------------------------------------------------------------------
// 动态折算：免费余额不够时，超出部分按 freeFallbackCost(rate) 折算成付费积分
// ---------------------------------------------------------------------------

describe('动态折算：免费余额耗尽 → 半价兜底', () => {
  // free_credit_rate=2 → freeFallbackCost=ceil(2/2)=1
  const catalog = [
    modelDto('img-free', 'image', 9, { is_free: true, free_credit_rate: 2 }),
  ]

  it('不传 freeBalance → 静态口径，所有免费条目都按免费算', () => {
    const estimate = estimateStoryboardBudget(tableOf([{ id: 'a' }, { id: 'b' }]), catalog)
    expect(estimate.freeItems).toBe(2)
    expect(estimate.freeCredits).toBe(4)
    expect(estimate.fallbackItems).toBe(0)
    expect(estimate.fallbackPaid).toBe(0)
    expect(estimate.paid).toBe(0)
  })

  it('freeBalance 够覆盖全部 → 全走免费，不触发兜底', () => {
    const estimate = estimateStoryboardBudget(tableOf([{ id: 'a' }, { id: 'b' }]), catalog, {
      freeBalance: 10,
    })
    expect(estimate.freeItems).toBe(2)
    expect(estimate.freeCredits).toBe(4)
    expect(estimate.fallbackItems).toBe(0)
    expect(estimate.fallbackPaid).toBe(0)
    expect(estimate.paid).toBe(0)
  })

  it('freeBalance 刚好够 1 条 → 第 1 条走免费、第 2 条走兜底', () => {
    const estimate = estimateStoryboardBudget(tableOf([{ id: 'a' }, { id: 'b' }]), catalog, {
      freeBalance: 2,
    })
    expect(estimate.freeItems).toBe(1)
    expect(estimate.freeCredits).toBe(2)
    expect(estimate.fallbackItems).toBe(1)
    expect(estimate.fallbackPaid).toBe(1) // ceil(2/2)=1
    expect(estimate.paid).toBe(1)
    expect(estimate.total).toBe(3) // 2(免费) + 1(兜底)
  })

  it('freeBalance=0 → 全部走兜底', () => {
    const estimate = estimateStoryboardBudget(tableOf([{ id: 'a' }, { id: 'b' }]), catalog, {
      freeBalance: 0,
    })
    expect(estimate.freeItems).toBe(0)
    expect(estimate.freeCredits).toBe(0)
    expect(estimate.fallbackItems).toBe(2)
    expect(estimate.fallbackPaid).toBe(2) // 2 × ceil(2/2)=1
    expect(estimate.paid).toBe(2)
    expect(estimate.total).toBe(2)
  })

  it('freeWindowOpen=false → 免费窗口关闭，全走兜底（即使有余额）', () => {
    const estimate = estimateStoryboardBudget(tableOf([{ id: 'a' }]), catalog, {
      freeBalance: 100,
      freeWindowOpen: false,
    })
    expect(estimate.freeItems).toBe(0)
    expect(estimate.fallbackItems).toBe(1)
    expect(estimate.fallbackPaid).toBe(1)
    expect(estimate.paid).toBe(1)
  })

  it('free_credit_rate=3 → freeFallbackCost=ceil(3/2)=2', () => {
    const cat3 = [modelDto('img-free', 'image', 9, { is_free: true, free_credit_rate: 3 })]
    const estimate = estimateStoryboardBudget(tableOf([{ id: 'a' }]), cat3, { freeBalance: 0 })
    expect(estimate.fallbackItems).toBe(1)
    expect(estimate.fallbackPaid).toBe(2)
    expect(estimate.paid).toBe(2)
  })

  it('通道级 freeItems/fallbackItems 正确拆分', () => {
    const cat = [
      modelDto('img-free', 'image', 9, { is_free: true, free_credit_rate: 2 }),
      modelDto('aud-free', 'audio', 9, { is_free: true, free_credit_rate: 1 }),
    ]
    // freeBalance=2 → 图片第1条走免费(rate=2, 余额剩0)，图片第2条走兜底
    // 音频第1条 rate=1 余额已=0 → 走兜底 ceil(1/2)=1
    const estimate = estimateStoryboardBudget(
      tableOf([{ id: 'a', audio: { modelId: 'aud-free' } }, { id: 'b', audio: { modelId: 'aud-free' } }]),
      cat,
      { freeBalance: 2, modelOf: modelOfMap({ 'img-a': 'img-free', 'img-b': 'img-free' }) },
    )
    const img = channelOf(estimate, 'image')
    const aud = channelOf(estimate, 'audio')
    expect(img.freeItems).toBe(1)
    expect(img.fallbackItems).toBe(1)
    expect(aud.freeItems).toBe(0)
    expect(aud.fallbackItems).toBe(2)
    expect(estimate.fallbackItems).toBe(3)
    expect(estimate.fallbackPaid).toBe(3) // img:ceil(2/2)=1 + aud:2×ceil(1/2)=2
  })
})
