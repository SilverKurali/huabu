import type { ModelDto } from '@/api/client'
import { estimateStoryboardBudget, type BudgetEstimate } from '@/canvas/budget/estimate'
import type { StoryboardMode } from '@/canvas/storyboard/planner'
import type { StoryboardTableModel, StoryboardTableRow } from '@/canvas/storyboard-table/rows'

import type { FilmShot } from './filmAnalysis'

/**
 * 拉片的**花费口径**：把「点一下会发生什么」提前算给用户看。
 *
 * 这里刻意分成两个互不相干的问题，因为它们在服务端就是两件事：
 *
 * 1. **分析请求本身不扣积分。** `/api/prompt/analyze-shot` 是一次同步的多图视觉模型
 *    调用，服务端根本不进钱包（见 `routers/prompt.py` 的 docstring：同步、不扣积分），
 *    所以"这次拉片要花多少钱"没有积分答案，能算的只有**请求次数与图张数**——
 *    它们占的是账号的分析调用额度（限流）和上游额度的钱。
 *    `budget/estimate.ts` 只按 image / video / audio 三个**生成**通道计价，没有
 *    "多图文本请求"这种口径，所以这里**不拿它去硬算分析请求**，也不编一个
 *    "每张图 X 积分"的假公式——那会让用户以为会发生一笔不会发生的扣费。
 *
 * 2. **钱发生在下一步：建分镜。** 每个勾选的镜头会新建 1 个图片节点
 *    （图片 + 视频模式再加 1 个视频节点），这一笔是真实的生成扣费，
 *    于是**直接复用** `estimateStoryboardBudget`：把它要的分镜表结构按
 *    「将要新建的节点」合成出来喂进去，单价、免费通道、半价兜底、缺模型
 *    这些口径全部沿用既有实现，绝不在这里另立一套。
 */

/** 勾选的镜头超过这个数就要二次确认，避免一键把几百张图打出去 */
export const CONFIRM_ANALYZE_SHOTS = 20

/** 整段归纳固定再打一次请求（与 `analyzeFilmShots` 的实现一一对应） */
const OVERVIEW_REQUESTS = 1

/** 合成行用的节点 id 后缀：只在本文件里区分图片 / 视频通道，不写进画布 */
const IMAGE_NODE_SUFFIX = '-image'
const VIDEO_NODE_SUFFIX = '-video'

/** 通道简称：与分镜表的预算行保持同一套说法 */
const CHANNEL_LABEL = { image: '图', video: '视频' } as const

export interface FilmAnalysisLoad {
  /** 勾选的镜头数 */
  shots: number
  /** 打给模型的请求次数：逐镜 N 次 + 整段归纳 1 次 */
  requests: number
  /** 会送进模型的图片张数（按每个镜头实际抽到的帧数算） */
  images: number
}

/**
 * 分析阶段的"负载"：请求次数与图张数。
 *
 * 图张数按镜头**实际**抽到的帧数累加（不足 `SINGLE_FRAME_SHOT_SECONDS` 的短镜头
 * 只抽 1 帧，不能按 3 帧硬乘）。没勾选镜头时三个数都是 0 —— 一次请求都不会发。
 */
export function estimateFilmAnalysisLoad(picked: readonly Pick<FilmShot, 'sampleTimes'>[]): FilmAnalysisLoad {
  const images = picked.reduce((sum, shot) => sum + shot.sampleTimes.length, 0)
  return {
    shots: picked.length,
    requests: picked.length + (picked.length > 0 ? OVERVIEW_REQUESTS : 0),
    images,
  }
}

/** 这次分析要不要二次确认（只看勾选数量，与模型目录无关） */
export function needsAnalyzeConfirm(shots: number): boolean {
  return shots > CONFIRM_ANALYZE_SHOTS
}

/** 分析负载的一句话说明（口径写死在这里，界面不许自己拼） */
export function formatFilmAnalysisLoad(load: FilmAnalysisLoad): string {
  if (load.shots === 0) return '还没有勾选镜头，不会发起任何请求。'
  return `会送出 ${load.images} 张图。分析请求本身不扣积分，占用的是账号的分析调用额度`
    + `（整段归纳那 1 次也按同样口径）。`
}

