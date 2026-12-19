import { describe, expect, it } from 'vitest'

import type { CanvasNode } from './canvas'
import { DRAFT_SCHEMA } from './draft'
import { FLOW_SCHEMA, buildFlowFile, parseFlowText } from './flowFile'
import { SUPPORTED_STUDIO_LEVEL, type StudioSceneState } from './studioScenes'

const origin = { server: 'http://a:8000', userId: 'user-a' }

const node = (id: string): CanvasNode => ({
  id,
  type: 'text',
  position: { x: 10, y: 20 },
  data: { kind: 'text', title: id, status: 'idle' },
})

const SCENE = { director3d: { minClient: SUPPORTED_STUDIO_LEVEL, scene: { version: 2, sceneId: 's1' } } }

function exportWith(studios?: StudioSceneState) {
  return buildFlowFile({
    nodes: [node('a')],
    edges: [],
    groups: [],
    viewport: { x: 0, y: 0, zoom: 1 },
    canvasName: '画布 1',
    origin,
    appVersion: '0.2.0',
    exportedAt: Date.UTC(2026, 10, 15),
    ...(studios ? { studios } : {}),
  })
}

describe('流程文件里的画布级场景', () => {
  it('导出带场景：schema 是 v2，场景落在 graph.studios', () => {
    const flow = exportWith(SCENE)
    expect(flow.schema).toBe('huabu.canvas/2')
    expect(flow.graph.studios).toEqual(SCENE)
  })

  it('画布没有场景时不写 studios 键（别人的文件不该凭空多一个空壳）', () => {
    const flow = exportWith()
    expect('studios' in flow.graph).toBe(false)
    expect(flow.schema).toBe(FLOW_SCHEMA)
  })

  it('导出再导入能把摆位带回来', () => {
    const parsed = parseFlowText(JSON.stringify(exportWith(SCENE)))
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.graph.studios).toEqual(SCENE)
  })

  it('v1 老文件照旧能导入，只是没有场景', () => {
    const legacy = {
      schema: 'huabu.canvas/1',
      exportedAt: '2026-01-01T00:00:00.000Z',
      app: { name: 'huabu', version: '0.1.0' },
      origin: null,
      canvas: { name: '老画布', viewport: { x: 0, y: 0, zoom: 1 } },
      graph: {
        nodes: [{ id: 'n1', kind: 'text', title: '文案', x: 0, y: 0, status: 'idle', params: {} }],
        edges: [],
        groups: [],
      },
      materials: { assetIds: [] },
    }
    const parsed = parseFlowText(JSON.stringify(legacy))
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    // 画布内容必须完整回来（不是"能打开但内容缺一半"）
    expect(parsed.canvasName).toBe('老画布')
    expect(parsed.viewport).toEqual({ x: 0, y: 0, zoom: 1 })
    expect(parsed.fromBackup).toBe(false)
    expect(parsed.graph.nodes).toHaveLength(1)
    expect(parsed.graph.nodes[0]).toMatchObject({ id: 'n1', kind: 'text', title: '文案' })
    // 老文件没有场景：这里是 undefined，而不是空对象/默认场景
    expect(parsed.graph.studios).toBeUndefined()
  })

  it('场景等级高于本机：整份拒绝，且错误指向 studios（不是静默丢场景）', () => {
    const parsed = parseFlowText(
      JSON.stringify(exportWith({
        director3d: { minClient: SUPPORTED_STUDIO_LEVEL + 1, scene: { version: 2 } },
      })),
    )
    expect(parsed.ok).toBe(false)
    if (parsed.ok) return
    expect(parsed.issues.some((item) => item.path === 'studios')).toBe(true)
    expect(parsed.issues.map((item) => item.message).join(' ')).toContain('请升级客户端')
  })

  it('本机备份（huabu.draft/1）也带场景', () => {
    const backup = {
      schema: DRAFT_SCHEMA,
      canvasId: 'canvas',
      server: origin.server,
      userId: origin.userId,
      baseVersion: 1,
      savedAt: Date.UTC(2026, 10, 15),
      viewport: { x: 0, y: 0, zoom: 1 },
      studios: SCENE,
      nodes: [{ id: 'n1', kind: 'text', title: '文案', x: 0, y: 0, status: 'idle', params: {} }],
      edges: [],
      groups: [],
    }
    const parsed = parseFlowText(JSON.stringify(backup))
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.fromBackup).toBe(true)
    expect(parsed.graph.studios).toEqual(SCENE)
  })
})
