import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { StudioExportArtifact } from '@/studios/types'

/**
 * 回存语义的回归：导出 → 上传**新素材** → 新建画布节点；
 * 原节点、原资产 id 一个字段都不许改（不能"覆盖原件"）。
 */
const uploadImage = vi.fn()
const uploadVideo = vi.fn()
const fetchAssetBlobData = vi.fn()

vi.mock('@/api/client', () => ({
  uploadImage: (...args: unknown[]) => uploadImage(...args),
  uploadVideo: (...args: unknown[]) => uploadVideo(...args),
  fetchAssetBlobData: (...args: unknown[]) => fetchAssetBlobData(...args),
}))

const { useCanvasStore } = await import('@/store/canvas')
const { saveStudioExportToCanvas, persistStudioExport, nextStudioNodePosition, loadSeedForStudio } =
  await import('@/studios/integration')

function artifact(format: string, studio: 'photo' | 'film'): StudioExportArtifact {
  const mime = format === 'png' ? 'image/png' : 'video/mp4'
  return {
    file: { blob: new Blob(['bytes'], { type: mime }), name: `out.${format}`, type: mime },
    studio,
    format,
    sourceAssetIds: ['asset-origin'],
  }
}

function seedNode(id: string, kind: 'image' | 'video', assetId: string, x: number) {
  useCanvasStore.setState({
    nodes: [
      {
        id,
        type: kind,
        position: { x, y: 40 },
        data: { kind, title: `${kind}-origin`, status: 'succeeded', assetId },
      },
    ],
    edges: [],
  })
}

beforeEach(() => {
  uploadImage.mockReset()
  uploadVideo.mockReset()
  fetchAssetBlobData.mockReset()
  useCanvasStore.setState({ nodes: [], edges: [] })
})

describe('persistStudioExport：按格式选上传通道', () => {
  it('图片格式走 /api/upload/image', async () => {
    uploadImage.mockResolvedValue({ asset_id: 'new-image', kind: 'image' })
    const outcome = await persistStudioExport(artifact('png', 'photo'))
    expect(uploadImage).toHaveBeenCalledTimes(1)
    expect(uploadVideo).not.toHaveBeenCalled()
    expect(outcome).toMatchObject({ ok: true, assetId: 'new-image' })
  })

  it('视频格式走 /api/upload/video', async () => {
    uploadVideo.mockResolvedValue({ asset_id: 'new-video', kind: 'video' })
    const outcome = await persistStudioExport(artifact('mp4', 'film'))
    expect(uploadVideo).toHaveBeenCalledTimes(1)
    expect(outcome).toMatchObject({ ok: true, assetId: 'new-video' })
  })

  it('GIF 按真实 MIME 走图片上传（R85）', async () => {
    uploadImage.mockResolvedValue({ asset_id: 'new-gif', kind: 'image' })
    const outcome = await persistStudioExport({
      file: { blob: new Blob(['gif'], { type: 'image/gif' }), name: 'clip.gif', type: 'image/gif' },
      studio: 'film',
      format: 'gif',
      sourceAssetIds: [],
    })
    expect(uploadImage).toHaveBeenCalledTimes(1)
    expect(uploadVideo).not.toHaveBeenCalled()
    expect(outcome).toMatchObject({ ok: true, assetId: 'new-gif' })
  })

  it('上传失败时返回 ok=false 并带原因，不抛到界面外', async () => {
    uploadVideo.mockRejectedValue(new Error('文件不能超过 512MB'))
    const outcome = await persistStudioExport(artifact('mp4', 'film'))
    expect(outcome.ok).toBe(false)
    expect(outcome.message).toContain('512MB')
  })
})

describe('saveStudioExportToCanvas：新素材 + 新节点，不覆盖原件', () => {
  it('图片导出：原节点 assetId 不变，新节点指向新 asset', async () => {
    seedNode('image-old', 'image', 'asset-origin', 100)
    uploadImage.mockResolvedValue({ asset_id: 'asset-new' })

    const outcome = await saveStudioExportToCanvas(artifact('png', 'photo'))
    expect(outcome).toMatchObject({ ok: true, assetId: 'asset-new' })

    const nodes = useCanvasStore.getState().nodes
    expect(nodes).toHaveLength(2)
    const original = nodes.find((n) => n.id === 'image-old')!
    expect(original.data.assetId).toBe('asset-origin')
    const created = nodes.find((n) => n.id !== 'image-old')!
    expect(created.type).toBe('image')
    expect(created.data.assetId).toBe('asset-new')
    expect(created.data.title).toBe('out.png')
    expect(created.data.status).toBe('succeeded')
    // 新节点落在原节点右侧，不叠在一起
    expect(created.position.x).toBeGreaterThan(original.position.x)
  })

  it('视频导出：新节点是 video 类型', async () => {
    seedNode('video-old', 'video', 'asset-v', 0)
    uploadVideo.mockResolvedValue({ asset_id: 'asset-v2' })
    await saveStudioExportToCanvas(artifact('mp4', 'film'))
    const created = useCanvasStore.getState().nodes.find((n) => n.id !== 'video-old')!
    expect(created.type).toBe('video')
    expect(created.data.assetId).toBe('asset-v2')
  })

  it('上传失败时不建节点，原节点保持原样', async () => {
    seedNode('image-old', 'image', 'asset-origin', 0)
    uploadImage.mockRejectedValue(new Error('不支持的格式'))
    const outcome = await saveStudioExportToCanvas(artifact('png', 'photo'))
    expect(outcome.ok).toBe(false)
    expect(useCanvasStore.getState().nodes).toHaveLength(1)
    expect(useCanvasStore.getState().nodes[0]!.data.assetId).toBe('asset-origin')
  })

  it('空画布时给一个可见的初始位置', () => {
    expect(nextStudioNodePosition([])).toEqual({ x: 120, y: 120 })
  })
})

