import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useProjectStore } from '@/project/store'
import { canvasBinding, useCanvasStore, type CanvasBinding } from '@/store/canvas'
import { openDirector3DShot } from '@/studios/NodeStudioAction'
import { closeStudio, openFilmBatch, openStudio, useStudioSession } from '@/studios/session'
import type { DirectorShotContext, StudioExportArtifact, StudioPersistOutcome, StudioSeed } from '@/studios/types'

/**
 * StudioSessionHost 的批量路径：
 *  - 有序 seeds 一次交给真实的 FilmStudio；
 *  - 导出回存的 guard 绑定「同一个 StudioSession 实例 + 打开时的绑定 + raw token」；
 *  - guard 与「弹窗是否还开着」**无关**：弹窗正常关闭后，已经打开的工作台仍然必须能导出；
 *  - 关闭工作台 / 换画布 / 同 sub 换 token 之后，在飞的导出不许写新画布，
 *    但已上传的素材要保留（不回滚删除）。
 *
 * 这里刻意**不 mock** @/studios/integration：guard 的真实语义就要端到端跑一遍。
 */

interface CapturedFilm {
  seeds?: StudioSeed[]
  dubbed?: { clips: { video: number; audio?: number; label: string }[] }
  captions?: { clips: { video: number; segments: string[] }[] }
  onExported?: (artifact: StudioExportArtifact) => Promise<StudioPersistOutcome>
  onClose: () => void
}

interface CapturedDirector {
  seeds?: StudioSeed[]
  shotContext?: DirectorShotContext
  onExported?: (artifact: StudioExportArtifact) => Promise<StudioPersistOutcome>
}

let lastFilm: CapturedFilm | null = null
let lastDirector: CapturedDirector | null = null
let lastLauncher: { kind: string; onExported?: (a: StudioExportArtifact) => Promise<StudioPersistOutcome> } | null =
  null

vi.mock('@/studios/filmcraft/FilmStudio', () => ({
  FilmStudio: (props: CapturedFilm) => {
    lastFilm = props
    return <div data-testid="film-studio" />
  },
}))

vi.mock('@/studios/photocraft/PhotoStudio', () => ({
  PhotoStudio: () => <div data-testid="photo-studio" />,
}))

vi.mock('@/studios/director3d/Director3DStudio', () => ({
  Director3DStudio: (props: CapturedDirector) => {
    lastDirector = props
    return <div data-testid="director-studio" />
  },
}))

vi.mock('@/studios/host/StudioLauncher', () => ({
  StudioLauncher: (props: {
    kind: string
    onExported?: (a: StudioExportArtifact) => Promise<StudioPersistOutcome>
  }) => {
    lastLauncher = props
    return <div data-testid="studio-launcher" />
  },
}))

const uploadVideo = vi.fn()
const uploadImage = vi.fn()
vi.mock('@/api/client', async (original) => ({
  ...(await original<typeof import('@/api/client')>()),
  uploadVideo: (...args: unknown[]) => uploadVideo(...args),
  uploadImage: (...args: unknown[]) => uploadImage(...args),
  fetchAssetBlobData: vi.fn(async () => ({
    blob: new Blob(['v'], { type: 'video/mp4' }),
    mime: 'video/mp4',
    name: 'x',
  })),
}))

const { StudioSessionHost } = await import('@/studios/StudioSessionHost')

/** canvasBinding 需要一个能解出 sub 的 JWT（只解析不校验签名）。 */
function jwt(sub: string, nonce = 'a'): string {
  // 同一 sub、不同 nonce = 同一账号在别处换了 token（世代不变，原文变了）
  return `header.${btoa(JSON.stringify({ sub, nonce }))}.signature`
}

function seed(index: number): StudioSeed {
  return {
    file: {
      blob: new Blob([`v${index}`], { type: 'video/mp4' }),
      name: `${String(index + 1).padStart(2, '0')}_shot.mp4`,
      type: 'video/mp4',
    },
    sourceAssetId: `asset-${index}`,
  }
}

