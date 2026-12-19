import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { planClip } from '@/api/client'

function stubPlanResponse(payload: unknown) {
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify(payload),
  }) as Response)
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

beforeEach(() => {
  localStorage.setItem('huabu_server', 'http://test:8000')
  localStorage.setItem('huabu_token', 'token-a')
})

afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('planClip 请求兼容', () => {
  it('旧 prompt + duration 调用保持原请求体与原响应形状', async () => {
    const fetchMock = stubPlanResponse({ segments: [{ start: 1, end: 2, note: '旧路径' }] })

    const result = await planClip('保留开场', 10)

    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({ prompt: '保留开场', duration: 10 })
    expect(result).toEqual({ segments: [{ start: 1, end: 2, note: '旧路径' }] })
  })

  it('显式传入 srt 时增加 srt 字段，并保留服务端毫秒时间、reason 和 cues', async () => {
    const srt = '1\n00:00:01,000 --> 00:00:02,000\n字幕\n'
    const payload = {
      segments: [{
        start: 1,
        end: 2,
        note: '开场',
        start_ms: 1000,
        end_ms: 2000,
        reason: '建立 context',
        cues: [{ cueId: 'cue-1', startMs: 1000, endMs: 2000, text: '字幕' }],
      }],
    }
    const fetchMock = stubPlanResponse(payload)

    const result = await planClip('按字幕保留开场', 10, srt)

    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      prompt: '按字幕保留开场',
      duration: 10,
      srt,
    })
    expect(result).toEqual(payload)
  })
})
