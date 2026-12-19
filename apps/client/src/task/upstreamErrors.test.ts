import { describe, expect, it, vi } from 'vitest'

async function loadErrorModule() {
  const module = await vi.importActual<typeof import('./upstreamErrors')>('./upstreamErrors').catch(() => null)
  expect(module).not.toBeNull()
  return module!
}

describe('任务错误人话层', () => {
  it('复用真实上游翻译表处理供应商原文', async () => {
    const { describeError } = await loadErrorModule()
    expect(describeError({ errorMessage: 'video queue is full, please retry later' }))
      .toBe('上游繁忙（排队已满），稍等几分钟再点一次生成即可')
  })

  it('只有内部错误码时也能命中同一翻译表', async () => {
    const { describeError } = await loadErrorModule()
    // 只有码（error_message 为空）时按精确码表译；与节点卡片上的同一句话
    expect(describeError({ errorCode: 'provider_timeout' }))
      .toBe('模型生成超时。这类请求有时只是慢，重试一次往往能出结果。')
  })

  it('未配置供应商的码给"去后台配置"的中文提示（第一行不出现 Key 这类英文）', async () => {
    const { describeError } = await loadErrorModule()
    const text = describeError({ errorCode: 'provider_not_configured' })
    expect(text).toBe('服务端还没有填写供应商密钥，请联系管理员在后台配置。')
    expect(text).not.toMatch(/[A-Za-z]/)
  })

  it('内部额度码精确映射先于通用 insufficient/credit 文本', async () => {
    const { describeError } = await loadErrorModule()
    expect(describeError({ errorCode: 'insufficient_credits', errorMessage: 'insufficient credits' }))
      .toBe('账户积分不足，请联系管理员充值后再试。')
    expect(describeError({ errorCode: 'insufficient_user_quota', errorMessage: 'insufficient quota' }))
      .toBe('平台账户余额不足以预扣本次费用，请换免费模型或联系管理员充值。')
  })

  it('未知原因给中文兜底，上游原文只进详情层，且不修改任务对象', async () => {
    const { describeError, describeErrorDetail } = await loadErrorModule()
    const task = {
      status: 'failed' as const,
      errorCode: 'vendor_unexpected',
      errorMessage: 'Vendor X exploded at stage 2',
    }
    const before = { ...task }

    const first = describeError(task)
    expect(first).toBe('生成失败，请稍后重试；反复失败请把任务编号发给管理员。')
    expect(first).not.toMatch(/[A-Za-z]/)
    expect(describeErrorDetail(task)).toBe(
      '错误码：vendor_unexpected\n上游原文：Vendor X exploded at stage 2',
    )
    expect(task).toEqual(before)
  })

  it('详情层脱敏：密钥与查询串不原样出现', async () => {
    const { describeErrorDetail } = await loadErrorModule()
    const detail = describeErrorDetail({
      errorCode: 'provider_error',
      errorMessage: 'POST https://api.example.test/v1?api_key=sk-live-9f8e7d6c5b4a32 failed',
    })
    expect(detail).not.toContain('sk-live-9f8e7d6c5b4a32')
    expect(detail).toContain('api.example.test')
    expect(detail).toContain('错误码：provider_error')
  })
})

describe('只有一张翻译表：同一个码在任何界面同一句话', () => {
  const CODES = [
    'insufficient_credits',
    'insufficient_user_quota',
    'provider_busy',
    'provider_timeout',
    'provider_unreachable',
    'provider_not_configured',
    'provider_bad_response',
    'server_restarted',
    'model_unavailable',
    'settlement_error',
    'provider_async_unsupported',
    'video_queue_full',
    'deadline_exceeded',
  ]

  it('任务侧译文 === 画布/节点侧译文（逐码比对）', async () => {
    const { describeError } = await loadErrorModule()
    const { classifyUpstreamError } = await import('@/canvas/upstreamErrors')
    for (const code of CODES) {
      // 只有码（真实库常见形态：error_message 为空）
      expect({ code, text: describeError({ errorCode: code }) })
        .toEqual({ code, text: classifyUpstreamError({ code }).reason })
    }
  })

  it('文案里不出现"已退回/已退款"这类替服务端下的结论', async () => {
    const { describeError } = await loadErrorModule()
    const { classifyUpstreamError } = await import('@/canvas/upstreamErrors')
    const messages = [
      'video queue is full, please retry later',
      'Rate limit exceeded',
      'upstream timeout after 60s',
      'insufficient credits',
      'invalid api key',
      'model not exist',
      'invalid parameter: duration',
      'connection refused',
    ]
    const texts = [
      ...CODES.map((code) => describeError({ errorCode: code })),
      ...messages.map((message) => describeError({ errorMessage: message })),
      ...messages.map((message) => classifyUpstreamError({ message }).reason),
    ]
    for (const text of texts) {
      expect(text).not.toMatch(/已退回|已退款|自动退回/)
    }
  })

  it('码优先于 message：码是内部稳定码时不被供应商长句改写', async () => {
    const { describeError } = await loadErrorModule()
    expect(describeError({ errorCode: 'provider_timeout', errorMessage: 'invalid api key' }))
      .toBe('模型生成超时。这类请求有时只是慢，重试一次往往能出结果。')
  })

  it('认不出的空错误用任务侧兜底，不用"积分已退回"', async () => {
    const { describeError } = await loadErrorModule()
    const text = describeError({})
    expect(text).toContain('重试')
    expect(text).not.toContain('退回')
  })
})
