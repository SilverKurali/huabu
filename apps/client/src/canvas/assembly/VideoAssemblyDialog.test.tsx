import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useCanvasStore, type CanvasNode } from '@/store/canvas'
import { useProjectStore } from '@/project/store'
import { useStudioSession } from '@/studios/session'

/**
 * 「分镜成片」弹窗：
 *  - 列当前画布**所有** video 节点（图片/音频/文本不混入），只有 succeeded + assetId 可选；
 *  - 初始预选前 12 个可用视频，可勾选/移除/上移下移，1..12 段；
 *  - 相同 assetId 的不同节点是**两次镜头**，不去重；
 *  - 点击后冻结快照，整批校验 + 逐项取 Blob，任一失败/失效整批不打开工作台；
 *  - 加载期间冻结选择，但随时能关闭。
 */

const validateAssets = vi.fn()
const fetchAssetBlobData = vi.fn()

vi.mock('@/api/client', async (original) => ({
  ...(await original<typeof import('@/api/client')>()),
  validateAssets: (...args: unknown[]) => validateAssets(...args),
  fetchAssetBlobData: (...args: unknown[]) => fetchAssetBlobData(...args),
}))

// 让单个用例可以模拟"helper 已经 resolve、父续体还没跑"的那个空档
const loadSeedsSpy = vi.fn()
vi.mock('@/canvas/assembly/videoAssembly', async (original) => {
  const actual = await original<typeof import('@/canvas/assembly/videoAssembly')>()
  return {
    ...actual,
    loadAssemblySeeds: (picks: never, deps: never) => loadSeedsSpy(picks, deps),
  }
})

const videoAssembly = await vi.importActual<typeof import('@/canvas/assembly/videoAssembly')>(
  '@/canvas/assembly/videoAssembly',
)
const { VideoAssemblyDialog } = await import('@/canvas/assembly/VideoAssemblyDialog')

function jwt(sub: string): string {
  return `header.${btoa(JSON.stringify({ sub }))}.signature`
}

function videoNode(
  id: string,
  options: { y?: number; x?: number; status?: CanvasNode['data']['status']; assetId?: string } = {},
): CanvasNode {
  return {
    id,
    type: 'video',
    position: { x: options.x ?? 0, y: options.y ?? 0 },
    data: {
      kind: 'video',
      title: `镜头 ${id}`,
      status: options.status ?? 'succeeded',
      assetId: options.assetId === undefined ? `asset-${id}` : options.assetId,
    },
  } as CanvasNode
}

function setNodes(nodes: CanvasNode[]) {
  useCanvasStore.setState({ nodes, edges: [], canvasId: 'canvas-1' })
  // 导航目标与已装载的画布一致（真实应用里两者同步；守卫会核对这一点）
  useProjectStore.setState({ canvasId: 'canvas-1' })
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('huabu_token', jwt('u1'))
  useStudioSession.setState({ session: null })
  validateAssets.mockReset()
  fetchAssetBlobData.mockReset()
  validateAssets.mockImplementation(async (ids: string[]) =>
    ids.map((id) => ({ id, kind: 'video' })),
  )
  fetchAssetBlobData.mockImplementation(async (id: string) => ({
    blob: new Blob(['v'], { type: 'video/mp4' }),
    mime: 'video/mp4',
    name: id,
  }))
  setNodes([])
  loadSeedsSpy.mockReset()
  loadSeedsSpy.mockImplementation((picks, deps) =>
    videoAssembly.loadAssemblySeeds(picks, deps),
  )
})

afterEach(cleanup)

function candidateRow(nodeId: string) {
  return screen.getByTestId(`assembly-candidate-${nodeId}`)
}

describe('候选与初始预选', () => {
  it('只列 video 节点，并按画布顺序预选前 12 个可用视频', async () => {
    setNodes([
      {
        id: 'img',
        type: 'image',
        position: { x: 0, y: 0 },
        data: { kind: 'image', title: '图', status: 'succeeded', assetId: 'asset-img' },
      } as CanvasNode,
      ...Array.from({ length: 14 }, (_, index) => videoNode(`v${index}`, { y: index * 10 })),
    ])
    render(<VideoAssemblyDialog onClose={() => {}} />)

    expect(screen.queryByTestId('assembly-candidate-img')).toBeNull()
    const checked = screen
      .getAllByRole('checkbox')
      .filter((box) => (box as HTMLInputElement).checked)
    expect(checked).toHaveLength(12)
    expect(screen.getByTestId('assembly-count')).toHaveTextContent('12')
    // 明确告知这是"初始建议"
    expect(screen.getByTestId('assembly-preselect-note')).toBeInTheDocument()
  })

  it('没有可用视频时明确提示先生成/上传，提交按钮不可点', () => {
    setNodes([videoNode('running', { status: 'running' })])
    render(<VideoAssemblyDialog onClose={() => {}} />)

    expect(screen.getByTestId('assembly-empty')).toHaveTextContent(/生成|上传/)
    expect(candidateRow('running').querySelector('input')).toBeDisabled()
    expect(screen.getByTestId('assembly-submit')).toBeDisabled()
  })

  it('生成中/失败/无产物的行都有明确状态文案', () => {
    setNodes([
      videoNode('running', { status: 'queued' }),
      videoNode('failed', { status: 'failed' }),
      videoNode('none', { assetId: '' }),
    ])
    render(<VideoAssemblyDialog onClose={() => {}} />)
    expect(candidateRow('running')).toHaveTextContent('生成中')
    expect(candidateRow('failed')).toHaveTextContent('生成失败')
    expect(candidateRow('none')).toHaveTextContent('无产物')
  })
})

