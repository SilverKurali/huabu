import { describe, expect, it } from 'vitest'

import type { ModelDto } from '@/api/client'

import type { FilmShot } from './filmAnalysis'
import {
  CONFIRM_ANALYZE_SHOTS,
  buildFilmStoryboardRows,
  estimateFilmAnalysisLoad,
  estimateFilmStoryboardCost,
  formatFilmAnalysisLoad,
  formatFilmStoryboardCost,
  needsAnalyzeConfirm,
} from './filmAnalysisCost'

/** 一个只带花费用得上的字段的模型；`kind` 必须对，预算按品类分子集 */
function model(overrides: Partial<ModelDto> & Pick<ModelDto, 'id' | 'kind'>): ModelDto {
  return {
    provider: 'mock',
    display_name: overrides.id,
    credit_rate: 0,
    supports_reference: false,
    ...overrides,
  }
}

const IMAGE_PAID = model({ id: 'img-paid', kind: 'image', credit_rate: 5 })
const VIDEO_PAID = model({ id: 'vid-paid', kind: 'video', credit_rate: 2 })
const IMAGE_FREE = model({ id: 'img-free', kind: 'image', credit_rate: 0, is_free: true, free_credit_rate: 1 })

const MODELS = [IMAGE_PAID, VIDEO_PAID, IMAGE_FREE]

/** 只关心抽帧张数的镜头替身：`sampleTimes` 的长度就是会送出的图张数 */
function shotWithFrames(index: number, frames: number): Pick<FilmShot, 'sampleTimes'> {
  return { sampleTimes: Array.from({ length: frames }, (_, at) => at) }
}

const picked = (count: number) => Array.from({ length: count }, (_, at) => ({ index: at }))

describe('estimateFilmAnalysisLoad：分析请求的次数与图张数', () => {
  it('按每个镜头实际抽到的帧数累加，不是按 3 帧硬乘', () => {
    const load = estimateFilmAnalysisLoad([shotWithFrames(0, 3), shotWithFrames(1, 3), shotWithFrames(2, 1)])
    expect(load).toEqual({ shots: 3, requests: 4, images: 7 })
  })

  it('只有 1 个镜头时也要算上整段归纳那 1 次', () => {
    expect(estimateFilmAnalysisLoad([shotWithFrames(0, 3)])).toEqual({ shots: 1, requests: 2, images: 3 })
  })

  it('一个都没勾选就是 0 次请求（不会偷偷发归纳请求）', () => {
    expect(estimateFilmAnalysisLoad([])).toEqual({ shots: 0, requests: 0, images: 0 })
  })
})

describe('needsAnalyzeConfirm：超过阈值才要二次确认', () => {
  it('阈值本身不需要确认，多一个就要', () => {
    // 阈值钉成字面量：改小/改大都能被这条抓住
    expect(CONFIRM_ANALYZE_SHOTS).toBe(20)
    expect(needsAnalyzeConfirm(19)).toBe(false)
    expect(needsAnalyzeConfirm(20)).toBe(false)
    expect(needsAnalyzeConfirm(21)).toBe(true)
    expect(needsAnalyzeConfirm(200)).toBe(true)
  })
})

describe('formatFilmAnalysisLoad：如实说"不扣积分"', () => {
  it('有勾选时报图张数并说明分析请求不扣积分', () => {
    const text = formatFilmAnalysisLoad(estimateFilmAnalysisLoad(picked(4).map((item) => shotWithFrames(item.index, 3))))
    expect(text).toContain('12 张图')
    expect(text).toContain('不扣积分')
    expect(text).toContain('分析调用额度')
  })

  it('没勾选时明确说不会发请求', () => {
    expect(formatFilmAnalysisLoad(estimateFilmAnalysisLoad([]))).toBe('还没有勾选镜头，不会发起任何请求。')
  })
})

describe('buildFilmStoryboardRows：按将要新建的节点合成分镜表', () => {
  it('图片模式每个镜头只有图片节点，没有产物（所以每个都会进预算）', () => {
    const table = buildFilmStoryboardRows({
      picked: picked(2),
      mode: 'image',
      imageModelId: 'img-paid',
      videoModelId: '',
      models: MODELS,
    })
    expect(table.rows).toHaveLength(2)
    expect(table.rows[0].videoNodeId).toBeNull()
    expect(table.rows[0].imageAssetId).toBeUndefined()
    expect(table.rows[0].imageNodeId).toBe('film-0-0-image')
    expect(table.rows[1].imageNodeId).toBe('film-1-1-image')
    expect(table.skipped).toEqual([])
  })

  it('图片+视频模式每个镜头两个节点', () => {
    const table = buildFilmStoryboardRows({
      picked: picked(1),
      mode: 'image-video',
      imageModelId: 'img-paid',
      videoModelId: 'vid-paid',
      models: MODELS,
    })
    expect(table.rows[0].imageNodeId).toBe('film-0-0-image')
    expect(table.rows[0].videoNodeId).toBe('film-0-0-video')
  })
})