describe('loadSeedForStudio：只带 Blob，不带 URL/token', () => {
  it('把带 auth 取回的 Blob 包成种子，并保留来源 asset id', async () => {
    fetchAssetBlobData.mockResolvedValue({
      blob: new Blob(['p'], { type: 'image/png' }),
      mime: 'image/png',
      name: 'asset-1',
    })
    const seed = await loadSeedForStudio('asset-1', 'photo', '海报.png')
    expect(seed.file.name).toBe('海报.png')
    expect(seed.file.type).toBe('image/png')
    expect(seed.sourceAssetId).toBe('asset-1')
    expect(Object.keys(seed.file).sort()).toEqual(['blob', 'name', 'type'])
  })

  it('取素材失败直接抛错，不造空种子', async () => {
    fetchAssetBlobData.mockRejectedValue(new Error('403'))
    await expect(loadSeedForStudio('asset-2', 'photo')).rejects.toThrow('403')
  })
})

describe('导出回存的可用性 guard（批量会话专用，旧调用不受影响）', () => {
  it('调用前已失效：不上传、不建节点，并明确说明', async () => {
    seedNode('video-old', 'video', 'asset-origin', 0)
    uploadVideo.mockResolvedValue({ asset_id: 'asset-new' })

    const outcome = await saveStudioExportToCanvas(artifact('mp4', 'film'), {
      isCurrent: () => false,
    })
    expect(outcome.ok).toBe(false)
    expect(outcome.message).toContain('没有上传')
    expect(uploadVideo).not.toHaveBeenCalled()
    expect(useCanvasStore.getState().nodes).toHaveLength(1)
    expect(useCanvasStore.getState().nodes[0]!.data.assetId).toBe('asset-origin')
  })

  it('上传完成后才失效：新素材保留在库里，但不新增节点', async () => {
    seedNode('video-old', 'video', 'asset-origin', 0)
    uploadVideo.mockResolvedValue({ asset_id: 'asset-uploaded' })
    let current = true

    const outcome = await saveStudioExportToCanvas(artifact('mp4', 'film'), {
      // 上传前仍然有效，上传期间会话被关掉/换了画布
      isCurrent: () => {
        const value = current
        current = false
        return value
      },
    })

    expect(uploadVideo).toHaveBeenCalledTimes(1)
    expect(outcome.ok).toBe(false)
    expect(outcome.assetId).toBe('asset-uploaded')
    expect(outcome.message).toContain('已上传')
    expect(outcome.message).toContain('保留')
    // 画布上只有原节点，绝不误写新画布
    expect(useCanvasStore.getState().nodes).toHaveLength(1)
    expect(useCanvasStore.getState().nodes[0]!.data.assetId).toBe('asset-origin')
  })

  it('全程有效时照常上传并新建节点', async () => {
    seedNode('video-old', 'video', 'asset-origin', 0)
    uploadVideo.mockResolvedValue({ asset_id: 'asset-new' })

    const outcome = await saveStudioExportToCanvas(artifact('mp4', 'film'), {
      isCurrent: () => true,
    })
    expect(outcome).toMatchObject({ ok: true, assetId: 'asset-new' })
    expect(useCanvasStore.getState().nodes).toHaveLength(2)
  })

  it('guard 自己抛错时按失效处理，不会把异常抛到工作台外', async () => {
    seedNode('video-old', 'video', 'asset-origin', 0)
    uploadVideo.mockResolvedValue({ asset_id: 'asset-new' })

    const outcome = await saveStudioExportToCanvas(artifact('mp4', 'film'), {
      isCurrent: () => {
        throw new Error('boom')
      },
    })
    expect(outcome.ok).toBe(false)
    expect(uploadVideo).not.toHaveBeenCalled()
    expect(useCanvasStore.getState().nodes).toHaveLength(1)
  })
})
