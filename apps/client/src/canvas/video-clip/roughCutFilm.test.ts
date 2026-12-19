import { describe, expect, it, vi } from 'vitest'

import type { CanvasBinding, CanvasNode } from '@/store/canvas'
import type { StudioSeed } from '@/studios/types'

import { sendRoughCutToFilm, snapshotRoughCutPicks } from './roughCutFilm'
import {
  createRoughCutDraft,
  moveRoughCutSegment,
  setRoughCutSegmentRemoved,
  type SrtRoughCutItem,
} from './srtRoughCut'

const binding: CanvasBinding = { session: 'session-a', canvasId: 'canvas-a', epoch: 1, canvasEpoch: 1 }

function savedDraft(): SrtRoughCutItem[] {
  return createRoughCutDraft([
    { start: 1, end: 2, note: '一' },
    { start: 8, end: 9, note: '二' },
    { start: 4, end: 5, note: '三' },
  ]).map((item, index) => ({
    ...item,
    save: {
      status: 'saved',
      message: '已保存',
      assetId: `asset-${index + 1}`,
      nodeId: `node-${index + 1}`,
    },
  }))
}

function nodes(): CanvasNode[] {
  return [1, 2, 3].map((index) => ({
    id: `node-${index}`,
    type: 'video',
    position: { x: 0, y: 0 },
    data: {
      kind: 'video',
      title: `粗剪 ${index}`,
      status: 'idle',
      assetId: `asset-${index}`,
    },
  }))
}

describe('SRT 粗剪 FilmCraft 快照', () => {
  it('按删除和移动后的确认顺序构造 AssemblyPick[]，标题来自新节点', () => {
    const initial = setRoughCutSegmentRemoved(savedDraft(), 'srt-segment-2', true)
    const items = moveRoughCutSegment(initial, 'srt-segment-3', -1)

    const result = snapshotRoughCutPicks(items, nodes())

    expect(result).toEqual({
      ok: true,
      picks: [
        { nodeId: 'node-3', assetId: 'asset-3', title: '粗剪 3' },
        { nodeId: 'node-1', assetId: 'asset-1', title: '粗剪 1' },
      ],
    })
  })

  it('成功结果指向的新节点不存在或产物变化时拒绝构造快照', () => {
    const current = nodes()
    current[1] = {
      ...current[1]!,
      data: { ...current[1]!.data, assetId: 'asset-other' },
    }

    const result = snapshotRoughCutPicks(savedDraft(), current)

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.message).toContain('粗剪 2')
  })
})

describe('显式送入 FilmCraft', () => {
  it('按确认顺序取新素材并 openFilmBatch，不带字幕烧录或自动导出调用', async () => {
    const items = moveRoughCutSegment(
      moveRoughCutSegment(savedDraft(), 'srt-segment-3', -1),
      'srt-segment-3',
      -1,
    )
    const validateAssets = vi.fn(async (ids: string[]) => ids.map((id) => ({ id, kind: 'video' })))
    const fetchAssetBlobData = vi.fn(async (assetId: string) => ({
      blob: new Blob([assetId], { type: 'video/mp4' }),
      mime: 'video/mp4',
      name: `${assetId}.mp4`,
    }))
    const openFilmBatch = vi.fn((_seeds: StudioSeed[], _options: { binding: CanvasBinding; token: string | null }) => true)

    const result = await sendRoughCutToFilm(items, {
      readNodes: nodes,
      binding,
      token: 'raw-token',
      validateAssets,
      fetchAssetBlobData,
      checkAlive: () => null,
      openFilmBatch,
    })

    expect(result).toEqual({ ok: true })
    expect(fetchAssetBlobData.mock.calls.map((call) => call[0])).toEqual(['asset-3', 'asset-1', 'asset-2'])
    expect(openFilmBatch).toHaveBeenCalledTimes(1)
    const [seeds, options] = openFilmBatch.mock.calls[0]!
    expect(seeds.map((seed) => seed.sourceAssetId)).toEqual(['asset-3', 'asset-1', 'asset-2'])
    expect(seeds.map((seed) => seed.file.name)).toEqual(['01_粗剪 3.mp4', '02_粗剪 1.mp4', '03_粗剪 2.mp4'])
    expect(options).toEqual({ binding, token: 'raw-token' })
    expect(options).not.toHaveProperty('captions')
    expect(options).not.toHaveProperty('dubbed')
  })

  it('已删除的 unknown 段仍阻断送入，不能靠删除绕过对账', async () => {
    const withUnknown = savedDraft().map((item, index) => (index === 1
      ? {
          ...item,
          save: {
            status: 'unknown' as const,
            message: '请求已发出但没有收到回应',
            attemptedAt: '2026-11-28T04:00:00.000Z',
          },
        }
      : item))
    const items = setRoughCutSegmentRemoved(withUnknown, 'srt-segment-2', true)
    const openFilmBatch = vi.fn(() => true)

    const result = await sendRoughCutToFilm(items, {
      readNodes: nodes,
      binding,
      token: null,
      validateAssets: async (ids: string[]) => ids.map((id) => ({ id, kind: 'video' })),
      fetchAssetBlobData: async (assetId: string) => ({
        blob: new Blob([assetId], { type: 'video/mp4' }),
        mime: 'video/mp4',
        name: `${assetId}.mp4`,
      }),
      checkAlive: () => null,
      openFilmBatch,
    })

    expect(result).toEqual({ ok: false, message: expect.stringContaining('结果未知') })
    expect(openFilmBatch).not.toHaveBeenCalled()
  })

  it('取素材期间任一新节点漂移都停止，不打开 FilmCraft', async () => {
    const items = savedDraft()
    const current = nodes()
    const fetchAssetBlobData = vi.fn(async (assetId: string) => {
      current[2] = {
        ...current[2]!,
        data: { ...current[2]!.data, assetId: 'asset-drifted' },
      }
      return {
        blob: new Blob([assetId], { type: 'video/mp4' }),
        mime: 'video/mp4',
        name: `${assetId}.mp4`,
      }
    })
    const openFilmBatch = vi.fn()

    const result = await sendRoughCutToFilm(items, {
      readNodes: () => current,
      binding,
      token: null,
      validateAssets: async (ids: string[]) => ids.map((id) => ({ id, kind: 'video' })),
      fetchAssetBlobData,
      checkAlive: () => null,
      openFilmBatch,
    })

    expect(result.ok).toBe(false)
    expect(openFilmBatch).not.toHaveBeenCalled()
  })

  it('画布或 token 守卫失效与已有会话占用都不伪报打开成功', async () => {
    const items = savedDraft()
    const common = {
      readNodes: nodes,
      binding,
      token: null,
      validateAssets: async (ids: string[]) => ids.map((id) => ({ id, kind: 'video' })),
      fetchAssetBlobData: async (assetId: string) => ({
        blob: new Blob([assetId], { type: 'video/mp4' }),
        mime: 'video/mp4',
        name: `${assetId}.mp4`,
      }),
    }

    const stale = await sendRoughCutToFilm(items, {
      ...common,
      checkAlive: () => 'token 已变化',
      openFilmBatch: vi.fn(),
    })
    expect(stale).toEqual({ ok: false, message: 'token 已变化' })

    const occupied = await sendRoughCutToFilm(items, {
      ...common,
      checkAlive: () => null,
      openFilmBatch: vi.fn(() => false),
    })
    expect(occupied.ok).toBe(false)
    if (!occupied.ok) expect(occupied.message).toContain('已有')
  })
})
