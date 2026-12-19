import { Profiler, useState } from 'react'

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fetchAssetBlob, generate, listModels, type ModelDto } from '@/api/client'
import { useProjectStore } from '@/project/store'
import { useCanvasStore, type CanvasGroup, type CanvasNode } from '@/store/canvas'
import { useStudioSession } from '@/studios/session'
import type { DirectorShotContext } from '@/studios/types'

import { StoryboardTableDialog } from './StoryboardTableDialog'
import { optionLabels, selectOption, selectValue } from '@/test/selectHelpers'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  fetchAssetBlob: vi.fn(),
  listModels: vi.fn(),
  generate: vi.fn(),
  saveCanvas: vi.fn(),
  getCanvas: vi.fn(),
  validateAssets: vi.fn(async () => []),
  uploadImage: vi.fn(),
  uploadAudio: vi.fn(),
  uploadVideo: vi.fn(),
  refreshBalances: vi.fn(async () => null),
}))

let identity = { server: 'http://test:8000', userId: 'user-a' }
vi.mock('@/store/identity', async (original) => ({
  ...await original<typeof import('@/store/identity')>(),
  currentIdentity: () => identity,
}))

/** 图片提示词是"统一设定 + 镜头内容"的完整保存文本，窗口里必须一字不差地展示 */
const IMG_PROMPT = '统一设定：胶片颗粒、低饱和、雨夜巷口；人物：小满，短发，深灰风衣\n'
  + '镜头：她停下脚步，把伞收了起来，雨滴顺着伞骨落下。' + '潮湿的石板路反光，远处霓虹虚化成暖色块。'.repeat(20)
const VID_PROMPT = '缓慢推进，雨水打在伞面上'

const node = (
  id: string,
  kind: CanvasNode['data']['kind'],
  patch: Partial<CanvasNode['data']> = {},
  position = { x: 0, y: 0 },
): CanvasNode => ({ id, type: kind, position, data: { kind, title: id, status: 'idle', ...patch } })

const group = (
  id: string,
  memberIds: string[],
  position = { x: 0, y: 0 },
  name = `镜头 ${id}`,
): CanvasGroup => ({ id, name, x: position.x, y: position.y, w: 420, h: 440, memberIds })

const edge = (source: string, target: string) => ({ id: `e-${source}-${target}`, source, target })

function seed(patch: {
  nodes?: CanvasNode[]
  edges?: ReturnType<typeof edge>[]
  groups?: CanvasGroup[]
  models?: ModelDto[]
} = {}) {
  const nodes = patch.nodes ?? [
    // g1：图片 + 视频（图片在上）
    node('img-1', 'image', { prompt: IMG_PROMPT, assetId: 'asset-img-1', status: 'idle' }, { x: 40, y: 520 }),
    node('vid-1', 'video', { prompt: VID_PROMPT, assetId: 'asset-vid-1', status: 'succeeded' }, { x: 480, y: 520 }),
    // g2：仅图片、位置更靠上
    node('img-2', 'image', { prompt: '镜头的图片提示词', status: 'succeeded' }, { x: 40, y: 0 }),
  ]
  const edges = patch.edges ?? [edge('img-1', 'vid-1')]
  const groups = patch.groups ?? [group('g1', ['img-1', 'vid-1'], { x: 8, y: 488 }), group('g2', ['img-2'], { x: 8, y: -32 })]
  useCanvasStore.setState({
    nodes, edges, groups, canvasId: 'canvas-1', version: 2, viewport: { x: 0, y: 0, zoom: 1 },
    dirty: false, saveStatus: 'saved', saveError: '', saveAttempts: 0, conflict: null,
    conflictBackup: null, conflictResolution: null, draftStatus: 'idle', draftError: '',
    draftOffer: null, canUndo: false, canRedo: false, clipboard: null,
    models: patch.models ?? [], modelsLoaded: false,
  })
  useCanvasStore.getState().beginSession()
  useProjectStore.setState({ canvasId: 'canvas-1', projectId: 'project' })
}

let onClose: ReturnType<typeof vi.fn>
let onReveal: ReturnType<typeof vi.fn>

function mount(ui?: React.ReactElement) {
  return render(ui ?? <StoryboardTableDialog onClose={onClose} onRevealNode={onReveal} />)
}

const promptOf = (id: string) => useCanvasStore.getState().nodes.find((n) => n.id === id)?.data.prompt

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('huabu_token', 'token-a')
  identity = { server: 'http://test:8000', userId: 'user-a' }
  onClose = vi.fn()
  onReveal = vi.fn()
  useStudioSession.setState({ session: null })
  vi.mocked(fetchAssetBlob).mockReset().mockImplementation(async (id: string) => `blob:${id}`)
  vi.mocked(listModels).mockReset().mockResolvedValue([...CATALOG])
  URL.revokeObjectURL = vi.fn()
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: vi.fn(async () => undefined) },
  })
  seed()
})

afterEach(cleanup)

describe('分镜表：派生、预览与真实状态', () => {
  it('按分组位置稳定排序，列出序号与镜头名', () => {
    mount()
    const rows = screen.getAllByRole('row').slice(1) // 去掉表头
    expect(rows[0]).toHaveAttribute('data-testid', 'sbt-row-g2')
    expect(rows[1]).toHaveAttribute('data-testid', 'sbt-row-g1')
    expect(within(rows[0]).getByText('镜头 g2')).toBeInTheDocument()
    expect(within(rows[0]).getByText('#1 · 图片节点')).toBeInTheDocument()
    expect(screen.getByTestId('sbt-summary')).toHaveTextContent('共 2 个镜头')
  })

  it('预览走鉴权读取的 blob URL，idle+素材说「已导入」', async () => {
    mount()
    const image = await screen.findByTestId('sbt-preview-image-g1')
    expect(image).toHaveAttribute('src', 'blob:asset-img-1')
    await waitFor(() => expect(fetchAssetBlob).toHaveBeenCalledWith('asset-img-1'))
    expect(screen.getByTestId('sbt-status-image-g1')).toHaveTextContent('已导入')
    expect(screen.getByTestId('sbt-status-video-g1')).toHaveTextContent('已生成')
  })

  it('排队/生成中即使有旧素材也显示真实状态，旧图仍可预览', async () => {
    seed({
      nodes: [
        node('img-1', 'image', { prompt: IMG_PROMPT, assetId: 'asset-img-1', status: 'idle' }, { x: 40, y: 520 }),
        node('vid-1', 'video', { prompt: VID_PROMPT, assetId: 'asset-vid-1', status: 'running', taskId: 't-1' }, { x: 480, y: 520 }),
        node('img-2', 'image', { prompt: '镜头的图片提示词', status: 'succeeded' }, { x: 40, y: 0 }),
      ],
    })
    mount()
    expect(screen.getByTestId('sbt-status-video-g1')).toHaveTextContent('生成中')
    const video = await screen.findByTestId('sbt-preview-video-g1')
    expect(video).toHaveAttribute('src', 'blob:asset-vid-1')
  })

  it('succeeded 但没有产物时如实说「无产物」', () => {
    mount()
    expect(screen.getByTestId('sbt-status-image-g2')).toHaveTextContent('无产物')
  })

  it('没有视频节点的镜头给出占位，视频提示词不可编辑', () => {
    mount()
    expect(screen.getByTestId('sbt-preview-video-none-g2')).toHaveTextContent('无视频节点')
    fireEvent.click(screen.getByTestId('sbt-edit-g2'))
    expect(screen.getByTestId('sbt-prompt-video')).toBeDisabled()
  })

  it('画布上没有可用镜头时说明先用分镜创作', () => {
    seed({ nodes: [node('img-1', 'image')], edges: [], groups: [] })
    mount()
    expect(screen.getByTestId('sbt-empty')).toHaveTextContent('分镜创作')
    expect(screen.getByTestId('sbt-summary')).toHaveTextContent('共 0 个镜头')
  })

  it('歧义分组进入跳过列表并写明原因', () => {
    seed({ nodes: [node('i1', 'image'), node('i2', 'image')], edges: [], groups: [group('gx', ['i1', 'i2'])] })
    mount()
    expect(screen.getByTestId('sbt-skipped-gx')).toHaveTextContent('图片节点')
    expect(screen.getByTestId('sbt-summary')).toHaveTextContent('跳过 1 个分组')
  })
})