describe('真实回读：已上传/已导出的视频是 idle + assetId（服务端忽略客户端 status）', () => {
  /** 模拟 /api/canvas 回读的真实 DTO：status 恒为 idle，但 asset_id 在 */
  function loadServerCanvas(nodes: Array<Record<string, unknown>>) {
    act(() =>
      useCanvasStore.getState().loadFromServer({
        canvas_id: 'canvas-1', name: '真实画布', version: 3,
        viewport: { x: 0, y: 0, zoom: 1 }, nodes, edges: [], groups: [],
      } as never),
    )
  }

  it('idle + asset_id 的两个真实视频默认被预选，并且能送进剪辑台', async () => {
    loadServerCanvas([
      { id: 'up1', kind: 'video', title: '上传的镜头 A', x: 0, y: 0, status: 'idle', asset_id: 'asset-up1' },
      { id: 'up2', kind: 'video', title: '上传的镜头 B', x: 0, y: 120, status: 'idle', asset_id: 'asset-up2' },
    ])
    render(<VideoAssemblyDialog onClose={() => {}} />)

    expect(screen.getByTestId('assembly-count')).toHaveTextContent('2')
    expect(within(candidateRow('up1')).getByRole('checkbox')).toBeEnabled()
    expect(candidateRow('up1')).toHaveTextContent('已导入')

    fireEvent.click(screen.getByTestId('assembly-submit'))
    await waitFor(() => expect(useStudioSession.getState().session).not.toBeNull())
    expect(useStudioSession.getState().session!.seeds!.map((seed) => seed.sourceAssetId)).toEqual([
      'asset-up1',
      'asset-up2',
    ])
  })

  it('queued/running/failed 即使带着旧 asset_id 也不能选、不能送', () => {
    // 真实在飞的任务带 task_id（无 task_id 的 queued/running 会被既有 fromDto 归一成 idle，
    // 那是"残留状态"，不属于本用例要覆盖的"正在生成"）。
    loadServerCanvas([
      { id: 'q', kind: 'video', title: '排队中', x: 0, y: 0, status: 'queued', task_id: 'task-q', asset_id: 'asset-old' },
      { id: 'r', kind: 'video', title: '生成中', x: 0, y: 120, status: 'running', task_id: 'task-r', asset_id: 'asset-old' },
      { id: 'f', kind: 'video', title: '失败', x: 0, y: 240, status: 'failed', asset_id: 'asset-old' },
    ])
    render(<VideoAssemblyDialog onClose={() => {}} />)

    for (const id of ['q', 'r', 'f']) {
      expect(within(candidateRow(id)).getByRole('checkbox')).toBeDisabled()
    }
    expect(screen.getByTestId('assembly-count')).toHaveTextContent('0')
    expect(screen.getByTestId('assembly-submit')).toBeDisabled()
    expect(screen.getByTestId('assembly-empty')).toHaveTextContent(/生成|上传/)
  })

  it('idle 但没有 asset_id 仍是未生成，不可选', () => {
    loadServerCanvas([
      { id: 'none', kind: 'video', title: '空节点', x: 0, y: 0, status: 'idle' },
    ])
    render(<VideoAssemblyDialog onClose={() => {}} />)
    expect(within(candidateRow('none')).getByRole('checkbox')).toBeDisabled()
    expect(candidateRow('none')).toHaveTextContent('未生成')
  })

  it('加载期间源节点从 idle+asset 变成 running（或换了 asset）时整批作废', async () => {
    loadServerCanvas([
      { id: 'up1', kind: 'video', title: '上传的镜头 A', x: 0, y: 0, status: 'idle', asset_id: 'asset-up1' },
    ])
    let release: (() => void) | null = null
    validateAssets.mockImplementation(
      async (ids: string[]) =>
        new Promise((resolve) => {
          release = () => resolve(ids.map((id) => ({ id, kind: 'video' })))
        }),
    )
    render(<VideoAssemblyDialog onClose={() => {}} />)
    fireEvent.click(screen.getByTestId('assembly-submit'))
    await waitFor(() => expect(validateAssets).toHaveBeenCalled())

    // 期间用户重新生成这一段：状态变 running、产物可能被替换
    act(() => setNodes([videoNode('up1', { status: 'running', assetId: 'asset-up1' })]))
    act(() => release!())
    await waitFor(() => expect(screen.getByTestId('assembly-error')).toBeInTheDocument())
    expect(useStudioSession.getState().session).toBeNull()
    expect(fetchAssetBlobData).not.toHaveBeenCalled()
  })
})

describe('选择顺序：勾选/移除/上下移，重复素材不去重', () => {
  it('勾选追加到顺序末尾，取消勾选即移除', () => {
    setNodes([videoNode('a', { y: 0 }), videoNode('b', { y: 10 }), videoNode('c', { y: 20 })])
    render(<VideoAssemblyDialog onClose={() => {}} />)
    // 从"全不选"开始，才能看清"新勾选的追加到末尾"这件事
    fireEvent.click(screen.getByTestId('assembly-clear'))

    fireEvent.click(within(candidateRow('a')).getByRole('checkbox'))
    fireEvent.click(within(candidateRow('b')).getByRole('checkbox'))
    expect(screen.getByTestId('assembly-order')).toHaveTextContent('镜头 a')
    expect(
      screen.getAllByTestId(/assembly-order-item-/).map((row) => row.getAttribute('data-node-id')),
    ).toEqual(['a', 'b'])

    fireEvent.click(within(candidateRow('a')).getByRole('checkbox'))
    expect(
      screen.getAllByTestId(/assembly-order-item-/).map((row) => row.getAttribute('data-node-id')),
    ).toEqual(['b'])
  })

  it('上移下移改变顺序但不改画布节点位置', () => {
    setNodes([videoNode('a', { y: 0 }), videoNode('b', { y: 10 })])
    render(<VideoAssemblyDialog onClose={() => {}} />)
    const before = useCanvasStore.getState().nodes.map((node) => ({ ...node.position }))

    fireEvent.click(screen.getByTestId('assembly-move-up-b'))
    expect(
      screen.getAllByTestId(/assembly-order-item-/).map((row) => row.getAttribute('data-node-id')),
    ).toEqual(['b', 'a'])

    fireEvent.click(screen.getByTestId('assembly-move-down-b'))
    expect(
      screen.getAllByTestId(/assembly-order-item-/).map((row) => row.getAttribute('data-node-id')),
    ).toEqual(['a', 'b'])
    expect(useCanvasStore.getState().nodes.map((node) => ({ ...node.position }))).toEqual(before)
  })

  it('全不选清空顺序列表', () => {
    setNodes([videoNode('a'), videoNode('b')])
    render(<VideoAssemblyDialog onClose={() => {}} />)
    fireEvent.click(screen.getByTestId('assembly-clear'))
    expect(screen.getByTestId('assembly-count')).toHaveTextContent('0')
    expect(screen.queryAllByTestId(/assembly-order-item-/)).toHaveLength(0)
    expect(screen.getByTestId('assembly-submit')).toBeDisabled()
  })

  it('相同 assetId 的两个节点都保留，顺序和重复都算', async () => {
    setNodes([
      videoNode('shot-1', { y: 0, assetId: 'asset-same' }),
      videoNode('shot-2', { y: 10, assetId: 'asset-same' }),
    ])
    render(<VideoAssemblyDialog onClose={() => {}} />)
    fireEvent.click(screen.getByTestId('assembly-submit'))

    await waitFor(() => expect(useStudioSession.getState().session).not.toBeNull())
    const seeds = useStudioSession.getState().session!.seeds!
    expect(seeds).toHaveLength(2)
    expect(seeds.map((seed) => seed.sourceAssetId)).toEqual(['asset-same', 'asset-same'])
  })
})

describe('提交：整批校验 + 逐项取 Blob，全成功才打开剪辑台', () => {
  it('按顺序把 seeds 交给会话，弹窗随后关闭', async () => {
    const onClose = vi.fn()
    setNodes([videoNode('a', { y: 0 }), videoNode('b', { y: 10 })])
    render(<VideoAssemblyDialog onClose={onClose} />)
    fireEvent.click(screen.getByTestId('assembly-move-up-b'))
    fireEvent.click(screen.getByTestId('assembly-submit'))

    await waitFor(() => expect(useStudioSession.getState().session).not.toBeNull())
    const session = useStudioSession.getState().session!
    expect(session.kind).toBe('film')
    expect(session.seeds?.map((seed) => seed.file.name)).toEqual([
      '01_镜头 b.mp4',
      '02_镜头 a.mp4',
    ])
    expect(session.binding).toBeTruthy()
    expect(session.token).toBe(jwt('u1'))
    await waitFor(() => expect(onClose).toHaveBeenCalled())
  })

  it('素材校验失败时整批不打开，也不动画布', async () => {
    validateAssets.mockResolvedValue([{ id: 'asset-a', kind: 'video' }])
    setNodes([videoNode('a', { y: 0 }), videoNode('b', { y: 10 })])
    render(<VideoAssemblyDialog onClose={() => {}} />)
    const before = useCanvasStore.getState().nodes.length

    fireEvent.click(screen.getByTestId('assembly-submit'))
    await waitFor(() => expect(screen.getByTestId('assembly-error')).toBeInTheDocument())
    expect(screen.getByTestId('assembly-error').textContent).toContain('镜头 b')
    expect(useStudioSession.getState().session).toBeNull()
    expect(fetchAssetBlobData).not.toHaveBeenCalled()
    expect(useCanvasStore.getState().nodes).toHaveLength(before)
  })

  it('已选中的某段在点击前失效时整批拦下，不偷偷只送剩下的', async () => {
    setNodes([videoNode('a', { y: 0 }), videoNode('b', { y: 10 })])
    render(<VideoAssemblyDialog onClose={() => {}} />)

    // 预选里的 b 在用户点提交的瞬间已经变成"生成中"（产物可能被替换）
    act(() => {
      useCanvasStore.setState({
        nodes: [videoNode('a', { y: 0 }), videoNode('b', { y: 10, status: 'running' })],
      })
    })

    fireEvent.click(screen.getByTestId('assembly-submit'))
    await waitFor(() => expect(screen.getByTestId('assembly-error')).toBeInTheDocument())
    expect(screen.getByTestId('assembly-error').textContent).toContain('镜头 b')
    expect(useStudioSession.getState().session).toBeNull()
    expect(validateAssets).not.toHaveBeenCalled()
  })

  it('已经打开着工作台时明确拒绝覆盖，原会话不变', async () => {
    setNodes([videoNode('a')])
    useStudioSession.setState({
      session: { kind: 'film', assetId: 'asset-old', label: '旧会话' },
    })
    render(<VideoAssemblyDialog onClose={() => {}} />)
    fireEvent.click(screen.getByTestId('assembly-submit'))

    await waitFor(() => expect(screen.getByTestId('assembly-error')).toBeInTheDocument())
    expect(screen.getByTestId('assembly-error').textContent).toMatch(/已经打开/)
    expect(useStudioSession.getState().session?.assetId).toBe('asset-old')
  })
})

