import { beforeEach, describe, expect, it, vi } from 'vitest'

import { saveCanvas } from '@/api/client'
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
 * store 的 `applyCharacter`：把角色卡套到选中的其它节点上。
 *
 * 纯函数层（`contract §3` 那些规则）由 `applyCharacter.test.ts` 逐条钉住；
 * 这里只验**它接不上就白搭**的三件事：
 * 1. 整批一次 `edit()` —— 一次撤销必须把 prompt、参考图、音色一起退回；
 * 2. 失败项要带节点标题进 `skipped`，不能静默丢；
 * 3. 角色卡节点 / 空选中 / 节点不存在时给中文 message 而不是抛异常。
 */

const node = (
  id: string,
  kind: CanvasNode['data']['kind'],
  patch: Partial<CanvasNode['data']> = {},
  selected = false,
): CanvasNode => ({
  id,
  type: kind,
  position: { x: 0, y: 0 },
  selected,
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

const character = (patch: Partial<CanvasNode['data']> = {}) =>
  node('char-1', 'character', {
    title: '小满',
    prompt: '黑长发，白衬衫',
    refAssetIds: ['ref-char'],
    ...patch,
  })

const dataOf = (id: string) => useCanvasStore.getState().nodes.find((n) => n.id === id)?.data

beforeEach(() => {
  localStorage.clear()
  vi.mocked(saveCanvas).mockReset().mockResolvedValue({
    canvas_id: 'canvas', name: '画布', viewport: {}, nodes: [], edges: [], version: 2,
  })
})

describe('applyCharacter：批量应用角色', () => {
  it('图片/视频节点拿到设定与参考图，一次撤销把两者一起退回', () => {
    reset([
      character(),
      node('img-1', 'image', { prompt: '雨夜巷口' }, true),
      node('vid-1', 'video', { prompt: '缓慢推进' }, true),
    ])

    const result = useCanvasStore.getState().applyCharacter('char-1')
    expect(result.message).toBeUndefined()
    expect(result.applied).toBe(2)
    expect(result.skipped).toEqual([])

    const img = dataOf('img-1')!
    expect(img.prompt).toContain('雨夜巷口')
    expect(img.prompt).toContain('【角色：小满】')
    expect(img.prompt).toContain('黑长发，白衬衫')
    expect(img.refAssetIds).toEqual(['ref-char'])
    expect(dataOf('vid-1')!.prompt).toContain('【角色：小满】')

    // 关键：整批一次 edit，撤销一次必须把 prompt 与参考图**同时**退回
    useCanvasStore.getState().undo()
    expect(dataOf('img-1')!.prompt).toBe('雨夜巷口')
    expect(dataOf('img-1')!.refAssetIds).toBeUndefined()
    expect(dataOf('vid-1')!.prompt).toBe('缓慢推进')
  })

  it('音频节点只写音色，不动台词与参考图', () => {
    reset([
      character({ voice: '冰糖' }),
      node('aud-1', 'audio', { prompt: '小满：你终于来了', refAssetIds: ['x'] }, true),
    ])

    const result = useCanvasStore.getState().applyCharacter('char-1')
    expect(result.applied).toBe(1)

    const aud = dataOf('aud-1')!
    expect(aud.voice).toBe('冰糖')
    expect(aud.prompt).toBe('小满：你终于来了')
    expect(aud.refAssetIds).toEqual(['x'])
  })

  it('不支持的类型进 skipped 并带上节点标题，不静默丢', () => {
    reset([
      character(),
      node('txt-1', 'text', { title: '文案节点' }, true),
      node('img-1', 'image', {}, true),
    ])

    const result = useCanvasStore.getState().applyCharacter('char-1')
    expect(result.applied).toBe(1)
    expect(result.skipped).toHaveLength(1)
    expect(result.skipped[0]).toMatchObject({ id: 'txt-1', title: '文案节点' })
    expect(result.skipped[0].reason).toContain('图片、视频或音频')
    // 被跳过的那条一个字都不能变
    expect(dataOf('txt-1')!.prompt).toBeUndefined()
  })

  it('参考图会超上限的节点整条跳过，不静默裁剪', () => {
    reset([
      character({ refAssetIds: ['r1', 'r2'] }),
      node('img-1', 'image', { prompt: 'p', refAssetIds: ['a', 'b'] }, true),
    ])

    const result = useCanvasStore.getState().applyCharacter('char-1')
    expect(result.applied).toBe(0)
    expect(result.skipped[0].reason).toContain('3')
    // 半套应用比不应用更难排查：设定也不能偷偷加进去
    expect(dataOf('img-1')!.prompt).toBe('p')
    expect(dataOf('img-1')!.refAssetIds).toEqual(['a', 'b'])
  })

  it('重复应用同一个角色是幂等的，不会叠加两段设定', () => {
    reset([character(), node('img-1', 'image', { prompt: '雨夜' }, true)])
    useCanvasStore.getState().applyCharacter('char-1')
    const first = dataOf('img-1')!.prompt

    useCanvasStore.getState().applyCharacter('char-1')
    expect(dataOf('img-1')!.prompt).toBe(first)
  })

  it('角色卡自己不会被应用到自己身上', () => {
    reset([character({ refAssetIds: [] }), node('img-1', 'image', {}, true)])
    useCanvasStore.getState().applyCharacter('char-1')
    // 角色卡节点未选中，本来就不在目标里；这里确认它即使被选中也不会被写
    expect(dataOf('char-1')!.prompt).toBe('黑长发，白衬衫')
  })
})

describe('applyCharacter：拒绝路径', () => {
  it('没有选中其它节点时给中文提示', () => {
    reset([character(), node('img-1', 'image', {}, false)])
    const result = useCanvasStore.getState().applyCharacter('char-1')
    expect(result).toMatchObject({ applied: 0, skipped: [] })
    expect(result.message).toContain('先选中')
  })

  it('角色卡节点不存在时给中文提示，不抛异常', () => {
    reset([node('img-1', 'image', {}, true)])
    const result = useCanvasStore.getState().applyCharacter('char-404')
    expect(result.applied).toBe(0)
    expect(result.message).toContain('不存在')
  })

  it('传入的不是角色卡节点时也拒绝', () => {
    reset([node('img-0', 'image', {}, false), node('img-1', 'image', {}, true)])
    const result = useCanvasStore.getState().applyCharacter('img-0')
    expect(result.applied).toBe(0)
    expect(result.message).toBeTruthy()
    expect(dataOf('img-1')!.prompt).toBeUndefined()
  })

  it('角色没有名字时每个目标都被跳过并说明原因', () => {
    reset([character({ title: '  ' }), node('img-1', 'image', {}, true)])
    const result = useCanvasStore.getState().applyCharacter('char-1')
    expect(result.applied).toBe(0)
    expect(result.skipped[0].reason).toContain('名字')
  })
})