describe('分镜表：在 3D 导演台打开', () => {
  // 素材库里的真实 id 是 UUID：导演台的参考身份校验只认这个形态
  const SHOT_IMAGE = '11111111-1111-4111-8111-111111111111'
  const CHARACTER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

  function seedDirectorShot(imageAssetId = SHOT_IMAGE, refAssetIds: string[] = [CHARACTER]) {
    seed({
      nodes: [
        node('img-1', 'image', {
          prompt: IMG_PROMPT,
          assetId: imageAssetId,
          refAssetIds,
          status: 'idle',
        }, { x: 40, y: 520 }),
        node('vid-1', 'video', { prompt: VID_PROMPT, assetId: 'asset-vid-1', status: 'succeeded' }, { x: 480, y: 520 }),
      ],
      groups: [group('g1', ['img-1', 'vid-1'])],
    })
  }

  it('合法镜头冻结完整 shot context 与打开时的画布绑定，不伪造素材、不改分镜、不触发生成', () => {
    seedDirectorShot()
    const beforeNodes = useCanvasStore.getState().nodes
    const beforeGroups = useCanvasStore.getState().groups
    mount()
    vi.mocked(generate).mockClear()

    fireEvent.click(screen.getByTestId('sbt-director-open-g1'))

    const session = useStudioSession.getState().session as {
      shotContext?: DirectorShotContext
      kind?: string
      seeds?: unknown
      assetId?: string
      binding?: unknown
    }
    expect(session.kind).toBe('director3d')
    expect(session.seeds).toBeUndefined()
    expect(session.assetId).toBeUndefined()
    expect(session.shotContext).toEqual({
      shotId: 'g1',
      groupId: 'g1',
      title: '镜头 g1',
      intent: IMG_PROMPT,
      videoPrompt: VID_PROMPT,
      imageAssetId: SHOT_IMAGE,
      referenceAssetIds: [CHARACTER],
    })
    expect(JSON.stringify(session.shotContext)).not.toContain('blob')
    // 参考帧要回存成这张画布的新节点：会话带着打开那一刻的画布绑定
    expect(session.binding).toMatchObject({ canvasId: 'canvas-1' })
    expect(useCanvasStore.getState().nodes).toEqual(beforeNodes)
    expect(useCanvasStore.getState().groups).toEqual(beforeGroups)
    expect(generate).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('参考身份不是素材 UUID（例如节点 id）时拒绝打开，并说明原因', () => {
    seedDirectorShot(SHOT_IMAGE, [`image-${CHARACTER}`])
    mount()

    fireEvent.click(screen.getByTestId('sbt-director-open-g1'))

    expect(screen.getByTestId('sbt-error')).toHaveTextContent('素材 UUID')
    expect(useStudioSession.getState().session).toBeNull()
    expect(onClose).not.toHaveBeenCalled()
  })
  // 画布/身份丢失时不在这里测：分镜表自己的 contextLost 守卫会先强制关窗，
  // openDirector3DShot 的绑定检查是第二道防线，见 studios/__tests__/sessionHost.test.tsx。

  it('空分镜不显示导演台动作，也不伪造会话内容', () => {
    seed({ nodes: [], edges: [], groups: [] })
    mount()
    expect(screen.queryByTestId(/sbt-director-open-/)).not.toBeInTheDocument()
    expect(useStudioSession.getState().session).toBeNull()
  })

  it('点击时分组已失效则明确报错，不打开导演台', () => {
    mount()
    const current = useCanvasStore.getState()
    const staleRead = vi.spyOn(useCanvasStore, 'getState').mockReturnValue({ ...current, groups: [] })

    try {
      fireEvent.click(screen.getByTestId('sbt-director-open-g1'))
    } finally {
      staleRead.mockRestore()
    }

    expect(screen.getByTestId('sbt-error')).toHaveTextContent('镜头分组已失效')
    expect(useStudioSession.getState().session).toBeNull()
    expect(onClose).not.toHaveBeenCalled()
  })
})

describe('分镜表：编辑、原子保存与草稿保护', () => {
  it('编辑器里的图片提示词是完整已保存内容（不截断、不拆统一设定）', () => {
    mount()
    fireEvent.click(screen.getByTestId('sbt-edit-g1'))
    const image = screen.getByTestId('sbt-prompt-image') as HTMLTextAreaElement
    const video = screen.getByTestId('sbt-prompt-video') as HTMLTextAreaElement
    expect(image.value).toBe(IMG_PROMPT)
    expect(video.value).toBe(VID_PROMPT)
  })

  it('保存两个提示词：一次撤销同时退回两处', () => {
    mount()
    fireEvent.click(screen.getByTestId('sbt-edit-g1'))
    fireEvent.change(screen.getByTestId('sbt-prompt-image'), { target: { value: '新的图片提示词' } })
    fireEvent.change(screen.getByTestId('sbt-prompt-video'), { target: { value: '新的视频提示词' } })
    fireEvent.click(screen.getByTestId('sbt-save'))

    expect(promptOf('img-1')).toBe('新的图片提示词')
    expect(promptOf('vid-1')).toBe('新的视频提示词')
    expect(screen.getByTestId('sbt-notice')).toHaveTextContent('已保存')
    // 编辑器里的基线跟着更新：不会因为"外部改过"把刚保存的内容判成冲突
    expect(screen.getByTestId('sbt-save')).toBeEnabled()

    act(() => useCanvasStore.getState().undo())
    expect(promptOf('img-1')).toBe(IMG_PROMPT)
    expect(promptOf('vid-1')).toBe(VID_PROMPT)
    act(() => useCanvasStore.getState().redo())
    expect(promptOf('img-1')).toBe('新的图片提示词')
  })

  it('提示词没有变化时不写、也不产生历史', () => {
    mount()
    fireEvent.click(screen.getByTestId('sbt-edit-g1'))
    fireEvent.click(screen.getByTestId('sbt-save'))
    expect(screen.getByTestId('sbt-notice')).toHaveTextContent('没有变化')
    expect(useCanvasStore.getState().canUndo).toBe(false)
  })

  it('外部改过之后保存被拒：草稿保留、目标内容不被覆盖', () => {
    mount()
    fireEvent.click(screen.getByTestId('sbt-edit-g1'))
    fireEvent.change(screen.getByTestId('sbt-prompt-image'), { target: { value: '我的草稿' } })
    // 别处（节点面板/另一个窗口）改了同一个 prompt
    act(() => {
      useCanvasStore.setState((s) => ({
        nodes: s.nodes.map((n) => (n.id === 'img-1' ? { ...n, data: { ...n.data, prompt: '别处刚改过' } } : n)),
      }))
    })
    fireEvent.click(screen.getByTestId('sbt-save'))

    expect(screen.getByTestId('sbt-error')).toHaveTextContent('别处')
    expect((screen.getByTestId('sbt-prompt-image') as HTMLTextAreaElement).value).toBe('我的草稿')
    expect(promptOf('img-1')).toBe('别处刚改过')
  })

  it('忙碌的镜头禁用保存并说明原因', () => {
    seed({
      nodes: [
        node('img-1', 'image', { prompt: IMG_PROMPT, assetId: 'asset-img-1', status: 'running', taskId: 't-1' }, { x: 40, y: 520 }),
        node('vid-1', 'video', { prompt: VID_PROMPT, assetId: 'asset-vid-1', status: 'succeeded' }, { x: 480, y: 520 }),
        node('img-2', 'image', { prompt: '镜头的图片提示词', status: 'succeeded' }, { x: 40, y: 0 }),
      ],
    })
    mount()
    fireEvent.click(screen.getByTestId('sbt-edit-g1'))
    expect(screen.getByTestId('sbt-save')).toBeDisabled()
    expect(screen.getByTestId('sbt-busy')).toHaveTextContent('正在生成')
  })

  it('切到另一镜时先确认；继续编辑保留草稿，放弃后切换', () => {
    mount()
    fireEvent.click(screen.getByTestId('sbt-edit-g1'))
    fireEvent.change(screen.getByTestId('sbt-prompt-image'), { target: { value: '未保存的草稿' } })

    fireEvent.click(screen.getByTestId('sbt-edit-g2'))
    expect(screen.getByTestId('sbt-discard')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('sbt-discard-cancel'))
    expect(screen.getByTestId('sbt-editor-title')).toHaveTextContent('镜头 g1')
    expect((screen.getByTestId('sbt-prompt-image') as HTMLTextAreaElement).value).toBe('未保存的草稿')

    fireEvent.click(screen.getByTestId('sbt-edit-g2'))
    fireEvent.click(screen.getByTestId('sbt-discard-confirm'))
    expect(screen.getByTestId('sbt-editor-title')).toHaveTextContent('镜头 g2')
    expect(promptOf('img-1')).toBe(IMG_PROMPT)
  })

  it('取消在草稿未保存时同样先确认，且从不写入', () => {
    mount()
    fireEvent.click(screen.getByTestId('sbt-edit-g1'))
    fireEvent.change(screen.getByTestId('sbt-prompt-video'), { target: { value: '临时改动' } })
    fireEvent.click(screen.getByTestId('sbt-cancel'))
    expect(screen.getByTestId('sbt-discard')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('sbt-discard-confirm'))
    expect(screen.queryByTestId('sbt-editor')).not.toBeInTheDocument()
    expect(promptOf('vid-1')).toBe(VID_PROMPT)
  })

  it('关闭窗口在有草稿时先确认；放弃后才真正关闭', () => {
    mount()
    fireEvent.click(screen.getByTestId('sbt-edit-g1'))
    fireEvent.change(screen.getByTestId('sbt-prompt-image'), { target: { value: '未保存' } })
    fireEvent.click(screen.getByTestId('sbt-close'))
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('sbt-discard-confirm'))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('定位：有草稿先确认，放弃后回调图片节点并关闭', () => {
    mount()
    fireEvent.click(screen.getByTestId('sbt-edit-g1'))
    fireEvent.change(screen.getByTestId('sbt-prompt-image'), { target: { value: '未保存' } })
    fireEvent.click(screen.getByTestId('sbt-editor-reveal'))
    expect(onReveal).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('sbt-discard-confirm'))
    expect(onReveal).toHaveBeenCalledWith('img-1')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('行内定位不需要关闭编辑器也不写任何东西', () => {
    mount()
    fireEvent.click(screen.getByTestId('sbt-reveal-g2'))
    expect(onReveal).toHaveBeenCalledWith('img-2')
    expect(promptOf('img-2')).toBe('镜头的图片提示词')
  })
})

describe('分镜表：外部歧义导致的孤立草稿', () => {
  it('镜头被另一个分组认领后：草稿保留、显示冲突、保存不可用、可以复制或取消', async () => {
    mount()
    fireEvent.click(screen.getByTestId('sbt-edit-g1'))
    fireEvent.change(screen.getByTestId('sbt-prompt-image'), { target: { value: '孤立草稿' } })

    // 外部新增分组认领同一个图片节点：g1 从此是歧义分组，不会再出现在表里
    act(() => {
      useCanvasStore.setState((s) => ({ groups: [...s.groups, group('g9', ['img-1'])] }))
    })

    expect(screen.getByTestId('sbt-orphan')).toHaveTextContent('不在画布上')
    expect((screen.getByTestId('sbt-prompt-image') as HTMLTextAreaElement).value).toBe('孤立草稿')
    expect(screen.queryByTestId('sbt-save')).not.toBeInTheDocument()
    expect(screen.queryByTestId('sbt-editor-reveal')).not.toBeInTheDocument()
    expect(promptOf('img-1')).toBe(IMG_PROMPT)

    fireEvent.click(screen.getByTestId('sbt-copy-draft'))
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledTimes(1))
    expect(vi.mocked(navigator.clipboard.writeText).mock.calls[0][0]).toContain('孤立草稿')

    fireEvent.click(screen.getByTestId('sbt-cancel'))
    fireEvent.click(screen.getByTestId('sbt-discard-confirm'))
    expect(screen.queryByTestId('sbt-editor')).not.toBeInTheDocument()
    expect(promptOf('img-1')).toBe(IMG_PROMPT)
  })

  it('镜头消失且没有草稿时自动退出编辑并说明，不留一个写不回去的空编辑器', () => {
    mount()
    fireEvent.click(screen.getByTestId('sbt-edit-g1'))
    act(() => {
      useCanvasStore.setState((s) => ({ groups: s.groups.filter((g) => g.id !== 'g1') }))
    })
    expect(screen.queryByTestId('sbt-editor')).not.toBeInTheDocument()
    expect(screen.getByTestId('sbt-error')).toHaveTextContent('不在画布上')
  })
})

describe('分镜表：本机 token 被替换（没有触发重渲染）时的身份边界', () => {
  it('直接点保存：零写入，并强制关闭', () => {
    mount()
    fireEvent.click(screen.getByTestId('sbt-edit-g1'))
    fireEvent.change(screen.getByTestId('sbt-prompt-image'), { target: { value: '旧身份下的草稿' } })
    // 另一个标签页同账号重新登录：只换本机 token，不会让这里重新渲染
    localStorage.setItem('huabu_token', 'token-b')

    fireEvent.click(screen.getByTestId('sbt-save'))

    expect(promptOf('img-1')).toBe(IMG_PROMPT)
    expect(promptOf('vid-1')).toBe(VID_PROMPT)
    expect(useCanvasStore.getState().canUndo).toBe(false)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('确认放弃后定位：不定位、零写入，直接关闭', () => {
    mount()
    fireEvent.click(screen.getByTestId('sbt-edit-g1'))
    fireEvent.change(screen.getByTestId('sbt-prompt-image'), { target: { value: '旧身份下的草稿' } })
    fireEvent.click(screen.getByTestId('sbt-editor-reveal'))
    expect(screen.getByTestId('sbt-discard')).toBeInTheDocument()
    localStorage.setItem('huabu_token', 'token-b')

    fireEvent.click(screen.getByTestId('sbt-discard-confirm'))

    expect(onReveal).not.toHaveBeenCalled()
    expect(promptOf('img-1')).toBe(IMG_PROMPT)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('行内定位：不定位，直接关闭', () => {
    mount()
    localStorage.setItem('huabu_token', 'token-b')
    fireEvent.click(screen.getByTestId('sbt-reveal-g2'))
    expect(onReveal).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('点关闭：只关闭，不触发任何写入或定位', () => {
    mount()
    localStorage.setItem('huabu_token', 'token-b')
    fireEvent.click(screen.getByTestId('sbt-close'))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onReveal).not.toHaveBeenCalled()
    expect(useCanvasStore.getState().canUndo).toBe(false)
  })
})

describe('分镜表：渲染收敛与焦点', () => {
  it('打开编辑器后渲染收敛，不会无限重渲染', async () => {
    const errors: unknown[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((...args) => { errors.push(args) })
    let commits = 0
    mount(
      <Profiler id="sbt" onRender={() => { commits += 1 }}>
        <StoryboardTableDialog onClose={onClose} onRevealNode={onReveal} />
      </Profiler>,
    )
    await waitFor(() => expect(fetchAssetBlob).toHaveBeenCalled())
    fireEvent.click(screen.getByTestId('sbt-edit-g1'))
    const afterOpen = commits
    await act(async () => {
      await Promise.resolve()
      await new Promise((resolve) => setTimeout(resolve, 60))
    })
    // 允许预览落定的少量提交，但绝不允许"更新 → 再更新"的滚动
    expect(commits - afterOpen).toBeLessThanOrEqual(4)
    expect(errors.join('\n')).not.toContain('Maximum update depth')
    expect(screen.getByTestId('sbt-prompt-image')).toHaveValue(IMG_PROMPT)
    spy.mockRestore()
  })

  it('焦点陷阱：初始在面板，Shift+Tab 落到最后一个控件，Tab 回到第一个；关闭后回到入口', () => {
    const entry = document.createElement('button')
    entry.textContent = '打开分镜表'
    document.body.appendChild(entry)
    entry.focus()

    function Harness() {
      const [open, setOpen] = useState(true)
      return open
        ? (
          <StoryboardTableDialog
            onClose={() => { onClose(); setOpen(false) }}
            onRevealNode={onReveal}
          />
        )
        : <div>已关闭</div>
    }
    render(<Harness />)

    const panel = screen.getByTestId('storyboard-table')
    expect(document.activeElement).toBe(panel)

    const focusables = Array.from(panel.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), '
        + 'textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ))
    fireEvent.keyDown(panel, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(focusables[focusables.length - 1])

    fireEvent.keyDown(focusables[focusables.length - 1], { key: 'Tab' })
    expect(document.activeElement).toBe(focusables[0])

    fireEvent.click(screen.getByTestId('sbt-close'))
    expect(onClose).toHaveBeenCalledTimes(1)
    return waitFor(() => expect(document.activeElement).toBe(entry))
  })

  it('同一画布刷新（世代变了）时也强制关闭，不把草稿写回刷新后的图', () => {
    mount()
    fireEvent.click(screen.getByTestId('sbt-edit-g1'))
    fireEvent.change(screen.getByTestId('sbt-prompt-image'), { target: { value: '刷新前的草稿' } })

    act(() => {
      useCanvasStore.getState().loadFromServer({
        canvas_id: 'canvas-1', name: '画布', version: 9,
        viewport: { x: 0, y: 0, zoom: 1 },
        nodes: [{
          id: 'img-1', kind: 'image', title: 'img-1', x: 40, y: 520, status: 'idle',
          params: { prompt: '刷新后的提示词' }, asset_id: 'asset-img-1',
        }],
        edges: [],
        groups: [{ id: 'g1', name: '镜头 g1', x: 8, y: 488, w: 420, h: 440, member_ids: ['img-1'] }],
      } as never)
    })

    expect(onClose).toHaveBeenCalledTimes(1)
    expect(promptOf('img-1')).toBe('刷新后的提示词')
  })

  it('Esc 关闭窗口（没有草稿时直接关）', () => {
    mount()
    fireEvent.keyDown(screen.getByTestId('storyboard-table'), { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('切画布（导航目标先变）时强制关闭，不把草稿写过去', () => {
    mount()
    fireEvent.click(screen.getByTestId('sbt-edit-g1'))
    fireEvent.change(screen.getByTestId('sbt-prompt-image'), { target: { value: '未保存' } })
    act(() => { useProjectStore.setState({ canvasId: 'canvas-2' }) })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(promptOf('img-1')).toBe(IMG_PROMPT)
  })
})

// ---------------------------------------------------------------------------
// R8 分镜配音
// ---------------------------------------------------------------------------

const CATALOG: ModelDto[] = [
  {
    id: 'aud-a', provider: 'mock', display_name: '旁白模型', kind: 'audio',
    credit_rate: 2, supports_reference: false,
    voices: [{ id: 'v-calm', label: '沉稳' }, { id: 'v-bright', label: '清亮' }],
  },
  { id: 'aud-b', provider: 'mock', display_name: '便宜配音', kind: 'audio', credit_rate: 1, supports_reference: false },
]

const AUD_TEXT = '雨停之前，你先别走。'
const audNode = (patch: Partial<CanvasNode['data']> = {}, position = { x: 880, y: 520 }) =>
  node('aud-1', 'audio', { prompt: AUD_TEXT, modelId: 'aud-a', voice: 'v-calm', ...patch }, position)

/** 一镜带配音（含真实产物）：用来验证展示、定位、试听与"原有提示词仍可编辑" */
function seedWithAudio(patch: Partial<CanvasNode['data']> = {}) {
  seed({
    nodes: [
      node('img-1', 'image', { prompt: IMG_PROMPT, assetId: 'asset-img-1', modelId: 'image-model' }, { x: 40, y: 520 }),
      node('vid-1', 'video', { prompt: VID_PROMPT, assetId: 'asset-vid-1', modelId: 'video-model' }, { x: 480, y: 520 }),
      audNode(patch),
    ],
    groups: [group('g1', ['img-1', 'vid-1', 'aud-1'], { x: 8, y: 488 })],
    models: CATALOG,
  })
}

const audioData = () => useCanvasStore.getState().nodes.filter((n) => n.data.kind === 'audio')

async function openDubbing(groupId = 'g1') {
  fireEvent.click(screen.getByTestId(`sbt-dub-add-${groupId}`))
  await waitFor(() => expect(screen.getByTestId('sbt-dubbing')).toBeInTheDocument())
  return screen.getByTestId('sbt-dubbing')
}

describe('分镜配音：表内展示真实台词/模型音色/状态', () => {
  it('已有配音：显示节点上的真实台词、模型与音色、真实状态', () => {
    seedWithAudio({ assetId: 'asset-aud-1' })
    mount()
    expect(screen.getByTestId('sbt-dub-text-g1')).toHaveTextContent(AUD_TEXT)
    expect(screen.getByTestId('sbt-dub-model-g1')).toHaveTextContent('旁白模型')
    expect(screen.getByTestId('sbt-dub-model-g1')).toHaveTextContent('沉稳')
    expect(screen.getByTestId('sbt-dub-status-g1')).toHaveTextContent('已有音频')
    // 没有"添加配音"的入口：不允许出现第二份台词来源
    expect(screen.queryByTestId('sbt-dub-add-g1')).not.toBeInTheDocument()
  })

  it('有产物时明确说这是已有音频、不保证对应当前台词；没有产物不这么说', () => {
    seedWithAudio({ assetId: 'asset-aud-1' })
    mount()
    expect(screen.getByTestId('sbt-dub-note-g1')).toHaveTextContent('已有音频')
    expect(screen.getByTestId('sbt-dub-note-g1')).toHaveTextContent('台词')
    cleanup()

    seedWithAudio()
    mount()
    expect(screen.queryByTestId('sbt-dub-note-g1')).not.toBeInTheDocument()
  })

  it('排队/生成中保留真实状态，不因为旧台词就谎称完成', () => {
    seedWithAudio({ status: 'running', taskId: 'task-aud' })
    mount()
    expect(screen.getByTestId('sbt-dub-status-g1')).toHaveTextContent('生成中')
  })

  it('没有配音的镜头显示「无配音」和「添加配音」，原提示词编辑照旧', () => {
    mount()
    expect(screen.getByTestId('sbt-dub-none-g1')).toHaveTextContent('无配音')
    expect(screen.getByTestId('sbt-dub-add-g1')).toBeEnabled()
    fireEvent.click(screen.getByTestId('sbt-edit-g1'))
    expect(screen.getByTestId('sbt-prompt-image')).toHaveValue(IMG_PROMPT)
  })

  it('带配音的镜头仍然出现在表里，原双提示词编辑保存照常工作（成员快照含 audio）', () => {
    seedWithAudio()
    mount()
    expect(screen.getByTestId('sbt-row-g1')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('sbt-edit-g1'))
    fireEvent.change(screen.getByTestId('sbt-prompt-image'), { target: { value: '改过的图片提示词' } })
    fireEvent.click(screen.getByTestId('sbt-save'))

    expect(promptOf('img-1')).toBe('改过的图片提示词')
    expect(screen.getByTestId('sbt-notice')).toHaveTextContent('已保存')
    // 镜头没有因为多了 audio 而从表里消失，配音节点也一个字段都没动
    expect(screen.getByTestId('sbt-row-g1')).toBeInTheDocument()
    expect(audioData()[0].data).toMatchObject({ prompt: AUD_TEXT, modelId: 'aud-a', voice: 'v-calm' })
  })
})

describe('分镜配音：添加面板', () => {
  it('打开面板：列出真实 audio 模型与价格、合法音色，并明确「添加不扣费」', async () => {
    mount()
    await openDubbing()

    const options = optionLabels('sbt-dub-model')
    expect(options).toEqual(['便宜配音 · 1付费积分', '旁白模型 · 2付费积分'])
    // 默认落在最便宜的模型上；它没有音色列表 → 不显示音色选择（不编造）
    expect(selectValue('sbt-dub-model')).toBe('aud-b')
    expect(screen.queryByTestId('sbt-dub-voice')).not.toBeInTheDocument()

    selectOption('sbt-dub-model', 'aud-a')
    expect(selectValue('sbt-dub-voice')).toBe('v-calm')
    expect(optionLabels('sbt-dub-voice')).toEqual(['沉稳', '清亮'])

    expect(screen.getByTestId('sbt-dub-hint')).toHaveTextContent('不扣费')
    expect(screen.getByTestId('sbt-dub-hint')).toHaveTextContent('音频节点')
  })

  it('空台词不能提交；写了台词后可以添加，节点出现在这一镜里', async () => {
    mount()
    await openDubbing()
    expect(screen.getByTestId('sbt-dub-save')).toBeDisabled()

    fireEvent.change(screen.getByTestId('sbt-dub-text'), { target: { value: AUD_TEXT } })
    fireEvent.change(screen.getByTestId('sbt-dub-speaker'), { target: { value: '小满' } })
    await waitFor(() => expect(screen.getByTestId('sbt-dub-save')).toBeEnabled())
    fireEvent.click(screen.getByTestId('sbt-dub-save'))

    await waitFor(() => expect(audioData()).toHaveLength(1))
    const added = audioData()[0]
    expect(added.data).toMatchObject({
      prompt: AUD_TEXT, modelId: 'aud-b', title: '小满 · 配音', status: 'idle',
    })
    expect(useCanvasStore.getState().groups[0].memberIds).toContain(added.id)
    expect(screen.getByTestId('sbt-notice')).toHaveTextContent('已添加配音')
    expect(screen.getByTestId('sbt-notice')).toHaveTextContent('未扣费')
    // 行内立刻改成"已有配音"，不再提供添加按钮
    expect(screen.getByTestId('sbt-dub-text-g1')).toHaveTextContent(AUD_TEXT)
    expect(screen.queryByTestId('sbt-dub-add-g1')).not.toBeInTheDocument()

    act(() => useCanvasStore.getState().undo())
    expect(audioData()).toHaveLength(0)
    expect(useCanvasStore.getState().groups[0].memberIds).toEqual(['img-1', 'vid-1'])
  })

  it('台词超过 2000 码点：显示计数与原因，按钮禁用', async () => {
    mount()
    await openDubbing()
    fireEvent.change(screen.getByTestId('sbt-dub-text'), { target: { value: '台'.repeat(2001) } })
    expect(screen.getByTestId('sbt-dub-count')).toHaveTextContent('2001/2000')
    expect(screen.getByTestId('sbt-dub-text-error')).toHaveTextContent('2000')
    expect(screen.getByTestId('sbt-dub-save')).toBeDisabled()
    expect(audioData()).toHaveLength(0)
  })

  it('说话人按 40 码点裁剪，且不会混进台词', async () => {
    mount()
    await openDubbing()
    fireEvent.change(screen.getByTestId('sbt-dub-text'), { target: { value: AUD_TEXT } })
    fireEvent.change(screen.getByTestId('sbt-dub-speaker'), { target: { value: '配'.repeat(45) } })
    expect((screen.getByTestId('sbt-dub-speaker') as HTMLInputElement).value).toHaveLength(40)
  })

  it('目录里没有任何 audio 模型：如实说没有，不能提交', async () => {
    vi.mocked(listModels).mockResolvedValue([CATALOG[2] ?? { id: 'img', provider: 'mock', display_name: '图', kind: 'image', credit_rate: 1, supports_reference: true }])
    mount()
    await openDubbing()
    await waitFor(() => expect(screen.getByTestId('sbt-dub-no-model')).toBeInTheDocument())
    fireEvent.change(screen.getByTestId('sbt-dub-text'), { target: { value: AUD_TEXT } })
    expect(screen.getByTestId('sbt-dub-save')).toBeDisabled()
  })

  it('已有配音的镜头不能从表内再打开添加面板', () => {
    seedWithAudio()
    mount()
    expect(screen.queryByTestId('sbt-dub-add-g1')).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId('sbt-dub-reveal-g1'))
    expect(onReveal).toHaveBeenCalledWith('aud-1')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('提示词编辑与配音草稿互斥：互相切换时先按脏草稿规则确认', async () => {
    mount()
    fireEvent.click(screen.getByTestId('sbt-edit-g1'))
    expect(screen.getByTestId('sbt-editor')).toBeInTheDocument()
    await openDubbing()
    expect(screen.queryByTestId('sbt-editor')).not.toBeInTheDocument()

    // 配音草稿有内容时切回提示词编辑：先确认
    fireEvent.change(screen.getByTestId('sbt-dub-text'), { target: { value: '草稿台词' } })
    fireEvent.click(screen.getByTestId('sbt-edit-g1'))
    expect(screen.getByTestId('sbt-discard')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('sbt-discard-cancel'))
    expect(screen.getByTestId('sbt-dubbing')).toBeInTheDocument()
    expect((screen.getByTestId('sbt-dub-text') as HTMLTextAreaElement).value).toBe('草稿台词')

    fireEvent.click(screen.getByTestId('sbt-edit-g1'))
    fireEvent.click(screen.getByTestId('sbt-discard-confirm'))
    expect(screen.getByTestId('sbt-editor')).toBeInTheDocument()
    expect(screen.queryByTestId('sbt-dubbing')).not.toBeInTheDocument()
    expect(audioData()).toHaveLength(0)
  })

  it('关闭窗口时有配音草稿先确认；继续编辑保留、放弃后关闭且零写入', async () => {
    mount()
    await openDubbing()
    fireEvent.change(screen.getByTestId('sbt-dub-text'), { target: { value: '没保存的台词' } })
    fireEvent.click(screen.getByTestId('sbt-close'))
    expect(screen.getByTestId('sbt-discard')).toHaveTextContent('配音草稿')
    fireEvent.click(screen.getByTestId('sbt-discard-cancel'))
    expect((screen.getByTestId('sbt-dub-text') as HTMLTextAreaElement).value).toBe('没保存的台词')

    fireEvent.click(screen.getByTestId('sbt-close'))
    fireEvent.click(screen.getByTestId('sbt-discard-confirm'))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(audioData()).toHaveLength(0)
  })

  it('镜头在编辑期间消失：草稿保留成孤立草稿，可复制、不能写错镜头', async () => {
    mount()
    await openDubbing()
    fireEvent.change(screen.getByTestId('sbt-dub-text'), { target: { value: '孤立台词' } })

    act(() => {
      useCanvasStore.setState((s) => ({ groups: s.groups.filter((g) => g.id !== 'g1') }))
    })

    expect(screen.getByTestId('sbt-dub-orphan')).toBeInTheDocument()
    expect(screen.queryByTestId('sbt-dub-save')).not.toBeInTheDocument()
    expect((screen.getByTestId('sbt-dub-text') as HTMLTextAreaElement).value).toBe('孤立台词')

    fireEvent.click(screen.getByTestId('sbt-dub-copy'))
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledTimes(1))
    expect(vi.mocked(navigator.clipboard.writeText).mock.calls[0][0]).toContain('孤立台词')
    expect(audioData()).toHaveLength(0)
  })

  it('别处刚给这一镜加了配音：面板提示重复并禁用保存，不创建第二份', async () => {
    mount()
    await openDubbing()
    fireEvent.change(screen.getByTestId('sbt-dub-text'), { target: { value: '台词' } })

    act(() => {
      const extra = audNode({ prompt: '别处的台词' })
      useCanvasStore.setState((s) => ({
        nodes: [...s.nodes, extra],
        groups: s.groups.map((g) => (g.id === 'g1' ? { ...g, memberIds: [...g.memberIds, extra.id] } : g)),
      }))
    })

    expect(screen.getByTestId('sbt-dub-duplicate')).toBeInTheDocument()
    expect(screen.getByTestId('sbt-dub-save')).toBeDisabled()
    expect(audioData()).toHaveLength(1)
  })

  it('成员在编辑期间变了：保存被拒、原因如实显示、草稿保留', async () => {
    mount()
    await openDubbing()
    fireEvent.change(screen.getByTestId('sbt-dub-text'), { target: { value: '草稿台词' } })
    act(() => {
      useCanvasStore.setState((s) => ({
        groups: s.groups.map((g) => (g.id === 'g1' ? { ...g, memberIds: ['img-1'] } : g)),
      }))
    })
    await waitFor(() => expect(screen.getByTestId('sbt-dub-save')).toBeEnabled())
    fireEvent.click(screen.getByTestId('sbt-dub-save'))
    await waitFor(() => expect(screen.getByTestId('sbt-error')).toHaveTextContent('分组成员已变化'))
    expect(audioData()).toHaveLength(0)
    expect((screen.getByTestId('sbt-dub-text') as HTMLTextAreaElement).value).toBe('草稿台词')
  })
})

describe('分镜配音：试听按需、只有一个播放器', () => {
  it('点试听才取音频；同时只有一个播放器；收起后释放 URL', async () => {
    seedWithAudio({ assetId: 'asset-aud-1' })
    mount()
    expect(vi.mocked(fetchAssetBlob)).not.toHaveBeenCalledWith('asset-aud-1')

    fireEvent.click(screen.getByTestId('sbt-dub-audition-g1'))
    const player = await screen.findByTestId('sbt-dub-player-g1')
    expect(player.tagName).toBe('AUDIO')
    expect(player).toHaveAttribute('src', 'blob:asset-aud-1')
    expect(document.querySelectorAll('audio[controls]')).toHaveLength(1)

    fireEvent.click(screen.getByTestId('sbt-dub-audition-g1'))
    await waitFor(() => expect(screen.queryByTestId('sbt-dub-player-g1')).not.toBeInTheDocument())
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:asset-aud-1')
    expect(document.querySelectorAll('audio[controls]')).toHaveLength(0)
  })

  it('没有产物的配音不提供试听（不能谎称有音频可听）', () => {
    seedWithAudio()
    mount()
    expect(screen.queryByTestId('sbt-dub-audition-g1')).not.toBeInTheDocument()
  })

  it('焦点陷阱把原生播放控件算在窗口内：Tab 从播放器走到下一个控件，不会漏出去', async () => {
    seedWithAudio({ assetId: 'asset-aud-1' })
    mount()
    fireEvent.click(screen.getByTestId('sbt-dub-audition-g1'))
    const player = await screen.findByTestId('sbt-dub-player-g1')

    const panel = screen.getByTestId('storyboard-table')
    const focusables = Array.from(panel.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), '
        + 'textarea:not([disabled]), audio[controls], [tabindex]:not([tabindex="-1"])',
    ))
    expect(focusables).toContain(player)

    player.focus()
    expect(document.activeElement).toBe(player)
    // 从最后一个控件 Tab 回第一个：焦点始终在窗口内
    const last = focusables[focusables.length - 1]
    last.focus()
    fireEvent.keyDown(last, { key: 'Tab' })
    expect(document.activeElement).toBe(focusables[0])
  })
})

describe('分镜配音：迟到的目录与父级重渲染', () => {
  it('保存 fresh 目录还在飞时身份失效：零写入并强制关闭', async () => {
    mount()
    await openDubbing()
    fireEvent.change(screen.getByTestId('sbt-dub-text'), { target: { value: '旧身份下的台词' } })
    await waitFor(() => expect(screen.getByTestId('sbt-dub-save')).toBeEnabled())

    // 打开时的目录已经就绪；把**保存时**的第二次 fresh 请求挂起
    let release: (list: ModelDto[]) => void = () => {}
    const pending = new Promise<ModelDto[]>((resolve) => { release = resolve })
    vi.mocked(listModels).mockReset().mockReturnValue(pending)
    fireEvent.click(screen.getByTestId('sbt-dub-save'))
    // 保存真的发出了：输入被冻结就是证据（不是"按钮 disabled 什么都没发"）
    expect(screen.getByTestId('sbt-dub-text')).toBeDisabled()

    // 另一个标签页同账号重新登录：只换本机 token
    localStorage.setItem('huabu_token', 'token-b')

    await act(async () => {
      release([...CATALOG])
      await Promise.resolve()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(audioData()).toHaveLength(0)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('保存 fresh 目录还在飞时窗口被卸载：resolve 后零写入', async () => {
    const view = mount()
    await openDubbing('g1')
    fireEvent.change(screen.getByTestId('sbt-dub-text'), { target: { value: '卸载前的台词' } })
    await waitFor(() => expect(screen.getByTestId('sbt-dub-save')).toBeEnabled())

    let release: (list: ModelDto[]) => void = () => {}
    const pending = new Promise<ModelDto[]>((resolve) => { release = resolve })
    vi.mocked(listModels).mockReset().mockReturnValue(pending)
    fireEvent.click(screen.getByTestId('sbt-dub-save'))
    expect(screen.getByTestId('sbt-dub-text')).toBeDisabled()

    // 父级直接把窗口摘掉（没有 onClose 可依赖）
    view.unmount()

    await act(async () => {
      release([...CATALOG])
      await Promise.resolve()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(audioData()).toHaveLength(0)
    expect(useCanvasStore.getState().groups[0].memberIds).toEqual(['img-1', 'vid-1'])
    expect(useCanvasStore.getState().canUndo).toBe(false)
  })

  it('父组件重渲染（回调换引用）后草稿与绑定都不重来，保存仍然成功', async () => {
    const first = { onClose: vi.fn(), onReveal: vi.fn() }
    const second = { onClose: vi.fn(), onReveal: vi.fn() }
    const view = render(<StoryboardTableDialog onClose={first.onClose} onRevealNode={first.onReveal} />)
    await openDubbing()
    fireEvent.change(screen.getByTestId('sbt-dub-text'), { target: { value: '台词' } })

    view.rerender(<StoryboardTableDialog onClose={second.onClose} onRevealNode={second.onReveal} />)
    expect((screen.getByTestId('sbt-dub-text') as HTMLTextAreaElement).value).toBe('台词')
    expect(first.onClose).not.toHaveBeenCalled()
    expect(second.onClose).not.toHaveBeenCalled()

    await waitFor(() => expect(screen.getByTestId('sbt-dub-save')).toBeEnabled())
    fireEvent.click(screen.getByTestId('sbt-dub-save'))
    await waitFor(() => expect(audioData()).toHaveLength(1))
    expect(first.onClose).not.toHaveBeenCalled()
  })
})

describe('分镜配音：在飞保存的编辑实例边界', () => {
  /** 让 open 时的目录先就绪，再把"保存时"的目录请求挂起 */
  async function openAndSuspendSave() {
    mount()
    await openDubbing()
    fireEvent.change(screen.getByTestId('sbt-dub-text'), { target: { value: '第一镜台词' } })
    await waitFor(() => expect(screen.getByTestId('sbt-dub-save')).toBeEnabled())

    let release: (list: ModelDto[]) => void = () => {}
    const pending = new Promise<ModelDto[]>((resolve) => { release = resolve })
    vi.mocked(listModels).mockReset().mockReturnValue(pending)
    fireEvent.click(screen.getByTestId('sbt-dub-save'))
    return {
      release: async () => {
        await act(async () => {
          release([...CATALOG])
          await Promise.resolve()
          // 再放一轮宏任务：所有续体都跑完再断言
          await new Promise((resolve) => setTimeout(resolve, 0))
        })
      },
    }
  }

  it('保存等待目录时取消并确认放弃：目录晚到也零写入，不会给已放弃的镜头建节点', async () => {
    const { release } = await openAndSuspendSave()

    fireEvent.click(screen.getByTestId('sbt-dub-cancel'))
    fireEvent.click(screen.getByTestId('sbt-discard-confirm'))
    expect(screen.queryByTestId('sbt-dubbing')).not.toBeInTheDocument()

    await release()
    expect(audioData()).toHaveLength(0)
    expect(useCanvasStore.getState().groups[0].memberIds).toEqual(['img-1', 'vid-1'])
    expect(useCanvasStore.getState().canUndo).toBe(false)
  })

  it('保存等待目录时切到另一镜：第一镜零写入，第二镜新草稿不被清掉也不被卡在"保存中"', async () => {
    const { release } = await openAndSuspendSave()

    // 有未保存台词 → 先确认放弃，再打开第二镜的配音面板
    fireEvent.click(screen.getByTestId('sbt-dub-add-g2'))
    fireEvent.click(screen.getByTestId('sbt-discard-confirm'))
    expect(screen.getByTestId('sbt-dubbing-title')).toHaveTextContent('镜头 g2')

    fireEvent.change(screen.getByTestId('sbt-dub-text'), { target: { value: '第二镜台词' } })

    await release()
    // 第一镜的旧保存已经作废：一个节点都没建
    expect(audioData()).toHaveLength(0)
    // 第二镜的草稿还在（没有被旧保存的 setDubbing(null) 清掉）
    expect(screen.getByTestId('sbt-dubbing-title')).toHaveTextContent('镜头 g2')
    expect((screen.getByTestId('sbt-dub-text') as HTMLTextAreaElement).value).toBe('第二镜台词')
    // 也没有被旧保存遗留的 saving 状态卡住
    await waitFor(() => expect(screen.getByTestId('sbt-dub-save')).toBeEnabled())
  })
})

describe('分镜配音：保存期间的输入与 fresh 音色边界', () => {
  it('保存等待目录时冻结输入（关闭/取消仍可用），目录回来后按提交时的台词落节点', async () => {
    mount()
    await openDubbing()
    fireEvent.change(screen.getByTestId('sbt-dub-text'), { target: { value: '提交时的台词' } })
    await waitFor(() => expect(screen.getByTestId('sbt-dub-save')).toBeEnabled())

    let release: (list: ModelDto[]) => void = () => {}
    const pending = new Promise<ModelDto[]>((resolve) => { release = resolve })
    vi.mocked(listModels).mockReset().mockReturnValue(pending)
    fireEvent.click(screen.getByTestId('sbt-dub-save'))

    // 提交期间草稿输入被冻结：用户不能把 A 改成 B 之后被静默丢弃
    expect(screen.getByTestId('sbt-dub-text')).toBeDisabled()
    expect(screen.getByTestId('sbt-dub-speaker')).toBeDisabled()
    expect(screen.getByTestId('sbt-dub-model')).toBeDisabled()
    // 但中止 still 可用
    expect(screen.getByTestId('sbt-dub-cancel')).toBeEnabled()

    await act(async () => {
      release([...CATALOG])
      await Promise.resolve()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(audioData()).toHaveLength(1)
    expect(audioData()[0].data.prompt).toBe('提交时的台词')
  })

  it('fresh 目录里这个模型已经没有音色：拒绝并保留草稿，不静默丢掉用户选的音色', async () => {
    mount()
    await openDubbing()
    await waitFor(() => expect(screen.getByTestId('sbt-dub-model')).toBeInTheDocument())
    selectOption('sbt-dub-model', 'aud-a')
    expect(selectValue('sbt-dub-voice')).toBe('v-calm')
    fireEvent.change(screen.getByTestId('sbt-dub-text'), { target: { value: '带音色的台词' } })

    // 保存时复核到的目录里，同一个模型已经没有音色了
    vi.mocked(listModels).mockResolvedValue([
      { ...CATALOG[0], voices: [] },
      CATALOG[1],
    ])
    fireEvent.click(screen.getByTestId('sbt-dub-save'))

    await waitFor(() => expect(screen.getByTestId('sbt-error')).toHaveTextContent('音色'))
    expect(audioData()).toHaveLength(0)
    expect((screen.getByTestId('sbt-dub-text') as HTMLTextAreaElement).value).toBe('带音色的台词')
    // 用户选过的音色仍然显示，不假装"这个模型本来就没有音色"
    expect(selectValue('sbt-dub-voice')).toBe('v-calm')
  })
})

/**
 * R9：分镜表内的「批量生成图片」入口。
 *
 * 只验证父级的职责：表内入口（不是顶栏按钮）、与两份草稿的互斥确认、
 * 视图切换与返回。真正的选择/确认/执行在 `StoryboardImageBatchPanel.test.tsx`
 * 与 `runImageBatch.test.ts` 里测。
 */
describe('R9 批量生成图片入口', () => {
  it('表内有入口；点开只切视图，默认勾好可执行镜头且一个任务都不发', async () => {
    // 批量出图要真实的图片模型：默认勾选只认"可执行且没有图片产物"的镜头
    seed({
      models: [{
        uid: 'uid-image-a', id: 'image-a', provider: 'prov', display_name: '图片模型 A',
        kind: 'image', credit_rate: 3, supports_reference: true,
      }],
      nodes: [
        node('img-1', 'image', { prompt: IMG_PROMPT, assetId: 'asset-img-1', modelId: 'uid-image-a' }, { x: 40, y: 520 }),
        node('vid-1', 'video', { prompt: VID_PROMPT, assetId: 'asset-vid-1', status: 'succeeded' }, { x: 480, y: 520 }),
        node('img-2', 'image', { prompt: '镜头的图片提示词', status: 'succeeded', modelId: 'uid-image-a' }, { x: 40, y: 0 }),
      ],
    })
    mount()
    fireEvent.click(screen.getByTestId('sbt-batch-open'))
    expect(screen.getByTestId('sbb')).toBeInTheDocument()
    // 默认只勾"没有图片产物"的镜头：g1 有 asset-img-1，g2 没有
    await waitFor(() => expect((screen.getByTestId('sbb-check-g2') as HTMLInputElement).checked).toBe(true))
    expect((screen.getByTestId('sbb-check-g1') as HTMLInputElement).checked).toBe(false)
    expect(vi.mocked(generate)).not.toHaveBeenCalled()
  })

  it('有未保存的提示词草稿时先确认；取消留在编辑器，放弃才进入批量视图', () => {
    mount()
    fireEvent.click(screen.getByTestId('sbt-edit-g1'))
    fireEvent.change(screen.getByTestId('sbt-prompt-image'), { target: { value: '还没保存的改动' } })

    fireEvent.click(screen.getByTestId('sbt-batch-open'))
    expect(screen.getByTestId('sbt-discard')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('sbt-discard-cancel'))
    expect(screen.getByTestId('sbt-editor')).toBeInTheDocument()
    expect((screen.getByTestId('sbt-prompt-image') as HTMLTextAreaElement).value).toBe('还没保存的改动')

    fireEvent.click(screen.getByTestId('sbt-batch-open'))
    fireEvent.click(screen.getByTestId('sbt-discard-confirm'))
    expect(screen.getByTestId('sbb')).toBeInTheDocument()
    // 放弃草稿 = 不写回任何节点
    expect(promptOf('img-1')).toBe(IMG_PROMPT)
  })

  it('配音草稿同样先确认，且点名是哪一份草稿', () => {
    mount()
    fireEvent.click(screen.getByTestId('sbt-dub-add-g2'))
    fireEvent.change(screen.getByTestId('sbt-dub-text'), { target: { value: '临时台词' } })
    fireEvent.click(screen.getByTestId('sbt-batch-open'))
    expect(screen.getByTestId('sbt-discard')).toHaveTextContent('配音草稿')
    fireEvent.click(screen.getByTestId('sbt-discard-confirm'))
    expect(screen.getByTestId('sbb')).toBeInTheDocument()
  })

  it('批量视图里 Esc 先回分镜表，不关窗口；返回按钮同理', () => {
    mount()
    fireEvent.click(screen.getByTestId('sbt-batch-open'))
    fireEvent.keyDown(screen.getByTestId('storyboard-table'), { key: 'Escape' })
    expect(screen.queryByTestId('sbb')).not.toBeInTheDocument()
    expect(screen.getByTestId('sbt-rows')).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId('sbt-batch-open'))
    fireEvent.click(screen.getByTestId('sbb-back'))
    expect(screen.getByTestId('sbt-rows')).toBeInTheDocument()
  })

  it('批量视图里仍可定位回画布，也不额外丢下草稿', () => {
    mount()
    fireEvent.click(screen.getByTestId('sbt-batch-open'))
    fireEvent.click(screen.getByTestId('sbb-reveal-g2'))
    expect(onReveal).toHaveBeenCalledWith('img-2')
  })
})

/**
 * R10：分镜表内的「批量生成视频」入口。
 *
 * 只验证父级的职责：原「批量生成图片」入口原样保留、视频入口在旁边，
 * 草稿互斥确认、视图切换、退出与定位。选择/确认/执行在
 * `StoryboardVideoBatchPanel.test.tsx` 与 `runVideoBatch.test.ts` 里测。
 */
describe('R10 批量生成视频入口', () => {
  const imageModel: ModelDto = {
    uid: 'uid-image-a', id: 'image-a', provider: 'prov', display_name: '图片模型 A',
    kind: 'image', credit_rate: 3, supports_reference: true,
  }
  const videoModel: ModelDto = {
    uid: 'uid-video-a', id: 'video-a', provider: 'prov', display_name: '视频模型 A',
    kind: 'video', credit_rate: 20, supports_reference: true,
  }

  /** g1 已有视频、g2 图就绪但没有视频产物、g3 只有图片节点 */
  function seedShots() {
    seed({
      models: [imageModel, videoModel],
      nodes: [
        node('img-1', 'image', {
          prompt: IMG_PROMPT, assetId: 'asset-img-1', modelId: 'uid-image-a',
        }, { x: 40, y: 520 }),
        node('vid-1', 'video', {
          prompt: VID_PROMPT, assetId: 'asset-vid-1', status: 'succeeded', modelId: 'uid-video-a',
        }, { x: 480, y: 520 }),
        node('img-2', 'image', {
          prompt: '镜头的图片提示词', assetId: 'asset-img-2', status: 'succeeded', modelId: 'uid-image-a',
        }, { x: 40, y: 0 }),
        node('vid-2', 'video', { prompt: '第二镜运镜', modelId: 'uid-video-a' }, { x: 480, y: 0 }),
        node('img-3', 'image', {
          prompt: '只有图片', assetId: 'asset-img-3', status: 'succeeded', modelId: 'uid-image-a',
        }, { x: 40, y: 1040 }),
      ],
      edges: [edge('img-1', 'vid-1'), edge('img-2', 'vid-2')],
      groups: [
        group('g1', ['img-1', 'vid-1'], { x: 8, y: 488 }),
        group('g2', ['img-2', 'vid-2'], { x: 8, y: -32 }),
        group('g3', ['img-3'], { x: 8, y: 1008 }),
      ],
    })
  }

  it('两个入口并存：图片入口照旧开图片面板，视频入口开视频面板', async () => {
    seedShots()
    mount()
    expect(screen.getByTestId('sbt-batch-open')).toHaveTextContent('批量生成图片')
    expect(screen.getByTestId('sbt-batch-video-open')).toHaveTextContent('批量生成视频')

    fireEvent.click(screen.getByTestId('sbt-batch-open'))
    expect(screen.getByTestId('sbb')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('sbb-back'))

    fireEvent.click(screen.getByTestId('sbt-batch-video-open'))
    expect(screen.getByTestId('sbv')).toBeInTheDocument()
    expect(screen.queryByTestId('sbb')).toBeNull()
    // 默认只勾"图就绪、还没有视频产物"的那一镜
    await waitFor(() => expect((screen.getByTestId('sbv-check-g2') as HTMLInputElement).checked).toBe(true))
    expect((screen.getByTestId('sbv-check-g1') as HTMLInputElement).checked).toBe(false)
    expect(screen.getByTestId('sbv-blocked-g3').textContent).toContain('没有视频节点')
    expect(vi.mocked(generate)).not.toHaveBeenCalled()
  })

  it('视频视图里 Esc 先回分镜表，不关窗口；返回按钮同理', () => {
    seedShots()
    mount()
    fireEvent.click(screen.getByTestId('sbt-batch-video-open'))
    fireEvent.keyDown(screen.getByTestId('storyboard-table'), { key: 'Escape' })
    expect(screen.queryByTestId('sbv')).not.toBeInTheDocument()
    expect(screen.getByTestId('sbt-rows')).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId('sbt-batch-video-open'))
    fireEvent.click(screen.getByTestId('sbv-back'))
    expect(screen.getByTestId('sbt-rows')).toBeInTheDocument()
  })

  it('有未保存的提示词草稿时先确认；取消留在编辑器，放弃才进视频面板', () => {
    seedShots()
    mount()
    fireEvent.click(screen.getByTestId('sbt-edit-g1'))
    fireEvent.change(screen.getByTestId('sbt-prompt-image'), { target: { value: '还没保存的改动' } })

    fireEvent.click(screen.getByTestId('sbt-batch-video-open'))
    expect(screen.getByTestId('sbt-discard')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('sbt-discard-cancel'))
    expect(screen.getByTestId('sbt-editor')).toBeInTheDocument()
    expect((screen.getByTestId('sbt-prompt-image') as HTMLTextAreaElement).value).toBe('还没保存的改动')

    fireEvent.click(screen.getByTestId('sbt-batch-video-open'))
    fireEvent.click(screen.getByTestId('sbt-discard-confirm'))
    expect(screen.getByTestId('sbv')).toBeInTheDocument()
    // 放弃草稿 = 不写回任何节点
    expect(promptOf('img-1')).toBe(IMG_PROMPT)
  })

  it('视频视图里仍可定位回画布的视频节点', () => {
    seedShots()
    mount()
    fireEvent.click(screen.getByTestId('sbt-batch-video-open'))
    fireEvent.click(screen.getByTestId('sbv-reveal-g1'))
    expect(onReveal).toHaveBeenCalledWith('vid-1')
  })
})

/**
 * R14：分镜表内的「批量生成配音」入口。
 *
 * 只验证父级的职责：原「批量生成图片 / 视频」两个入口原样保留、配音入口并列在旁边，
 * 草稿互斥确认、视图切换、退出与定位。选择/确认/执行/新鲜度在
 * `StoryboardAudioBatchPanel.test.tsx`、`audioBatch.test.ts`、`runAudioBatch.test.ts` 里测。
 */
describe('R14 批量生成配音入口', () => {
  const imageModel: ModelDto = {
    uid: 'uid-image-a', id: 'image-a', provider: 'prov', display_name: '图片模型 A',
    kind: 'image', credit_rate: 3, supports_reference: true,
  }
  const videoModel: ModelDto = {
    uid: 'uid-video-a', id: 'video-a', provider: 'prov', display_name: '视频模型 A',
    kind: 'video', credit_rate: 20, supports_reference: true,
  }
  const audioModel: ModelDto = {
    uid: 'uid-audio-a', id: 'audio-a', provider: 'prov', display_name: '配音模型 A',
    kind: 'audio', credit_rate: 2, supports_reference: false,
    voices: [{ id: 'v-male', label: '男声·沉稳' }, { id: 'v-female', label: '女声·清亮' }],
  }

  /** g1 已有音频、g2 还没有音频、g3 只有图片（不会自动建节点） */
  function seedShots() {
    seed({
      models: [imageModel, videoModel, audioModel],
      nodes: [
        node('img-1', 'image', { prompt: IMG_PROMPT, assetId: 'asset-img-1', modelId: 'uid-image-a' }, { x: 40, y: 520 }),
        node('vid-1', 'video', {
          prompt: VID_PROMPT, assetId: 'asset-vid-1', status: 'succeeded', modelId: 'uid-video-a',
        }, { x: 480, y: 520 }),
        node('aud-1', 'audio', {
          prompt: '第一镜台词', modelId: 'uid-audio-a', voice: 'v-male',
          assetId: 'asset-aud-1', status: 'succeeded',
        }, { x: 920, y: 520 }),
        node('img-2', 'image', {
          prompt: '镜头的图片提示词', assetId: 'asset-img-2', status: 'succeeded', modelId: 'uid-image-a',
        }, { x: 40, y: 0 }),
        node('aud-2', 'audio', { prompt: '第二镜台词', modelId: 'uid-audio-a', voice: 'v-female' }, { x: 920, y: 0 }),
        node('img-3', 'image', {
          prompt: '只有图片', assetId: 'asset-img-3', status: 'succeeded', modelId: 'uid-image-a',
        }, { x: 40, y: 1040 }),
      ],
      edges: [edge('img-1', 'vid-1')],
      groups: [
        group('g1', ['img-1', 'vid-1', 'aud-1'], { x: 8, y: 488 }),
        group('g2', ['img-2', 'aud-2'], { x: 8, y: -32 }),
        group('g3', ['img-3'], { x: 8, y: 1008 }),
      ],
    })
  }

  it('三个入口并存：图片/视频入口照旧，配音入口打开配音面板', async () => {
    seedShots()
    mount()
    expect(screen.getByTestId('sbt-batch-open')).toHaveTextContent('批量生成图片')
    expect(screen.getByTestId('sbt-batch-video-open')).toHaveTextContent('批量生成视频')
    expect(screen.getByTestId('sbt-batch-audio-open')).toHaveTextContent('批量生成配音')

    fireEvent.click(screen.getByTestId('sbt-batch-audio-open'))
    expect(screen.getByTestId('sba')).toBeInTheDocument()
    expect(screen.queryByTestId('sbb')).toBeNull()
    expect(screen.queryByTestId('sbv')).toBeNull()
    // 默认只勾"还没有音频产物"的那一镜；已有音频的要显式勾选
    await waitFor(() => expect((screen.getByTestId('sba-check-g2') as HTMLInputElement).checked).toBe(true))
    expect((screen.getByTestId('sba-check-g1') as HTMLInputElement).checked).toBe(false)
    expect(screen.getByTestId('sba-blocked-g3').textContent).toContain('没有配音节点')
    expect(screen.getByTestId('sba-prompt-g2').textContent).toContain('第二镜台词')
    expect(vi.mocked(generate)).not.toHaveBeenCalled()
  })

  it('配音视图里 Esc 先回分镜表，不关窗口；返回按钮同理', () => {
    seedShots()
    mount()
    fireEvent.click(screen.getByTestId('sbt-batch-audio-open'))
    fireEvent.keyDown(screen.getByTestId('storyboard-table'), { key: 'Escape' })
    expect(screen.queryByTestId('sba')).not.toBeInTheDocument()
    expect(screen.getByTestId('sbt-rows')).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId('sbt-batch-audio-open'))
    fireEvent.click(screen.getByTestId('sba-back'))
    expect(screen.getByTestId('sbt-rows')).toBeInTheDocument()
  })

  it('有未保存的提示词草稿时先确认；取消留在编辑器，放弃才进配音面板且不写回', () => {
    seedShots()
    mount()
    fireEvent.click(screen.getByTestId('sbt-edit-g1'))
    fireEvent.change(screen.getByTestId('sbt-prompt-image'), { target: { value: '还没保存的改动' } })

    fireEvent.click(screen.getByTestId('sbt-batch-audio-open'))
    expect(screen.getByTestId('sbt-discard')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('sbt-discard-cancel'))
    expect(screen.getByTestId('sbt-editor')).toBeInTheDocument()
    expect((screen.getByTestId('sbt-prompt-image') as HTMLTextAreaElement).value).toBe('还没保存的改动')

    fireEvent.click(screen.getByTestId('sbt-batch-audio-open'))
    fireEvent.click(screen.getByTestId('sbt-discard-confirm'))
    expect(screen.getByTestId('sba')).toBeInTheDocument()
    expect(promptOf('img-1')).toBe(IMG_PROMPT)
  })

  it('配音视图里仍可定位回画布的音频节点', () => {
    seedShots()
    mount()
    fireEvent.click(screen.getByTestId('sbt-batch-audio-open'))
    fireEvent.click(screen.getByTestId('sba-reveal-g1'))
    expect(onReveal).toHaveBeenCalledWith('aud-1')
  })
})

describe('分镜清单导出（CSV）', () => {
  it('表里有镜头时「导出清单」可点，点完生成一个 csv 下载且释放 blob URL', async () => {
    const revoke = vi.fn()
    const original = (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL
    ;(URL as unknown as { revokeObjectURL: unknown }).revokeObjectURL = revoke
    const createObjectURL = vi.fn(() => 'blob:sheet')
    ;(URL as unknown as { createObjectURL: unknown }).createObjectURL = createObjectURL

    try {
      // 复用本文件既有的 seed：两行镜头（g1 图+视频、g2 仅图片）
      seed()
      render(<StoryboardTableDialog onClose={() => {}} onRevealNode={() => {}} />)

      const button = screen.getByTestId('sbt-export-csv') as HTMLButtonElement
      expect(button.disabled).toBe(false)
      fireEvent.click(button)

      expect(createObjectURL).toHaveBeenCalledTimes(1)
      // 下载用的 a 元素用完必须摘掉，否则每导出一次 body 里就多一个死节点
      expect(document.querySelectorAll('a[download]')).toHaveLength(0)
      // 释放是延迟 1 秒做的（click 后浏览器还要取 blob），所以这里要多等一会儿
      await waitFor(() => expect(revoke).toHaveBeenCalledWith('blob:sheet'), { timeout: 3000 })
    } finally {
      if (original) (URL as unknown as { revokeObjectURL: unknown }).revokeObjectURL = original
      else delete (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL
    }
  })
})

describe('预算预估（只读）', () => {
  it('有镜头时显示预计积分，并按通道拆开', () => {
    seed({
      models: [
        { uid: 'm-img', id: 'img-m', provider: 'p', display_name: '图', kind: 'image', credit_rate: 4, supports_reference: false },
        { uid: 'm-vid', id: 'vid-m', provider: 'p', display_name: '视', kind: 'video', credit_rate: 20, supports_reference: true },
      ],
    })
    useCanvasStore.setState({
      // 清掉产物：预算只统计"还没做"的条目（已有产物的不会重复计费）
      nodes: useCanvasStore.getState().nodes.map((node) => ({
        ...node,
        data: {
          ...node.data,
          assetId: undefined,
          modelId: node.data.kind === 'image' ? 'm-img' : 'm-vid',
        },
      })),
    })
    render(<StoryboardTableDialog onClose={() => {}} onRevealNode={() => {}} />)

    const budget = screen.getByTestId('sbt-budget').textContent ?? ''
    expect(budget).toContain('预计 28 积分')
    expect(budget).toContain('图 8')     // g1 图 4 + g2 图 4
    expect(budget).toContain('视频 20')  // g1 视频 20
  })

  it('付费余额不够时给出差额，但不禁用任何按钮', () => {
    seed({
      models: [
        { uid: 'm-img', id: 'img-m', provider: 'p', display_name: '图', kind: 'image', credit_rate: 40, supports_reference: false },
      ],
    })
    useCanvasStore.setState({
      credits: 10,
      nodes: useCanvasStore.getState().nodes.map((node) => ({
        ...node,
        data: { ...node.data, modelId: 'm-img' },
      })),
    })
    render(<StoryboardTableDialog onClose={() => {}} onRevealNode={() => {}} />)

    expect(screen.getByTestId('sbt-budget-short').textContent).toContain('付费余额差')
    // 预估只是参考值：不禁用批量入口，让用户自己判断
    expect((screen.getByTestId('sbt-batch-open') as HTMLButtonElement).disabled).toBe(false)
  })
})

describe('生产线条', () => {
  it('三段按 图片 → 视频 → 配音 排列，并高亮下一步', () => {
    seed()
    render(<StoryboardTableDialog onClose={() => {}} onRevealNode={() => {}} />)

    const strip = screen.getByTestId('sbt-pipeline')
    const stages = within(strip).getAllByRole('button')
    expect(stages.map((item) => item.textContent)).toHaveLength(3)
    // g1 有图有视频且都已生成、g2 只有图还没生成 → 图片段是下一步
    expect(screen.getByTestId('sbt-stage-image').getAttribute('data-next')).toBe('true')
    expect(screen.getByTestId('sbt-stage-video').getAttribute('data-next')).toBe('false')
  })

  it('没有视频节点的阶段显示「—」并禁用，不显示成「0/0 完成」', () => {
    // 只有图片镜头：视频段 total=0，这一格代表"没有东西"，不是"做完了"
    seed({
      nodes: [node('img-2', 'image', { prompt: '照片', status: 'idle' }, { x: 0, y: 0 })],
      edges: [],
      groups: [group('g2', ['img-2'], { x: 0, y: 0 })],
    })
    render(<StoryboardTableDialog onClose={() => {}} onRevealNode={() => {}} />)

    const video = screen.getByTestId('sbt-stage-video') as HTMLButtonElement
    expect(video.disabled).toBe(true)
    expect(video.textContent).toContain('—')
    expect(video.textContent).not.toContain('0/0')
    // 也不打对勾
    expect(video.querySelector('.sbt-stage-check')).toBeNull()
  })

  it('点 chip 走既有批量通道（不新写执行逻辑）', () => {
    seed()
    render(<StoryboardTableDialog onClose={() => {}} onRevealNode={() => {}} />)

    fireEvent.click(screen.getByTestId('sbt-stage-image'))
    // 与「批量生成图片」按钮同一条通道：打开同一个批量面板（`sbb` 是它的既有 testid）
    expect(screen.getByTestId('sbb')).toBeInTheDocument()
  })
})

describe('跳过分组：能就地选中成员去修', () => {
  it('一个分组因为"两个音频节点"被跳过时，点「选中成员」会选中组内节点并关窗', () => {
    seed({
      nodes: [
        node('img-1', 'image', { prompt: '画面', assetId: 'a-img' }, { x: 0, y: 0 }),
        node('aud-1', 'audio', { prompt: '台词一' }, { x: 400, y: 0 }),
        node('aud-2', 'audio', { prompt: '台词二' }, { x: 800, y: 0 }),
      ],
      edges: [],
      groups: [group('g1', ['img-1', 'aud-1', 'aud-2'], { x: 0, y: 0 })],
    })
    onClose.mockClear()
    render(<StoryboardTableDialog onClose={onClose} onRevealNode={() => {}} />)

    // 表里没有镜头，但跳过分组那一段要能点
    expect(screen.getByTestId('sbt-skipped')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('sbt-skipped-select-g1'))

    const selected = useCanvasStore.getState().nodes.filter((item) => item.selected).map((item) => item.id)
    expect(selected.sort()).toEqual(['aud-1', 'aud-2', 'img-1'])
    // 选中是为了回画布修，所以顺手关窗
    expect(onClose).toHaveBeenCalled()
  })
})

describe('配音：说话人 → 角色音色建议', () => {
  it('画布上有同名角色卡且选了音色时给出建议，点一下就填进草稿', async () => {
    seed()
    useCanvasStore.setState({
      nodes: [
        ...useCanvasStore.getState().nodes,
        {
          id: 'char-1', type: 'character', position: { x: 900, y: 0 },
          data: { kind: 'character', title: '小满', status: 'idle', voice: '冰糖' },
        },
      ],
    })
    mount()
    await openDubbing('g1')
    fireEvent.change(screen.getByTestId('sbt-dub-speaker'), { target: { value: '小满' } })

    const suggest = await screen.findByTestId('sbt-dub-voice-suggest')
    expect(suggest.textContent).toContain('冰糖')

    fireEvent.click(screen.getByTestId('sbt-dub-voice-apply'))
    // 采纳后草稿里的音色就是角色卡上那个
    expect(selectValue('sbt-dub-voice')).toBe('冰糖')
  })

  it('角色卡还没选音色时给的是"去补"的提示，而不是建议', async () => {
    seed()
    useCanvasStore.setState({
      nodes: [
        ...useCanvasStore.getState().nodes,
        {
          id: 'char-1', type: 'character', position: { x: 900, y: 0 },
          data: { kind: 'character', title: '小满', status: 'idle' },
        },
      ],
    })
    mount()
    await openDubbing('g1')
    fireEvent.change(screen.getByTestId('sbt-dub-speaker'), { target: { value: '小满' } })

    expect(await screen.findByTestId('sbt-dub-voice-hint')).toHaveTextContent('还没选音色')
    expect(screen.queryByTestId('sbt-dub-voice-suggest')).toBeNull()
  })
})

describe('跑这一镜', () => {
  it('把该镜缺产物的节点一起交给运行器，且先落盘', async () => {
    const run = vi.fn(async () => {})
    const flushSave = vi.fn(async () => {})
    const { useRunner } = await import('@/canvas/runnerStore')
    useRunner.setState({ run })
    useCanvasStore.setState({ flushSave })

    seed({
      models: [
        { uid: 'm-img', id: 'img-m', provider: 'p', display_name: '图', kind: 'image', credit_rate: 4, supports_reference: false },
        { uid: 'm-vid', id: 'vid-m', provider: 'p', display_name: '视', kind: 'video', credit_rate: 20, supports_reference: true },
      ],
    })
    // g2 只有图片、没有产物 → 该跑图；把模型挂上
    useCanvasStore.setState({
      nodes: useCanvasStore.getState().nodes.map((node) => ({
        ...node,
        data: { ...node.data, assetId: undefined, modelId: node.data.kind === 'image' ? 'm-img' : 'vid-m' },
      })),
    })
    render(<StoryboardTableDialog onClose={() => {}} onRevealNode={() => {}} />)

    await act(async () => {
      fireEvent.click(screen.getByTestId('sbt-run-shot-g2'))
    })

    expect(flushSave).toHaveBeenCalled()
    expect(run).toHaveBeenCalledWith(['img-2'])
  })

  it('节点没选模型时不提交，并说明哪一项缺失', async () => {
    const run = vi.fn(async () => {})
    const { useRunner } = await import('@/canvas/runnerStore')
    useRunner.setState({ run })

    seed()
    useCanvasStore.setState({
      nodes: useCanvasStore.getState().nodes.map((node) => ({
        ...node,
        data: { ...node.data, assetId: undefined, modelId: undefined },
      })),
    })
    render(<StoryboardTableDialog onClose={() => {}} onRevealNode={() => {}} />)

    await act(async () => {
      fireEvent.click(screen.getByTestId('sbt-run-shot-g2'))
    })

    expect(run).not.toHaveBeenCalled()
    expect(screen.getByTestId('sbt-error').textContent).toContain('还没选模型')
  })
})

describe('行筛选', () => {
  it('默认「全部」，点击口径后只剩该口径的镜头，计数来自真实产物', () => {
    seed()
    render(<StoryboardTableDialog onClose={() => {}} onRevealNode={() => {}} />)

    // g1 图+视频都有产物，g2 只有图且无产物 → 缺图 1
    expect(screen.getByTestId('sbt-filter-all').textContent).toContain('2')
    expect(screen.getByTestId('sbt-filter-missing_image').textContent).toContain('1')

    fireEvent.click(screen.getByTestId('sbt-filter-missing_image'))
    expect(screen.getByTestId('sbt-row-g2')).toBeInTheDocument()
    expect(screen.queryByTestId('sbt-row-g1')).toBeNull()

    fireEvent.click(screen.getByTestId('sbt-filter-all'))
    expect(screen.getByTestId('sbt-row-g1')).toBeInTheDocument()
    expect(screen.getByTestId('sbt-row-g2')).toBeInTheDocument()
  })

  it('筛完没结果时给一句换口径的提示，而不是空白', () => {
    seed()
    render(<StoryboardTableDialog onClose={() => {}} onRevealNode={() => {}} />)

    // g1 有视频产物 → 缺视频 0 条
    fireEvent.click(screen.getByTestId('sbt-filter-missing_video'))
    expect(screen.getByTestId('sbt-filter-empty')).toBeInTheDocument()
    expect(screen.queryByTestId('sbt-row-g1')).toBeNull()
  })

  it('筛选不改画布、不影响批量面板的默认勾选', async () => {
    seed()
    render(<StoryboardTableDialog onClose={() => {}} onRevealNode={() => {}} />)
    const before = useCanvasStore.getState().nodes.length

    fireEvent.click(screen.getByTestId('sbt-filter-missing_image'))
    expect(useCanvasStore.getState().nodes.length).toBe(before)

    // 打开批量面板：它照常按自己的规则列出全部镜头（不受行筛选影响）
    fireEvent.click(screen.getByTestId('sbt-batch-open'))
    await waitFor(() => expect(screen.getByTestId('sbb')).toBeInTheDocument())
    expect(screen.getByTestId('sbb-check-g2')).toBeInTheDocument()
    expect(useCanvasStore.getState().nodes.length).toBe(before)
  })
})

describe('搜索镜头', () => {
  it('输入关键词后只剩命中的行，清空恢复', () => {
    seed()
    render(<StoryboardTableDialog onClose={() => {}} onRevealNode={() => {}} />)

    expect(screen.getByTestId('sbt-row-g1')).toBeInTheDocument()
    expect(screen.getByTestId('sbt-row-g2')).toBeInTheDocument()

    // g1 的提示词里有"雨"，g2 是"镜头的图片提示词"，不含"雨"
    fireEvent.change(screen.getByTestId('sbt-search'), { target: { value: '雨' } })
    expect(screen.getByTestId('sbt-row-g1')).toBeInTheDocument()
    expect(screen.queryByTestId('sbt-row-g2')).toBeNull()

    fireEvent.click(screen.getByTestId('sbt-search-clear'))
    expect(screen.getByTestId('sbt-row-g2')).toBeInTheDocument()
  })

  it('搜索与口径是与关系：先点缺图再搜，计数 chip 不受搜索影响', () => {
    seed()
    render(<StoryboardTableDialog onClose={() => {}} onRevealNode={() => {}} />)

    const before = screen.getByTestId('sbt-filter-missing_image').textContent
    fireEvent.change(screen.getByTestId('sbt-search'), { target: { value: '雨' } })
    // chip 数的是口径，不随搜索变化
    expect(screen.getByTestId('sbt-filter-missing_image').textContent).toBe(before)

    fireEvent.click(screen.getByTestId('sbt-filter-missing_image'))
    // g2 缺图但提示词不含"雨" → 两个条件都不满足
    expect(screen.queryByTestId('sbt-row-g2')).toBeNull()
  })

  it('搜不到时给的是"换个词"的提示', () => {
    seed()
    render(<StoryboardTableDialog onClose={() => {}} onRevealNode={() => {}} />)

    fireEvent.change(screen.getByTestId('sbt-search'), { target: { value: '不存在的词' } })
    expect(screen.getByTestId('sbt-filter-empty').textContent).toContain('换个词')
  })
})
