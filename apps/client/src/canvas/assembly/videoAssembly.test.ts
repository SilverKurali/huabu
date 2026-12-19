import { describe, expect, it, vi } from 'vitest'

import type { CanvasNode } from '@/store/canvas'

import {
  MAX_ASSEMBLY_FILE_BYTES,
  MAX_ASSEMBLY_SEGMENTS,
  collectVideoCandidates,
  isAssemblyUsable,
  loadAssemblySeeds,
  moveCandidate,
  preselectCandidates,
  removeCandidate,
  segmentFileName,
  snapshotPicks,
  toggleCandidate,
  type AssemblyPick,
} from './videoAssembly'

function videoNode(
  id: string,
  options: {
    x?: number
    y?: number
    status?: CanvasNode['data']['status']
    assetId?: string
    title?: string
  } = {},
): CanvasNode {
  return {
    id,
    type: 'video',
    position: { x: options.x ?? 0, y: options.y ?? 0 },
    data: {
      kind: 'video',
      title: options.title ?? id,
      status: options.status ?? 'succeeded',
      assetId: options.assetId === undefined ? `asset-${id}` : options.assetId,
    },
  } as CanvasNode
}

function imageNode(id: string, y = 0): CanvasNode {
  return {
    id,
    type: 'image',
    position: { x: 0, y },
    data: { kind: 'image', title: id, status: 'succeeded', assetId: `asset-${id}` },
  } as CanvasNode
}

describe('候选：只收当前画布的 video 节点，顺序稳定', () => {
  it('图片/音频/文本/转文字都混不进来', () => {
    const nodes = [
      imageNode('img'),
      videoNode('v1', { y: 10 }),
      { ...videoNode('a1', { y: 5 }), type: 'audio', data: { kind: 'audio', title: 'a1', status: 'succeeded', assetId: 'asset-a1' } } as CanvasNode,
      { ...videoNode('t1', { y: 3 }), type: 'text', data: { kind: 'text', title: 't1', status: 'succeeded' } } as CanvasNode,
    ]
    const candidates = collectVideoCandidates(nodes)
    expect(candidates.map((c) => c.nodeId)).toEqual(['v1'])
  })

  it('按 y → x → id 排序：同排从左到右，乱序输入也稳定', () => {
    const nodes = [
      videoNode('c', { y: 100, x: 200 }),
      videoNode('b', { y: 0, x: 400 }),
      videoNode('a', { y: 0, x: 100 }),
      videoNode('d', { y: 0, x: 100 }),
      videoNode('e', { y: 50, x: 0 }),
    ]
    expect(collectVideoCandidates(nodes).map((c) => c.nodeId)).toEqual(['a', 'd', 'b', 'e', 'c'])
  })

  it('已上传/已导出的视频保存重进后 status=idle 但 assetId 在：必须可选（服务端忽略客户端 status）', () => {
    // 真实链路：/api/canvas 保存时服务端忽略客户端 status，回读的已上传视频是 idle + asset_id。
    const nodes = [
      videoNode('uploaded', { y: 0, status: 'idle', assetId: 'asset-uploaded' }),
      videoNode('exported', { y: 10, status: 'idle', assetId: 'asset-exported' }),
    ]
    const candidates = collectVideoCandidates(nodes)
    expect(candidates.map((c) => c.usable)).toEqual([true, true])
    expect(candidates.map((c) => c.statusLabel)).toEqual(['已导入', '已导入'])
    expect(preselectCandidates(candidates)).toEqual(['uploaded', 'exported'])
    expect(snapshotPicks(candidates, ['uploaded', 'exported']).map((p) => p.assetId)).toEqual([
      'asset-uploaded',
      'asset-exported',
    ])
  })

  it('queued/running/failed 即便带着旧 assetId 也不可用（产物不是当前证据）', () => {
    const nodes = [
      videoNode('queued-old', { y: 0, status: 'queued', assetId: 'asset-old' }),
      videoNode('running-old', { y: 10, status: 'running', assetId: 'asset-old' }),
      videoNode('failed-old', { y: 20, status: 'failed', assetId: 'asset-old' }),
    ]
    const candidates = collectVideoCandidates(nodes)
    expect(candidates.every((c) => !c.usable)).toBe(true)
    expect(preselectCandidates(candidates)).toEqual([])
  })

  it('idle 但没有 assetId 仍是未生成，不可选', () => {
    const candidates = collectVideoCandidates([videoNode('idle-none', { status: 'idle', assetId: '' })])
    expect(candidates[0]!.usable).toBe(false)
    expect(candidates[0]!.statusLabel).toBe('未生成')
  })

  it('succeeded + assetId 与"状态文案按真实状态走"的旧合同不变', () => {
    // 真实情况：queued/running/failed 的节点通常都还没有 assetId（产物还没出来/已失败），
    // 这里刻意不给它们 assetId，避免用"塞个 asset 掩盖常见情况"。
    const nodes = [
      videoNode('ready', { y: 0 }),
      videoNode('running', { y: 10, status: 'running', assetId: '' }),
      videoNode('queued', { y: 20, status: 'queued', assetId: '' }),
      videoNode('failed', { y: 30, status: 'failed', assetId: '' }),
      videoNode('idle', { y: 40, status: 'idle', assetId: '' }),
      videoNode('noasset', { y: 50, assetId: '' }),
    ]
    const byId = new Map(collectVideoCandidates(nodes).map((c) => [c.nodeId, c]))
    expect(byId.get('ready')!.usable).toBe(true)
    expect(byId.get('ready')!.statusLabel).toBe('已就绪')
    for (const id of ['running', 'queued', 'failed', 'idle', 'noasset']) {
      expect(byId.get(id)!.usable, id).toBe(false)
    }
    // 生成中/生成失败必须说清楚，而不是统统显示"无产物"
    expect(byId.get('running')!.statusLabel).toBe('生成中')
    expect(byId.get('queued')!.statusLabel).toBe('生成中')
    expect(byId.get('failed')!.statusLabel).toBe('生成失败')
    expect(byId.get('idle')!.statusLabel).toBe('未生成') // idle 且没有 assetId
    // 只有 succeeded 但真的没有产物时才是"无产物"
    expect(byId.get('noasset')!.statusLabel).toBe('无产物')
  })

  it('failed/running 即便带着旧 assetId，也不改状态文案（产物不是当前证据）', () => {
    const nodes = [
      videoNode('failed-with-old', { y: 0, status: 'failed', assetId: 'asset-old' }),
      videoNode('running-with-old', { y: 10, status: 'running', assetId: 'asset-old' }),
    ]
    const byId = new Map(collectVideoCandidates(nodes).map((c) => [c.nodeId, c]))
    expect(byId.get('failed-with-old')!.statusLabel).toBe('生成失败')
    expect(byId.get('running-with-old')!.statusLabel).toBe('生成中')
    expect(byId.get('failed-with-old')!.usable).toBe(false)
  })
})

