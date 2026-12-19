import type { Edge } from '@xyflow/react'
import { describe, expect, it, vi } from 'vitest'

import type { CanvasGroup, CanvasNode } from '@/store/canvas'

import {
  MAX_ASSEMBLY_FILE_BYTES,
  MAX_ASSEMBLY_SEGMENTS,
  type AssemblyPick,
} from './videoAssembly'
import {
  MAX_DUBBED_AUDIO,
  buildDubbedPlan,
  collectDubbedLinks,
  loadDubbedSeeds,
  type DubbedAssemblyPlan,
} from './dubbedAssembly'

/**
 * R11：配音与镜头的对应关系。
 *
 * 这一层的红线：关系必须来自**明确的舱位**（group.memberIds + 分镜行规则），
 * 任何一处说不清（多组、多个音频、缺连线、成员缺失）都必须 blocked，
 * 让用户明示处理；只有「组里确实没有音频」才是 none（仍可视频成片）。
 */

function node(
  id: string,
  kind: 'image' | 'video' | 'audio',
  options: {
    x?: number
    y?: number
    status?: CanvasNode['data']['status']
    assetId?: string | null
    title?: string
    taskId?: string
  } = {},
): CanvasNode {
  return {
    id,
    type: kind,
    position: { x: options.x ?? 0, y: options.y ?? 0 },
    data: {
      kind,
      title: options.title ?? id,
      status: options.status ?? 'succeeded',
      assetId: options.assetId === undefined ? `asset-${id}` : (options.assetId ?? undefined),
      taskId: options.taskId,
    },
  } as CanvasNode
}

function group(id: string, memberIds: string[], y = 0): CanvasGroup {
  return { id, name: id, x: 0, y, w: 400, h: 300, memberIds }
}

function edge(source: string, target: string): Edge {
  return { id: `${source}->${target}`, source, target }
}

/** 一个合法的镜头组：1 图 + 1 视频 + 可选 1 音频 + image→video 连线。 */
function shot(options: {
  id: string
  y?: number
  image?: Partial<Parameters<typeof node>[2]>
  video?: Partial<Parameters<typeof node>[2]>
  audio?: Partial<Parameters<typeof node>[2]> | false
  link?: boolean
}) {
  const imageId = `${options.id}-img`
  const videoId = `${options.id}-video`
  const audioId = `${options.id}-audio`
  const nodes: CanvasNode[] = [
    node(imageId, 'image', options.image),
    node(videoId, 'video', options.video),
  ]
  const memberIds = [imageId, videoId]
  if (options.audio !== false) {
    nodes.push(node(audioId, 'audio', options.audio))
    memberIds.push(audioId)
  }
  return {
    nodes,
    group: group(options.id, memberIds, options.y ?? 0),
    edges: options.link === false ? [] : [edge(imageId, videoId)],
    imageId,
    videoId,
    audioId,
  }
}

