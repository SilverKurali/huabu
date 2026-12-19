import { describe, expect, it } from 'vitest'

import type { TaskHistoryCharges, TaskHistoryItem } from '@/api/client'

import {
  canDownloadResult,
  chargeLines,
  chargesSummary,
  errorSummary,
  formatTaskTime,
  settlementHint,
  stageLabel,
  statusLabel,
  targetAction,
} from './historyPresentation'

function charges(patch: Partial<TaskHistoryCharges>): TaskHistoryCharges {
  return { has_records: true, entries: [], ...patch }
}

const failedItem = (patch: Partial<TaskHistoryItem> = {}): TaskHistoryItem => ({
  id: 'task-1',
  model_id: 'flux-dev',
  wallet: 'paid',
  status: 'failed',
  phase: 'finalizing',
  created_at: '2026-10-30T04:00:00+00:00',
  started_at: '2026-10-30T04:00:01+00:00',
  finished_at: '2026-10-30T04:02:00+00:00',
  canvas_id: 'canvas-1',
  node_id: 'image-1',
  error_code: 'provider_error',
  error_message: '生成服务未能完成该任务，请稍后重试',
  target: {
    project_id: 'p1',
    project_name: '项目甲',
    canvas_name: '画布一',
    canvas_available: true,
    node_available: true,
  },
  result: { asset_id: 'asset-1', kind: 'image', available: true },
  charges: charges({ entries: [] }),
  ...patch,
})

describe('任务状态与阶段文案', () => {
  it('四个真实状态各有中文，未知状态不冒充成功', () => {
    expect(statusLabel('pending')).toBe('排队中')
    expect(statusLabel('running')).toBe('运行中')
    expect(statusLabel('succeeded')).toBe('成功')
    expect(statusLabel('failed')).toBe('失败')
    expect(statusLabel('cancelled')).toBe('未知状态')
  })

  it('running 按 phase 说明准备/提交/等待/收尾', () => {
    expect(stageLabel('running', 'queued')).toBe('运行中 · 准备中')
    expect(stageLabel('running', 'claimed')).toBe('运行中 · 提交中')
    expect(stageLabel('running', 'submitting')).toBe('运行中 · 提交中')
    expect(stageLabel('running', 'submitted')).toBe('运行中 · 等待结果')
    expect(stageLabel('running', 'finalizing')).toBe('运行中 · 收尾中')
    expect(stageLabel('running', 'something-new')).toBe('运行中')
  })

  it('终态以 status 为准，不被残留的 phase 覆盖', () => {
    // worker 失败后 phase 常停在旧的 queued/submitted：不能显示成"排队中"
    expect(stageLabel('failed', 'queued')).toBe('失败')
    expect(stageLabel('succeeded', 'submitted')).toBe('成功')
    expect(stageLabel('pending', 'queued')).toBe('排队中')
  })
})

describe('时间按 ISO 解析', () => {
  it('解析带时区的 ISO 并显示到分钟', () => {
    // 04:00Z → Asia/Shanghai 12:00（测试机时区由 TZ 决定，这里只断言可解析且非空且含日期）
    const text = formatTaskTime('2026-10-30T04:00:00+00:00')
    expect(text).toMatch(/^2026-10-3\d \d{2}:\d{2}$/)
  })

  it('空值与非法值返回空串，不写"Invalid Date"', () => {
    expect(formatTaskTime(null)).toBe('')
    expect(formatTaskTime('')).toBe('')
    expect(formatTaskTime('not-a-date')).toBe('')
  })
})

describe('账本按 wallet 分行，含 adjust 补扣后的净额', () => {
  it('paid 预扣 + 补扣 + 退回：累计扣除 17 / 累计退回 3 / 当前净扣 14', () => {
    const summary = chargesSummary(
      charges({
        entries: [{ wallet: 'paid', bucket: null, debited: 17, refunded: 3, net: 14 }],
      }),
    )
    expect(summary.hasRecords).toBe(true)
    expect(summary.unknown).toBe(false)
    expect(summary.lines).toHaveLength(1)
    expect(summary.lines[0].label).toBe('付费积分')
    expect(summary.lines[0].text).toContain('累计扣除 17')
    expect(summary.lines[0].text).toContain('累计退回 3')
    expect(summary.lines[0].text).toContain('当前净扣 14')
  })

  it('paid 与 free 不合并数字，free 行保留日期桶', () => {
    const summary = chargesSummary(
      charges({
        entries: [
          { wallet: 'paid', bucket: null, debited: 2, refunded: 0, net: 2 },
          { wallet: 'free', bucket: '2026-10-29', debited: 4, refunded: 4, net: 0 },
        ],
      }),
    )
    expect(summary.lines).toHaveLength(2)
    const paid = summary.lines.find((line) => line.wallet === 'paid')!
    const free = summary.lines.find((line) => line.wallet === 'free')!
    expect(paid.text).toContain('当前净扣 2')
    expect(free.text).toContain('当前净扣 0')
    expect(free.bucket).toBe('2026-10-29')
    expect(free.text).not.toContain('付费')
  })

  it('free 旧日期桶的说明明确"不代表今天可用额度增加"', () => {
    const lines = chargeLines(
      charges({ entries: [{ wallet: 'free', bucket: '2026-10-29', debited: 4, refunded: 4, net: 0 }] }),
    )
    expect(lines[0].note).toContain('2026-10-29')
    expect(lines[0].note).toContain('不代表今天可用额度增加')
  })

  it('没有账本行时显示未知，不显示假的 0', () => {
    const summary = chargesSummary({ has_records: false, entries: [] })
    expect(summary.hasRecords).toBe(false)
    expect(summary.unknown).toBe(true)
    expect(summary.lines).toEqual([])
    expect(summary.headline).toBe('暂无账本记录')
    // 关键：不能出现"当前净扣 0"这种把"未知"说成"没扣钱"的文案
    expect(JSON.stringify(summary)).not.toContain('当前净扣')
  })

  it('零金额行仍然算"有记录"', () => {
    const summary = chargesSummary(
      charges({ entries: [{ wallet: 'paid', bucket: null, debited: 0, refunded: 0, net: 0 }] }),
    )
    expect(summary.hasRecords).toBe(true)
    expect(summary.unknown).toBe(false)
    expect(summary.lines[0].text).toContain('当前净扣 0')
  })
})