describe('异步守卫：关闭/切画布/换 token/源变化都作废', () => {
  it('加载期间关闭弹窗：迟到的成功不打开工作台', async () => {
    let release: (() => void) | null = null
    validateAssets.mockImplementation(
      async (ids: string[]) =>
        new Promise((resolve) => {
          release = () => resolve(ids.map((id) => ({ id, kind: 'video' })))
        }),
    )
    setNodes([videoNode('a')])
    const onClose = vi.fn()
    render(<VideoAssemblyDialog onClose={onClose} />)

    fireEvent.click(screen.getByTestId('assembly-submit'))
    await waitFor(() => expect(validateAssets).toHaveBeenCalled())

    fireEvent.click(screen.getByTestId('assembly-close'))
    act(() => release!())
    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(useStudioSession.getState().session).toBeNull()
    expect(fetchAssetBlobData).not.toHaveBeenCalled()
  })

  it('加载期间切到另一张画布：整批作废', async () => {
    let release: (() => void) | null = null
    validateAssets.mockImplementation(
      async (ids: string[]) =>
        new Promise((resolve) => {
          release = () => resolve(ids.map((id) => ({ id, kind: 'video' })))
        }),
    )
    setNodes([videoNode('a')])
    render(<VideoAssemblyDialog onClose={() => {}} />)

    fireEvent.click(screen.getByTestId('assembly-submit'))
    await waitFor(() => expect(validateAssets).toHaveBeenCalled())

    act(() =>
      useCanvasStore.getState().loadFromServer({
        canvas_id: 'canvas-2', name: '另一张', version: 1,
        viewport: { x: 0, y: 0, zoom: 1 }, nodes: [], edges: [], groups: [],
      } as never),
    )
    act(() => release!())
    await waitFor(() => expect(screen.getByTestId('assembly-error')).toBeInTheDocument())
    expect(useStudioSession.getState().session).toBeNull()
  })

  it('加载期间同一个 sub 换了 token：整批作废', async () => {
    let release: (() => void) | null = null
    validateAssets.mockImplementation(
      async (ids: string[]) =>
        new Promise((resolve) => {
          release = () => resolve(ids.map((id) => ({ id, kind: 'video' })))
        }),
    )
    setNodes([videoNode('a')])
    render(<VideoAssemblyDialog onClose={() => {}} />)
    fireEvent.click(screen.getByTestId('assembly-submit'))
    await waitFor(() => expect(validateAssets).toHaveBeenCalled())

    localStorage.setItem(
      'huabu_token',
      `header.${btoa(JSON.stringify({ sub: 'u1', nonce: 'rotated' }))}.signature`,
    )
    act(() => release!())
    await waitFor(() => expect(screen.getByTestId('assembly-error')).toBeInTheDocument())
    expect(useStudioSession.getState().session).toBeNull()
  })

  it('加载期间源节点换了产物：整批作废', async () => {
    let release: (() => void) | null = null
    validateAssets.mockImplementation(
      async (ids: string[]) =>
        new Promise((resolve) => {
          release = () => resolve(ids.map((id) => ({ id, kind: 'video' })))
        }),
    )
    setNodes([videoNode('a')])
    render(<VideoAssemblyDialog onClose={() => {}} />)
    fireEvent.click(screen.getByTestId('assembly-submit'))
    await waitFor(() => expect(validateAssets).toHaveBeenCalled())

    act(() => setNodes([videoNode('a', { assetId: 'asset-other' })]))
    act(() => release!())
    await waitFor(() => expect(screen.getByTestId('assembly-error')).toBeInTheDocument())
    expect(useStudioSession.getState().session).toBeNull()
    expect(fetchAssetBlobData).not.toHaveBeenCalled()
  })
})

describe('忙时冻结但能关闭', () => {
  it('加载中勾选与提交都禁用，取消/关闭仍可用', async () => {
    let release: (() => void) | null = null
    validateAssets.mockImplementation(
      async (ids: string[]) =>
        new Promise((resolve) => {
          release = () => resolve(ids.map((id) => ({ id, kind: 'video' })))
        }),
    )
    setNodes([videoNode('a'), videoNode('b', { y: 10 })])
    const onClose = vi.fn()
    render(<VideoAssemblyDialog onClose={onClose} />)

    fireEvent.click(screen.getByTestId('assembly-submit'))
    await waitFor(() => expect(validateAssets).toHaveBeenCalled())

    expect(within(candidateRow('a')).getByRole('checkbox')).toBeDisabled()
    expect(screen.getByTestId('assembly-submit')).toBeDisabled()
    expect(screen.getByTestId('assembly-submit')).toHaveTextContent(/正在/)
    fireEvent.click(screen.getByTestId('assembly-close'))
    expect(onClose).toHaveBeenCalled()
    act(() => release!())
  })

  it('Esc 可以关闭', () => {
    setNodes([videoNode('a')])
    const onClose = vi.fn()
    render(<VideoAssemblyDialog onClose={onClose} />)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).toHaveBeenCalled()
  })
})

describe('父续体空档：helper 成功后仍要整批复核', () => {
  function seedFor(name: string) {
    return {
      file: { blob: new Blob(['v'], { type: 'video/mp4' }), name, type: 'video/mp4' },
      sourceAssetId: 'asset-a',
    }
  }

  it('helper 已返回成功、排队 microtask 在父续体前换了 token：不许打开工作台', async () => {
    setNodes([videoNode('a')])
    loadSeedsSpy.mockImplementation(async () => {
      // 模拟 helper 最后 fullcheck 通过之后、父 await 续体之前插进来的微任务
      await Promise.resolve()
      localStorage.setItem(
        'huabu_token',
        `header.${btoa(JSON.stringify({ sub: 'u1', nonce: 'late' }))}.signature`,
      )
      return { ok: true, seeds: [seedFor('01_镜头 a.mp4')] }
    })
    render(<VideoAssemblyDialog onClose={() => {}} />)
    fireEvent.click(screen.getByTestId('assembly-submit'))

    await waitFor(() => expect(screen.getByTestId('assembly-error')).toBeInTheDocument())
    expect(useStudioSession.getState().session).toBeNull()
  })

  it('helper 已返回成功、排队 microtask 在父续体前换了源节点产物：不许打开工作台', async () => {
    setNodes([videoNode('a')])
    loadSeedsSpy.mockImplementation(async () => {
      await Promise.resolve()
      setNodes([videoNode('a', { assetId: 'asset-other' })])
      return { ok: true, seeds: [seedFor('01_镜头 a.mp4')] }
    })
    render(<VideoAssemblyDialog onClose={() => {}} />)
    fireEvent.click(screen.getByTestId('assembly-submit'))

    await waitFor(() => expect(screen.getByTestId('assembly-error')).toBeInTheDocument())
    expect(useStudioSession.getState().session).toBeNull()
  })
})

