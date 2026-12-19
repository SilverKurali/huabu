/**
 * 回存链路的第三工作台回归：
 * director3d 导出的是 PNG，但它的 studio 不是 'photo'——旧的
 * `artifact.studio === 'photo' ? 'image' : 'video'` 会给它建出 **video 节点**。
 * 现在按 `mediaKindOf(file.type)` 判，三种来源各归各位。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { StudioExportArtifact, StudioKind } from '@/studios/types'

const uploadImage = vi.fn()
const uploadVideo = vi.fn()
const fetchAssetBlobData = vi.fn()

vi.mock('@/api/client', () => ({
  uploadImage: (...args: unknown[]) => uploadImage(...args),
  uploadVideo: (...args: unknown[]) => uploadVideo(...args),
  fetchAssetBlobData: (...args: unknown[]) => fetchAssetBlobData(...args),
}))

const { useCanvasStore } = await import('@/store/canvas')
const { saveStudioExportToCanvas } = await import('@/studios/integration')

function artifact(studio: StudioKind, name: string, type: string): StudioExportArtifact {
  return {
    file: { blob: new Blob(['bytes'], { type }), name, type },
    studio,
    format: type === 'image/png' ? 'png' : 'mp4',
    sourceAssetIds: [],
  }
}

function onlyNode() {
  const nodes = useCanvasStore.getState().nodes
  expect(nodes).toHaveLength(1)
  return nodes[0]!
}

beforeEach(() => {
  uploadImage.mockReset()
  uploadVideo.mockReset()
  fetchAssetBlobData.mockReset()
  useCanvasStore.setState({ nodes: [], edges: [] })
})

describe('saveStudioExportToCanvas：节点类型按真实 MIME 判', () => {
  it('director3d 的 PNG → 建 image 节点（不是 video）', async () => {
    uploadImage.mockResolvedValue({ asset_id: 'asset-png', kind: 'image' })
    const outcome = await saveStudioExportToCanvas(
      artifact('director3d', '机位-S01-01-16x9-960x540.png', 'image/png'),
    )

    expect(outcome).toMatchObject({ ok: true, assetId: 'asset-png' })
    expect(uploadImage).toHaveBeenCalledTimes(1)
    expect(uploadVideo).not.toHaveBeenCalled()
    const node = onlyNode()
    expect(node.type).toBe('image')
    expect(node.data).toMatchObject({
      kind: 'image',
      title: '机位-S01-01-16x9-960x540.png',
      status: 'succeeded',
      assetId: 'asset-png',
    })
  })

  it('photo 出 PNG 仍建 image 节点', async () => {
    uploadImage.mockResolvedValue({ asset_id: 'asset-photo', kind: 'image' })
    await saveStudioExportToCanvas(artifact('photo', 'out.png', 'image/png'))
    expect(onlyNode().type).toBe('image')
  })

  it('film 出 MP4 仍建 video 节点', async () => {
    uploadVideo.mockResolvedValue({ asset_id: 'asset-mp4', kind: 'video' })
    await saveStudioExportToCanvas(artifact('film', 'out.mp4', 'video/mp4'))
    expect(uploadVideo).toHaveBeenCalledTimes(1)
    expect(onlyNode().type).toBe('video')
  })

  it('带 shot 元数据的导演台 PNG 建独立节点，保留 intent/引用/镜头标识且不改原分镜', async () => {
    const original = {
      id: 'image-old',
      type: 'image',
      position: { x: 40, y: 60 },
      data: {
        kind: 'image' as const,
        title: '原镜头',
        status: 'succeeded' as const,
        assetId: 'asset-old',
        prompt: '原剧情意图',
      },
    }
    const groups = [{ id: 'group-1', name: '原镜头', x: 0, y: 0, w: 400, h: 400, memberIds: ['image-old'] }]
    useCanvasStore.setState({ nodes: [original], edges: [], groups })
    uploadImage.mockResolvedValue({ asset_id: 'asset-new-shot', kind: 'image' })
    const exported = {
      ...artifact('director3d', '机位-S01-01-16x9-960x540-t2.5s.png', 'image/png'),
      shot: {
        shotId: 'S01-01',
        sourceGroupId: 'group-1',
        intent: '小满在雨夜收伞',
        motionPreset: 'orbit',
        timeSec: 2.5,
        referenceAssetIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
      },
    }

    const outcome = await saveStudioExportToCanvas(exported)

    expect(outcome).toMatchObject({ ok: true, assetId: 'asset-new-shot' })
    expect(typeof outcome.nodeId).toBe('string')
    const nodes = useCanvasStore.getState().nodes
    expect(nodes).toHaveLength(2)
    expect(nodes[0]).toMatchObject(original)
    expect(useCanvasStore.getState().groups).toEqual(groups)
    expect(useCanvasStore.getState().edges).toEqual([])
    const created = nodes[1]!
    expect(created.id).toBe(outcome.nodeId)
    expect(created.data).toMatchObject({
      kind: 'image',
      assetId: 'asset-new-shot',
      status: 'succeeded',
      prompt: '小满在雨夜收伞',
      refAssetIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
      title: '机位-S01-01-16x9-960x540-t2.5s.png · 镜头 S01-01 · 分镜 group-1 · 运镜 orbit · 2.5s',
    })
  })

  it('最后一道闸：shot 元数据不合法时不把它写进节点 —— 非法的 ref_asset_ids 会让整张画布存不进去', async () => {
    uploadImage.mockResolvedValue({ asset_id: 'asset-plain', kind: 'image' })
    // 素材已经上传（不回滚），但节点不带来历不明的镜头信息
    const outcome = await saveStudioExportToCanvas({
      ...artifact('director3d', 'shot.png', 'image/png'),
      shot: {
        shotId: 'S01-01',
        sourceGroupId: 'group-1',
        intent: '来历不明',
        referenceAssetIds: ['image-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
      },
    })

    expect(outcome).toMatchObject({ ok: true, assetId: 'asset-plain' })
    const node = onlyNode()
    expect(node.data.assetId).toBe('asset-plain')
    expect(node.data.title).toBe('shot.png')
    expect(node.data.refAssetIds).toBeUndefined()
    expect(node.data.prompt).toBeUndefined()
  })

  it('导演台导出上传失败时保留错误与原分镜，不建半成品节点', async () => {
    const original = {
      id: 'image-old',
      type: 'image',
      position: { x: 0, y: 0 },
      data: { kind: 'image' as const, title: '原镜头', status: 'succeeded' as const, assetId: 'asset-old' },
    }
    useCanvasStore.setState({ nodes: [original], edges: [], groups: [] })
    uploadImage.mockRejectedValue(new Error('素材库写入失败'))
    const outcome = await saveStudioExportToCanvas({
      ...artifact('director3d', 'shot.png', 'image/png'),
      shot: { shotId: 'S01-01', sourceGroupId: 'group-1', intent: '原剧情' },
    })

    expect(outcome).toMatchObject({ ok: false, message: '素材库写入失败' })
    expect(outcome.nodeId).toBeUndefined()
    expect(useCanvasStore.getState().nodes).toEqual([original])
  })
})