function artifact(): StudioExportArtifact {
  return {
    file: { blob: new Blob(['out'], { type: 'video/mp4' }), name: '成片.mp4', type: 'video/mp4' },
    studio: 'film',
    format: 'mp4',
    sourceAssetIds: ['asset-0'],
  }
}

function openedBinding(): CanvasBinding {
  localStorage.setItem('huabu_token', jwt('u1'))
  useCanvasStore.setState({ canvasId: 'canvas-1' })
  const bind = canvasBinding()
  expect(bind).not.toBeNull()
  return bind as CanvasBinding
}

function openBatchSession(bind: CanvasBinding, count = 1) {
  openFilmBatch(
    Array.from({ length: count }, (_, index) => seed(index)),
    { binding: bind, token: jwt('u1') },
  )
}

beforeEach(() => {
  localStorage.clear()
  lastFilm = null
  lastDirector = null
  lastLauncher = null
  uploadVideo.mockReset()
  uploadVideo.mockResolvedValue({ asset_id: 'asset-out', kind: 'video' })
  uploadImage.mockReset()
  uploadImage.mockResolvedValue({ asset_id: 'asset-img', kind: 'image' })
  useStudioSession.setState({ session: null })
  useCanvasStore.setState({
    nodes: [
      {
        id: 'video-old',
        type: 'video',
        position: { x: 0, y: 0 },
        data: { kind: 'video', title: '旧镜头', status: 'succeeded', assetId: 'asset-0' },
      },
    ],
    edges: [],
    canvasId: 'canvas-1',
  })
  useProjectStore.setState({ canvasId: 'canvas-1' })
})

afterEach(cleanup)

const IMAGE_ASSET = '11111111-1111-4111-8111-111111111111'
const CHARACTER_ASSET = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

function shotContext(): DirectorShotContext {
  return {
    shotId: 'group-1',
    groupId: 'group-1',
    title: '镜头 01',
    intent: '小满在雨夜收伞',
    videoPrompt: '缓慢推进',
    imageAssetId: IMAGE_ASSET,
    referenceAssetIds: [CHARACTER_ASSET],
  }
}

/** 导演台参考帧：PNG + 镜头元数据。 */
function frame(shot = true): StudioExportArtifact {
  return {
    file: { blob: new Blob(['png'], { type: 'image/png' }), name: '机位-group-1-16x9-960x540.png', type: 'image/png' },
    studio: 'director3d',
    format: 'png',
    sourceAssetIds: [],
    ...(shot ? {
      shot: { shotId: 'group-1', sourceGroupId: 'group-1', intent: '小满在雨夜收伞', referenceAssetIds: [CHARACTER_ASSET] },
    } : {}),
  }
}

/** 在一张有身份、有导航目标的画布上，从分镜表打开导演台。 */
function openShotSession(context = shotContext()): void {
  openedBinding()
  useProjectStore.setState({ canvasId: 'canvas-1' })
  openDirector3DShot(context)
}

describe('导演台会话：shot context 不伪装成素材 seed', () => {
  it('把会话里的上下文原样交给 Director3DStudio，seeds 仍为空', () => {
    const shotContext: DirectorShotContext = {
      shotId: 'group-1',
      groupId: 'group-1',
      title: '镜头 01',
      intent: '小满在雨夜收伞',
      videoPrompt: '缓慢推进',
      imageAssetId: IMAGE_ASSET,
      referenceAssetIds: [CHARACTER_ASSET],
    }
    useStudioSession.setState({ session: { kind: 'director3d', shotContext } as never })

    render(<StudioSessionHost />)

    expect(lastDirector).not.toBeNull()
    expect(lastDirector!.seeds).toEqual([])
    expect(lastDirector!.shotContext).toEqual(shotContext)
    expect(JSON.stringify(lastDirector!.shotContext)).not.toContain('blob')
  })
})

