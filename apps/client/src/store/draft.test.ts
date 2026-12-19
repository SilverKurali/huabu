import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  DRAFT_SCHEMA,
  MAX_DRAFT_BYTES,
  MAX_DRAFT_NODES,
  describeDraftOffer,
  draftFingerprint,
  draftStorageState,
  readDraft,
  removeDraft,
  sanitizeDraft,
  writeDraft,
  type CanvasDraft,
} from './draft'

const me = { server: 'http://localhost:8000', userId: 'user-a' }

function draft(patch: Partial<CanvasDraft> = {}): CanvasDraft {
  return {
    schema: DRAFT_SCHEMA,
    canvasId: 'canvas-1',
    server: me.server,
    userId: me.userId,
    baseVersion: 3,
    savedAt: 1_700_000_000_000,
    viewport: { x: 10, y: 20, zoom: 0.8 },
    nodes: [
      { id: 'n1', kind: 'image', title: '图 1', x: 0, y: 0, status: 'idle', params: { prompt: '一只猫' } },
    ],
    edges: [],
    groups: [],
    ...patch,
  }
}

beforeEach(() => {
  localStorage.clear()
})
afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
})

describe('本机草稿的写入与读取', () => {
  it('同一身份同一画布可以原样读回', () => {
    expect(writeDraft(draft())).toEqual({ ok: true })
    const back = readDraft(me, 'canvas-1')
    expect(back?.canvasId).toBe('canvas-1')
    expect(back?.baseVersion).toBe(3)
    expect(back?.nodes[0].params).toEqual({ prompt: '一只猫' })
    expect(back?.viewport.zoom).toBe(0.8)
  })

  it('换用户、换服务器、换画布都读不到别人的草稿', () => {
    writeDraft(draft())
    expect(readDraft({ ...me, userId: 'user-b' }, 'canvas-1')).toBeNull()
    expect(readDraft({ ...me, server: 'http://other:8000' }, 'canvas-1')).toBeNull()
    expect(readDraft(me, 'canvas-2')).toBeNull()
  })

  it('删除后读不到', () => {
    writeDraft(draft())
    removeDraft(me, 'canvas-1')
    expect(readDraft(me, 'canvas-1')).toBeNull()
  })

  it('损坏或版本不符的内容当作没有草稿，不抛异常', () => {
    writeDraft(draft())
    const key = Object.keys(localStorage).find((k) => k.includes('canvas-1'))!
    localStorage.setItem(key, '{坏 JSON')
    expect(readDraft(me, 'canvas-1')).toBeNull()
    localStorage.setItem(key, JSON.stringify({ ...draft(), schema: 'huabu.draft/999' }))
    expect(readDraft(me, 'canvas-1')).toBeNull()
  })
})

describe('存储不可用与容量不足要如实报告', () => {
  it('localStorage 本身不可用时 draftStorageState 说实话', () => {
    expect(draftStorageState()).toBe('ok')
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError')
    })
    expect(draftStorageState()).toBe('unavailable')
  })

  it('容量不足时返回 quota 并且不留半截草稿', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError')
    })
    const res = writeDraft(draft())
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.reason).toBe('quota')
      expect(res.message).toContain('本机')
    }
    expect(readDraft(me, 'canvas-1')).toBeNull()
  })

  it('写入被拒（隐私模式等）时返回 denied，不谎称已备份', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError')
    })
    const res = writeDraft(draft())
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.reason).toBe('denied')
  })

  it('超过上限的快照直接拒绝，不写坏存储', () => {
    const huge = draft({
      nodes: [
        {
          id: 'n1',
          kind: 'image',
          title: '图 1',
          x: 0,
          y: 0,
          status: 'idle',
          params: { prompt: 'x'.repeat(MAX_DRAFT_BYTES) },
        },
      ],
    })
    const res = writeDraft(huge)
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.reason).toBe('quota')
    expect(Object.keys(localStorage)).toHaveLength(0)
  })
})

