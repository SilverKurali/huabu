import { describe, expect, it, vi } from 'vitest'

import { NetworkError } from '@/api/client'

import { adoptRoughCutDraft } from './roughCutBatch'
import type { ClipContext, ClipSaveResult } from './clipVideo'
import { createRoughCutDraft, moveRoughCutSegment, setRoughCutSegmentRemoved } from './srtRoughCut'

const context = {} as ClipContext

function draft() {
  return createRoughCutDraft([
    { start: 1, end: 2, note: '一' },
    { start: 8, end: 9, note: '二' },
    { start: 4, end: 5, note: '三' },
  ])
}

function saved(start: number): ClipSaveResult {
  return {
    status: 'saved',
    message: '已保存',
    assetId: `asset-${start}`,
    nodeId: `node-${start}`,
  }
}

describe('SRT 粗剪批量采用', () => {
  it('按删除和移动后的确认顺序串行调用 saveVideoClip', async () => {
    const initial = setRoughCutSegmentRemoved(draft(), 'srt-segment-2', true)
    const items = moveRoughCutSegment(initial, 'srt-segment-3', -1)
    const calls: number[][] = []
    let running = 0
    let maxRunning = 0
    const save = vi.fn(async (_context: ClipContext, start: number, end: number) => {
      running += 1
      maxRunning = Math.max(maxRunning, running)
      calls.push([start, end])
      await Promise.resolve()
      running -= 1
      return saved(start)
    })

    const result = await adoptRoughCutDraft(context, items, { save, isLive: () => true })

    expect(calls).toEqual([[4, 5], [1, 2]])
    expect(maxRunning).toBe(1)
    expect(result.filter((item) => !item.removed).every((item) => item.save?.status === 'saved')).toBe(true)
    expect(result.find((item) => item.removed)?.save).toBeUndefined()
  })

  it('rejected 与 not-inserted 都记录原因并继续后续独立段', async () => {
    const save = vi.fn(async (_context: ClipContext, start: number): Promise<ClipSaveResult> => {
      if (start === 1) return { status: 'rejected', message: '第一段被拒绝' }
      if (start === 8) return { status: 'not-inserted', message: '第二段未插入', assetId: 'asset-8' }
      return saved(start)
    })
    const onChange = vi.fn()

    const result = await adoptRoughCutDraft(context, draft(), { save, isLive: () => true, onChange })

    expect(save).toHaveBeenCalledTimes(3)
    expect(result.map((item) => item.save?.status)).toEqual(['rejected', 'not-inserted', 'saved'])
    expect(result[0]?.save?.message).toBe('第一段被拒绝')
    expect(result[1]?.save?.assetId).toBe('asset-8')
    expect(onChange).toHaveBeenLastCalledWith(result)
  })

  it('aborted 立即停止剩余段，未处理段保持未处理', async () => {
    const save = vi.fn(async (_context: ClipContext, start: number): Promise<ClipSaveResult> => (
      start === 8 ? { status: 'aborted', message: '画布或账号已变化' } : saved(start)
    ))

    const result = await adoptRoughCutDraft(context, draft(), { save, isLive: () => true })

    expect(save).toHaveBeenCalledTimes(2)
    expect(result.map((item) => item.save?.status)).toEqual(['saved', 'aborted', undefined])
  })

  it('调用前发现绑定失效时不发请求，并把当前段标为 aborted', async () => {
    const save = vi.fn(async (_context: ClipContext, start: number) => saved(start))

    const result = await adoptRoughCutDraft(context, draft(), { save, isLive: () => false })

    expect(save).not.toHaveBeenCalled()
    expect(result[0]?.save).toMatchObject({ status: 'aborted' })
    expect(result[1]?.save).toBeUndefined()
    expect(result[2]?.save).toBeUndefined()
  })

  it('已经保存的段重试编排时不重复保存，只处理尚未采用的段', async () => {
    const items = draft().map((item, index) => index === 0 ? { ...item, save: saved(1) } : item)
    const save = vi.fn(async (_context: ClipContext, start: number) => saved(start))

    const result = await adoptRoughCutDraft(context, items, { save, isLive: () => true })

    expect(save).toHaveBeenCalledTimes(2)
    expect(save.mock.calls.map((call) => call[1])).toEqual([8, 4])
    expect(result[0]?.save).toBe(items[0]?.save)
  })

  it('单段抛出异常时记录 rejected 并继续；异常后绑定失效则改为 aborted 并停止', async () => {
    let live = true
    const save = vi.fn(async (_context: ClipContext, start: number): Promise<ClipSaveResult> => {
      if (start === 1) throw new Error('单段异常')
      if (start === 8) {
        live = false
        throw new Error('请求中断')
      }
      return saved(start)
    })

    const result = await adoptRoughCutDraft(context, draft(), { save, isLive: () => live })

    expect(save).toHaveBeenCalledTimes(2)
    expect(result[0]?.save).toMatchObject({ status: 'rejected', message: '单段异常' })
    expect(result[1]?.save?.status).toBe('aborted')
    expect(result[2]?.save).toBeUndefined()
  })

  it('每一步都产出新数组与新 item：同一个引用会让 React 跳过刷新', async () => {
    const seen: ReturnType<typeof draft>[] = []
    const before = draft()

    const result = await adoptRoughCutDraft(context, before, {
      save: async (_context, start) => saved(start),
      isLive: () => true,
      onChange: (items) => seen.push(items),
    })

    expect(seen).toHaveLength(3)
    // 三次通知两两不是同一个数组，也都不是入参
    expect(new Set(seen).size).toBe(3)
    expect(seen).not.toContain(before)
    expect(result).not.toBe(before)
    for (const [step, items] of seen.entries()) {
      // 这一步更新的那一项是新对象；入参里的对应项没有被原地改动
      expect(items[step]).not.toBe(before[step])
      expect(items[step]?.save?.status).toBe('saved')
    }
    expect(before.every((item) => item.save === undefined)).toBe(true)
  })

  it('结果未知时立即停止：后续段保持未处理，且记下请求发出的时刻供对账', async () => {
    const save = vi.fn(async (_context: ClipContext, start: number): Promise<ClipSaveResult> => (
      start === 8
        ? { status: 'unknown', message: '没收到回应', attemptedAt: '2026-11-28T04:00:00.000Z' }
        : saved(start)
    ))

    const result = await adoptRoughCutDraft(context, draft(), { save, isLive: () => true })

    expect(save).toHaveBeenCalledTimes(2)
    expect(result.map((item) => item.save?.status)).toEqual(['saved', 'unknown', undefined])
    expect(result[1]?.save?.attemptedAt).toBe('2026-11-28T04:00:00.000Z')
  })

  it('save 自己抛出网络错误也按结果未知处理，不记成确定失败', async () => {
    const save = vi.fn(async (): Promise<ClipSaveResult> => { throw new NetworkError() })

    const result = await adoptRoughCutDraft(context, draft(), { save, isLive: () => true })

    expect(save).toHaveBeenCalledTimes(1)
    expect(result[0]?.save?.status).toBe('unknown')
  })

  it('结果未知的段不会被下一次采用再次发送：只能先对账', async () => {
    const unknown = draft().map((item, index) => (index === 0
      ? { ...item, save: { status: 'unknown' as const, message: '没收到回应', attemptedAt: '2026-11-28T04:00:00.000Z' } }
      : item))
    const save = vi.fn(async (_context: ClipContext, start: number) => saved(start))

    const result = await adoptRoughCutDraft(context, unknown, { save, isLive: () => true })

    expect(save.mock.calls.map((call) => call[1])).toEqual([8, 4])
    expect(result[0]?.save?.status).toBe('unknown')
  })

  it('窗口关闭后不再开始新的段；在飞的那一段让它在服务端跑完，结果不写回', async () => {
    let closed = false
    let finishFirst!: (value: ClipSaveResult) => void
    const save = vi.fn(async (_context: ClipContext, start: number): Promise<ClipSaveResult> => {
      if (start === 1) return new Promise<ClipSaveResult>((resolve) => { finishFirst = resolve })
      return saved(start)
    })

    const running = adoptRoughCutDraft(context, draft(), { save, isLive: () => true, cancelled: () => closed })
    closed = true
    finishFirst(saved(1))
    const result = await running

    expect(save).toHaveBeenCalledTimes(1)
    // 关窗后才轮到的段：标为中止，不再发请求
    expect(result.map((item) => item.save?.status)).toEqual(['saved', 'aborted', undefined])
    expect(result[1]?.save?.message).toContain('重新打开')
  })
})
