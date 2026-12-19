import { describe, expect, it, vi } from 'vitest'

import type { CanvasNodeDto } from '@/api/client'

import type { CanvasNode } from './canvas'
import { DRAFT_SCHEMA } from './draft'
import {
  FLOW_SCHEMA,
  MAX_FLOW_BYTES,
  applyAssetTrust,
  buildFlowFile,
  describeTrust,
  parseFlowText,
  prepareImport,
} from './flowFile'
import type { GraphDraft } from './graphCodec'

const origin = { server: 'http://a:8000', userId: 'user-a' }

const node = (id: string, patch: Partial<CanvasNode['data']> = {}): CanvasNode => ({
  id,
  type: 'text',
  position: { x: 10, y: 20 },
  data: { kind: 'text', title: id, status: 'idle', ...patch },
})

const graph = (patch: Partial<GraphDraft> = {}): GraphDraft => ({
  nodes: [
    { id: 'n1', kind: 'text', title: '文案', x: 0, y: 0, status: 'idle', params: { prompt: '写点什么' }, asset_id: null },
    { id: 'n2', kind: 'image', title: '出图', x: 400, y: 0, status: 'succeeded', params: {}, asset_id: 'asset-1' },
  ],
  edges: [{ id: 'e1', source: 'n1', target: 'n2' }],
  groups: [],
  ...patch,
})

describe('导出流程定义', () => {
  it('导出与素材清单包含全部历史版本和当前选择', () => {
    const flow = buildFlowFile({
      nodes: [node('a', {
        status: 'succeeded', assetId: 'asset-v1',
        resultVersions: [{ assetId: 'asset-v1' }, { assetId: 'asset-v2' }],
      })],
      edges: [], groups: [], viewport: { x: 0, y: 0, zoom: 1 },
      canvasName: '画布', origin, appVersion: '0.3.0',
    })
    expect(flow.graph.nodes[0].params.selected_asset_id).toBe('asset-v1')
    const versions = flow.graph.nodes[0].params.result_versions as { asset_id: string }[]
    expect(versions.map((version) => version.asset_id)).toEqual(['asset-v1', 'asset-v2'])
    expect(flow.materials.assetIds.sort()).toEqual(['asset-v1', 'asset-v2'])
  })

  it('执行态与任务 id 不进文件，素材只有 id 引用', () => {
    const flow = buildFlowFile({
      nodes: [node('a', { status: 'running', taskId: 'task-1', assetId: 'asset-1', prompt: '猫' })],
      edges: [],
      groups: [],
      viewport: { x: 1, y: 2, zoom: 0.5 },
      canvasName: '画布 1',
      origin,
      appVersion: '0.2.0',
      exportedAt: Date.UTC(2026, 9, 31),
    })
    const dto = flow.graph.nodes[0] as CanvasNodeDto & { task_id?: string }
    expect(flow.schema).toBe(FLOW_SCHEMA)
    expect(dto.task_id).toBeUndefined()
    expect(dto.status).toBe('succeeded')
    expect(flow.origin).toEqual(origin)
    expect(flow.canvas).toMatchObject({ name: '画布 1', viewport: { zoom: 0.5 } })
    expect(flow.materials.assetIds).toEqual(['asset-1'])
    expect(flow.app.version).toBe('0.2.0')
    expect(flow.exportedAt).toBe('2026-10-31T00:00:00.000Z')
  })
})