describe('焦点管理：圈在弹窗内、关闭回到入口、忙时不掉到画布', () => {
  function openViaTrigger() {
    const trigger = document.createElement('button')
    trigger.textContent = '分镜成片'
    trigger.setAttribute('data-testid', 'assembly-trigger')
    document.body.appendChild(trigger)
    trigger.focus()
    const onClose = vi.fn()
    render(<VideoAssemblyDialog onClose={onClose} />)
    return { trigger, onClose }
  }

  it('Shift+Tab 在第一个可聚焦元素上回卷到最后一个，不会跑到背后画布', () => {
    setNodes([videoNode('a')])
    openViaTrigger()
    const panel = screen.getByTestId('assembly-dialog')
    const focusables = [...panel.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled])')]
    expect(focusables.length).toBeGreaterThan(1)
    const first = focusables[0]!
    const last = focusables[focusables.length - 1]!

    first.focus()
    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(last)

    last.focus()
    fireEvent.keyDown(last, { key: 'Tab' })
    expect(document.activeElement).toBe(first)
  })

  it('焦点落在面板本身（初始 focus 就是 panel）时，Shift+Tab 必须回卷到最后一个可聚焦元素', () => {
    setNodes([videoNode('a')])
    openViaTrigger()
    const panel = screen.getByTestId('assembly-dialog')
    const focusables = [...panel.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled])')]
    const last = focusables[focusables.length - 1]!

    // 这就是打开瞬间的真实状态：panel(tabindex=-1) 自己拿着焦点
    panel.focus()
    expect(document.activeElement).toBe(panel)

    const notPrevented = fireEvent.keyDown(panel, { key: 'Tab', shiftKey: true })
    // 返回 false 表示 handler 调用了 preventDefault —— 焦点不会退到背后的 Dock/画布
    expect(notPrevented).toBe(false)
    expect(document.activeElement).toBe(last)
  })

  it('焦点在面板本身时，正向 Tab 进入第一个可聚焦元素', () => {
    setNodes([videoNode('a')])
    openViaTrigger()
    const panel = screen.getByTestId('assembly-dialog')
    const focusables = [...panel.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled])')]
    const first = focusables[0]!

    panel.focus()
    const notPrevented = fireEvent.keyDown(panel, { key: 'Tab' })
    expect(notPrevented).toBe(false)
    expect(document.activeElement).toBe(first)
  })

  it('关闭后焦点回到打开它的入口按钮', () => {
    setNodes([videoNode('a')])
    const { trigger, onClose } = openViaTrigger()
    fireEvent.click(screen.getByTestId('assembly-close'))
    expect(onClose).toHaveBeenCalled()
    cleanup()
    // 关闭（卸载）之后焦点必须回到入口，而不是丢到 body
    expect(document.activeElement).toBe(trigger)
  })

  it('移除正在聚焦的那一行后，焦点仍在弹窗内', () => {
    setNodes([videoNode('a')])
    openViaTrigger()
    const removeButton = screen.getByTestId('assembly-remove-a')
    removeButton.focus()
    fireEvent.click(removeButton)
    const panel = screen.getByTestId('assembly-dialog')
    expect(panel.contains(document.activeElement)).toBe(true)
  })

  it('提交进入忙态后焦点仍在弹窗内（不跳回画布）', async () => {
    let release: (() => void) | null = null
    loadSeedsSpy.mockImplementation(
      async () =>
        new Promise((resolve) => {
          release = () => resolve({ ok: false, message: '等一下' })
        }),
    )
    setNodes([videoNode('a')])
    openViaTrigger()
    const submit = screen.getByTestId('assembly-submit')
    submit.focus()
    fireEvent.click(submit)
    await waitFor(() => expect(screen.getByTestId('assembly-submit')).toBeDisabled())
    const panel = screen.getByTestId('assembly-dialog')
    expect(panel.contains(document.activeElement)).toBe(true)
    act(() => release!())
  })
})

/**
 * R11：可选「同时带入分镜配音」。
 *
 * 默认关闭 —— 开关关掉时提交必须完全走原来的 video-only 合同；
 * 打开后每一镜都要说清自己的配音状态（就绪 / 没有 / 不可用+原因），
 * 说不清的整批拦下，绝不静默漏掉声音。
 */
function imageNode(id: string): CanvasNode {
  return {
    id,
    type: 'image',
    position: { x: 0, y: 0 },
    data: { kind: 'image', title: id, status: 'succeeded', assetId: `asset-${id}` },
  } as CanvasNode
}

function audioNode(
  id: string,
  options: { status?: CanvasNode['data']['status']; assetId?: string | null; taskId?: string } = {},
): CanvasNode {
  return {
    id,
    type: 'audio',
    position: { x: 0, y: 0 },
    data: {
      kind: 'audio',
      title: `台词 ${id}`,
      status: options.status ?? 'succeeded',
      assetId: options.assetId === undefined ? `asset-${id}` : (options.assetId ?? undefined),
      taskId: options.taskId,
    },
  } as CanvasNode
}

/** 一个合法镜头组：1 图 + 1 视频 + 1 音频 + image→video 连线。 */
function shotScene(options: { id: string; audio?: boolean; y?: number }) {
  const imageId = `${options.id}-img`
  const videoId = `${options.id}-video`
  const audioId = `${options.id}-audio`
  const nodes: CanvasNode[] = [imageNode(imageId), videoNode(videoId, { y: options.y ?? 0 })]
  const memberIds = [imageId, videoId]
  if (options.audio !== false) {
    nodes.push(audioNode(audioId))
    memberIds.push(audioId)
  }
  return {
    nodes,
    edges: [{ id: `${imageId}->${videoId}`, source: imageId, target: videoId }],
    groups: [{ id: options.id, name: options.id, x: 0, y: options.y ?? 0, w: 400, h: 300, memberIds }],
    videoId,
    audioId,
  }
}

function setScene(scene: { nodes: CanvasNode[]; edges: { id: string; source: string; target: string }[]; groups: unknown[] }) {
  useCanvasStore.setState({
    nodes: scene.nodes,
    edges: scene.edges as never,
    groups: scene.groups as never,
    canvasId: 'canvas-1',
  })
  useProjectStore.setState({ canvasId: 'canvas-1' })
}

function dubbedToggle() {
  return screen.getByTestId('assembly-dubbed-toggle').querySelector('input') as HTMLInputElement
}

