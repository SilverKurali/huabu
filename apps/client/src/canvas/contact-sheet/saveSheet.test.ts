import { beforeEach, describe, expect, it, vi } from 'vitest'

import { uploadImage } from '@/api/client'
import { canvasBinding, useCanvasStore, type CanvasNode } from '@/store/canvas'

import {
  MAX_SHEET_PNG_BYTES,
  SHEET_TITLE_LIMIT,
  isSheetSaveContextLive,
  readSheetSaveContext,
  saveSheetAsNode,
} from './saveSheet'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  uploadImage: vi.fn(),
}))

/**
 * 身份从 token 的 `sub` 解出来（与生产同一套规则）。
 *
 * 为什么不用固定 `userId`：本文件要验"换账号后旧上下文失效"，固定身份会让那条
 * 用例永远绿——它证明不了任何事。这里给每个 token 配不同 sub，换 token 就换身份。
 */
vi.mock('@/store/identity', async (original) => {
  const real = await original<typeof import('@/store/identity')>()
  return {
    ...real,
    currentIdentity: () => {
      const token = localStorage.getItem('huabu_token') ?? ''
      const userId = real.tokenSubject(token)
      return userId ? { server: 'http://test:8000', userId } : null
    },
  }
})

/** 造一个只带 `sub` 的假 JWT：`tokenSubject` 只解析不验签 */
function fakeToken(sub: string): string {
  const payload = btoa(JSON.stringify({ sub })).replace(/=+$/, '')
  return `header.${payload}.sig`
}

/**
 * 保存层最容易错的地方不是"上传"，而是**上下文在 await 期间变了**。
 * 三条失效路径（上传前 / 上传后 / 插入前）各有一条用例，少一条就等于没测。
 */

const node = (id: string, x: number, y: number, kind: CanvasNode['data']['kind'] = 'image'): CanvasNode => ({
  id,
  type: kind,
  position: { x, y },
  data: { kind, title: id, status: 'succeeded', assetId: `asset-${id}` },
})

function reset(nodes: CanvasNode[] = [node('a', 0, 0), node('b', 500, 0)]) {
  useCanvasStore.setState({
    nodes,
    edges: [],
    groups: [],
    canvasId: 'canvas-1',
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
}

const png = (bytes = 1024) => new Blob([new Uint8Array(bytes)], { type: 'image/png' })

/** 完整的 `UploadResult`：少给字段 typecheck 会拦，也免得上层拿到 undefined 还照样跑 */
const uploadResult = (assetId = 'asset-sheet') => ({
  asset_id: assetId,
  kind: 'image',
  mime: 'image/png',
  bytes: 1024,
  filename: 'contact-sheet.png',
})


const context = () => {
  const read = readSheetSaveContext(['a', 'b'])
  if (!read) throw new Error('测试缺少画布绑定')
  return read
}

const nodesNow = () => useCanvasStore.getState().nodes

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('huabu_token', fakeToken('user-a'))
  reset()
  vi.mocked(uploadImage).mockReset().mockResolvedValue(uploadResult())
})

describe('readSheetSaveContext', () => {
  it('有绑定与画布时能读到，源顺序原样保留', () => {
    const read = readSheetSaveContext(['b', 'a'])
    expect(read?.sources).toEqual(['b', 'a'])
    expect(read?.canvasId).toBe('canvas-1')
  })

  it('没有画布时返回 null', () => {
    useCanvasStore.setState({ canvasId: null })
    expect(readSheetSaveContext(['a'])).toBeNull()
  })
})