describe('解析流程文件', () => {
  it('读取当前版流程文件（huabu.canvas/2），保留来源与画布信息', () => {
    const text = JSON.stringify({
      schema: FLOW_SCHEMA,
      origin,
      canvas: { name: '客户的流程', viewport: { x: 5, y: 6, zoom: 1.2 } },
      graph: graph(),
      materials: { assetIds: ['asset-1'] },
    })
    const parsed = parseFlowText(text)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.fromBackup).toBe(false)
    expect(parsed.origin).toEqual(origin)
    expect(parsed.canvasName).toBe('客户的流程')
    expect(parsed.graph.nodes).toHaveLength(2)
    expect(parsed.assetIds).toEqual(['asset-1'])
  })

  it('读取已下载的画布备份 huabu.draft/1（下载了就必须有路恢复）', () => {
    const text = JSON.stringify({
      schema: DRAFT_SCHEMA,
      canvasId: 'canvas-1',
      server: origin.server,
      userId: origin.userId,
      baseVersion: 7,
      savedAt: Date.UTC(2026, 9, 30),
      viewport: { x: 0, y: 0, zoom: 0.8 },
      nodes: graph().nodes,
      edges: graph().edges,
      groups: [],
    })
    const parsed = parseFlowText(text)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.fromBackup).toBe(true)
    expect(parsed.origin).toEqual(origin)
    expect(parsed.viewport?.zoom).toBe(0.8)
    expect(parsed.graph.nodes.map((n) => n.id)).toEqual(['n1', 'n2'])
  })

  it('坏 JSON、空文件、未知版本、成环都整份拒绝并给中文原因', () => {
    expect(parseFlowText('{坏')).toMatchObject({ ok: false })
    expect(parseFlowText('   ')).toMatchObject({ ok: false })
    expect(parseFlowText(JSON.stringify({ schema: 'huabu.canvas/9' }))).toMatchObject({ ok: false })

    const cyclic = JSON.stringify({
      schema: FLOW_SCHEMA,
      graph: {
        nodes: graph().nodes,
        edges: [
          { id: 'e1', source: 'n1', target: 'n2' },
          { id: 'e2', source: 'n2', target: 'n1' },
        ],
        groups: [],
      },
    })
    const parsed = parseFlowText(cyclic)
    expect(parsed.ok).toBe(false)
    if (parsed.ok) return
    expect(parsed.issues[0].message).toContain('环')
  })

  it('超大文本直接拒绝，不做解析', () => {
    const parsed = parseFlowText('x'.repeat(MAX_FLOW_BYTES + 1))
    expect(parsed.ok).toBe(false)
    if (parsed.ok) return
    expect(parsed.issues[0].message).toContain('过大')
  })
})

describe('素材引用归属清洗', () => {
  const withAssets = () => ({
    ...graph(),
    nodes: [
      { ...graph().nodes[0], params: { ref_asset_ids: ['ref-1', 'ref-2'] } },
      { ...graph().nodes[1], asset_id: 'asset-1' },
    ],
  }) as GraphDraft

  it('跨账号/跨服务器：全部引用置空，不查对方账号', async () => {
    const result = applyAssetTrust(withAssets(), {
      origin, current: { server: 'http://other:8000', userId: 'user-b' }, ownedIds: null,
    })
    expect(result.foreign).toBe(true)
    expect(result.graph.nodes[0].asset_id).toBeNull()
    expect(result.graph.nodes[0].params.ref_asset_ids).toEqual([])
    expect(result.graph.nodes[1].params.ref_asset_ids ?? []).toEqual([])
    expect(result.cleared).toBe(3)
  })

  it('同身份只保留素材库里确实存在的引用', () => {
    const result = applyAssetTrust(withAssets(), {
      origin, current: origin, ownedIds: new Set(['asset-1', 'ref-1']),
    })
    expect(result.foreign).toBe(false)
    expect(result.graph.nodes[0].params.ref_asset_ids).toEqual(['ref-1'])
    expect(result.graph.nodes[1].asset_id).toBe('asset-1')
    expect(result.graph.nodes[1].status).toBe('succeeded')
    // 只有 ref-2 不在素材库里
    expect(result.cleared).toBe(1)
  })

  it('历史版本逐项做归属清洗，不让未拥有的资产或选择泄露', () => {
    const source = graph({
      nodes: [{
        id: 'n2', kind: 'image', title: '出图', x: 0, y: 0, status: 'succeeded', params: {},
        asset_id: 'asset-v2', selected_asset_id: 'asset-v2',
        result_versions: [{ asset_id: 'asset-v1' }, { asset_id: 'asset-v2' }],
      }],
      edges: [],
    })
    const kept = applyAssetTrust(source, {
      origin, current: origin, ownedIds: new Set(['asset-v1']),
    })
    expect(kept.cleared).toBe(1)
    expect(kept.graph.nodes[0].asset_id).toBe('asset-v1')
    expect(kept.graph.nodes[0].params.selected_asset_id).toBe('asset-v1')
    expect(kept.graph.nodes[0].params.result_versions).toEqual([{ asset_id: 'asset-v1' }])

    const foreign = applyAssetTrust(source, {
      origin, current: { server: origin.server, userId: 'user-b' }, ownedIds: null,
    })
    expect(foreign.graph.nodes[0].asset_id).toBeNull()
    expect(foreign.graph.nodes[0].params.selected_asset_id).toBeNull()
    expect(foreign.graph.nodes[0].params.result_versions).toEqual([])
  })

  it('无法确认归属（素材库查询失败）时不盲信，清空并标记', () => {
    const result = applyAssetTrust(withAssets(), { origin, current: origin, ownedIds: null })
    expect(result.unverified).toBe(true)
    expect(result.cleared).toBe(3)
    expect(result.graph.nodes[1].asset_id).toBeNull()
  })
})

