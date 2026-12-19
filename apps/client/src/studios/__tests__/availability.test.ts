import { describe, expect, it, vi } from 'vitest'

import {
  missingResourceMessage,
  probeStudioResource,
  studioBaseUrl,
  studioEntryUrl,
} from '@/studios/resources/availability'

const BASE = 'http://localhost:5173/'

function response(init: { status?: number; contentType?: string } = {}) {
  const status = init.status ?? 200
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-type': init.contentType ?? 'text/html; charset=utf-8' }),
  } as unknown as Response
}

describe('资源路径解析', () => {
  it('相对 document base 解析，兼容 vite 的 ./ base', () => {
    expect(studioEntryUrl('photo', BASE)).toBe('http://localhost:5173/studios/photocraft/studio.html')
    expect(studioEntryUrl('film', BASE)).toBe('http://localhost:5173/studios/filmcraft/studio.html')
    expect(studioBaseUrl('film', BASE)).toBe('http://localhost:5173/studios/filmcraft/')
  })
})

describe('资源可用性探测', () => {
  it('200 + html → ready，并带上入口地址', async () => {
    const fetchImpl = vi.fn(async () => response())
    const state = await probeStudioResource('photo', { fetchImpl, baseHref: BASE })
    expect(state.status).toBe('ready')
    expect(state.entryUrl).toContain('/studios/photocraft/studio.html')
    expect(fetchImpl).toHaveBeenCalledWith(
      'http://localhost:5173/studios/photocraft/studio.html',
      expect.objectContaining({ method: 'HEAD' }),
    )
  })

  it('404 → missing，并给出取包命令（不渲染假编辑器）', async () => {
    const fetchImpl = vi.fn(async () => response({ status: 404 }))
    const state = await probeStudioResource('film', { fetchImpl, baseHref: BASE })
    expect(state.status).toBe('missing')
    if (state.status === 'missing') {
      expect(state.message).toContain('fetch-vendor.mjs --install')
      expect(state.message).toContain('FilmCraft 0.14.0')
    }
  })

  it('500 → error，非 html → error，网络异常 → error', async () => {
    const serverError = await probeStudioResource('photo', {
      fetchImpl: vi.fn(async () => response({ status: 500 })),
      baseHref: BASE,
    })
    expect(serverError.status).toBe('error')

    const wrongType = await probeStudioResource('photo', {
      fetchImpl: vi.fn(async () => response({ contentType: 'application/wasm' })),
      baseHref: BASE,
    })
    expect(wrongType.status).toBe('error')
    if (wrongType.status === 'error') expect(wrongType.message).toContain('application/wasm')

    const network = await probeStudioResource('photo', {
      fetchImpl: vi.fn(async () => {
        throw new Error('offline')
      }),
      baseHref: BASE,
    })
    expect(network.status).toBe('error')
    if (network.status === 'error') expect(network.message).toContain('offline')
  })

  it('file:// 不做 HEAD 预检，交给 iframe 加载结果判定', async () => {
    const fetchImpl = vi.fn()
    const state = await probeStudioResource('photo', {
      fetchImpl,
      baseHref: 'file:///app/dist/index.html',
    })
    expect(state.status).toBe('unverified')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('缺资源提示里同时给出产品、版本与包名', () => {
    const message = missingResourceMessage('photo')
    expect(message).toContain('PhotoCraft')
    expect(message).toContain('0.17.0')
    expect(message).toContain('photocraft-web-0.17.0.zip')
  })
})

describe('自定义协议（Electron app://）预检的鲁棒性', () => {
  it('HEAD 被拒（405）时用 GET 复核，资源在就照样 ready', async () => {
    const calls: string[] = []
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      calls.push(init?.method ?? 'GET')
      if (init?.method === 'HEAD') return response({ status: 405 })
      return response({ status: 200 })
    })
    const state = await probeStudioResource('photo', {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      baseHref: 'app://huabu/index.html',
    })
    expect(calls).toEqual(['HEAD', 'GET'])
    expect(state.status).toBe('ready')
  })

  it('HEAD 与 GET 都 404 才算缺失（避免把打包后的正常资源误报成未安装）', async () => {
    const fetchImpl = vi.fn(async () => response({ status: 404 }))
    const state = await probeStudioResource('film', {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      baseHref: 'app://huabu/index.html',
    })
    expect(state.status).toBe('missing')
  })

  it('app:// 入口不会被当成 file:// 走 unverified 分支', async () => {
    const fetchImpl = vi.fn(async () => response({ status: 200 }))
    const state = await probeStudioResource('photo', {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      baseHref: 'app://huabu/index.html',
    })
    expect(state.status).toBe('ready')
    expect(state.entryUrl.startsWith('app://huabu/studios/')).toBe(true)
  })
})