describe('初始预选：前 12 个可用视频', () => {
  it('可用视频超过 12 个时只预选前 12 个（按候选顺序）', () => {
    const nodes = Array.from({ length: 14 }, (_, index) =>
      videoNode(`v${String(index).padStart(2, '0')}`, { y: index * 10 }),
    )
    const candidates = collectVideoCandidates(nodes)
    const picked = preselectCandidates(candidates)
    expect(picked).toHaveLength(MAX_ASSEMBLY_SEGMENTS)
    expect(picked[0]).toBe('v00')
    expect(picked[11]).toBe('v11')
  })

  it('不可用节点不占预选名额', () => {
    const nodes = [
      videoNode('running', { y: 0, status: 'running' }),
      videoNode('a', { y: 10 }),
      videoNode('b', { y: 20 }),
    ]
    expect(preselectCandidates(collectVideoCandidates(nodes))).toEqual(['a', 'b'])
  })

  it('全都不可用时预选为空', () => {
    const nodes = [videoNode('running', { status: 'running' })]
    expect(preselectCandidates(collectVideoCandidates(nodes))).toEqual([])
  })
})

describe('选择：勾选/移除/上下移，重复素材不被去重', () => {
  it('新勾选的追加到顺序末尾', () => {
    expect(toggleCandidate([], 'a')).toEqual(['a'])
    expect(toggleCandidate(['a'], 'b')).toEqual(['a', 'b'])
  })

  it('再次勾选同一个节点等于取消', () => {
    expect(toggleCandidate(['a', 'b'], 'a')).toEqual(['b'])
  })

  it('相同 assetId 的两个不同节点都保留（重复镜头不能删）', () => {
    const nodes = [
      videoNode('shot-1', { y: 0, assetId: 'asset-same' }),
      videoNode('shot-2', { y: 10, assetId: 'asset-same' }),
    ]
    const candidates = collectVideoCandidates(nodes)
    const selected = preselectCandidates(candidates)
    expect(selected).toEqual(['shot-1', 'shot-2'])
    const picks = snapshotPicks(candidates, selected)
    expect(picks.map((p) => p.nodeId)).toEqual(['shot-1', 'shot-2'])
    expect(picks.map((p) => p.assetId)).toEqual(['asset-same', 'asset-same'])
  })

  it('上移/下移只改顺序，越界不动', () => {
    expect(moveCandidate(['a', 'b', 'c'], 'b', -1)).toEqual(['b', 'a', 'c'])
    expect(moveCandidate(['a', 'b', 'c'], 'b', 1)).toEqual(['a', 'c', 'b'])
    expect(moveCandidate(['a', 'b', 'c'], 'a', -1)).toEqual(['a', 'b', 'c'])
    expect(moveCandidate(['a', 'b', 'c'], 'c', 1)).toEqual(['a', 'b', 'c'])
    expect(moveCandidate(['a'], 'a', 1)).toEqual(['a'])
  })

  it('移除单个与全部清空', () => {
    expect(removeCandidate(['a', 'b'], 'a')).toEqual(['b'])
    expect(removeCandidate(['a'], 'zzz')).toEqual(['a'])
  })
})