describe('可选带入分镜配音：默认关闭、逐镜状态、歧义拦截', () => {
  it('默认关闭：不显示配音状态，提交仍走原 video-only 会话（不带 dubbed）', async () => {
    const scene = shotScene({ id: 'g1' })
    setScene(scene)
    render(<VideoAssemblyDialog onClose={() => {}} />)

    expect(dubbedToggle().checked).toBe(false)
    expect(screen.queryByTestId(`assembly-audio-${scene.videoId}`)).toBeNull()

    fireEvent.click(screen.getByTestId('assembly-submit'))
    await waitFor(() => expect(useStudioSession.getState().session).not.toBeNull())
    const session = useStudioSession.getState().session!
    expect(session.dubbed).toBeUndefined()
    expect(session.seeds).toHaveLength(1)
    expect(session.seeds![0]!.file.type).toBe('video/mp4')
  })

  it('打开后逐镜显示配音：就绪 / 没有配音 分别说清，并给出带入数量', async () => {
    const withAudio = shotScene({ id: 'g1', y: 0 })
    const withoutAudio = shotScene({ id: 'g2', audio: false, y: 400 })
    setScene({
      nodes: [...withAudio.nodes, ...withoutAudio.nodes],
      edges: [...withAudio.edges, ...withoutAudio.edges],
      groups: [...withAudio.groups, ...withoutAudio.groups],
    })
    render(<VideoAssemblyDialog onClose={() => {}} />)

    fireEvent.click(dubbedToggle())
    expect(dubbedToggle().checked).toBe(true)
    await waitFor(() => expect(screen.getByTestId('assembly-dubbed-summary')).toBeInTheDocument())

    expect(screen.getByTestId(`assembly-audio-${withAudio.videoId}`).textContent).toContain('g1-audio')
    expect(screen.getByTestId(`assembly-audio-${withoutAudio.videoId}`).textContent).toContain('无配音')
    expect(screen.getByTestId('assembly-dubbed-summary').textContent).toContain('1 段配音')
    expect(screen.getByTestId('assembly-dubbed-summary').textContent).toContain('1 段仅视频')
  })

  it('打开后提交：seeds 是「先视频后配音」，dubbed.clips 的索引指向真实文件位', async () => {
    const scene = shotScene({ id: 'g1' })
    setScene(scene)
    // 配音素材在归属校验里必须是 audio，取回来也必须是音频字节
    validateAssets.mockImplementation(async (ids: string[]) =>
      ids.map((id) => ({ id, kind: id.includes('audio') ? 'audio' : 'video' })),
    )
    fetchAssetBlobData.mockImplementation(async (id: string) => ({
      blob: new Blob([id], { type: id.includes('audio') ? 'audio/wav' : 'video/mp4' }),
      mime: id.includes('audio') ? 'audio/wav' : 'video/mp4',
      name: id,
    }))
    render(<VideoAssemblyDialog onClose={() => {}} />)

    fireEvent.click(dubbedToggle())
    fireEvent.click(screen.getByTestId('assembly-submit'))
    await waitFor(() => expect(useStudioSession.getState().session).not.toBeNull())

    const session = useStudioSession.getState().session!
    expect(session.seeds!.map((seed) => seed.file.type)).toEqual(['video/mp4', 'audio/wav'])
    expect(session.dubbed).toEqual({ clips: [{ video: 0, audio: 1, label: `镜头 ${scene.videoId}` }] })
    // 归属校验要同时包括视频与配音素材
    expect(validateAssets).toHaveBeenCalledWith([`asset-${scene.videoId}`, `asset-${scene.audioId}`])
  })

  it('配音还在生成 → 照实说明并拦下整批（不打开、不静默省略）', async () => {
    const scene = shotScene({ id: 'g1' })
    scene.nodes = scene.nodes.map((node) =>
      node.id === scene.audioId
        ? ({ ...node, data: { ...node.data, status: 'running' } } as CanvasNode)
        : node,
    )
    setScene(scene)
    render(<VideoAssemblyDialog onClose={() => {}} />)

    fireEvent.click(dubbedToggle())
    fireEvent.click(screen.getByTestId('assembly-submit'))
    await waitFor(() => expect(screen.getByTestId('assembly-error')).toBeInTheDocument())
    expect(screen.getByTestId('assembly-error').textContent).toContain('生成中')
    expect(useStudioSession.getState().session).toBeNull()
  })

  it('镜头属于两个分组（说不清用哪段配音）→ 拦下并点名镜头', async () => {
    const scene = shotScene({ id: 'g1' })
    const other = { id: 'g2', name: 'g2', x: 0, y: 400, w: 400, h: 300, memberIds: [scene.videoId, 'other-img'] }
    setScene({
      nodes: [...scene.nodes, imageNode('other-img')],
      edges: scene.edges,
      groups: [...scene.groups, other],
    })
    render(<VideoAssemblyDialog onClose={() => {}} />)

    fireEvent.click(dubbedToggle())
    fireEvent.click(screen.getByTestId('assembly-submit'))
    await waitFor(() => expect(screen.getByTestId('assembly-error')).toBeInTheDocument())
    expect(screen.getByTestId('assembly-error').textContent).toContain('分组')
    expect(useStudioSession.getState().session).toBeNull()
  })

  it('await 期间配音来源变了 → 零打开，并说明这次没有打开剪辑台', async () => {
    const scene = shotScene({ id: 'g1' })
    setScene(scene)
    validateAssets.mockImplementation(async (ids: string[]) => {
      // 校验回来的路上，用户在同组里换了那一段配音的产物
      const nodes = useCanvasStore.getState().nodes.map((node) =>
        node.id === scene.audioId
          ? ({ ...node, data: { ...node.data, assetId: 'asset-other' } } as CanvasNode)
          : node,
      )
      useCanvasStore.setState({ nodes })
      return ids.map((id) => ({ id, kind: id.startsWith('asset-') && id.includes('audio') ? 'audio' : 'video' }))
    })
    render(<VideoAssemblyDialog onClose={() => {}} />)

    fireEvent.click(dubbedToggle())
    fireEvent.click(screen.getByTestId('assembly-submit'))
    await waitFor(() => expect(screen.getByTestId('assembly-error')).toBeInTheDocument())
    expect(screen.getByTestId('assembly-error').textContent).toContain('剪辑台')
    expect(useStudioSession.getState().session).toBeNull()
  })

  it('加载中不能改开关或改顺序（冻结这一批）', async () => {
    const scene = shotScene({ id: 'g1' })
    setScene(scene)
    let release: (() => void) | null = null
    validateAssets.mockImplementation(
      (ids: string[]) =>
        new Promise((resolve) => {
          release = () => resolve(ids.map((id) => ({ id, kind: id.includes('audio') ? 'audio' : 'video' })))
        }),
    )
    render(<VideoAssemblyDialog onClose={() => {}} />)

    fireEvent.click(dubbedToggle())
    fireEvent.click(screen.getByTestId('assembly-submit'))
    await waitFor(() => expect(validateAssets).toHaveBeenCalled())
    expect(dubbedToggle()).toBeDisabled()
    expect(screen.getByTestId(`assembly-remove-${scene.videoId}`)).toBeDisabled()
    await act(async () => {
      release?.()
    })
  })
})

/**
 * 复审补强：taskId、分镜关系快照、导航目标的守卫。
 *
 * 这些都不是"状态字段"层面的检查——它们防的是**来源与归属在异步窗口里变了**：
 * 视频/配音节点还在跑任务、组的成员/连线被改、用户已经切到另一张图但画布 store 还没换。
 */