describe('分镜导演台会话：回存绑定打开时的画布与账号', () => {
  it('从分镜表打开时冻结画布绑定与 token，上下文仍是当前时照常回存成独立图片节点', async () => {
    openShotSession()
    // 打开之后现场再取一次绑定：与冻结进会话的那一份逐字段相同
    const session = useStudioSession.getState().session
    expect(session).toMatchObject({ kind: 'director3d', binding: canvasBinding(), token: jwt('u1') })
    render(<StudioSessionHost />)

    await act(async () => {
      const outcome = await lastDirector!.onExported!(frame())
      expect(outcome).toMatchObject({ ok: true, assetId: 'asset-img' })
    })
    expect(uploadImage).toHaveBeenCalledTimes(1)
    const created = useCanvasStore.getState().nodes.at(-1)!
    expect(created.type).toBe('image')
    expect(created.data.title).toContain('镜头 group-1 · 分镜 group-1')
  })

  it('上下文是打开那一刻的冻结副本：分镜表事后改写不会渗进工作台', () => {
    const context = shotContext()
    openShotSession(context)
    context.intent = '分镜表后来改的'
    context.referenceAssetIds.push('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')

    expect(useStudioSession.getState().session?.shotContext).toEqual(shotContext())
  })

  it('关闭工作台之后，迟到的导出不上传、不建节点', async () => {
    openShotSession()
    const { rerender } = render(<StudioSessionHost />)
    const capturedExport = lastDirector!.onExported!
    act(() => closeStudio())
    rerender(<StudioSessionHost />)

    await act(async () => {
      const outcome = await capturedExport(frame())
      expect(outcome.ok).toBe(false)
      expect(outcome.message).toContain('没有上传')
    })
    expect(uploadImage).not.toHaveBeenCalled()
    expect(useCanvasStore.getState().nodes).toHaveLength(1)
  })

  it('上传期间切到另一张画布：新素材留在素材库，但不往新画布加节点', async () => {
    openShotSession()
    render(<StudioSessionHost />)
    uploadImage.mockImplementation(async () => {
      useCanvasStore.getState().loadFromServer({
        canvas_id: 'canvas-2', name: '另一张', version: 1,
        viewport: { x: 0, y: 0, zoom: 1 }, nodes: [], edges: [], groups: [],
      } as never)
      return { asset_id: 'asset-uploaded', kind: 'image' }
    })

    await act(async () => {
      const outcome = await lastDirector!.onExported!(frame())
      expect(outcome.ok).toBe(false)
      expect(outcome.assetId).toBe('asset-uploaded')
      expect(outcome.message).toContain('已上传')
    })
    expect(uploadImage).toHaveBeenCalledTimes(1)
    expect(useCanvasStore.getState().canvasId).toBe('canvas-2')
    expect(useCanvasStore.getState().nodes).toHaveLength(0)
  })

  it('导航目标已经切走、画布 store 还是旧图的那段间隙里，一个字节都不上传', async () => {
    openShotSession()
    render(<StudioSessionHost />)
    // 真实切画布时 project store 的 canvasId 先变，随后才 GET 并 loadFromServer
    act(() => useProjectStore.setState({ canvasId: 'canvas-2' }))
    expect(useCanvasStore.getState().canvasId).toBe('canvas-1')

    await act(async () => {
      const outcome = await lastDirector!.onExported!(frame())
      expect(outcome.ok).toBe(false)
      expect(outcome.message).toContain('没有上传')
    })
    expect(uploadImage).not.toHaveBeenCalled()
  })

  it('同一 sub 在别处换了 token，导出失效', async () => {
    openShotSession()
    render(<StudioSessionHost />)

    localStorage.setItem('huabu_token', jwt('u1', 'rotated'))
    await act(async () => {
      const outcome = await lastDirector!.onExported!(frame())
      expect(outcome.ok).toBe(false)
      expect(outcome.message).toContain('没有上传')
    })
    expect(uploadImage).not.toHaveBeenCalled()
  })

  it('切走再切回（A→B→A）也不算同一绑定', async () => {
    openShotSession()
    render(<StudioSessionHost />)
    act(() => useCanvasStore.getState().loadFromServer({
      canvas_id: 'canvas-2', name: '另一张', version: 1,
      viewport: { x: 0, y: 0, zoom: 1 }, nodes: [], edges: [], groups: [],
    } as never))
    act(() => useProjectStore.setState({ canvasId: 'canvas-1' }))
    act(() => useCanvasStore.setState({ canvasId: 'canvas-1' }))

    await act(async () => {
      const outcome = await lastDirector!.onExported!(frame())
      expect(outcome.ok).toBe(false)
    })
    expect(uploadImage).not.toHaveBeenCalled()
  })

  it('没有可绑定的画布或身份时拒绝打开，不留一个无守卫的工作台', () => {
    localStorage.clear()
    expect(() => openDirector3DShot(shotContext())).toThrow(/画布|身份/)
    expect(useStudioSession.getState().session).toBeNull()

    localStorage.setItem('huabu_token', jwt('u1'))
    useCanvasStore.setState({ canvasId: null })
    expect(() => openDirector3DShot(shotContext())).toThrow(/画布|身份/)
    expect(useStudioSession.getState().session).toBeNull()
  })

  it('参考身份不是素材 UUID（节点 id / 任意字符串）时拒绝打开并说明原因', () => {
    openedBinding()
    useProjectStore.setState({ canvasId: 'canvas-1' })

    expect(() => openDirector3DShot({ ...shotContext(), referenceAssetIds: [`image-${CHARACTER_ASSET}`] }))
      .toThrow(/素材 UUID/)
    expect(() => openDirector3DShot({ ...shotContext(), imageAssetId: 'asset-shot-image' }))
      .toThrow(/imageAssetId/)
    expect(useStudioSession.getState().session).toBeNull()
  })

  it('菜单打开的空导演台保持原行为：不引入新守卫', async () => {
    openStudio('director3d')
    render(<StudioSessionHost />)
    expect(lastDirector!.onExported).toBeDefined()

    act(() => useCanvasStore.setState({ canvasId: 'canvas-2' }))
    await act(async () => {
      const outcome = await lastDirector!.onExported!(frame(false))
      // 旧路径没有 guard：保持原有行为，不制造新的阻断
      expect(outcome.ok).toBe(true)
    })
    expect(uploadImage).toHaveBeenCalledTimes(1)
  })
})