describe('导入计划', () => {
  const flowText = JSON.stringify({
    schema: FLOW_SCHEMA, origin,
    canvas: { name: '流程', viewport: { x: 0, y: 0, zoom: 1 } },
    graph: graph(), materials: { assetIds: ['asset-1'] },
  })

  it('同源才做归属确认，并按结果清洗', async () => {
    const confirmOwned = vi.fn(async (_ids: string[]) => ['asset-1'])
    const plan = await prepareImport(flowText, { current: () => origin, confirmOwned })
    expect(confirmOwned).toHaveBeenCalledTimes(1)
    // 只把文件里真实出现的 id 送去校验
    expect(confirmOwned.mock.calls[0][0]).toEqual(['asset-1'])
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.cleared).toBe(0)
    expect(plan.graph.nodes[1].asset_id).toBe('asset-1')
  })

  it('同源导入把全部历史版本送去归属确认', async () => {
    const text = JSON.stringify({
      schema: FLOW_SCHEMA, origin,
      canvas: { name: '流程', viewport: { x: 0, y: 0, zoom: 1 } },
      graph: graph({
        nodes: [{
          id: 'n2', kind: 'image', title: '出图', x: 0, y: 0, status: 'succeeded', params: {},
          asset_id: 'asset-v2', selected_asset_id: 'asset-v1',
          result_versions: [{ asset_id: 'asset-v1' }, { asset_id: 'asset-v2' }],
        }],
        edges: [],
      }),
      materials: { assetIds: [] },
    })
    const confirmOwned = vi.fn(async (_ids: string[]) => ['asset-v1', 'asset-v2'])
    const plan = await prepareImport(text, { current: () => origin, confirmOwned })
    expect(confirmOwned.mock.calls[0][0].sort()).toEqual(['asset-v1', 'asset-v2'])
    expect(plan.ok && plan.cleared).toBe(0)
  })

  it('跨账号不做归属确认，直接清空', async () => {
    const confirmOwned = vi.fn(async (_ids: string[]) => ['asset-1'])
    const plan = await prepareImport(flowText, {
      current: () => ({ server: origin.server, userId: 'user-b' }),
      confirmOwned,
    })
    expect(confirmOwned).not.toHaveBeenCalled()
    expect(plan.ok && plan.foreign).toBe(true)
  })

  it('归属确认返回 null（接口不可用）时按"无法确认"处理', async () => {
    const plan = await prepareImport(flowText, {
      current: () => origin,
      confirmOwned: async () => null,
    })
    expect(plan.ok && plan.unverified).toBe(true)
  })

  it('归属确认抛错时也按"无法确认"处理，不崩', async () => {
    const plan = await prepareImport(flowText, {
      current: () => origin,
      confirmOwned: async () => { throw new Error('权限不足') },
    })
    expect(plan.ok && plan.unverified).toBe(true)
  })

  it('解析失败时返回 issues，不产生任何图', async () => {
    const plan = await prepareImport('{坏', { current: () => origin, confirmOwned: async () => [] })
    expect(plan.ok).toBe(false)
  })

  it('提示文案说清楚素材情况，不吹成功', () => {
    expect(describeTrust({
      ok: true, graph: graph(), fromBackup: false, canvasName: 'x', cleared: 0, foreign: true, unverified: false,
    })).toContain('别的服务器或别的账号')
    expect(describeTrust({
      ok: true, graph: graph(), fromBackup: false, canvasName: 'x', cleared: 0, foreign: false, unverified: true,
    })).toContain('无法确认素材归属')
    expect(describeTrust({
      ok: true, graph: graph(), fromBackup: false, canvasName: 'x', cleared: 2, foreign: false, unverified: false,
    })).toContain('2 处')
  })
})
