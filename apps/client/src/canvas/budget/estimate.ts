import { freeFallbackCost } from '@/canvas/balances'
import type { ModelDto } from '@/api/client'
import type { StoryboardTableModel, StoryboardTableRow } from '@/canvas/storyboard-table/rows'

/**
 * 分镜整链的**只读**预算预估（R24 契约 §2）。
 *
 * 只回答一个问题：照现在这份分镜表，把还没做的图/视频/配音都跑一遍要花多少积分。
 * 它不读 store、不发请求、不扣费、不改任何入参——同样的输入永远得到同样的输出，
 * 所以界面可以在每次渲染时直接算，不需要也不允许把结果存进 store（存下来必然与
 * 真实模型目录漂移，用户看到的数字会和实际扣费对不上）。
 *
 * 金额口径一律对着既有实现写，不在这里另立一套：付费单价取 `credit_rate`（整数，
 * 与服务端 `int(prepaid)` 同口径）、免费通道取 `free_credit_rate ?? 1`、
 * 「按用量结算」只认 `per_1m_token`（服务端 `settlement.METERED_UNIT` 才是权威）。
 */

/** 一条链里的三种花钱通道；顺序是契约规定的渲染顺序 */
export type CostChannel = 'image' | 'video' | 'audio'

/** 契约规定的顺序：界面按位置渲染，不按 count 重排 */
const CHANNELS: readonly CostChannel[] = ['image', 'video', 'audio']

/**
 * 服务端只在这个计量单位上按用量结算（`settlement.METERED_UNIT`）。
 *
 * 别的 `cost_unit`（`per_second` / `per_1k_char` / 空）在服务端都是**固定价预扣**，
 * 所以不能一律标成「按用量」——那会让用户以为还会补扣一笔其实不会发生的钱。
 */
const METERED_COST_UNIT = 'per_1m_token'

export interface ChannelCost {
  channel: CostChannel
  /** 参与估算的条目数（= 有多少个镜头还没做这个通道） */
  count: number
  /**
   * 这个通道的总消耗（付费 + 免费两种钱包合起来）。
   *
   * 为什么把免费积分也加进来：契约 §3 的文案是「预计 48 积分（图 12 · 视频 24 ·
   * 配音 12）」再追加「付费 36 / 免费 12」，通道数之和必须等于 total。
   * 钱包拆分只有 `paid` / `freeCredits` 两个总量字段（§2 没有按通道拆钱包）。
   */
  credits: number
  /** 有任何一个条目用的是「按用量结算」的模型（预扣值不等于最终花费） */
  metered: boolean
  /** 找不到可用模型的条目数（> 0 时 credits 偏小，界面要说明实际会更贵） */
  missing: number
  /** 该通道里走免费通道的条目数 */
  freeItems: number
  /** 该通道里因免费余额耗尽而走半价付费兜底的条目数（动态折算） */
  fallbackItems: number
}

export interface BudgetEstimate {
  /** 按通道拆开，顺序固定 image → video → audio，count 为 0 也在 */
  channels: ChannelCost[]
  /** 合计积分，只统计能算出来的条目；missing > 0 时它是下限 */
  total: number
  /** 缺模型的条目总数 */
  missing: number
  /** 走免费通道的条目数（不扣付费钱包） */
  freeItems: number
  /** 付费通道要花的积分 */
  paid: number
  /** 免费通道要花的免费积分 */
  freeCredits: number
  /** 因免费余额耗尽而走半价付费兜底的条目数（动态折算） */
  fallbackItems: number
  /** 半价兜底要花的付费积分（动态折算） */
  fallbackPaid: number
}

export interface BudgetEstimateOptions {
  /**
   * 未定模型的条目要不要优先按免费通道估（默认 `true`）。
   *
   * 只影响**兜底**那一步：条目自己记着模型（或调用方通过 `modelOf` 给了模型）时
   * 一律照它算，这个开关不会覆盖用户的选择。理由见 `fallbackModel`。
   */
  preferFree?: boolean
  /**
   * 按节点 id 取该节点当前记着的模型 id。
   *
   * `StoryboardTableRow` 只暴露了 `audioModelId`，图片/视频的模型 id 不在行上，
   * 只能由调用方从 store 里取。不传时这两条通道全部按目录默认模型估。
   */
  modelOf?: (nodeId: string) => string | undefined
  /**
   * 当前可用免费积分余额。传入后预估会动态折算：免费余额不足以覆盖所有
   * 免费通道条目时，超出部分按 `freeFallbackCost(freeRate)` 折算成付费积分。
   * 不传（undefined）时退回静态口径——所有免费条目都按免费积分算。
   */
  freeBalance?: number
  /**
   * 免费窗口是否开启。窗口未开时免费条目直接按兜底价算付费积分
   *（与服务端 wallet.py 的逻辑一致：窗口关着时免费桶不发、也不走兜底）。
   * 默认 `true`（窗口开着）；只有显式传 `false` 才按窗口关闭处理。
   */
  freeWindowOpen?: boolean
}