describe('快照：点击那一刻冻结顺序', () => {
  it('快照不随后续选择变化', () => {
    const candidates = collectVideoCandidates([
      videoNode('a', { y: 0 }),
      videoNode('b', { y: 10 }),
    ])
    const selection = ['a', 'b']
    const picks = snapshotPicks(candidates, selection)
    selection.push('c')
    selection.reverse()
    expect(picks.map((p) => p.nodeId)).toEqual(['a', 'b'])
    expect(picks.map((p) => p.title)).toEqual(['a', 'b'])
  })

  it('快照只包含仍可用且带 assetId 的节点（其余显式丢弃）', () => {
    const candidates = collectVideoCandidates([
      videoNode('a', { y: 0 }),
      videoNode('running', { y: 10, status: 'running' }),
    ])
    expect(snapshotPicks(candidates, ['a', 'running']).map((p) => p.nodeId)).toEqual(['a'])
  })
})

describe('文件名：01 顺序前缀 + 与 MIME 匹配的扩展名', () => {
  it('按顺序编号，扩展名跟着 MIME 走', () => {
    expect(segmentFileName(0, '开场', 'video/mp4')).toBe('01_开场.mp4')
    expect(segmentFileName(9, '收尾', 'video/webm')).toBe('10_收尾.webm')
    expect(segmentFileName(11, '镜头 12', 'video/quicktime')).toBe('12_镜头 12.mov')
  })

  it('标题里的非法字符被清洗、路径被剥掉、空标题给兜底名', () => {
    // sanitizeFileName 的既有契约：只取最后一段，且去掉 < > : " | ? *
    expect(segmentFileName(0, '坏:名*?', 'video/mp4')).toBe('01_坏名.mp4')
    expect(segmentFileName(0, '../a/b', 'video/mp4')).toBe('01_b.mp4')
    expect(segmentFileName(1, '   ', 'video/mp4')).toBe('02_镜头02.mp4')
  })
})

interface FakeMeta {
  id: string
  kind: string
}

function makeDeps(options: {
  assets?: FakeMeta[]
  blobs?: Record<string, { blob: Blob; mime: string }>
  checkAlive?: () => string | null
} = {}) {
  const validateAssets = vi.fn(async (ids: string[]) => {
    const pool = options.assets ?? ids.map((id) => ({ id, kind: 'video' }))
    return pool.filter((asset) => ids.includes(asset.id))
  })
  const fetchAssetBlobData = vi.fn(async (id: string) => {
    const found = options.blobs?.[id]
    if (found) return { ...found, name: id }
    return { blob: new Blob(['v'], { type: 'video/mp4' }), mime: 'video/mp4', name: id }
  })
  return {
    validateAssets,
    fetchAssetBlobData,
    checkAlive: options.checkAlive ?? (() => null),
  }
}

function picks(...entries: [string, string][]): AssemblyPick[] {
  return entries.map(([nodeId, assetId]) => ({ nodeId, assetId, title: nodeId }))
}