describe('collectDubbedLinks：配音关系只认明确舱位', () => {
  it('未分组的普通视频：没有配音（仍可视频成片）', () => {
    const solo = node('solo', 'video')
    const links = collectDubbedLinks(['solo'], { nodes: [solo], edges: [], groups: [] })
    expect(links).toHaveLength(1)
    expect(links[0]).toMatchObject({ videoNodeId: 'solo', relation: { state: 'none' } })
  })

  it('组里没有音频节点：none，不是 blocked（明确没有声音，不是说不清）', () => {
    const s = shot({ id: 'g1', audio: false })
    const links = collectDubbedLinks([s.videoId], { nodes: s.nodes, edges: s.edges, groups: [s.group] })
    expect(links[0]!.relation).toEqual({ state: 'none' })
  })

  it('合法组：1图+1视频+连线+已就绪音频 → ready，并带出音频节点与素材', () => {
    const s = shot({ id: 'g1' })
    const links = collectDubbedLinks([s.videoId], { nodes: s.nodes, edges: s.edges, groups: [s.group] })
    expect(links[0]!.relation).toEqual({
      state: 'ready',
      audioNodeId: s.audioId,
      audioAssetId: `asset-${s.audioId}`,
      audioTitle: s.audioId,
    })
  })

  it('回读的 idle + assetId 音频（保存重进/上传）也算 ready', () => {
    const s = shot({ id: 'g1', audio: { status: 'idle', assetId: 'asset-imported' } })
    const links = collectDubbedLinks([s.videoId], { nodes: s.nodes, edges: s.edges, groups: [s.group] })
    expect(links[0]!.relation).toMatchObject({ state: 'ready', audioAssetId: 'asset-imported' })
  })

  it('音频还在生成 / 失败 / 没有产物 → blocked，并说清是哪一种', () => {
    const running = shot({ id: 'g1', audio: { status: 'running' } })
    const failed = shot({ id: 'g2', audio: { status: 'failed' }, y: 400 })
    const empty = shot({ id: 'g3', audio: { status: 'succeeded', assetId: null }, y: 800 })

    const links = collectDubbedLinks(
      [running.videoId, failed.videoId, empty.videoId],
      {
        nodes: [...running.nodes, ...failed.nodes, ...empty.nodes],
        edges: [...running.edges, ...failed.edges, ...empty.edges],
        groups: [running.group, failed.group, empty.group],
      },
    )
    expect(links.map((link) => link.relation.state)).toEqual(['blocked', 'blocked', 'blocked'])
    const reasons = links.map((link) => (link.relation.state === 'blocked' ? link.relation.reason : ''))
    expect(reasons[0]).toContain('生成中')
    expect(reasons[1]).toContain('生成失败')
    expect(reasons[2]).toContain('无产物')
  })

  it('音频节点带着 taskId（忙碌/在跑）→ 保守 blocked，即使有旧素材', () => {
    const s = shot({ id: 'g1', audio: { status: 'succeeded', taskId: 'task-1' } })
    const links = collectDubbedLinks([s.videoId], { nodes: s.nodes, edges: s.edges, groups: [s.group] })
    expect(links[0]!.relation.state).toBe('blocked')
  })

  it('视频同时属于两个分组：说不清用哪段配音 → blocked', () => {
    const s = shot({ id: 'g1' })
    const other = group('g2', [s.videoId, 'x-img'], 400)
    const links = collectDubbedLinks([s.videoId], {
      nodes: [...s.nodes, node('x-img', 'image')],
      edges: s.edges,
      groups: [s.group, other],
    })
    expect(links[0]!.relation.state).toBe('blocked')
    if (links[0]!.relation.state === 'blocked') {
      expect(links[0]!.relation.reason).toContain('分组')
    }
  })

  it('组里有两个音频节点 → blocked（不挑一个凑）', () => {
    const s = shot({ id: 'g1' })
    const extra = node('g1-audio2', 'audio')
    const links = collectDubbedLinks([s.videoId], {
      nodes: [...s.nodes, extra],
      edges: s.edges,
      groups: [group('g1', [...s.group.memberIds, 'g1-audio2'])],
    })
    expect(links[0]!.relation.state).toBe('blocked')
  })

  it('图片与视频之间没有连线 → 不是合法镜头组 → blocked（归属歧义）', () => {
    const s = shot({ id: 'g1', link: false })
    const links = collectDubbedLinks([s.videoId], { nodes: s.nodes, edges: s.edges, groups: [s.group] })
    expect(links[0]!.relation.state).toBe('blocked')
  })

  it('组里有非图片/视频/音频节点 → blocked', () => {
    const s = shot({ id: 'g1' })
    const text = node('g1-text', 'image')
    const weird = { ...text, data: { ...text.data, kind: 'text' } } as CanvasNode
    const links = collectDubbedLinks([s.videoId], {
      nodes: [...s.nodes, weird],
      edges: s.edges,
      groups: [group('g1', [...s.group.memberIds, 'g1-text'])],
    })
    expect(links[0]!.relation.state).toBe('blocked')
  })

  it('视频节点已经不在画布上 → blocked（来源失效）', () => {
    const links = collectDubbedLinks(['gone'], { nodes: [], edges: [], groups: [] })
    expect(links[0]!.relation.state).toBe('blocked')
  })
})

