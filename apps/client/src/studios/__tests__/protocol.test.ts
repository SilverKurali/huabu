import { describe, expect, it } from 'vitest'

import {
  estimateMessageBytes,
  isKnownEventName,
  isStudioMethod,
  makeErrorResponse,
  makeEvent,
  makeResponse,
  originAllowed,
  parseStudioMessage,
  resolveOriginPolicy,
  STUDIO_CHANNEL,
  STUDIO_PROTOCOL_VERSION,
} from '@/studios/bridge/protocol'

describe('postMessage 协议：结构校验', () => {
  it('接受合法的 request/response/event', () => {
    const request = parseStudioMessage({
      ch: STUDIO_CHANNEL,
      v: STUDIO_PROTOCOL_VERSION,
      kind: 'request',
      id: 'hs-1',
      method: 'hello',
    })
    expect(request?.kind).toBe('request')

    const response = parseStudioMessage({
      ch: STUDIO_CHANNEL,
      v: STUDIO_PROTOCOL_VERSION,
      kind: 'response',
      id: 'hs-1',
      ok: true,
      result: { studio: 'film' },
    })
    expect(response?.kind).toBe('response')

    const event = parseStudioMessage({
      ch: STUDIO_CHANNEL,
      v: STUDIO_PROTOCOL_VERSION,
      kind: 'event',
      name: 'ready',
      payload: { studio: 'photo' },
    })
    expect(event?.kind).toBe('event')
    if (event?.kind === 'event') expect(event.payload).toEqual({ studio: 'photo' })
  })

  it('拒绝别的频道名、别的协议版本、非对象载荷', () => {
    expect(parseStudioMessage({ ch: 'other', v: 1, kind: 'request', id: 'a', method: 'hello' })).toBeNull()
    // v2 是协议 2（scene.get / scene.apply）的合法版本：正向也要钉住，
    // 否则这条用例只能证明"3 被拒"，证明不了"2 被收"
    expect(
      parseStudioMessage({ ch: STUDIO_CHANNEL, v: 2, kind: 'request', id: 'a', method: 'scene.get' }),
    ).toMatchObject({ v: 2, method: 'scene.get' })
    // 本机不认识的版本仍然整条拒绝
    expect(parseStudioMessage({ ch: STUDIO_CHANNEL, v: 3, kind: 'request', id: 'a', method: 'hello' })).toBeNull()
    expect(parseStudioMessage('hello')).toBeNull()
    expect(parseStudioMessage([1, 2])).toBeNull()
    expect(parseStudioMessage(null)).toBeNull()
  })

  it('拒绝未知方法、空 id、超长 id', () => {
    expect(
      parseStudioMessage({ ch: STUDIO_CHANNEL, v: 1, kind: 'request', id: 'a', method: 'eval' }),
    ).toBeNull()
    expect(
      parseStudioMessage({ ch: STUDIO_CHANNEL, v: 1, kind: 'request', id: '', method: 'hello' }),
    ).toBeNull()
    expect(
      parseStudioMessage({
        ch: STUDIO_CHANNEL,
        v: 1,
        kind: 'request',
        id: 'x'.repeat(200),
        method: 'hello',
      }),
    ).toBeNull()
  })

  it('response 必须带布尔 ok，错误对象被规整', () => {
    expect(
      parseStudioMessage({ ch: STUDIO_CHANNEL, v: 1, kind: 'response', id: 'a', ok: 'yes' }),
    ).toBeNull()
    const parsed = parseStudioMessage({
      ch: STUDIO_CHANNEL,
      v: 1,
      kind: 'response',
      id: 'a',
      ok: false,
      error: { code: 42, message: 'boom' },
    })
    expect(parsed?.kind).toBe('response')
    if (parsed?.kind === 'response') expect(parsed.error).toEqual({ code: 'unknown', message: 'boom' })
  })

  it('构造器产出与本频道一致的消息', () => {
    expect(makeResponse('id-1', { ok: true })).toMatchObject({
      ch: STUDIO_CHANNEL,
      v: STUDIO_PROTOCOL_VERSION,
      kind: 'response',
      id: 'id-1',
      ok: true,
    })
    expect(makeErrorResponse('id-2', 'boom', '失败')).toMatchObject({ ok: false })
    expect(makeEvent('ready')).toMatchObject({ kind: 'event', name: 'ready' })
    expect(isKnownEventName('export-captured')).toBe(true)
    expect(isKnownEventName('evil')).toBe(false)
  })

  it('shot.apply / shot.get 与 scene.changed 在共享协议表里：宿主调用不靠类型强转', () => {
    expect(isStudioMethod('shot.apply')).toBe(true)
    expect(isStudioMethod('shot.get')).toBe(true)
    expect(isStudioMethod('shot.delete')).toBe(false)
    expect(isKnownEventName('scene.changed')).toBe(true)
    // 协议 2 的请求与事件都能被解析，版本号原样保留
    expect(
      parseStudioMessage({ ch: STUDIO_CHANNEL, v: 2, kind: 'request', id: 'a', method: 'shot.apply', params: { shot: {} } }),
    ).toMatchObject({ kind: 'request', v: 2, method: 'shot.apply' })
    expect(
      parseStudioMessage({ ch: STUDIO_CHANNEL, v: 2, kind: 'event', name: 'scene.changed' }),
    ).toMatchObject({ kind: 'event', name: 'scene.changed' })
  })
})

describe('origin 策略', () => {
  it('http(s) 页面用 same-origin 严格比对', () => {
    const policy = resolveOriginPolicy({
      pageOrigin: 'http://localhost:5173',
      frameUrl: 'http://localhost:5173/studios/photo/studio.html',
    })
    expect(policy.kind).toBe('same-origin')
    expect(originAllowed(policy, 'http://localhost:5173')).toBe(true)
    expect(originAllowed(policy, 'http://evil.example')).toBe(false)
    expect(originAllowed(policy, 'null')).toBe(false)
  })

  it('file:// 只能是 source-only，且明示原因', () => {
    const policy = resolveOriginPolicy({
      pageOrigin: 'null',
      frameUrl: 'file:///app/dist/studios/photo/studio.html',
    })
    expect(policy.kind).toBe('source-only')
    if (policy.kind === 'source-only') expect(policy.reason).toContain('file://')
    // source-only 下只接受 Chromium 给 file:// 的 "null"
    expect(originAllowed(policy, 'null')).toBe(true)
    expect(originAllowed(policy, 'https://evil.example')).toBe(false)
  })
})

describe('体积估算', () => {
  it('统计 Blob / 嵌套对象 / 数组的字节数', () => {
    const blob = new Blob(['x'.repeat(1000)])
    expect(estimateMessageBytes(blob)).toBe(1000)
    expect(estimateMessageBytes({ files: [{ blob }, { blob }] })).toBe(2000)
    expect(estimateMessageBytes(null)).toBe(0)
    expect(estimateMessageBytes(new Uint8Array(12))).toBe(12)
  })
})