describe('复审补强：任务中 / 关系漂移 / 导航漂移一律零打开', () => {
  it('视频节点带着 taskId（idle/succeeded + 旧素材）→ 不可选、快照也不收', () => {
    const busyVideo = {
      ...videoNode('busy'),
      data: { ...videoNode('busy').data, status: 'succeeded', assetId: 'asset-busy', taskId: 'task-1' },
    } as CanvasNode
    const clean = videoNode('clean')
    setNodes([busyVideo, clean])
    render(<VideoAssemblyDialog onClose={() => {}} />)

    expect(candidateRow('busy').querySelector('input')).toBeDisabled()
    expect(candidateRow('busy').textContent).toContain('生成中')
    // 预选只收可用的那个
    expect(screen.getByTestId('assembly-count').textContent).toBe('1')
  })

  it('加载途中视频节点开始跑任务 → 零打开', async () => {
    setNodes([videoNode('v1')])
    validateAssets.mockImplementation(async (ids: string[]) => {
      useCanvasStore.setState({
        nodes: [
          {
            ...videoNode('v1'),
            data: { ...videoNode('v1').data, taskId: 'task-late' },
          } as CanvasNode,
        ],
      })
      return ids.map((id) => ({ id, kind: 'video' }))
    })
    render(<VideoAssemblyDialog onClose={() => {}} />)
    fireEvent.click(screen.getByTestId('assembly-submit'))
    await waitFor(() => expect(screen.getByTestId('assembly-error')).toBeInTheDocument())
    expect(useStudioSession.getState().session).toBeNull()
  })

  it('打开配音后，加载途中配音节点开始跑任务 → 零打开', async () => {
    const scene = shotScene({ id: 'g1' })
    setScene(scene)
    validateAssets.mockImplementation(async (ids: string[]) => {
      useCanvasStore.setState({
        nodes: useCanvasStore.getState().nodes.map((node) =>
          node.id === scene.audioId
            ? ({ ...node, data: { ...node.data, taskId: 'task-voice' } } as CanvasNode)
            : node,
        ),
      })
      return ids.map((id) => ({ id, kind: id.includes('audio') ? 'audio' : 'video' }))
    })
    render(<VideoAssemblyDialog onClose={() => {}} />)
    fireEvent.click(dubbedToggle())
    fireEvent.click(screen.getByTestId('assembly-submit'))
    await waitFor(() => expect(screen.getByTestId('assembly-error')).toBeInTheDocument())
    expect(useStudioSession.getState().session).toBeNull()
  })

  it('打开配音后，加载途中组里移走音频成员 → 关系变了，零打开', async () => {
    const scene = shotScene({ id: 'g1' })
    setScene(scene)
    validateAssets.mockImplementation(async (ids: string[]) => {
      useCanvasStore.setState({
        groups: [
          {
            ...(scene.groups[0] as { id: string }),
            memberIds: (scene.groups[0] as unknown as { memberIds: string[] }).memberIds.filter(
              (id) => id !== scene.audioId,
            ),
          } as never,
        ],
      })
      return ids.map((id) => ({ id, kind: id.includes('audio') ? 'audio' : 'video' }))
    })
    render(<VideoAssemblyDialog onClose={() => {}} />)
    fireEvent.click(dubbedToggle())
    fireEvent.click(screen.getByTestId('assembly-submit'))
    await waitFor(() => expect(screen.getByTestId('assembly-error')).toBeInTheDocument())
    expect(screen.getByTestId('assembly-error').textContent).toContain('关系')
    expect(useStudioSession.getState().session).toBeNull()
  })

  it('打开配音后，加载途中把图片成员换成另一张图（组仍合法、音频没变）→ 关系变了，零打开', async () => {
    const scene = shotScene({ id: 'g1' })
    setScene(scene)
    validateAssets.mockImplementation(async (ids: string[]) => {
      useCanvasStore.setState({
        nodes: [...useCanvasStore.getState().nodes, imageNode('g1-img2')],
        edges: [{ id: 'g1-img2->v', source: 'g1-img2', target: scene.videoId }] as never,
        groups: [
          {
            id: 'g1',
            name: 'g1',
            x: 0,
            y: 0,
            w: 400,
            h: 300,
            memberIds: ['g1-img2', scene.videoId, scene.audioId],
          },
        ] as never,
      })
      return ids.map((id) => ({ id, kind: id.includes('audio') ? 'audio' : 'video' }))
    })
    render(<VideoAssemblyDialog onClose={() => {}} />)
    fireEvent.click(dubbedToggle())
    fireEvent.click(screen.getByTestId('assembly-submit'))
    await waitFor(() => expect(screen.getByTestId('assembly-error')).toBeInTheDocument())
    expect(screen.getByTestId('assembly-error').textContent).toContain('关系')
    expect(useStudioSession.getState().session).toBeNull()
  })

  it('打开配音后，加载途中把未分组的镜头塞进一个合法（无音频）组 → 关系变了，零打开', async () => {
    const solo = videoNode('solo')
    setNodes([solo])
    validateAssets.mockImplementation(async (ids: string[]) => {
      useCanvasStore.setState({
        nodes: [imageNode('solo-img'), solo],
        edges: [{ id: 'solo-img->solo', source: 'solo-img', target: 'solo' }] as never,
        groups: [{ id: 'g-new', name: 'g-new', x: 0, y: 0, w: 400, h: 300, memberIds: ['solo-img', 'solo'] }] as never,
      })
      return ids.map((id) => ({ id, kind: 'video' }))
    })
    render(<VideoAssemblyDialog onClose={() => {}} />)
    fireEvent.click(dubbedToggle())
    fireEvent.click(screen.getByTestId('assembly-submit'))
    await waitFor(() => expect(screen.getByTestId('assembly-error')).toBeInTheDocument())
    expect(screen.getByTestId('assembly-error').textContent).toContain('关系')
    expect(useStudioSession.getState().session).toBeNull()
  })

  it('打开配音后，加载途中删掉图→视频连线 → 关系变了，零打开', async () => {
    const scene = shotScene({ id: 'g1' })
    setScene(scene)
    validateAssets.mockImplementation(async (ids: string[]) => {
      useCanvasStore.setState({ edges: [] })
      return ids.map((id) => ({ id, kind: id.includes('audio') ? 'audio' : 'video' }))
    })
    render(<VideoAssemblyDialog onClose={() => {}} />)
    fireEvent.click(dubbedToggle())
    fireEvent.click(screen.getByTestId('assembly-submit'))
    await waitFor(() => expect(screen.getByTestId('assembly-error')).toBeInTheDocument())
    expect(screen.getByTestId('assembly-error').textContent).toContain('关系')
    expect(useStudioSession.getState().session).toBeNull()
  })

  it('导航已经切到另一张图（projectStore 已变、画布 store 还没加载）→ 零打开', async () => {
    setNodes([videoNode('v1')])
    useProjectStore.setState({ canvasId: 'canvas-1' })
    validateAssets.mockImplementation(async (ids: string[]) => {
      // 用户点了另一张图：导航目标先变，画布 store 还是旧图
      useProjectStore.setState({ canvasId: 'canvas-B' })
      return ids.map((id) => ({ id, kind: 'video' }))
    })
    render(<VideoAssemblyDialog onClose={() => {}} />)
    fireEvent.click(screen.getByTestId('assembly-submit'))
    await waitFor(() => expect(screen.getByTestId('assembly-error')).toBeInTheDocument())
    expect(useStudioSession.getState().session).toBeNull()
  })
})

/* ------------------------------------------------------------------------------------------
 * R15：同时带入分镜字幕
 * ---------------------------------------------------------------------------------------- */