describe('批量成片会话：按顺序把 seeds 交给剪辑台', () => {
  it('seeds 顺序不变，且只带 Blob/name/type/sourceAssetId', () => {
    openBatchSession(openedBinding(), 3)
    render(<StudioSessionHost />)

    expect(lastFilm).not.toBeNull()
    expect(lastFilm!.seeds?.map((item) => item.file.name)).toEqual([
      '01_shot.mp4',
      '02_shot.mp4',
      '03_shot.mp4',
    ])
    for (const item of lastFilm!.seeds!) {
      expect(Object.keys(item.file).sort()).toEqual(['blob', 'name', 'type'])
      expect(Object.keys(item).sort()).toEqual(['file', 'sourceAssetId'])
    }
    // 账号/token/服务器地址绝不进 iframe 的种子
    const dumped = JSON.stringify(lastFilm!.seeds)
    expect(dumped).not.toContain('huabu_token')
    expect(dumped).not.toContain('http')
  })

  it('带配音计划原样交给剪辑台，且计划里只有索引与展示名', () => {
    const dubbed = {
      clips: [
        { video: 0, audio: 2, label: '镜头1' },
        { video: 1, label: '镜头2' },
      ],
    }
    openFilmBatch([seed(0), seed(1), seed(2)], {
      binding: openedBinding(),
      token: 'raw-token',
      dubbed,
    })
    render(<StudioSessionHost />)
    expect(lastFilm!.dubbed).toEqual(dubbed)
    // 计划里不能夹带任何凭证/地址
    const dumped = JSON.stringify(lastFilm!.dubbed)
    expect(dumped).not.toContain('huabu_token')
    expect(dumped).not.toContain('http')
  })

  it('带字幕计划原样交给剪辑台（与配音无关，也不带凭证）', () => {
    const captions = {
      clips: [
        { video: 0, segments: ['第一句。', '第二句。'] },
        { video: 1, segments: [] },
      ],
    }
    openFilmBatch([seed(0), seed(1)], {
      binding: openedBinding(),
      token: 'raw-token',
      captions,
    })
    render(<StudioSessionHost />)
    expect(lastFilm!.captions).toEqual(captions)
    expect(lastFilm!.dubbed).toBeUndefined()
    const dumped = JSON.stringify(lastFilm!.captions)
    expect(dumped).not.toContain('huabu_token')
    expect(dumped).not.toContain('http')
    expect(dumped).not.toContain('token')
  })

  it('弹窗关闭（会话仍在）后工作台照样能导出：导出 guard 不绑定弹窗存活', async () => {
    openBatchSession(openedBinding())
    render(<StudioSessionHost />)

    await act(async () => {
      const outcome = await lastFilm!.onExported!(artifact())
      expect(outcome.ok).toBe(true)
    })
    expect(uploadVideo).toHaveBeenCalledTimes(1)
    expect(useCanvasStore.getState().nodes).toHaveLength(2)
  })
})