describe('buildDubbedPlan：顺序映射、重复素材不复用', () => {
  const picks = (items: { nodeId: string; assetId: string; title: string }[]): AssemblyPick[] => items

  it('按选中顺序给出 clips；有音频的镜头引用追加在视频之后的音频位', () => {
    const a = shot({ id: 'g1', video: { assetId: 'shared' } })
    const b = shot({ id: 'g2', video: { assetId: 'shared' }, audio: false, y: 400 })
    const links = collectDubbedLinks([b.videoId, a.videoId], {
      nodes: [...a.nodes, ...b.nodes],
      edges: [...a.edges, ...b.edges],
      groups: [a.group, b.group],
    })
    const built = buildDubbedPlan(
      picks([
        { nodeId: b.videoId, assetId: 'shared', title: '镜头B' },
        { nodeId: a.videoId, assetId: 'shared', title: '镜头A' },
      ]),
      links,
    )
    expect(built.ok).toBe(true)
    if (!built.ok) return
    // 同一个 asset 出现在两个镜头里：两段都保留，各自一条 clip，不按 asset 去重
    expect(built.value.videos.map((pick) => pick.nodeId)).toEqual([b.videoId, a.videoId])
    expect(built.value.audios.map((pick) => pick.nodeId)).toEqual([a.audioId])
    // 视频位 0..N-1，音频位从 N 开始
    expect(built.value.plan.clips).toEqual([
      { video: 0, label: '镜头B' },
      { video: 1, audio: 2, label: '镜头A' },
    ])
  })

  it('任何一段配音 blocked 就整批不成立，并点名镜头', () => {
    const s = shot({ id: 'g1', audio: { status: 'running' } })
    const links = collectDubbedLinks([s.videoId], { nodes: s.nodes, edges: s.edges, groups: [s.group] })
    const built = buildDubbedPlan(
      picks([{ nodeId: s.videoId, assetId: `asset-${s.videoId}`, title: '镜头1' }]),
      links,
    )
    expect(built.ok).toBe(false)
    if (built.ok) return
    expect(built.message).toContain('镜头1')
  })

  it('所选镜头全都没有配音：仍然成立，只是没有任何音频位', () => {
    const solo = node('solo', 'video')
    const links = collectDubbedLinks(['solo'], { nodes: [solo], edges: [], groups: [] })
    const built = buildDubbedPlan(picks([{ nodeId: 'solo', assetId: 'asset-solo', title: '单镜头' }]), links)
    expect(built.ok).toBe(true)
    if (!built.ok) return
    expect(built.value.audios).toEqual([])
    expect(built.value.plan.clips).toEqual([{ video: 0, label: '单镜头' }])
  })

  it('links 与 picks 顺序不一致时按 picks 的顺序取关系，不串镜', () => {
    const a = shot({ id: 'g1' })
    const b = shot({ id: 'g2', y: 400 })
    const links = collectDubbedLinks([a.videoId, b.videoId], {
      nodes: [...a.nodes, ...b.nodes],
      edges: [...a.edges, ...b.edges],
      groups: [a.group, b.group],
    })
    const built = buildDubbedPlan(
      picks([
        { nodeId: b.videoId, assetId: `asset-${b.videoId}`, title: 'B' },
        { nodeId: a.videoId, assetId: `asset-${a.videoId}`, title: 'A' },
      ]),
      links,
    )
    expect(built.ok).toBe(true)
    if (!built.ok) return
    expect(built.value.plan.clips).toEqual([
      { video: 0, audio: 2, label: 'B' },
      { video: 1, audio: 3, label: 'A' },
    ])
    expect(built.value.audios.map((pick) => pick.nodeId)).toEqual([b.audioId, a.audioId])
  })
})

