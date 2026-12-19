import { describe, expect, it } from 'vitest'

import { PLACEHOLDER_PROMPTS, TEMPLATE_PLACEHOLDERS } from '@/store/templates'

import { isPlaceholderPrompt, promptBlockReason } from './runGuards'
import { friendlyUpstreamError } from './upstreamErrors'
import { computeSafeShift } from './panIntoSafeArea'

describe('runGuards：占位/空提示词拦截', () => {
  it('模板里塞的占位语一个不漏地进拦截集合（单一来源校验）', () => {
    expect(TEMPLATE_PLACEHOLDERS.size).toBeGreaterThanOrEqual(4)
    for (const text of Object.values(PLACEHOLDER_PROMPTS)) {
      expect(isPlaceholderPrompt(text)).toBe(true)
    }
  })

  it('占位说明一律拦，改一个字就放行', () => {
    expect(promptBlockReason({ kind: 'text', prompt: PLACEHOLDER_PROMPTS.sceneDetail }, false))
      .toContain('占位说明')
    expect(promptBlockReason({ kind: 'video', prompt: PLACEHOLDER_PROMPTS.videoMotion }, false))
      .toContain('占位说明')
    expect(promptBlockReason(
      { kind: 'text', prompt: `${PLACEHOLDER_PROMPTS.sceneDetail}：雪夜里的便利店` }, false,
    )).toBeNull()
  })

  it('文本节点空内容且无上游：拦；有上游（读图等）放行', () => {
    expect(promptBlockReason({ kind: 'text', prompt: '   ' }, false)).toContain('空的')
    expect(promptBlockReason({ kind: 'text', prompt: '' }, true)).toBeNull()
  })

  it('图片/音频节点空提示词但有上游或手动引用：放行（图生图/接上游配音是合法用法）', () => {
    expect(promptBlockReason({ kind: 'image', prompt: '' }, true)).toBeNull()
    expect(promptBlockReason({ kind: 'audio', prompt: '', refAssetIds: ['a1'] }, false)).toBeNull()
  })
})

describe('friendlyUpstreamError：上游错误人话层', () => {
  it('常见上游错误翻成可执行的中文', () => {
    expect(friendlyUpstreamError('video queue is full, please retry later (request id x)')).toContain('上游繁忙')
    expect(friendlyUpstreamError('Rate limit exceeded')).toContain('频繁')
    expect(friendlyUpstreamError('401 Unauthorized')).toContain('密钥')
    expect(friendlyUpstreamError('upstream timeout after 60s')).toContain('超时')
  })

  it('认不出的给中文兜底（不直出原文）；空值同兜底；自定义兜底优先', () => {
    // 审计 5-1：这个函数的产物会出现在节点卡片、提示词面板、批量条、重绘面板上，
    // 以前"认不出就返回原文"，于是英文原句在五个界面同时出现
    // 中文原话本身就是人话：保留（它比兜底句更具体，也不存在"直出英文"的问题）
    expect(friendlyUpstreamError('奇怪的错误')).toBe('奇怪的错误')
    expect(friendlyUpstreamError('x'.repeat(200))).toBe('生成失败，请稍后重试')
    expect(friendlyUpstreamError(null)).toBe('生成失败，请稍后重试')
    expect(friendlyUpstreamError('', '自定义兜底')).toBe('自定义兜底')
  })
})

describe('computeSafeShift：面板避让的平移量', () => {
  const viewport = { w: 1280, h: 720 }
  const dock = { left: 400, top: 690, right: 880, bottom: 716 }
  const side = { left: 940, top: 0, right: 1280, bottom: 720 }

  it('节点面板压到右侧侧栏：向左移出重叠量', () => {
    const shift = computeSafeShift(
      { left: 800, top: 100, right: 1000, bottom: 300 },
      { viewport, sidePanel: side, dock },
    )
    // 1000 - (940-12) = 72
    expect(shift.dx).toBe(72)
    expect(shift.dy).toBe(0)
  })

  it('节点面板压到 dock（水平重叠）：向上移到 dock 顶缘之上', () => {
    const shift = computeSafeShift(
      { left: 500, top: 500, right: 700, bottom: 710 },
      { viewport, sidePanel: side, dock },
    )
    // 710 - (690-12) = 32
    expect(shift.dy).toBe(32)
    expect(shift.dx).toBe(0)
  })

  it('不与 dock 水平重叠时只看视口底缘；完全无越界则不移', () => {
    const a = computeSafeShift(
      { left: 60, top: 500, right: 300, bottom: 715 },
      { viewport, sidePanel: side, dock },
    )
    // 底缘限 = 720-12 = 708 → 715-708 = 7
    expect(a.dy).toBe(7)
    const ok = computeSafeShift(
      { left: 60, top: 100, right: 400, bottom: 500 },
      { viewport, sidePanel: side, dock },
    )
    expect(ok).toEqual({ dx: 0, dy: 0 })
  })

  it('右下角小地图也算浮层：面板压到它时向上让位', () => {
    const minimap = { left: 1100, top: 560, right: 1270, bottom: 700 }
    const shift = computeSafeShift(
      { left: 900, top: 400, right: 1250, bottom: 640 },
      { viewport, sidePanel: null, dock, minimap },
    )
    // 与小地图水平重叠（900<1270 且 1250>1100）→ 底缘限 = 560-12 = 548 → 640-548 = 92
    expect(shift.dy).toBe(92)
    // 不与小地图横向重叠的节点不受它影响
    const far = computeSafeShift(
      { left: 60, top: 400, right: 400, bottom: 640 },
      { viewport, sidePanel: null, dock, minimap },
    )
    expect(far.dy).toBe(0)
  })
})