function setStoryboard(options: { ambiguous?: boolean } = {}) {
  const image = {
    id: 'img',
    type: 'image',
    position: { x: 0, y: 0 },
    data: { kind: 'image', title: '图', status: 'succeeded', assetId: 'asset-img' },
  } as CanvasNode
  const v1 = videoNode('v1', { y: 0 })
  const v2 = videoNode('v2', { y: 100 })
  const audio = {
    id: 'aud',
    type: 'audio',
    position: { x: 0, y: 200 },
    data: {
      kind: 'audio',
      title: '台词',
      status: 'succeeded',
      assetId: 'asset-aud',
      prompt: '第一句话。',
    },
  } as CanvasNode
  useCanvasStore.setState({
    nodes: [image, v1, audio, v2],
    edges: [{ id: 'e-img-v1', source: 'img', target: 'v1' }],
    groups: options.ambiguous
      ? [
          { id: 'g1', name: '镜头1', x: 0, y: 0, w: 420, h: 440, memberIds: ['img', 'v1', 'aud'] },
          { id: 'g2', name: '镜头2', x: 0, y: 0, w: 420, h: 440, memberIds: ['img', 'v1'] },
        ]
      : [{ id: 'g1', name: '镜头1', x: 0, y: 0, w: 420, h: 440, memberIds: ['img', 'v1', 'aud'] }],
    canvasId: 'canvas-1',
  })
  useProjectStore.setState({ canvasId: 'canvas-1' })
}

describe('同时带入分镜字幕', () => {
  it('开关默认关闭；开启后逐镜预填该镜唯一的台词，没台词的镜留空可手填', async () => {
    setStoryboard()
    render(<VideoAssemblyDialog onClose={() => {}} />)
    const toggle = screen.getByTestId('assembly-captions-toggle')
    expect((within(toggle).getByRole('checkbox') as HTMLInputElement).checked).toBe(false)
    expect(screen.queryByTestId('assembly-caption-input-v1')).toBeNull()

    fireEvent.click(within(toggle).getByRole('checkbox'))
    await waitFor(() => expect(screen.getByTestId('assembly-caption-input-v1')).toBeInTheDocument())
    expect((screen.getByTestId('assembly-caption-input-v1') as HTMLTextAreaElement).value).toBe('第一句话。')
    expect((screen.getByTestId('assembly-caption-input-v2') as HTMLTextAreaElement).value).toBe('')
    expect(screen.getByTestId('assembly-captions-summary')).toHaveTextContent('共 1 段')
  })

  it('改过的草稿：关掉字幕开关再关闭弹窗也必须先确认（不能静默丢）', async () => {
    const onClose = vi.fn()
    setStoryboard()
    render(<VideoAssemblyDialog onClose={onClose} />)
    fireEvent.click(within(screen.getByTestId('assembly-captions-toggle')).getByRole('checkbox'))
    await waitFor(() => expect(screen.getByTestId('assembly-caption-input-v1')).toBeInTheDocument())
    fireEvent.change(screen.getByTestId('assembly-caption-input-v1'), { target: { value: '我改过的台词。' } })
    // 关掉字幕开关（草稿仍然改过）
    fireEvent.click(within(screen.getByTestId('assembly-captions-toggle')).getByRole('checkbox'))
    fireEvent.click(screen.getByTestId('assembly-close'))
    expect(screen.getByTestId('assembly-caption-discard-hint')).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('assembly-caption-keep-editing'))
    expect(screen.queryByTestId('assembly-caption-discard-hint')).toBeNull()
    // Esc 与按钮同一路径
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.getByTestId('assembly-caption-discard-hint')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('assembly-caption-discard'))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('提交前：改过但没带出去的草稿要先确认，确认前不打开工作台', async () => {
    setStoryboard()
    render(<VideoAssemblyDialog onClose={() => {}} />)
    fireEvent.click(within(screen.getByTestId('assembly-captions-toggle')).getByRole('checkbox'))
    await waitFor(() => expect(screen.getByTestId('assembly-caption-input-v1')).toBeInTheDocument())
    fireEvent.change(screen.getByTestId('assembly-caption-input-v1'), { target: { value: '改了但不带出去。' } })
    // 关掉字幕开关 = 这次不带字幕
    fireEvent.click(within(screen.getByTestId('assembly-captions-toggle')).getByRole('checkbox'))

    fireEvent.click(screen.getByTestId('assembly-submit'))
    expect(screen.getByTestId('assembly-drop-drafts-hint')).toHaveTextContent('镜头 v1')
    expect(useStudioSession.getState().session).toBeNull()

    fireEvent.click(screen.getByTestId('assembly-drop-drafts-confirm'))
    await waitFor(() => expect(useStudioSession.getState().session).not.toBeNull())
    const session = useStudioSession.getState().session!
    expect(session.captions).toBeUndefined()
    expect(session.seeds!.map((seed) => seed.sourceAssetId)).toEqual(['asset-v1', 'asset-v2'])
  })

  it('提交前：只提醒确实没送出的那一镜（移除的那镜），已送出的一镜不再重复确认', async () => {
    setStoryboard()
    render(<VideoAssemblyDialog onClose={() => {}} />)
    fireEvent.click(within(screen.getByTestId('assembly-captions-toggle')).getByRole('checkbox'))
    await waitFor(() => expect(screen.getByTestId('assembly-caption-input-v1')).toBeInTheDocument())
    fireEvent.change(screen.getByTestId('assembly-caption-input-v1'), { target: { value: 'v1 的草稿。' } })
    fireEvent.change(screen.getByTestId('assembly-caption-input-v2'), { target: { value: 'v2 的草稿。' } })
    // 把 v1 从这次成片里移除：它的草稿不会被带走
    fireEvent.click(screen.getByTestId('assembly-remove-v1'))

    fireEvent.click(screen.getByTestId('assembly-submit'))
    const hint = screen.getByTestId('assembly-drop-drafts-hint')
    expect(hint).toHaveTextContent('镜头 v1')
    expect(hint).not.toHaveTextContent('镜头 v2')
    expect(useStudioSession.getState().session).toBeNull()

    fireEvent.click(screen.getByTestId('assembly-drop-drafts-confirm'))
    await waitFor(() => expect(useStudioSession.getState().session).not.toBeNull())
    const session = useStudioSession.getState().session!
    expect(session.seeds!.map((seed) => seed.sourceAssetId)).toEqual(['asset-v2'])
    expect(session.captions?.clips).toEqual([{ video: 0, segments: ['v2 的草稿。'] }])
  })

  it('确认丢弃后又有新的丢弃项：必须重新确认，不能沿用上一次的集合', async () => {
    useCanvasStore.setState({
      nodes: [videoNode('v1'), videoNode('v2', { y: 100 }), videoNode('v3', { y: 200 })],
      edges: [],
      groups: [],
      canvasId: 'canvas-1',
    })
    useProjectStore.setState({ canvasId: 'canvas-1' })
    render(<VideoAssemblyDialog onClose={() => {}} />)
    fireEvent.click(within(screen.getByTestId('assembly-captions-toggle')).getByRole('checkbox'))
    await waitFor(() => expect(screen.getByTestId('assembly-caption-input-v1')).toBeInTheDocument())
    fireEvent.change(screen.getByTestId('assembly-caption-input-v1'), { target: { value: 'v1 的草稿。' } })
    fireEvent.change(screen.getByTestId('assembly-caption-input-v2'), { target: { value: 'v2 的草稿。' } })
    fireEvent.change(screen.getByTestId('assembly-caption-input-v3'), { target: { value: 'v3 的草稿。' } })

    // 先移除 v1 → 只提醒 v1
    fireEvent.click(screen.getByTestId('assembly-remove-v1'))
    fireEvent.click(screen.getByTestId('assembly-submit'))
    expect(screen.getByTestId('assembly-drop-drafts-hint')).toHaveTextContent('镜头 v1')
    expect(screen.getByTestId('assembly-drop-drafts-hint')).not.toHaveTextContent('镜头 v2')

    // 还没确认就再移除 dirty 的 v2：确认作废，重算后要同时提醒 v1 与 v2
    fireEvent.click(screen.getByTestId('assembly-remove-v2'))
    expect(screen.queryByTestId('assembly-drop-drafts-hint')).toBeNull()
    fireEvent.click(screen.getByTestId('assembly-submit'))
    const hint = screen.getByTestId('assembly-drop-drafts-hint')
    expect(hint).toHaveTextContent('镜头 v1')
    expect(hint).toHaveTextContent('镜头 v2')
    expect(hint).not.toHaveTextContent('镜头 v3')
    expect(useStudioSession.getState().session).toBeNull()

    fireEvent.click(screen.getByTestId('assembly-drop-drafts-confirm'))
    await waitFor(() => expect(useStudioSession.getState().session).not.toBeNull())
    const session = useStudioSession.getState().session!
    expect(session.seeds!.map((seed) => seed.sourceAssetId)).toEqual(['asset-v3'])
    expect(session.captions?.clips).toEqual([{ video: 0, segments: ['v3 的草稿。'] }])
  })

  it('草稿会被带出去时不弹确认：直接打开工作台并带上字幕计划', async () => {
    setStoryboard()
    render(<VideoAssemblyDialog onClose={() => {}} />)
    fireEvent.click(within(screen.getByTestId('assembly-captions-toggle')).getByRole('checkbox'))
    await waitFor(() => expect(screen.getByTestId('assembly-caption-input-v1')).toBeInTheDocument())
    fireEvent.change(screen.getByTestId('assembly-caption-input-v1'), { target: { value: '带出去的台词。' } })
    fireEvent.click(screen.getByTestId('assembly-submit'))
    await waitFor(() => expect(useStudioSession.getState().session).not.toBeNull())
    expect(screen.queryByTestId('assembly-drop-drafts-hint')).toBeNull()
    expect(useStudioSession.getState().session!.captions?.clips).toEqual([
      { video: 0, segments: ['带出去的台词。'] },
      { video: 1, segments: [] },
    ])
  })

  it('字幕来源说不清：明确报原因并不打开工作台', async () => {
    setStoryboard({ ambiguous: true })
    render(<VideoAssemblyDialog onClose={() => {}} />)
    fireEvent.click(within(screen.getByTestId('assembly-captions-toggle')).getByRole('checkbox'))
    await waitFor(() => expect(screen.getByTestId('assembly-caption-input-v1')).toBeInTheDocument())
    fireEvent.change(screen.getByTestId('assembly-caption-input-v1'), { target: { value: '有字的。' } })
    fireEvent.click(screen.getByTestId('assembly-submit'))
    expect(screen.getByTestId('assembly-error')).toHaveTextContent('多个分组')
    expect(useStudioSession.getState().session).toBeNull()
  })

  it('所有镜都没字：明确失败；超过每镜 2000 码点也不截断', async () => {
    setStoryboard()
    render(<VideoAssemblyDialog onClose={() => {}} />)
    fireEvent.click(within(screen.getByTestId('assembly-captions-toggle')).getByRole('checkbox'))
    await waitFor(() => expect(screen.getByTestId('assembly-caption-input-v1')).toBeInTheDocument())
    fireEvent.change(screen.getByTestId('assembly-caption-input-v1'), { target: { value: '' } })
    fireEvent.click(screen.getByTestId('assembly-submit'))
    expect(screen.getByTestId('assembly-error')).toHaveTextContent('至少给一镜写字幕')

    fireEvent.change(screen.getByTestId('assembly-caption-input-v1'), {
      target: { value: '字'.repeat(2001) },
    })
    fireEvent.click(screen.getByTestId('assembly-submit'))
    expect(screen.getByTestId('assembly-error')).toHaveTextContent('2000')
    expect(useStudioSession.getState().session).toBeNull()
  })
})