/** 一批可用的整批取素材依赖：默认全部通过，测试按需覆盖单项。 */
function deps(overrides: {
  validateAssets?: (ids: string[]) => Promise<{ id: string; kind: string }[]>
  fetchAssetBlobData?: (assetId: string) => Promise<{ blob: Blob; mime: string; name: string }>
  checkAlive?: () => string | null
} = {}) {
  return {
    validateAssets:
      overrides.validateAssets ??
      (async (ids: string[]) =>
        ids.map((id) => ({ id, kind: id.startsWith('audio') ? 'audio' : 'video' }))),
    fetchAssetBlobData:
      overrides.fetchAssetBlobData ??
      (async (assetId: string) => ({
        blob: new Blob([assetId], { type: assetId.startsWith('audio') ? 'audio/wav' : 'video/mp4' }),
        mime: assetId.startsWith('audio') ? 'audio/wav' : 'video/mp4',
        name: assetId,
      })),
    checkAlive: overrides.checkAlive ?? (() => null),
  }
}

function dubbedPlan(): DubbedAssemblyPlan {
  return {
    videos: [
      { nodeId: 'v1', assetId: 'video-1', title: '镜头1' },
      { nodeId: 'v2', assetId: 'video-shared', title: '镜头2' },
    ],
    audios: [
      { nodeId: 'a1', assetId: 'audio-1', title: '台词1' },
      { nodeId: 'a2', assetId: 'audio-2', title: '台词2' },
    ],
    plan: {
      clips: [
        { video: 0, audio: 2, label: '镜头1' },
        { video: 1, audio: 3, label: '镜头2' },
      ],
    },
  }
}

describe('loadDubbedSeeds：整批取视频+配音，任一失败整批不打开', () => {
  it('成功时 seeds 顺序是「先视频后音频」，plan 的索引指向文件位', async () => {
    const result = await loadDubbedSeeds(dubbedPlan(), deps())
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.seeds).toHaveLength(4)
    expect(result.seeds.map((seed) => seed.sourceAssetId)).toEqual([
      'video-1',
      'video-shared',
      'audio-1',
      'audio-2',
    ])
    expect(result.plan).toEqual(dubbedPlan().plan)
    // 文件名带序号与真实扩展名（音频不能叫 .bin）
    expect(result.seeds.map((seed) => seed.file.name)).toEqual([
      '01_镜头1.mp4',
      '02_镜头2.mp4',
      '01_台词1.wav',
      '02_台词2.wav',
    ])
  })

  it('音频素材的 kind 不是 audio → 整批拒绝', async () => {
    const result = await loadDubbedSeeds(
      dubbedPlan(),
      deps({
        validateAssets: async (ids) => ids.map((id) => ({ id, kind: 'video' })),
      }),
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.message).toContain('配音')
  })

  it('配音位取回来的其实是视频（MIME 不对）→ 整批拒绝', async () => {
    const result = await loadDubbedSeeds(
      dubbedPlan(),
      deps({
        fetchAssetBlobData: async (assetId) => ({
          blob: new Blob([assetId], { type: 'video/mp4' }),
          mime: 'video/mp4',
          name: assetId,
        }),
      }),
    )
    expect(result.ok).toBe(false)
  })

  it('视频段超过 12 段或配音超过 12 段 → 直接拒绝，不取任何素材', async () => {
    const validateAssets = vi.fn(async (ids: string[]) => ids.map((id) => ({ id, kind: 'video' })))
    const many = Array.from({ length: MAX_ASSEMBLY_SEGMENTS + 1 }, (_, index) => ({
      nodeId: `v${index}`,
      assetId: `video-${index}`,
      title: `镜头${index}`,
    }))
    const videoTooMany = await loadDubbedSeeds(
      {
        videos: many,
        audios: [],
        plan: { clips: many.map((_, index) => ({ video: index, label: `镜头${index}` })) },
      },
      deps({ validateAssets }),
    )
    expect(videoTooMany.ok).toBe(false)

    const videos = many.slice(0, 2)
    const audios = Array.from({ length: MAX_DUBBED_AUDIO + 1 }, (_, index) => ({
      nodeId: `a${index}`,
      assetId: `audio-${index}`,
      title: `台词${index}`,
    }))
    const audioTooMany = await loadDubbedSeeds(
      {
        videos,
        audios,
        plan: {
          clips: videos.map((_, index) => ({ video: index, audio: index + 2, label: `镜头${index}` })),
        },
      },
      deps({ validateAssets }),
    )
    expect(audioTooMany.ok).toBe(false)
    expect(validateAssets).not.toHaveBeenCalled()
  })

  it('单文件超过 500MiB → 拒绝（音频也算）', async () => {
    const huge = { size: MAX_ASSEMBLY_FILE_BYTES + 1 } as Blob
    const result = await loadDubbedSeeds(
      dubbedPlan(),
      deps({
        fetchAssetBlobData: async (assetId) =>
          assetId === 'audio-2'
            ? { blob: huge, mime: 'audio/wav', name: assetId }
            : {
                blob: new Blob([assetId], { type: assetId.startsWith('audio') ? 'audio/wav' : 'video/mp4' }),
                mime: assetId.startsWith('audio') ? 'audio/wav' : 'video/mp4',
                name: assetId,
              },
      }),
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.message).toContain('500')
  })

  it('每次 await 之后都复核 alive：取素材途中失效 → 整批作废', async () => {
    let calls = 0
    const result = await loadDubbedSeeds(
      dubbedPlan(),
      deps({
        checkAlive: () => {
          calls += 1
          // 前 3 次（进入前、归属校验后、首个 fetch 前）通过，之后失效
          return calls > 3 ? '窗口已关闭：这次没有打开剪辑台' : null
        },
      }),
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.message).toContain('窗口已关闭')
  })

  it('empty：没有视频段不能用（配音不能单独成片）', async () => {
    const result = await loadDubbedSeeds({ videos: [], audios: [], plan: { clips: [] } }, deps())
    expect(result.ok).toBe(false)
  })
})

