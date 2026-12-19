/**
 * 第三工作台的资源可用性：director3d 是随应用发布的自建产物，
 * 入口 404 只可能是「没跑构建」，所以提示里要指向 studios:bridges，不是 fetch-vendor。
 */
import { describe, expect, it, vi } from 'vitest'

import {
  missingResourceMessage,
  probeStudioResource,
  studioBaseUrl,
  studioEntryUrl,
} from '@/studios/resources/availability'
import { STUDIO_RESOURCES } from '@/studios/resources/registry'

const BASE = 'http://localhost:5173/'

function response(init: { status?: number; contentType?: string } = {}): Response {
  const status = init.status ?? 200
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-type': init.contentType ?? 'text/html; charset=utf-8' }),
  } as unknown as Response
}

describe('director3d 的 pin', () => {
  it('标记为随应用发布（bundled），且入口在 public/studios/director3d/ 下', () => {
    const pin = STUDIO_RESOURCES.director3d
    expect(pin.bundled).toBe(true)
    expect(pin.entry).toBe('studios/director3d/studio.html')
    expect(pin.version).toBe('0.1.0')
    expect(pin.limitations.length).toBeGreaterThanOrEqual(3)
  })

  it('入口地址按 vite 的 ./ base 解析', () => {
    expect(studioEntryUrl('director3d', BASE)).toBe('http://localhost:5173/studios/director3d/studio.html')
    expect(studioBaseUrl('director3d', BASE)).toBe('http://localhost:5173/studios/director3d/')
  })
})

describe('director3d 的资源探测', () => {
  it('200 + html → ready', async () => {
    const fetchImpl = vi.fn(async () => response())
    const state = await probeStudioResource('director3d', { fetchImpl, baseHref: BASE })
    expect(state.status).toBe('ready')
    expect(state.entryUrl).toContain('/studios/director3d/studio.html')
  })

  it('404 → missing，提示指向 studios:bridges（不是 fetch-vendor）', async () => {
    const fetchImpl = vi.fn(async () => response({ status: 404 }))
    const state = await probeStudioResource('director3d', { fetchImpl, baseHref: BASE })
    expect(state.status).toBe('missing')
    if (state.status === 'missing') {
      expect(state.message).toContain('studios:bridges')
      expect(state.message).toContain('studios/director3d/studio.html')
      expect(state.message).not.toContain('fetch-vendor')
    }
  })

  it('非 html → error（不把坏页面当编辑器加载）', async () => {
    const state = await probeStudioResource('director3d', {
      fetchImpl: vi.fn(async () => response({ contentType: 'application/wasm' })),
      baseHref: BASE,
    })
    expect(state.status).toBe('error')
  })
})

describe('missingResourceMessage', () => {
  it('两种缺资源文案各自指向正确的修复命令', () => {
    expect(missingResourceMessage('director3d')).toContain('studios:bridges')
    expect(missingResourceMessage('photo')).toContain('fetch-vendor.mjs --install')
    expect(missingResourceMessage('film')).toContain('fetch-vendor.mjs --install')
  })
})
