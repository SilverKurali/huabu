import { describe, expect, it } from 'vitest'

import { CODE_RULES, classifyUpstreamError } from './upstreamErrors'

/** 与 `canvas/upstreamErrors.ts` 的默认兜底保持一致（只在"什么都不知道"时出现） */
const DEFAULT_FALLBACK_TEXT = '生成失败，请稍后重试'
/** 码表里某条码的文案（容器码回退用例用） */
const CODE_RULE_TEXT = { provider_error: CODE_RULES.provider_error.text }

/**
 * 分类器的判据全部写成**字面量**，且尽量用真实库里出现过的原串：
 * - `error_code='video_queue_full'` + `error_message` 为空（用户这次撞的那行）
 * - `error_code='deadline_exceeded'` + 一句中文 message
 * - `error_message='video queue is full, please retry later (request id: …)'`
 */
describe('classifyUpstreamError：等会儿再试 vs 先改配置', () => {
  it('只有错误码 video_queue_full 也能判成"等会儿再试"', () => {
    const result = classifyUpstreamError({ code: 'video_queue_full', message: null })
    expect(result.kind).toBe('retry-later')
    expect(result.reason).toBe('上游繁忙（排队已满），稍等几分钟再点一次生成即可')
    expect(result.action).toContain('等几分钟')
  })

  it('供应商长句 video queue is full … 走同一条规则，文案不变', () => {
    const result = classifyUpstreamError({
      message: 'video queue is full, please retry later (request id: 6f1c9e2a)',
      code: null,
    })
    expect(result.kind).toBe('retry-later')
    expect(result.reason).toBe('上游繁忙（排队已满），稍等几分钟再点一次生成即可')
  })

  it('deadline_exceeded 判成"等会儿再试"，且给的是重提而不是改配置', () => {
    const result = classifyUpstreamError({ code: 'deadline_exceeded', message: null })
    expect(result.kind).toBe('retry-later')
    expect(result.reason).toBe('任务超过总截止时间已停止等待，请直接再提交一次。')
    expect(result.action).toBe('先直接再提交一次，长任务可缩短时长。')
  })

  it('中文 message 认不出时不挡路：仍按 code 归类', () => {
    const result = classifyUpstreamError({ code: 'deadline_exceeded', message: '任务超时未完成' })
    expect(result.kind).toBe('retry-later')
    expect(result.reason).toBe('任务超过总截止时间已停止等待，请直接再提交一次。')
  })

  it('具体码优先于 message：码是我们写的结论，不被供应商长句改写', () => {
    // 反过来（message 优先）会把"排队满了"翻成"密钥无效"，用户就跑去改配置了
    const result = classifyUpstreamError({
      message: 'invalid api key',
      code: 'video_queue_full',
    })
    expect(result.kind).toBe('retry-later')
    expect(result.reason).toBe('上游繁忙（排队已满），稍等几分钟再点一次生成即可')
  })

  it('容器码 provider_error 允许 message 细化（它是服务端降级后的兜底码）', () => {
    // 服务端 normalize_code 会把认不出的供应商码降级成 provider_error，message 是唯一线索
    const result = classifyUpstreamError({
      code: 'provider_error',
      message: 'insufficient balance for this account',
    })
    expect(result.kind).toBe('fix-needed')
    expect(result.reason).toBe('上游账户额度不足，请联系管理员')
    // 没有更细线索时退回容器码自己的通用文案
    expect(classifyUpstreamError({ code: 'provider_error' }).reason)
      .toBe(CODE_RULE_TEXT.provider_error)
  })

  it('容器码配服务端安全文案（整句中文）时，服务端那句更具体的当第一行', () => {
    const result = classifyUpstreamError({
      code: 'provider_error',
      message: '生成服务未能完成该任务，请稍后重试',
    })
    expect(result.kind).toBe('retry-later')
    expect(result.reason).toBe('生成服务未能完成该任务，请稍后重试')
  })

  it('容器码配英文原话时不会被当成第一行：走规则表或退回容器文案', () => {
    const result = classifyUpstreamError({ code: 'provider_error', message: 'HTTP 502 bad gateway' })
    expect(result.reason).not.toMatch(/[A-Za-z]/)
    expect(result.detail).toContain('HTTP 502 bad gateway')
  })

  it('限流判"等会儿再试"', () => {
    expect(classifyUpstreamError({ message: 'Rate limit exceeded' }).kind).toBe('retry-later')
  })

  it('超时判"等会儿再试"', () => {
    expect(classifyUpstreamError({ message: 'upstream timeout after 60s' }).kind).toBe('retry-later')
  })

  it('额度不足判"先改配置"', () => {
    const result = classifyUpstreamError({ message: 'insufficient quota for this account' })
    expect(result.kind).toBe('fix-needed')
    expect(result.reason).toBe('上游账户额度不足，请联系管理员')
  })

  it('参数不被接受判"先改配置"', () => {
    expect(classifyUpstreamError({ message: 'invalid parameter: duration' }).kind).toBe('fix-needed')
  })

  it('模型下线判"先改配置"', () => {
    expect(classifyUpstreamError({ message: 'model not exist any more' }).kind).toBe('fix-needed')
  })

  it('ffmpeg 缺失归到"缺组件找管理员"，第一行不再直出英文路径', () => {
    for (const message of ['ffmpeg not found', 'ffmpeg not found: /usr/local/bin/ffmpeg']) {
      const result = classifyUpstreamError({ message })
      expect(result.kind).toBe('fix-needed')
      expect(result.reason).toContain('音视频处理组件')
      expect(result.reason).not.toMatch(/[A-Za-z]/)
    }
  })

  it('task not found 不被误判成模型不存在：兜底中文，原文进详情层', () => {
    const result = classifyUpstreamError({ message: 'task not found' })
    expect(result.kind).toBe('unknown')
    expect(result.reason).not.toMatch(/[A-Za-z]/)
    expect(result.detail).toContain('task not found')
  })

  it('模型上下文先于 bad request，仍判为模型不存在或下线', () => {
    const result = classifyUpstreamError({ message: 'bad request: model not found' })
    expect(result.kind).toBe('fix-needed')
    expect(result.reason).toBe('上游没有这个模型或已下线，请联系管理员')
  })

  it('认不出时不直出原文：第一行是中文兜底，原文只在详情层', () => {
    const result = classifyUpstreamError({ message: '奇怪的错误 xyz' })
    expect(result.kind).toBe('unknown')
    expect(result.reason).toBe(DEFAULT_FALLBACK_TEXT)
    expect(result.action).toContain('再试一次')
    expect(result.detail).toContain('奇怪的错误 xyz')
  })

  it('详情层原文超长时截断到 200 字加省略号（第一行永远不会被原文撑爆）', () => {
    const result = classifyUpstreamError({ message: 'x'.repeat(400) })
    expect(result.kind).toBe('unknown')
    expect(result.reason).toBe(DEFAULT_FALLBACK_TEXT)
    expect(result.detail?.endsWith('…')).toBe(true)
    // `上游原文：` 前缀 + 200 字 + 省略号
    expect(result.detail?.length).toBe('上游原文：'.length + 201)
  })

  it('message 与 code 都没有时用兜底文案，且没有详情层', () => {
    expect(classifyUpstreamError({}, '自定义兜底')).toEqual({
      kind: 'unknown',
      reason: '自定义兜底',
      action: '可以再试一次；如果反复失败，把这条原因发给管理员。',
      detail: undefined,
    })
  })

  it('空白 message 不算"有内容"：只按 code 判', () => {
    const result = classifyUpstreamError({ message: '   ', code: 'video_queue_full' })
    expect(result.kind).toBe('retry-later')
  })

  it('每条 action 都不点具体按钮名（除「任务中心」）', () => {
    const samples = [
      { code: 'video_queue_full', message: null },
      { message: 'Rate limit exceeded' },
      { code: 'deadline_exceeded', message: null },
      { message: 'upstream timeout after 60s' },
      { message: 'insufficient quota' },
      { message: 'invalid api key' },
      { message: 'invalid parameter: duration' },
      { message: 'model not exist' },
      { message: 'connection refused' },
      { message: '看不懂的错误' },
    ]
    for (const sample of samples) {
      const { action } = classifyUpstreamError(sample)
      // 五个界面的按钮文案各不相同（↑/运行全部/识别语音/弹窗确认），
      // 写死任何一个都会让另外四个界面的用户去找一个不存在的按钮。
      expect(action).not.toMatch(/运行全部|识别语音|点生成|点「生成」|点↑/)
    }
  })
})
