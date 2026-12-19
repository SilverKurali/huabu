import { describe, expect, it } from 'vitest'

import { parseAiSplitResponse } from './aiSplit'

/**
 * 客户端也必须做**运行时**校验：服务端合同再严，也不能把 `as` 断言当成验证。
 * 这些用例逐条钉住"整批接受 / 整批拒绝"，杜绝任何"部分回填"。
 */

const shot = (patch: Record<string, unknown> = {}) => ({
  title: '雨夜巷口',
  prompt: '雨夜的巷口，她停下脚步把伞收起来',
  motion: '镜头缓慢推进',
  ...patch,
})

const response = (patch: Record<string, unknown> = {}) => ({
  shots: [shot(), shot({ title: '伞下的对视', prompt: '他抬头看她' })],
  wallet: 'free',
  paid_credits_left: 0,
  free_credits_left: 39,
  credit_cost: 1,
  billing: null,
  ...patch,
})

describe('AI 拆镜响应的运行时校验', () => {
  it('接受合法响应：按顺序保留 title/prompt/motion，并生成全新镜头 id', () => {
    const parsed = parseAiSplitResponse(response())
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.shots.map((item) => item.title)).toEqual(['雨夜巷口', '伞下的对视'])
    expect(parsed.shots.map((item) => item.prompt)).toEqual([
      '雨夜的巷口，她停下脚步把伞收起来',
      '他抬头看她',
    ])
    expect(parsed.shots.map((item) => item.motion)).toEqual(['镜头缓慢推进', '镜头缓慢推进'])
    for (const item of parsed.shots) {
      expect(item.id).toMatch(/^shot-/)
      expect(Object.keys(item).sort()).toEqual(['id', 'motion', 'prompt', 'title'])
    }
    // 与旧镜头不是同一批 id：父窗口的旧标题记账不可能串到新镜头上
    expect(new Set(parsed.shots.map((item) => item.id)).size).toBe(2)
  })

  it('透传结算回执：钱包与两个余额分开，不合并', () => {
    const parsed = parseAiSplitResponse(response())
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.receipt).toEqual({
      wallet: 'free',
      paidCreditsLeft: 0,
      freeCreditsLeft: 39,
      creditCost: 1,
    })
  })

  it('回执字段缺失时保持 null（调用方不得臆测钱包或余额）', () => {
    const parsed = parseAiSplitResponse({ shots: [shot()] })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.receipt).toEqual({
      wallet: null,
      paidCreditsLeft: null,
      freeCreditsLeft: null,
      creditCost: null,
    })
  })

  it('只保留规范字段：模型给的 id / model_id / op 一律不进结果', () => {
    const parsed = parseAiSplitResponse({
      shots: [shot({ id: 'evil', model_id: 'm', op: 'add_node' })],
    })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.shots[0].id).not.toBe('evil')
    expect(parsed.shots[0]).not.toHaveProperty('model_id')
    expect(parsed.shots[0]).not.toHaveProperty('op')
  })

  it.each([
    ['非对象', null],
    ['数组', []],
    ['字符串', 'shots'],
    ['缺 shots', { wallet: 'free' }],
    ['shots 不是数组', { shots: 'no' }],
    ['空批次', { shots: [] }],
    ['13 条', { shots: Array.from({ length: 13 }, () => shot()) }],
    ['标题为空', { shots: [shot({ title: '   ' })] }],
    ['标题超长', { shots: [shot({ title: '标'.repeat(41) })] }],
    ['标题不是字符串', { shots: [shot({ title: 99 })] }],
    ['画面超长', { shots: [shot({ prompt: '画'.repeat(601) })] }],
    ['画面为 null', { shots: [shot({ prompt: null })] }],
    ['运动超长', { shots: [shot({ motion: '运'.repeat(241) })] }],
    ['缺运动字段', { shots: [{ title: '标题', prompt: '画面' }] }],
    ['条目不是对象', { shots: ['shot'] }],
    ['钱包值非法', response({ wallet: 'bonus' })],
    ['付费余额不是数字', response({ paid_credits_left: '0' })],
    ['免费余额是 NaN 字符串', response({ free_credits_left: 'NaN' })],
    ['实扣不是数字', response({ credit_cost: null })],
  ])('整批拒绝：%s', (_label, raw) => {
    const parsed = parseAiSplitResponse(raw)
    expect(parsed.ok).toBe(false)
    if (parsed.ok) return
    expect(parsed.message).toContain('未做任何改动')
    expect(parsed).not.toHaveProperty('shots')
  })

  it('坏条混在好条里也整批拒绝，绝不返回剩下那几条', () => {
    const parsed = parseAiSplitResponse({
      shots: [shot(), shot({ prompt: '' })],
    })
    expect(parsed.ok).toBe(false)
    expect(parsed).not.toHaveProperty('shots')
  })

  it('未配对代理项不能进入镜头（否则序列化会炸）', () => {
    const lone = String.fromCharCode(0xd800)
    const parsed = parseAiSplitResponse({ shots: [shot({ title: `雨夜${lone}` })] })
    expect(parsed.ok).toBe(false)
  })

  it('首尾空白按 trim 后校验并去掉，不做截断', () => {
    const parsed = parseAiSplitResponse({
      shots: [shot({ title: '  雨夜巷口  ', motion: '  ' })],
    })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.shots[0].title).toBe('雨夜巷口')
    expect(parsed.shots[0].motion).toBe('')
  })

  it('长度按码点计：40 个 emoji 的标题/画面/运动都能回填', () => {
    const parsed = parseAiSplitResponse({
      shots: [shot({ title: '🎬'.repeat(40), prompt: '🎥'.repeat(600), motion: '🎞'.repeat(240) })],
    })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.shots[0].title).toBe('🎬'.repeat(40))
  })

  it('码点超限：41 个 emoji 的标题 / 601 画面 / 241 运动都整批拒绝', () => {
    for (const patch of [
      { title: '🎬'.repeat(41) },
      { prompt: '🎥'.repeat(601) },
      { motion: '🎞'.repeat(241) },
    ]) {
      const parsed = parseAiSplitResponse({ shots: [shot(patch)] })
      expect(parsed.ok).toBe(false)
    }
  })

  it('边界长度合法：标题 40 / 画面 600 / 运动 240', () => {
    const parsed = parseAiSplitResponse({
      shots: [shot({ title: '标'.repeat(40), prompt: '画'.repeat(600), motion: '运'.repeat(240) })],
    })
    expect(parsed.ok).toBe(true)
  })
})