describe('saveSheetAsNode：体积与标题', () => {
  it('超过 10MB 时不上传，给中文原因', async () => {
    const result = await saveSheetAsNode({
      png: png(MAX_SHEET_PNG_BYTES + 1),
      width: 1024,
      height: 1024,
      title: '',
      context: context(),
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toContain('10MB')
    expect(uploadImage).not.toHaveBeenCalled()
  })

  it('正好 10MB 放行（边界不算超）', async () => {
    const result = await saveSheetAsNode({
      png: png(MAX_SHEET_PNG_BYTES),
      width: 1024,
      height: 1024,
      title: '',
      context: context(),
    })
    expect(result.ok).toBe(true)
  })

  it('标题为空时按张数给一个', async () => {
    await saveSheetAsNode({
      png: png(), width: 1024, height: 1024, title: '   ', context: context(),
    })
    const created = nodesNow().find((item) => item.id !== 'a' && item.id !== 'b')
    expect(created?.data.title).toBe('拼合 2 张')
  })

  it('标题按码点截到 128 并加省略号（emoji 算 1）', async () => {
    await saveSheetAsNode({
      png: png(), width: 1024, height: 1024, title: '🎬'.repeat(SHEET_TITLE_LIMIT + 5), context: context(),
    })
    const created = nodesNow().find((item) => item.id !== 'a' && item.id !== 'b')
    const title = created?.data.title ?? ''
    expect(Array.from(title)).toHaveLength(SHEET_TITLE_LIMIT)
    expect(title.endsWith('…')).toBe(true)
  })
})

describe('saveSheetAsNode：成功路径', () => {
  it('上传一次、新节点是 image 且带产物与标题', async () => {
    const result = await saveSheetAsNode({
      png: png(), width: 1024, height: 1024, title: '第一集联系表', context: context(),
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return

    expect(uploadImage).toHaveBeenCalledTimes(1)
    const created = nodesNow().find((item) => item.id === result.nodeId)
    expect(created?.data.kind).toBe('image')
    expect(created?.data.status).toBe('succeeded')
    expect(created?.data.assetId).toBe('asset-sheet')
    expect(created?.data.title).toBe('第一集联系表')
  })

  it('落点在源节点包围盒右下方，不压住任何源图', async () => {
    const result = await saveSheetAsNode({
      png: png(), width: 1024, height: 1024, title: 't', context: context(),
    })
    if (!result.ok) throw new Error('应当成功')
    const created = nodesNow().find((item) => item.id === result.nodeId)!
    // 兜底宽度 350：右边界 = 500+350 = 850，所以 x 至少 850+80
    expect(created.position.x).toBeGreaterThanOrEqual(850 + 80)
    expect(created.position.y).toBeGreaterThan(220)
  })

  it('一次撤销把新节点整体移除（插入只产生一条历史）', async () => {
    const before = nodesNow().length
    await saveSheetAsNode({
      png: png(), width: 1024, height: 1024, title: 't', context: context(),
    })
    expect(nodesNow().length).toBe(before + 1)

    useCanvasStore.getState().undo()
    expect(nodesNow().length).toBe(before)
  })
})

describe('saveSheetAsNode：上下文失效的三条路径', () => {
  it('上传前就失效：一次上传都不发', async () => {
    const ctx = context()
    useCanvasStore.setState({ canvasId: 'canvas-2' })
    const result = await saveSheetAsNode({
      png: png(), width: 1024, height: 1024, title: 't', context: ctx,
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toContain('未保存任何节点')
    expect(uploadImage).not.toHaveBeenCalled()
  })

  it('上传期间切画布：图传上去了，但一个节点都不插', async () => {
    const ctx = context()
    vi.mocked(uploadImage).mockImplementationOnce(async () => {
      // 模拟上传跑着的两秒里用户切了画布
      useCanvasStore.setState({ canvasId: 'canvas-2' })
      return uploadResult()
    })

    const before = nodesNow().length
    const result = await saveSheetAsNode({
      png: png(), width: 1024, height: 1024, title: 't', context: ctx,
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toContain('未插入节点')
    expect(nodesNow().length).toBe(before)
  })

  it('上传期间换账号（token 换成别人的）同样不插入', async () => {
    const ctx = context()
    vi.mocked(uploadImage).mockImplementationOnce(async () => {
      localStorage.setItem('huabu_token', fakeToken('user-b'))
      return uploadResult()
    })

    const before = nodesNow().length
    const result = await saveSheetAsNode({
      png: png(), width: 1024, height: 1024, title: 't', context: ctx,
    })
    expect(result.ok).toBe(false)
    expect(nodesNow().length).toBe(before)
  })

  it('上传失败给中文原因，不抛异常', async () => {
    vi.mocked(uploadImage).mockRejectedValueOnce(new Error('network'))
    const result = await saveSheetAsNode({
      png: png(), width: 1024, height: 1024, title: 't', context: context(),
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toContain('上传失败')
  })
})

describe('isSheetSaveContextLive', () => {
  it('同一画布同一会话时有效', () => {
    expect(isSheetSaveContextLive(context())).toBe(true)
  })

  it('画布变了就失效', () => {
    const ctx = context()
    useCanvasStore.setState({ canvasId: 'canvas-9' })
    expect(isSheetSaveContextLive(ctx)).toBe(false)
  })

  it('会话变了（换成另一个账号的 token）就失效', () => {
    const ctx = context()
    localStorage.setItem('huabu_token', fakeToken('user-b'))
    expect(isSheetSaveContextLive(ctx)).toBe(false)
  })

  it('绑定对象仍然可读（不是靠引用比较）', () => {
    const ctx = context()
    const again = canvasBinding()
    expect(again).toBeTruthy()
    expect(ctx.binding).toEqual(again)
  })
})
