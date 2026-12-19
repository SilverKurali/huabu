import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { refreshCredits } from './client'

function okResponse(credits: number) {
  const body = JSON.stringify({ id: 'u1', account: 'alice', role: 'user', credits })
  return { ok: true, status: 200, text: async () => body } as unknown as Response
}

describe('任务终态后的余额刷新', () => {
  beforeEach(() => {
    localStorage.setItem('huabu_token', 'token-a')
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('成功时返回服务端的真实余额', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okResponse(42)))
    await expect(refreshCredits()).resolves.toBe(42)
  })

  it('拉取失败返回 null，调用方保留原值', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline') }))
    await expect(refreshCredits()).resolves.toBeNull()
  })

  it('负数余额（欠款）也要应用，供前端展示欠款', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okResponse(-15)))
    await expect(refreshCredits()).resolves.toBe(-15)
  })

  it('余额 0 也要应用（不能用真值判断）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okResponse(0)))
    await expect(refreshCredits()).resolves.toBe(0)
  })

  it('请求期间切换账号/登出：丢弃旧账号的余额', async () => {
    let release!: (res: Response) => void
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { release = resolve })))
    const pending = refreshCredits()
    localStorage.setItem('huabu_token', 'token-b')   // 期间换了账号
    release(okResponse(999))
    await expect(pending).resolves.toBeNull()
  })

  it('注销后到达的结果不写回', async () => {
    let release!: (res: Response) => void
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { release = resolve })))
    const pending = refreshCredits()
    localStorage.removeItem('huabu_token')
    release(okResponse(50))
    await expect(pending).resolves.toBeNull()
  })

  it('请求期间切换服务器地址：丢弃旧服余额', async () => {
    let release!: (res: Response) => void
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { release = resolve })))
    const pending = refreshCredits()
    localStorage.setItem('huabu_server', 'http://10.0.0.9:8000')
    release(okResponse(77))
    await expect(pending).resolves.toBeNull()
    localStorage.removeItem('huabu_server')
  })

  it('两次刷新重叠时只接受最新一次的结果（旧响应不能覆盖新余额）', async () => {
    const releases: ((res: Response) => void)[] = []
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { releases.push(resolve) })))
    const older = refreshCredits()
    const newer = refreshCredits()
    expect(releases).toHaveLength(2)

    releases[1](okResponse(30))          // 新的先回来
    await expect(newer).resolves.toBe(30)
    releases[0](okResponse(90))          // 旧的后回来：必须丢弃
    await expect(older).resolves.toBeNull()
  })
})