function bigBlob(bytes: number, type = 'video/mp4'): Blob {
  return { size: bytes, type } as unknown as Blob
}

describe('整批取素材：先校验归属，再逐项取 Blob', () => {
  it('成功时按选择顺序返回种子，只带 Blob/name/type/sourceAssetId', async () => {
    const deps = makeDeps()
    const result = await loadAssemblySeeds(
      picks(['node-a', 'asset-a'], ['node-b', 'asset-b']),
      deps,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.seeds.map((seed) => seed.sourceAssetId)).toEqual(['asset-a', 'asset-b'])
    expect(result.seeds.map((seed) => seed.file.name)).toEqual(['01_node-a.mp4', '02_node-b.mp4'])
    for (const seed of result.seeds) {
      expect(Object.keys(seed.file).sort()).toEqual(['blob', 'name', 'type'])
      expect(seed.file.type).toBe('video/mp4')
      // 绝不把 URL / token / guard 塞进种子
      expect(JSON.stringify(Object.keys(seed))).not.toMatch(/url|token|guard/i)
    }
    // 一次校验、按顺序取回
    expect(deps.validateAssets).toHaveBeenCalledTimes(1)
    expect(deps.validateAssets.mock.calls[0]![0]).toEqual(['asset-a', 'asset-b'])
    expect(deps.fetchAssetBlobData.mock.calls.map((call) => call[0])).toEqual(['asset-a', 'asset-b'])
  })

  it('相同 assetId 的不同节点仍然取两次（重复镜头不去重）', async () => {
    const deps = makeDeps()
    const result = await loadAssemblySeeds(
      picks(['shot-1', 'asset-same'], ['shot-2', 'asset-same']),
      deps,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.seeds).toHaveLength(2)
    expect(result.seeds.map((seed) => seed.file.name)).toEqual(['01_shot-1.mp4', '02_shot-2.mp4'])
  })

  it('一段都不选直接报错，不发任何请求', async () => {
    const deps = makeDeps()
    const result = await loadAssemblySeeds([], deps)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.message).toContain('至少')
    expect(deps.validateAssets).not.toHaveBeenCalled()
    expect(deps.fetchAssetBlobData).not.toHaveBeenCalled()
  })

  it('超过 12 段报错，不发请求', async () => {
    const deps = makeDeps()
    const tooMany = Array.from({ length: MAX_ASSEMBLY_SEGMENTS + 1 }, (_, index) =>
      [`node-${index}`, `asset-${index}`] as [string, string],
    )
    const result = await loadAssemblySeeds(picks(...tooMany), deps)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.message).toContain('12')
    expect(deps.validateAssets).not.toHaveBeenCalled()
  })

  it('归属校验缺项时整批失败：不取 Blob、不返回部分种子', async () => {
    const deps = makeDeps({
      assets: [{ id: 'asset-a', kind: 'video' }],
    })
    const result = await loadAssemblySeeds(
      picks(['node-a', 'asset-a'], ['node-b', 'asset-b']),
      deps,
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.message).toContain('node-b')
    expect(deps.fetchAssetBlobData).not.toHaveBeenCalled()
  })

  it('素材类型不是视频时整批失败', async () => {
    const deps = makeDeps({
      assets: [
        { id: 'asset-a', kind: 'image' },
        { id: 'asset-b', kind: 'video' },
      ],
    })
    const result = await loadAssemblySeeds(
      picks(['node-a', 'asset-a'], ['node-b', 'asset-b']),
      deps,
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.message).toContain('node-a')
    expect(deps.fetchAssetBlobData).not.toHaveBeenCalled()
  })

  it('取回来的 Blob 不是 video MIME 时整批失败并停下', async () => {
    const deps = makeDeps({
      blobs: {
        'asset-a': { blob: new Blob(['x'], { type: 'image/png' }), mime: 'image/png' },
      },
    })
    const result = await loadAssemblySeeds(
      picks(['node-a', 'asset-a'], ['node-b', 'asset-b']),
      deps,
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.message).toContain('image/png')
    expect(deps.fetchAssetBlobData).toHaveBeenCalledTimes(1)
  })

  it('单文件超过 500MiB 整批失败', async () => {
    const deps = makeDeps({
      blobs: {
        'asset-a': { blob: bigBlob(MAX_ASSEMBLY_FILE_BYTES + 1), mime: 'video/mp4' },
      },
    })
    const result = await loadAssemblySeeds(picks(['node-a', 'asset-a']), deps)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.message).toContain('500')
  })

  it('整批超过 1.5GiB 时在最后一段被闸门挡住，不交出任何种子', async () => {
    const per = 450 * 1024 * 1024
    const deps = makeDeps({
      blobs: {
        'asset-a': { blob: bigBlob(per), mime: 'video/mp4' },
        'asset-b': { blob: bigBlob(per), mime: 'video/mp4' },
        'asset-c': { blob: bigBlob(per), mime: 'video/mp4' },
        'asset-d': { blob: bigBlob(per), mime: 'video/mp4' },
      },
    })
    const result = await loadAssemblySeeds(
      picks(['a', 'asset-a'], ['b', 'asset-b'], ['c', 'asset-c'], ['d', 'asset-d']),
      deps,
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.message).toContain('1.5')
  })

  it('取素材抛错时整批失败，报出是哪一段', async () => {
    const deps = makeDeps()
    deps.fetchAssetBlobData.mockRejectedValueOnce(new Error('403'))
    const result = await loadAssemblySeeds(picks(['node-a', 'asset-a']), deps)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.message).toContain('node-a')
    expect(result.message).toContain('403')
  })
})

