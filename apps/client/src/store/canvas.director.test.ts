import { beforeEach, describe, expect, it, vi } from 'vitest'

import { saveCanvas } from '@/api/client'
import type { FixChange } from '@/canvas/director/fixes'
import { useProjectStore } from '@/project/store'

import { useCanvasStore, type CanvasNode } from './canvas'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  saveCanvas: vi.fn(),
  getCanvas: vi.fn(),
}))

vi.mock('./identity', async (original) => ({
  ...await original<typeof import('./identity')>(),
  currentIdentity: () => ({ server: 'http://test:8000', userId: 'user-a' }),
}))

/**
 * store 的 `applyFixes`：把导演台算出的修复计划写回画布。
 *
 * 纯函数层（`fixes.test.ts`）已经钉住"该改什么"；这里只验接不上就白搭的三件事：
 * 整批一次 `edit()`（一次撤销全回退）、只写 patch 里出现的键、节点已被删时跳过。
 */

const node = (
  id: string,
  kind: CanvasNode['data']['kind'],
  patch: Partial<CanvasNode['data']> = {},
): CanvasNode => ({
  id,
  type: kind,
  position: { x: 0, y: 0 },
  data: { kind, title: id, status: 'idle', ...patch },
})

function reset(nodes: CanvasNode[]) {
  useCanvasStore.setState({
    nodes,
    edges: [],
    groups: [],
    canvasId: 'canvas',
    version: 1,
    viewport: { x: 0, y: 0, zoom: 1 },
    dirty: false,
    saveStatus: 'saved',
    saveError: '',
    saveAttempts: 0,
    conflict: null,
    conflictBackup: null,
    conflictResolution: null,
    draftStatus: 'idle',
    draftError: '',
    draftOffer: null,
    canUndo: false,
    canRedo: false,
    clipboard: null,
    models: [],
    modelsLoaded: false,
  })
  useCanvasStore.getState().beginSession()
  useProjectStore.setState({ canvasId: 'canvas', projectId: 'project' })
}

const dataOf = (id: string) => useCanvasStore.getState().nodes.find((item) => item.id === id)?.data

const change = (nodeId: string, patch: FixChange['patch'], title = nodeId): FixChange => ({
  nodeId,
  title,
  patch,
  note: '测试用',
})

beforeEach(() => {
  localStorage.clear()
  vi.mocked(saveCanvas).mockReset().mockResolvedValue({
    canvas_id: 'canvas', name: '画布', viewport: {}, nodes: [], edges: [], version: 2,
  })
})

describe('applyFixes：批量写回', () => {
  it('逐条写进对应节点，返回实际条数', () => {
    reset([
      node('img', 'image', { prompt: '' }),
      node('vid', 'video', { prompt: '' }),
      node('aud', 'audio', { prompt: '台词' }),
    ])

    const result = useCanvasStore.getState().applyFixes([
      change('img', { prompt: '补好的图片提示词' }),
      change('vid', { prompt: '缓慢推进' }),
      change('aud', { voice: '冰糖' }),
    ])

    expect(result).toEqual({ applied: 3 })
    expect(dataOf('img')?.prompt).toBe('补好的图片提示词')
    expect(dataOf('vid')?.prompt).toBe('缓慢推进')
    expect(dataOf('aud')?.voice).toBe('冰糖')
    // 没在 patch 里的键一个都不能动
    expect(dataOf('aud')?.prompt).toBe('台词')
  })

  it('整批一次撤销：三处修改一起退回', () => {
    reset([
      node('img', 'image', { prompt: '原图提示词' }),
      node('vid', 'video', { prompt: '原运动描述' }),
    ])

    useCanvasStore.getState().applyFixes([
      change('img', { prompt: '改过的图片' }),
      change('vid', { prompt: '改过的运动' }),
    ])
    expect(dataOf('img')?.prompt).toBe('改过的图片')

    // 关键：一次 undo 必须同时退回两处，而不是退回一条再撤一次
    useCanvasStore.getState().undo()
    expect(dataOf('img')?.prompt).toBe('原图提示词')
    expect(dataOf('vid')?.prompt).toBe('原运动描述')
  })

  it('空 patch 不产生任何写入', () => {
    reset([node('img', 'image', { prompt: '原样' })])
    const result = useCanvasStore.getState().applyFixes([change('img', {})])
    expect(result.applied).toBe(0)
    expect(dataOf('img')?.prompt).toBe('原样')
  })

  it('空计划给出中文提示，不改画布', () => {
    reset([node('img', 'image', { prompt: '原样' })])
    const result = useCanvasStore.getState().applyFixes([])
    expect(result.applied).toBe(0)
    expect(result.message).toContain('没有需要修改')
    expect(dataOf('img')?.prompt).toBe('原样')
  })

  it('目标节点在预览与确认之间被删掉时跳过，不写幽灵 id', () => {
    reset([node('img', 'image', { prompt: '原样' })])

    const result = useCanvasStore.getState().applyFixes([
      change('img', { prompt: '改过' }),
      change('gone', { prompt: '这个节点已经没了' }),
    ])

    expect(result.applied).toBe(1)
    expect(dataOf('img')?.prompt).toBe('改过')
    // 不存在的节点不该被凭空造出来
    expect(useCanvasStore.getState().nodes.some((item) => item.id === 'gone')).toBe(false)
  })
})