describe('estimateFilmStoryboardCost：复用 budget 的既有口径算真钱', () => {
  it('按勾选数量算钱（图片 5 积分/张）', () => {
    const cost = estimateFilmStoryboardCost({
      picked: picked(3),
      mode: 'image',
      imageModelId: 'img-paid',
      videoModelId: '',
      models: MODELS,
    })
    expect(cost.estimate.total).toBe(15)
    expect(cost.estimate.channels[0]).toMatchObject({ channel: 'image', count: 3, credits: 15 })
    expect(cost.estimate.channels[1]).toMatchObject({ channel: 'video', count: 0, credits: 0 })
    expect(cost.text).toBe('建分镜预计 15 积分（图 15）')
  })

  it('勾选从 3 个减到 1 个，金额跟着减到 1/3（预估不能按全量算）', () => {
    const input = {
      mode: 'image' as const,
      imageModelId: 'img-paid',
      videoModelId: '',
      models: MODELS,
    }
    expect(estimateFilmStoryboardCost({ ...input, picked: picked(3) }).estimate.total).toBe(15)
    expect(estimateFilmStoryboardCost({ ...input, picked: picked(1) }).estimate.total).toBe(5)
  })

  it('图片+视频模式把视频通道的钱也加上', () => {
    const cost = estimateFilmStoryboardCost({
      picked: picked(3),
      mode: 'image-video',
      imageModelId: 'img-paid',
      videoModelId: 'vid-paid',
      models: MODELS,
    })
    expect(cost.estimate.total).toBe(21)
    expect(cost.text).toBe('建分镜预计 21 积分（图 15 · 视频 6）')
  })

  it('选了免费模型就走免费通道，文案写清付费/免费拆分', () => {
    const cost = estimateFilmStoryboardCost({
      picked: picked(3),
      mode: 'image',
      imageModelId: 'img-free',
      videoModelId: '',
      models: MODELS,
    })
    expect(cost.estimate.total).toBe(3)
    expect(cost.estimate.freeItems).toBe(3)
    expect(cost.estimate.freeCredits).toBe(3)
    expect(cost.estimate.paid).toBe(0)
    expect(cost.text).toBe('建分镜预计 3 积分（图 3），付费 0 / 免费 3')
  })

  it('免费余额不够时按半价兜底折算，与服务端口径一致', () => {
    const cost = estimateFilmStoryboardCost({
      picked: picked(3),
      mode: 'image',
      imageModelId: 'img-free',
      videoModelId: '',
      models: MODELS,
      freeBalance: 1,
    })
    // 1 张走免费（1 免费积分），2 张半价兜底（各 1 付费积分）
    expect(cost.estimate.freeItems).toBe(1)
    expect(cost.estimate.fallbackItems).toBe(2)
    expect(cost.estimate.paid).toBe(2)
    expect(cost.estimate.total).toBe(3)
    expect(cost.text).toContain('含半价兜底 2')
    expect(cost.text).toContain('免费额度已用完的部分按半价折算')
  })

  it('免费窗口关着时免费条目直接按兜底价算付费', () => {
    const cost = estimateFilmStoryboardCost({
      picked: picked(2),
      mode: 'image',
      imageModelId: 'img-free',
      videoModelId: '',
      models: MODELS,
      freeBalance: 10,
      freeWindowOpen: false,
    })
    expect(cost.estimate.freeItems).toBe(0)
    expect(cost.estimate.fallbackItems).toBe(2)
    expect(cost.estimate.paid).toBe(2)
  })

  it('模型目录读不到时如实报缺模型，不按 0 元算', () => {
    const cost = estimateFilmStoryboardCost({
      picked: picked(2),
      mode: 'image',
      imageModelId: 'img-paid',
      videoModelId: '',
      models: [],
    })
    expect(cost.estimate.missing).toBe(2)
    expect(cost.estimate.total).toBe(0)
    expect(cost.text).toContain('2 项找不到可用模型，实际会更贵')
  })

  it('一个镜头都没有时没有文案（没什么可建）', () => {
    const cost = estimateFilmStoryboardCost({
      picked: [],
      mode: 'image',
      imageModelId: 'img-paid',
      videoModelId: '',
      models: MODELS,
    })
    expect(cost.text).toBeNull()
    expect(cost.estimate.total).toBe(0)
  })

  it('没选模型时按目录里最便宜的可用模型兜底，并把金额说清', () => {
    const cost = estimateFilmStoryboardCost({
      picked: picked(2),
      mode: 'image',
      imageModelId: '',
      videoModelId: '',
      models: MODELS,
    })
    // 兜底优先免费模型：2 个镜头各 1 免费积分
    expect(cost.estimate.freeItems).toBe(2)
    expect(cost.text).toBe('建分镜预计 2 积分（图 2），付费 0 / 免费 2')
  })
})

describe('formatFilmStoryboardCost：文案句式与分镜表一致', () => {
  it('按用量结算的模型要标出来', () => {
    const metered = model({ id: 'img-meter', kind: 'image', credit_rate: 3, cost_unit: 'per_1m_token' })
    const cost = estimateFilmStoryboardCost({
      picked: picked(1),
      mode: 'image',
      imageModelId: 'img-meter',
      videoModelId: '',
      models: [metered],
    })
    expect(cost.estimate.channels[0].metered).toBe(true)
    expect(cost.text).toContain('文案模型按用量结算')
  })
})