describe('异步守卫：任一 await 之后失效都整批作废', () => {
  it('校验归属期间关窗/换画布 → 不取 Blob', async () => {
    let alive = true
    const deps = makeDeps({ checkAlive: () => (alive ? null : '画布或账号已变化') })
    deps.validateAssets.mockImplementationOnce(async (ids: string[]) => {
      alive = false
      return ids.map((id) => ({ id, kind: 'video' }))
    })
    const result = await loadAssemblySeeds(picks(['node-a', 'asset-a']), deps)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.message).toContain('画布或账号已变化')
    expect(deps.fetchAssetBlobData).not.toHaveBeenCalled()
  })

  it('逐项取 Blob 途中失效 → 立刻停，不交出部分种子', async () => {
    let calls = 0
    const deps = makeDeps({
      checkAlive: () => (calls >= 2 ? '选中的镜头素材已经变化' : null),
    })
    deps.fetchAssetBlobData.mockImplementation(async (id: string) => {
      calls += 1
      return { blob: new Blob(['v'], { type: 'video/mp4' }), mime: 'video/mp4', name: id }
    })
    const result = await loadAssemblySeeds(
      picks(['node-a', 'asset-a'], ['node-b', 'asset-b'], ['node-c', 'asset-c']),
      deps,
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.message).toContain('素材已经变化')
    expect(deps.fetchAssetBlobData).toHaveBeenCalledTimes(2)
  })
})

describe('R11：任务 id 非空时保守拒绝（有旧素材也不是当前证据）', () => {
  it('succeeded/ idle + assetId + taskId → 不可用、快照不收、文案说生成中', () => {
    const busy = {
      ...videoNode('busy', { status: 'succeeded' }),
      data: { ...videoNode('busy').data, taskId: 'task-1' },
    } as CanvasNode
    const idleBusy = {
      ...videoNode('idle-busy', { status: 'idle' }),
      data: { ...videoNode('idle-busy').data, taskId: 'task-2' },
    } as CanvasNode
    const clean = videoNode('clean')
    const candidates = collectVideoCandidates([busy, idleBusy, clean])
    // 候选顺序按 y → x → id：busy < clean < idle-busy
    expect(candidates.map((candidate) => candidate.nodeId)).toEqual(['busy', 'clean', 'idle-busy'])
    expect(candidates.map((candidate) => candidate.usable)).toEqual([false, true, false])
    expect(candidates.map((candidate) => candidate.statusLabel)).toEqual(['生成中', '已就绪', '生成中'])
    expect(preselectCandidates(candidates)).toEqual(['clean'])
    expect(snapshotPicks(candidates, ['busy', 'idle-busy', 'clean'])).toEqual([
      { nodeId: 'clean', assetId: 'asset-clean', title: 'clean' },
    ])
    expect(isAssemblyUsable('succeeded', 'asset-x', 'task-1')).toBe(false)
    expect(isAssemblyUsable('succeeded', 'asset-x', '')).toBe(true)
    expect(isAssemblyUsable('succeeded', 'asset-x')).toBe(true)
  })
})