describe('导出回存 guard：关闭/换画布/同 sub 换 token 一律失效', () => {
  it('关闭工作台之后，迟到的导出不上传、不建节点', async () => {
    openBatchSession(openedBinding())
    const { rerender } = render(<StudioSessionHost />)
    const capturedExport = lastFilm!.onExported!

    act(() => closeStudio())
    rerender(<StudioSessionHost />)

    await act(async () => {
      const outcome = await capturedExport(artifact())
      expect(outcome.ok).toBe(false)
      expect(outcome.message).toContain('没有上传')
    })
    expect(uploadVideo).not.toHaveBeenCalled()
    expect(useCanvasStore.getState().nodes).toHaveLength(1)
  })

  it('上传期间切到另一张画布：新素材保留，但不新增节点', async () => {
    openBatchSession(openedBinding())
    render(<StudioSessionHost />)

    // 上传请求在飞的时候用户切走了画布
    uploadVideo.mockImplementation(async () => {
      useCanvasStore.setState({ canvasId: 'canvas-2' })
      return { asset_id: 'asset-uploaded', kind: 'video' }
    })

    await act(async () => {
      const outcome = await lastFilm!.onExported!(artifact())
      expect(outcome.ok).toBe(false)
      expect(outcome.assetId).toBe('asset-uploaded')
      expect(outcome.message).toContain('已上传')
      expect(outcome.message).toContain('保留')
    })
    expect(uploadVideo).toHaveBeenCalledTimes(1)
    // 画布上仍然只有原节点，新素材只是在库里
    expect(useCanvasStore.getState().nodes).toHaveLength(1)
  })

  it('切到另一张画布（含 A→B→A）后 guard 失效', async () => {
    openBatchSession(openedBinding())
    render(<StudioSessionHost />)

    // 真实切画布走 loadFromServer（画布世代 +1），不是只改 id
    act(() =>
      useCanvasStore.getState().loadFromServer({
        canvas_id: 'canvas-2', name: '另一张', version: 1,
        viewport: { x: 0, y: 0, zoom: 1 }, nodes: [], edges: [], groups: [],
      } as never),
    )
    await act(async () => {
      const outcome = await lastFilm!.onExported!(artifact())
      expect(outcome.ok).toBe(false)
    })
    expect(uploadVideo).not.toHaveBeenCalled()

    // 切回原 id 也不算同一绑定（世代已变）
    act(() => useCanvasStore.setState({ canvasId: 'canvas-1' }))
    await act(async () => {
      const outcome = await lastFilm!.onExported!(artifact())
      expect(outcome.ok).toBe(false)
    })
    expect(uploadVideo).not.toHaveBeenCalled()
  })

  it('同一 sub 在别处换了 token，导出必须失效', async () => {
    openBatchSession(openedBinding())
    render(<StudioSessionHost />)

    // 同一 sub，另一次签发的 token（原文不同、世代相同）
    localStorage.setItem('huabu_token', jwt('u1', 'rotated'))
    await act(async () => {
      const outcome = await lastFilm!.onExported!(artifact())
      expect(outcome.ok).toBe(false)
      expect(outcome.message).toContain('没有上传')
    })
    expect(uploadVideo).not.toHaveBeenCalled()
  })
})