describe('关系签名：分组 id / 完整成员 / 必要连线身份都参与', () => {
  function signaturesOf(source: { nodes: CanvasNode[]; edges: Edge[]; groups: CanvasGroup[] }, videoId: string) {
    return collectDubbedLinks([videoId], source)[0]!.signature
  }

  it('同一场景两次签名一致（可安全用于冻结快照比对）', () => {
    const s = shot({ id: 'g1' })
    const source = { nodes: s.nodes, edges: s.edges, groups: [s.group] }
    expect(signaturesOf(source, s.videoId)).toBe(signaturesOf(source, s.videoId))
  })

  it('签名里带分组 id、完整成员与 image→video 的身份；换掉图片成员（组仍合法）签名就变', () => {
    const s = shot({ id: 'g1' })
    const source = { nodes: s.nodes, edges: s.edges, groups: [s.group] }
    const before = signaturesOf(source, s.videoId)
    expect(before).toContain('group:g1')
    expect(before).toContain(`image:${s.imageId}`)
    expect(before).toContain(`audio:${s.audioId}`)

    // 组换成另一张图 + 另一条连线，成员/连线身份都变了，音频节点没变
    const otherImage = node('g1-img2', 'image')
    const swapped = {
      nodes: [...s.nodes, otherImage],
      edges: [edge('g1-img2', s.videoId)],
      groups: [group('g1', ['g1-img2', s.videoId, s.audioId])],
    }
    const after = signaturesOf(swapped, s.videoId)
    expect(after).not.toBe(before)
    expect(after).toContain('image:g1-img2')
  })

  it('未分组的 none 与「在组里但没有音频」的 none 是两种关系', () => {
    const solo = node('solo', 'video')
    const ungrouped = signaturesOf({ nodes: [solo], edges: [], groups: [] }, 'solo')
    const s = shot({ id: 'g1', audio: false })
    const grouped = signaturesOf({ nodes: s.nodes, edges: s.edges, groups: [s.group] }, s.videoId)
    expect(ungrouped).not.toBe(grouped)
    expect(ungrouped).toContain('ungrouped')
    expect(grouped).toContain('group:g1')
  })
})