/**
 * R15 字幕单独启用时的 deferred guard：素材加载在飞（validateAssets 被 hold 住）期间，
 * 台词来源 / 图→视频连线 / token 任何一项变化，都必须 0 openFilmBatch、不取音频、
 * 且用户改过的字幕草稿留在弹窗里（不被自动派生覆盖）。
 */
describe('字幕单独启用：加载期间来源漂移', () => {
  function holdLoader() {
    let release: (() => void) | null = null
    validateAssets.mockImplementation(
      async (ids: string[]) =>
        new Promise((resolve) => {
          release = () => resolve(ids.map((id) => ({ id, kind: 'video' })))
        }),
    )
    return () => release
  }

  async function startCaptionSubmit(onClose: () => void) {
    render(<VideoAssemblyDialog onClose={onClose} />)
    fireEvent.click(within(screen.getByTestId('assembly-captions-toggle')).getByRole('checkbox'))
    await waitFor(() => expect(screen.getByTestId('assembly-caption-input-v1')).toBeInTheDocument())
    fireEvent.change(screen.getByTestId('assembly-caption-input-v1'), { target: { value: '用户改过的台词。' } })
    fireEvent.click(screen.getByTestId('assembly-submit'))
    await waitFor(() => expect(validateAssets).toHaveBeenCalled())
  }

  function expectDraftKept() {
    expect((screen.getByTestId('assembly-caption-input-v1') as HTMLTextAreaElement).value).toBe('用户改过的台词。')
  }

  it('加载期间同组 audio 的台词改了：整批作废，草稿保留，不取音频', async () => {
    setStoryboard()
    const release = holdLoader()
    await startCaptionSubmit(() => {})

    act(() =>
      useCanvasStore.setState({
        nodes: useCanvasStore.getState().nodes.map((node) =>
          node.id === 'aud' ? { ...node, data: { ...node.data, prompt: '被改掉的台词。' } } : node,
        ),
      }),
    )
    act(() => release()!())
    await waitFor(() => expect(screen.getByTestId('assembly-error')).toBeInTheDocument())
    expect(screen.getByTestId('assembly-error')).toHaveTextContent('台词')
    expect(useStudioSession.getState().session).toBeNull()
    expect(fetchAssetBlobData).not.toHaveBeenCalled()
    expectDraftKept()
  })

  it('加载期间图→视频连线的身份变了：整批作废，草稿保留', async () => {
    setStoryboard()
    const release = holdLoader()
    await startCaptionSubmit(() => {})

    act(() =>
      useCanvasStore.setState({
        edges: [{ id: 'e-renamed', source: 'img', target: 'v1' }],
      }),
    )
    act(() => release()!())
    await waitFor(() => expect(screen.getByTestId('assembly-error')).toBeInTheDocument())
    expect(screen.getByTestId('assembly-error')).toHaveTextContent('台词')
    expect(useStudioSession.getState().session).toBeNull()
    expect(fetchAssetBlobData).not.toHaveBeenCalled()
    expectDraftKept()
  })

  it('加载期间 token 换了：整批作废，草稿保留，不取音频', async () => {
    setStoryboard()
    const release = holdLoader()
    await startCaptionSubmit(() => {})

    localStorage.setItem(
      'huabu_token',
      `header.${btoa(JSON.stringify({ sub: 'u1', nonce: 'rotated' }))}.signature`,
    )
    act(() => release()!())
    await waitFor(() => expect(screen.getByTestId('assembly-error')).toBeInTheDocument())
    expect(screen.getByTestId('assembly-error')).toHaveTextContent('登录状态')
    expect(useStudioSession.getState().session).toBeNull()
    expect(fetchAssetBlobData).not.toHaveBeenCalled()
    expectDraftKept()
  })
})