export interface FilmStoryboardCostInput {
  /** 要建分镜的镜头（顺序无所谓，只用来生成稳定的节点 id） */
  picked: readonly { index: number }[]
  mode: StoryboardMode
  imageModelId: string
  videoModelId: string
  models: readonly ModelDto[]
  /** 当前免费积分余额：传了就按真实钱包动态折算，与服务端半价兜底对齐 */
  freeBalance?: number
  /** 免费窗口是否开启 */
  freeWindowOpen?: boolean
}

/**
 * 按「这次将要新建的节点」合成一张分镜表。
 *
 * 只填 `estimateStoryboardBudget` 真正会读的字段（节点 id / 产物 id / 状态），
 * 不加任何 `assetId`（都是还没生成的），所以每个勾选的镜头都会进对应通道。
 */
export function buildFilmStoryboardRows(input: FilmStoryboardCostInput): StoryboardTableModel {
  const rows: StoryboardTableRow[] = input.picked.map((item, position) => {
    const base = `film-${item.index}-${position}`
    return {
      groupId: base,
      name: `镜头 ${position + 1}`,
      order: position + 1,
      imageNodeId: `${base}${IMAGE_NODE_SUFFIX}`,
      videoNodeId: input.mode === 'image-video' ? `${base}${VIDEO_NODE_SUFFIX}` : null,
      imagePrompt: '',
      videoPrompt: '',
      imageStatus: 'idle',
      videoStatus: input.mode === 'image-video' ? 'idle' : null,
      audioNodeId: null,
      audioPrompt: '',
      audioStatus: null,
    }
  })
  return { rows, skipped: [] }
}

export interface FilmStoryboardCost {
  estimate: BudgetEstimate
  /** 一句话金额文案；没有镜头时为 null（没什么可建） */
  text: string | null
}

/**
 * 建分镜的预估金额。
 *
 * 复用 `estimateStoryboardBudget` 的**全部**口径：付费单价 `credit_rate`、
 * 免费通道 `free_credit_rate`、`per_1m_token` 标记、免费余额耗尽后的半价兜底。
 * 没选模型时它会按目录里最便宜的可用模型兜底（与"用户什么都不选直接点生成"
 * 的真实落点一致），文案里会如实说明这是兜底价格。
 */
export function estimateFilmStoryboardCost(input: FilmStoryboardCostInput): FilmStoryboardCost {
  const model = buildFilmStoryboardRows(input)
  const estimate = estimateStoryboardBudget(model, input.models, {
    modelOf: (nodeId) =>
      nodeId.endsWith(VIDEO_NODE_SUFFIX) ? input.videoModelId : input.imageModelId,
    freeBalance: input.freeBalance,
    freeWindowOpen: input.freeWindowOpen,
  })
  const text = input.picked.length === 0 ? null : formatFilmStoryboardCost(estimate)
  return { estimate, text }
}

/** 金额文案：句式与分镜表的预算行一致（`预计 N 积分（图 x · 视频 y）`） */
export function formatFilmStoryboardCost(estimate: BudgetEstimate): string {
  const parts = estimate.channels
    .filter((channel) => channel.count > 0)
    .map((channel) => `${CHANNEL_LABEL[channel.channel as 'image' | 'video']} ${channel.credits}`)
  let text = `建分镜预计 ${estimate.total} 积分（${parts.join(' · ')}）`
  if (estimate.fallbackItems > 0) {
    text += `，付费 ${estimate.paid}（含半价兜底 ${estimate.fallbackPaid}）/ 免费 ${estimate.freeCredits}`
    text += '，免费额度已用完的部分按半价折算'
  } else if (estimate.freeCredits > 0) {
    text += `，付费 ${estimate.paid} / 免费 ${estimate.freeCredits}`
  }
  if (estimate.channels.some((channel) => channel.metered)) text += '，文案模型按用量结算，实际以扣费为准'
  if (estimate.missing > 0) text += `；${estimate.missing} 项找不到可用模型，实际会更贵`
  return text
}