/** 某个通道里"这个镜头要不要花钱"的三件事实，全部来自已保存的节点 */
interface ChannelEntry {
  nodeId: string
  /** 已经有产物：用户不会为已存在的产物再付一次钱 */
  assetId?: string
  /** 行上自带的模型 id（目前只有配音有） */
  modelId?: string
}

/**
 * 取某个镜头在某个通道里的条目；没有对应节点（视频/配音是可选的）返回 null。
 *
 * 图片节点是镜头的定义本身，`deriveRows` 保证它一定存在，所以不判空。
 */
function entryOf(row: StoryboardTableRow, channel: CostChannel): ChannelEntry | null {
  switch (channel) {
    case 'image':
      return { nodeId: row.imageNodeId, assetId: row.imageAssetId }
    case 'video':
      if (row.videoNodeId === null) return null
      return { nodeId: row.videoNodeId, assetId: row.videoAssetId }
    case 'audio':
      if (row.audioNodeId === null) return null
      // 台词的模型存在那个音频节点自己的 modelId 上，deriveRows 抄进了行里
      return { nodeId: row.audioNodeId, assetId: row.audioAssetId, modelId: row.audioModelId }
  }
}

/** 与 `store/canvas.ts`、`PromptPanel` 一致的模型标识（同一模型可在多个供应商下各有一条） */
function modelKeyOf(model: ModelDto): string {
  return String(model.uid ?? model.id)
}

/**
 * 在**本通道的目录子集**里找条目记着的模型。
 *
 * 先比 `uid ?? id`（节点里存的就是这个），再退到裸 `id`：早期节点只存过 `id`，
 * 严格只认 uid 会把一个其实还在架上的模型判成下架、进而整条估算悄悄换成默认模型。
 * 两个都找不到（下架 / 空）返回 null，交给兜底，不在这里猜钱。
 */
function findInCatalog(catalog: readonly ModelDto[], modelId: string): ModelDto | null {
  if (modelId === '') return null
  return catalog.find((one) => modelKeyOf(one) === modelId)
    ?? catalog.find((one) => one.id === modelId)
    ?? null
}

/** 与 `defaultModelFor` 同口径：积分升序 → id 升序取第一条 */
function byCreditRate(a: ModelDto, b: ModelDto): number {
  return a.credit_rate - b.credit_rate || a.id.localeCompare(b.id)
}

/** 免费模型之间的排序：先比免费单价，再比目录顺序的稳定兜底 */
function byFreeRate(a: ModelDto, b: ModelDto): number {
  return (a.free_credit_rate ?? 1) - (b.free_credit_rate ?? 1)
    || a.credit_rate - b.credit_rate
    || a.id.localeCompare(b.id)
}

/**
 * 目录里的兜底模型（条目没记模型、或记的那个已经下架时用）。
 *
 * `preferFree = true`（默认）：目录里有免费通道模型就用**最便宜的那个免费模型**。
 * 这与 `PromptPanel` 的默认落点一致（它按积分升序，免费模型的 `credit_rate` 是 0，
 * 永远排第一），也就是"用户什么都不选、直接点生成"时真正会走的那条通道；
 * 预估要贴着用户的下一步动作，而不是贴着一个他未必会选的贵模型。
 *
 * `preferFree = false`：严格按契约规则 3 的默认模型走（积分升序 → id 升序）。
 * 两者的差别只在**免费模型也带非零 `credit_rate`**（促销价 / 历史目录）时出现：
 * 这时逐分比价会挑到更便宜的付费模型。真实目录里免费模型的 `credit_rate` 是 0，
 * 两种算法落到同一个模型上——所以这个开关不是"排除免费模型"，只是放开免费优先。
 */
function fallbackModel(catalog: readonly ModelDto[], preferFree: boolean): ModelDto | null {
  if (catalog.length === 0) return null
  if (preferFree) {
    const free = catalog.filter((one) => one.is_free === true)
    if (free.length > 0) return [...free].sort(byFreeRate)[0]
  }
  return [...catalog].sort(byCreditRate)[0]
}

/** 付费单价按整数算：与服务端 `int(credit_rate)` 及 `balances.priceNote` 同口径 */
function paidCreditsOf(model: ModelDto): number {
  return Math.max(0, Math.trunc(model.credit_rate ?? 0))
}