describe('坏草稿的结构与数值校验', () => {
  it('坐标/版本非有限数时拒绝整份草稿，不把 NaN 带进画布', () => {
    const bad = draft()
    bad.nodes[0].x = Number.NaN
    expect(sanitizeDraft(bad, me, 'canvas-1')).toBeNull()

    const badVersion = { ...draft(), baseVersion: Number.POSITIVE_INFINITY }
    expect(sanitizeDraft(badVersion, me, 'canvas-1')).toBeNull()

    // 视口坏了只回退默认视口：不值得为它扔掉整份编辑
    const badViewport = { ...draft(), viewport: { x: 0, y: 0, zoom: Number.NaN } }
    const fixed = sanitizeDraft(badViewport, me, 'canvas-1')
    expect(fixed?.viewport).toEqual({ x: 0, y: 0, zoom: 1 })
    expect(fixed?.nodes).toHaveLength(1)
  })

  it('悬空边与跑出画布的分组成员被剔除，节点保留', () => {
    const case1 = draft({
      nodes: [
        { id: 'n1', kind: 'image', title: '图', x: 0, y: 0, status: 'idle', params: {} },
      ],
      edges: [
        { id: 'e1', source: 'n1', target: 'missing' },
        { id: 'e2', source: 'n1', target: 'n1' },
      ],
      groups: [
        { id: 'g1', name: '组', x: 0, y: 0, w: 100, h: 100, member_ids: ['n1', 'missing'] },
      ],
    })
    const clean = sanitizeDraft(case1, me, 'canvas-1')
    expect(clean?.nodes.map((n) => n.id)).toEqual(['n1'])
    expect(clean?.edges.map((e) => e.id)).toEqual(['e2'])
    expect(clean?.groups[0].member_ids).toEqual(['n1'])
  })

  it('非对象结构、超量节点、全坏节点都当作没有草稿', () => {
    expect(sanitizeDraft('不是对象', me, 'canvas-1')).toBeNull()
    expect(sanitizeDraft({ ...draft(), nodes: 'nope' }, me, 'canvas-1')).toBeNull()

    const tooMany = draft()
    tooMany.nodes = Array.from({ length: MAX_DRAFT_NODES + 1 }, (_, i) => ({
      id: `n${i}`, kind: 'text', title: `t${i}`, x: i, y: 0, status: 'idle', params: {},
    }))
    expect(sanitizeDraft(tooMany, me, 'canvas-1')).toBeNull()

    const allBad = draft()
    allBad.nodes = [{ id: '', kind: 'text', title: 'x', x: 0, y: 0, status: 'idle', params: {} }]
    expect(sanitizeDraft(allBad, me, 'canvas-1')).toBeNull()
  })

  it('空画布草稿是合法草稿，用来恢复"离线时清空"', () => {
    const empty = draft({ nodes: [], edges: [], groups: [] })
    const clean = sanitizeDraft(empty, me, 'canvas-1')
    expect(clean).not.toBeNull()
    expect(clean?.nodes).toEqual([])
  })

  it('草稿版本字段会安全去重并保留有效选择', () => {
    const clean = sanitizeDraft(draft({
      nodes: [{
        id: 'n1', kind: 'image', title: '图', x: 0, y: 0, status: 'failed', params: {},
        asset_id: 'asset-v2', selected_asset_id: 'asset-v1',
        result_versions: [
          { asset_id: 'asset-v1', task_id: 'task-1', created_at: 10 },
          { asset_id: 'asset-v1' },
          { asset_id: 'asset-v2' },
          { asset_id: '' },
        ],
      }],
    }), me, 'canvas-1')
    expect(clean?.nodes[0].params.selected_asset_id).toBe('asset-v1')
    expect(clean?.nodes[0].params.result_versions).toEqual([
      { asset_id: 'asset-v1', task_id: 'task-1', created_at: new Date(10).toISOString() },
      { asset_id: 'asset-v2' },
    ])
  })

  it('读坏草稿不抛异常、返回 null', () => {
    writeDraft(draft())
    const key = Object.keys(localStorage).find((k) => k.includes('canvas-1'))!
    localStorage.setItem(key, JSON.stringify({ ...draft(), nodes: [{ id: 1 }] }))
    expect(() => readDraft(me, 'canvas-1')).not.toThrow()
    expect(readDraft(me, 'canvas-1')).toBeNull()
  })
})

describe('草稿与服务器内容的比对', () => {
  const serverSide = {
    version: 5,
    nodes: [
      {
        id: 'n1', kind: 'image', title: '图 1', x: 0, y: 0, status: 'idle',
        params: { prompt: '一只猫', model_id: null, voice: null, ref_asset_ids: null },
        asset_id: null, task_id: null,
      },
    ],
    edges: [],
    groups: [],
  }

  it('参数键顺序与多余字段不影响比对结论', () => {
    const local = draft({
      nodes: [
        {
          id: 'n1', kind: 'image', title: '图 1', x: 0, y: 0, status: 'idle',
          params: { prompt: '一只猫' }, asset_id: null,
        },
      ],
    })
    expect(draftFingerprint(local)).toBe(draftFingerprint(serverSide))
  })

  it('内容不同才提示；完全相同不打扰', () => {
    const same = draft({
      baseVersion: 5,
      nodes: [
        { id: 'n1', kind: 'image', title: '图 1', x: 0, y: 0, status: 'idle', params: { prompt: '一只猫' }, asset_id: null },
      ],
    })
    expect(describeDraftOffer(same, serverSide)).toBeNull()

    const changed = draft({
      baseVersion: 5,
      nodes: [
        { id: 'n1', kind: 'image', title: '图 1', x: 0, y: 0, status: 'idle', params: { prompt: '改成狗' }, asset_id: null },
      ],
    })
    expect(describeDraftOffer(changed, serverSide)).toMatchObject({ stale: false, blank: false })
  })

  it('基线版本落后于服务器：仍然提供恢复，但标记为旧基线', () => {
    const changed = draft({
      baseVersion: 2,
      nodes: [
        { id: 'n1', kind: 'image', title: '图 1', x: 0, y: 0, status: 'idle', params: { prompt: '离线改的' }, asset_id: null },
      ],
    })
    expect(describeDraftOffer(changed, serverSide)).toMatchObject({ stale: true, blank: false })
  })

  it('空草稿（离线清空）仍然提供恢复，并标记为空画布', () => {
    const empty = draft({ nodes: [], edges: [], groups: [] })
    expect(describeDraftOffer(empty, serverSide)).toMatchObject({ blank: true })
  })

  it('仅版本或选择变化也会识别为不同草稿', () => {
    const versions = [{ asset_id: 'asset-v1' }, { asset_id: 'asset-v2' }]
    const base = draft({
      nodes: [{
        id: 'n1', kind: 'image', title: '图 1', x: 0, y: 0, status: 'succeeded', params: {},
        asset_id: 'asset-v2', selected_asset_id: 'asset-v1', result_versions: versions,
      }],
    })
    const selectedV2 = draft({
      nodes: [{ ...base.nodes[0], selected_asset_id: 'asset-v2' }],
    })
    const addedV3 = draft({
      nodes: [{
        ...base.nodes[0],
        result_versions: [...versions, { asset_id: 'asset-v3' }],
      }],
    })
    expect(draftFingerprint(selectedV2)).not.toBe(draftFingerprint(base))
    expect(draftFingerprint(addedV3)).not.toBe(draftFingerprint(base))
  })
})