describe('失败任务不能被说成已退款', () => {
  it('failed 只有预扣没有退款行：文案不出现"已退/已退款"', () => {
    const summary = chargesSummary(
      charges({ entries: [{ wallet: 'paid', bucket: null, debited: 5, refunded: 0, net: 5 }] }),
    )
    const text = JSON.stringify(summary)
    expect(text).not.toContain('已退')
    expect(text).not.toContain('退款成功')
    expect(summary.lines[0].text).toContain('当前净扣 5')
  })

  it('真的退回时说明退回到哪个钱包，不承诺"手续费已免"之类额外结论', () => {
    const summary = chargesSummary(
      charges({ entries: [{ wallet: 'paid', bucket: null, debited: 5, refunded: 5, net: 0 }] }),
    )
    expect(summary.lines[0].text).toContain('累计退回 5')
  })

  it('未结束的任务提示结算可能继续更新', () => {
    expect(settlementHint('pending')).toContain('尚未结束')
    expect(settlementHint('running')).toContain('尚未结束')
    expect(settlementHint('succeeded')).toBeNull()
    expect(settlementHint('failed')).toBeNull()
  })
})

describe('错误原因只在失败任务上出现', () => {
  it('failed 给出服务端安全文案与 code', () => {
    expect(errorSummary(failedItem())).toEqual({
      code: 'provider_error',
      message: '生成服务未能完成该任务，请稍后重试',
      raw: '生成服务未能完成该任务，请稍后重试',
    })
  })

  it('供应商英文原文翻成中文，原文另存在 raw 里不丢信息', () => {
    const summary = errorSummary(failedItem({
      error_code: 'provider_busy',
      error_message: 'upstream busy, rate limited',
    }))
    expect(summary?.message).toBe('上游模型服务当前繁忙（限流），稍等片刻重试通常就能成功。')
    expect(summary?.raw).toBe('upstream busy, rate limited')
  })

  it('只有错误码没有 message 时也译成中文，不显示裸码', () => {
    const summary = errorSummary(failedItem({ error_code: 'video_queue_full', error_message: null }))
    expect(summary?.message).toBe('上游繁忙（排队已满），稍等几分钟再点一次生成即可')
    expect(summary?.raw).toBe('')
  })

  it('成功/进行中的任务不显示错误', () => {
    expect(errorSummary(failedItem({ status: 'succeeded' }))).toBeNull()
    expect(errorSummary(failedItem({ status: 'running' }))).toBeNull()
  })

  it('失败但服务端没给文案时给通用提示，不空着', () => {
    const summary = errorSummary(failedItem({ error_code: null, error_message: null }))
    expect(summary?.message).toBeTruthy()
    expect(summary?.code).toBeNull()
  })
})

describe('结果下载与目标定位的可用条件', () => {
  it('只有本人且文件存在的素材才可下载', () => {
    expect(canDownloadResult({ asset_id: 'a1', kind: 'image', available: true })).toBe(true)
    expect(canDownloadResult({ asset_id: 'a1', kind: 'image', available: false })).toBe(false)
    expect(canDownloadResult(null)).toBe(false)
  })

  it('画布可用时能定位，节点没了只能打开画布', () => {
    expect(targetAction(failedItem().target)).toEqual({
      canLocate: true,
      label: '定位节点',
      hint: null,
    })

    const nodeGone = targetAction({
      ...failedItem().target, node_available: false,
    })
    expect(nodeGone.canLocate).toBe(false)
    expect(nodeGone.label).toBe('打开画布')
    expect(nodeGone.hint).toContain('节点')

    const canvasGone = targetAction({
      ...failedItem().target,
      project_id: null, project_name: null, canvas_name: null,
      canvas_available: false, node_available: false,
    })
    expect(canvasGone.canLocate).toBe(false)
    expect(canvasGone.hint).toContain('已删除')
  })
})
