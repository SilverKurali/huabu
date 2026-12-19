import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { currentIdentity, draftKey } from './identity'

/** 造一个只带 sub 的假 JWT：测试不涉及签名校验，只验隔离键取值。 */
function makeToken(payload: Record<string, unknown>): string {
  const seg = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString('base64url')
  return `${seg({ alg: 'HS256', typ: 'JWT' })}.${seg(payload)}.sig`
}

beforeEach(() => {
  localStorage.clear()
})
afterEach(() => {
  localStorage.clear()
})

describe('本机草稿的身份隔离', () => {
  it('从 token 的 sub 与服务地址推出非秘密身份', () => {
    localStorage.setItem('huabu_token', makeToken({ sub: 'user-42' }))
    localStorage.setItem('huabu_server', 'http://10.0.0.5:8000')
    expect(currentIdentity()).toEqual({ server: 'http://10.0.0.5:8000', userId: 'user-42' })
  })

  it('没有 token、token 残缺、缺 sub 时一律返回 null，不猜身份', () => {
    expect(currentIdentity()).toBeNull()
    localStorage.setItem('huabu_token', 'not-a-jwt')
    expect(currentIdentity()).toBeNull()
    localStorage.setItem('huabu_token', 'a.%%%.c')
    expect(currentIdentity()).toBeNull()
    localStorage.setItem('huabu_token', makeToken({ iat: 1 }))
    expect(currentIdentity()).toBeNull()
  })

  it('隔离键同时含服务地址、用户身份与画布，且绝不含 token 原文', () => {
    const token = makeToken({ sub: 'user-42' })
    const key = draftKey({ server: 'http://a.example:8000', userId: 'user-42' }, 'canvas-1')
    expect(key).toContain('http://a.example:8000')
    expect(key).toContain('user-42')
    expect(key).toContain('canvas-1')
    expect(key).not.toContain(token)
    expect(key).not.toContain(token.split('.')[2])
  })

  it('换用户换服务器都落到不同键，旧草稿不会被新身份看到', () => {
    const a = draftKey({ server: 'http://a.example:8000', userId: 'user-a' }, 'canvas-1')
    const b = draftKey({ server: 'http://a.example:8000', userId: 'user-b' }, 'canvas-1')
    const c = draftKey({ server: 'http://b.example:8000', userId: 'user-a' }, 'canvas-1')
    expect(new Set([a, b, c]).size).toBe(3)
  })
})