/**
 * 从分镜表模型 + 模型目录估算整条链成本。
 *
 * 规则（契约 §2，逐条对应实现）：
 * 1. 对应节点已有 `assetId` 的条目不进入该通道；
 * 2. 没有对应节点的镜头不进入该通道（视频/配音节点可选）；
 * 3. 模型优先用条目自己记着的，其次目录默认，都没有算 `missing`（不按 0 算）；
 * 4. 免费模型优先按 `free_credit_rate` 进 `freeItems` / `freeCredits`；
 *    **动态折算**：调用方传 `freeBalance` 后，免费余额不够的免费条目按
 *    `freeFallbackCost(freeRate)` 折算成 `fallbackItems` / `fallbackPaid` 进 `paid`，
 *    与服务端 `generate.py` 的半价兜底扣费完全对齐；
 * 5. `per_1m_token` 的预扣值仍进 `credits`，只是给通道打 `metered`；
 * 6. 通道顺序固定、`count: 0` 也出现；
 * 7. 空分镜表 → 全 0；
 * 8. 纯函数：不读 store、不改入参、不发请求。
 */
export function estimateStoryboardBudget(
  model: StoryboardTableModel,
  models: readonly ModelDto[],
  options: BudgetEstimateOptions = {},
): BudgetEstimate {
  const preferFree = options.preferFree ?? true
  const modelOf = options.modelOf
  // 动态折算：传入 freeBalance 后，免费余额不够的免费条目按半价兜底折算成付费。
  // 不传时退回静态口径（freeBalance = Infinity → 所有免费条目都按免费算）。
  const doFallback = options.freeBalance !== undefined
  let freeBalanceRemaining = doFallback ? Math.max(0, options.freeBalance!) : Infinity
  const freeWindowOpen = options.freeWindowOpen ?? true

  // 每个通道只在**同一品类**的模型里挑：隔壁品类的价格与这个通道无关
  const catalogs = new Map<CostChannel, ModelDto[]>(
    CHANNELS.map((channel) => [channel, models.filter((one) => one.kind === channel)]),
  )

  const channels: ChannelCost[] = []
  let total = 0
  let missing = 0
  let freeItems = 0
  let paid = 0
  let freeCredits = 0
  let fallbackItems = 0
  let fallbackPaid = 0

  for (const channel of CHANNELS) {
    const catalog = catalogs.get(channel) ?? []
    const cost: ChannelCost = {
      channel,
      count: 0,
      credits: 0,
      metered: false,
      missing: 0,
      freeItems: 0,
      fallbackItems: 0,
    }

    for (const row of model.rows) {
      const entry = entryOf(row, channel)
      if (entry === null) continue
      if (entry.assetId) continue

      cost.count += 1

      const wanted = channel === 'audio'
        ? (entry.modelId || modelOf?.(entry.nodeId) || '')
        : (modelOf?.(entry.nodeId) ?? '')
      const chosen = findInCatalog(catalog, wanted) ?? fallbackModel(catalog, preferFree)
      if (chosen === null) {
        cost.missing += 1
        continue
      }

      if (chosen.is_free === true) {
        const rate = chosen.free_credit_rate ?? 1

        // 动态折算核心逻辑（与服务端 wallet.py / generate.py 完全对齐）：
        // 1. 窗口未开 → 免费桶不发，直接按兜底价算付费
        // 2. 窗口开、免费余额够 → 走免费
        // 3. 窗口开、免费余额不够 → 超出部分按 freeFallbackCost 折算成付费
        if (doFallback && !freeWindowOpen) {
          const fallback = freeFallbackCost(rate)
          cost.credits += fallback
          paid += fallback
          fallbackPaid += fallback
          cost.fallbackItems += 1
          fallbackItems += 1
        } else if (doFallback && freeBalanceRemaining < rate) {
          // 免费余额不够这一条：走半价兜底
          const fallback = freeFallbackCost(rate)
          cost.credits += fallback
          paid += fallback
          fallbackPaid += fallback
          cost.fallbackItems += 1
          fallbackItems += 1
          // 免费余额不扣（走兜底就不消耗免费桶）
        } else {
          // 免费余额够（或未开启动态折算）
          cost.credits += rate
          freeCredits += rate
          freeItems += 1
          cost.freeItems += 1
          if (doFallback) freeBalanceRemaining -= rate
        }
        continue
      }

      const credits = paidCreditsOf(chosen)
      cost.credits += credits
      paid += credits
      if ((chosen.cost_unit ?? '') === METERED_COST_UNIT) cost.metered = true
    }

    missing += cost.missing
    total += cost.credits
    channels.push(cost)
  }

  return { channels, total, missing, freeItems, paid, freeCredits, fallbackItems, fallbackPaid }
}