describe('旧路径原样兼容', () => {
  it('单素材会话仍然走 StudioLauncher，且回存按旧语义直接写节点', async () => {
    openStudio('film', 'asset-single', '旧会话')
    render(<StudioSessionHost />)
    expect(lastLauncher).not.toBeNull()
    expect(lastFilm).toBeNull()

    await act(async () => {
      const outcome = await lastLauncher!.onExported!(artifact())
      expect(outcome.ok).toBe(true)
    })
    expect(uploadVideo).toHaveBeenCalledTimes(1)
    expect(useCanvasStore.getState().nodes).toHaveLength(2)
  })

  it('关闭工作台后，旧单素材路径的迟到导出仍按原行为（不做新守卫）', async () => {
    openStudio('film', 'asset-single', '旧会话')
    const { rerender } = render(<StudioSessionHost />)
    const capturedExport = lastLauncher!.onExported!
    act(() => closeStudio())
    rerender(<StudioSessionHost />)

    await act(async () => {
      const outcome = await capturedExport(artifact())
      // 旧路径没有 guard：保持原有行为，不制造新的阻断
      expect(outcome.ok).toBe(true)
    })
    expect(uploadVideo).toHaveBeenCalledTimes(1)
  })

  it('空工作台仍然直接打开编辑器，seeds 为空且回存按旧语义', async () => {
    openStudio('film')
    render(<StudioSessionHost />)
    expect(lastFilm).not.toBeNull()
    expect(lastFilm!.seeds).toEqual([])

    await act(async () => {
      const outcome = await lastFilm!.onExported!(artifact())
      expect(outcome.ok).toBe(true)
    })
    expect(uploadVideo).toHaveBeenCalledTimes(1)
  })

  it('没有会话时不渲染任何工作台', () => {
    render(<StudioSessionHost />)
    expect(lastFilm).toBeNull()
    expect(lastLauncher).toBeNull()
  })
})

describe('关闭回调按会话实例鉴权（A 的旧回调不能关掉 B）', () => {
  it('A 已关闭、B 已打开时，A 迟到的 onClose 不能把 B 关掉', () => {
    const bind = openedBinding()
    openBatchSession(bind, 1)
    const { rerender } = render(<StudioSessionHost />)
    const closeA = lastFilm!.onClose!

    act(() => closeA())
    expect(useStudioSession.getState().session).toBeNull()

    act(() => openFilmBatch([seed(5)], { binding: bind, token: jwt('u1') }))
    rerender(<StudioSessionHost />)
    const sessionB = useStudioSession.getState().session
    expect(sessionB).not.toBeNull()

    // A 的旧回调迟到（组件已换、会话已换）：B 必须原样保留
    act(() => closeA())
    expect(useStudioSession.getState().session).toBe(sessionB)
  })
})
