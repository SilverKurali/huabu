import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fetchCaseCatalog, type CaseCatalogPage, type CaseSummary } from '@/api/client'
import { useCanvasStore } from '@/store/canvas'

import { CaseLibraryDialog } from './CaseLibraryDialog'
import {
  buildWorkflowGraph,
  centerWorkflowOrigin,
  workflowKindSummary,
  workflowLevels,
} from './workflowInsert'

/**
 * 「把这条流程放到画布」：工作流 → 画布图，以及入口在窗口里的行为。
 *
 * 两层断言分开：
 * - `workflowInsert` 是纯函数，直接验布局/连线/缺模型判定，不需要渲染；
 * - 窗口层只验"有流程才出这颗按钮、点了到底调了哪个 store 动作、缺模型时不许插"。
 *   后端接口一律 mock，窗口单测不依赖任何在跑的服务。
 */
vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  fetchCaseCatalog: vi.fn(),
}))

const FLOW = {
  note: '改第一个节点，后面跟着变。',
  nodes: [
    { kind: 'text', title: '画面描述', prompt: '写清谁、在哪、做什么' },
    { kind: 'image', title: '出图', prompt: '' },
    { kind: 'video', title: '让图动起来', prompt: '镜头缓慢推进' },
  ],
  edges: [[0, 1], [1, 2]] as [number, number][],
}

const flowCase = (patch: Partial<CaseSummary> = {}): CaseSummary => ({
  id: 'official-flow',
  name: '文 → 图 → 视频',
  description: '三段式基础片',
  cover_url: '',
  final_output: '',
  author: 'huabu 官方',
  like_count: 0,
  tags: ['官方流程'],
  published_at: '2026年12月01日 10:00',
  workflow: FLOW,
  ...patch,
})

const plainCase = (): CaseSummary => ({
  id: 'plain',
  name: '别人的成片',
  description: '只有成片与封面',
  cover_url: 'https://cdn.example/a.jpg',
  final_output: 'https://cdn.example/a.mp4',
  author: 'Chuwei',
  like_count: 9,
  tags: ['仿真人'],
  published_at: '2026年10月26日 12:13',
  workflow: null,
})

const pageOf = (items: CaseSummary[]): CaseCatalogPage => ({
  items,
  total: items.length,
  page: 1,
  page_size: 24,
  tags: [{ key: '官方流程', label: '官方流程', total: 1 }],
})

const catalog = () => vi.mocked(fetchCaseCatalog)

beforeEach(() => {
  catalog().mockReset()
})

afterEach(() => {
  cleanup()
})

describe('workflowInsert（纯函数）', () => {
  it('按连线分层：0 → 1 → 2，而不是按录入顺序', () => {
    // 故意把"下游"写在数组前面，看层级是不是跟着连线走
    const shuffled = {
      note: '',
      nodes: [
        { kind: 'video', title: '视频', prompt: '' },
        { kind: 'text', title: '描述', prompt: '' },
        { kind: 'image', title: '图片', prompt: '' },
      ],
      edges: [[1, 2], [2, 0]] as [number, number][],
    }
    expect(workflowLevels(shuffled)).toEqual([2, 0, 1])
  })

  it('同层节点纵向铺开、不同层横向排开，且连线接在正确的 id 上', () => {
    const fan = {
      note: '',
      nodes: [
        { kind: 'text', title: '故事', prompt: '' },
        { kind: 'image', title: '镜头 1', prompt: '' },
        { kind: 'image', title: '镜头 2', prompt: '' },
      ],
      edges: [[0, 1], [0, 2]] as [number, number][],
    }
    let seq = 0
    const { graph, missing } = buildWorkflowGraph(fan, {
      origin: { x: 100, y: 50 },
      newId: (kind) => `${kind}-${(seq += 1)}`,
      modelFor: () => 'model-1',
    })
    expect(missing).toEqual([])
    expect(graph.nodes.map((node) => [node.x, node.y])).toEqual([
      [100, 50],
      [460, 50],
      [460, 250],
    ])
    expect(graph.edges).toEqual([
      { id: 'edge-text-1-image-2', source: 'text-1', target: 'image-2' },
      { id: 'edge-text-1-image-3', source: 'text-1', target: 'image-3' },
    ])
    expect(graph.nodes.every((node) => node.status === 'idle' && node.asset_id === null)).toBe(true)
    expect(graph.nodes[0].params).toEqual({ prompt: '', model_id: 'model-1' })
  })

  it('整块居中：三列两条的流程，包围盒中心落在给定点上', () => {
    const fan = {
      note: '',
      nodes: [
        { kind: 'text', title: 'a', prompt: '' },
        { kind: 'image', title: 'b', prompt: '' },
        { kind: 'image', title: 'c', prompt: '' },
      ],
      edges: [[0, 1], [0, 2]] as [number, number][],
    }
    const center = { x: 500, y: 400 }
    const origin = centerWorkflowOrigin(fan, center)
    const { graph } = buildWorkflowGraph(fan, {
      origin,
      newId: (kind) => kind,
      modelFor: () => 'm',
    })
    const xs = graph.nodes.map((node) => node.x)
    const ys = graph.nodes.map((node) => node.y)
    // 包围盒 = 最左节点左边 到 (最右节点 + 一列间距 + 卡片宽)
    const left = Math.min(...xs)
    const right = Math.max(...xs) + 300
    const top = Math.min(...ys)
    const bottom = Math.max(...ys) + 240
    expect(Math.round((left + right) / 2)).toBe(center.x)
    expect(Math.round((top + bottom) / 2)).toBe(center.y)
  })

  it('缺模型的品类会被点出来（按品类去重，顺序跟节点顺序一致）', () => {
    const { missing } = buildWorkflowGraph(FLOW, {
      origin: { x: 0, y: 0 },
      newId: (kind) => kind,
      modelFor: (kind) => (kind === 'image' ? undefined : 'm'),
    })
    expect(missing).toEqual(['image'])
  })

  it('一句话概括按层级合并：文本 → 图片 ×2', () => {
    const fan = {
      note: '',
      nodes: [
        { kind: 'text', title: 'a', prompt: '' },
        { kind: 'image', title: 'b', prompt: '' },
        { kind: 'image', title: 'c', prompt: '' },
      ],
      edges: [[0, 1], [0, 2]] as [number, number][],
    }
    expect(workflowKindSummary(fan)).toBe('文本 → 图片 ×2')
  })

  it('脏数据（越界连线、环）不会死循环也不会插出坏边', () => {
    const broken = {
      note: '',
      nodes: [
        { kind: 'text', title: 'a', prompt: '' },
        { kind: 'image', title: 'b', prompt: '' },
      ],
      edges: [[0, 1], [1, 0], [0, 9]] as [number, number][],
    }
    expect(workflowLevels(broken)).toHaveLength(2)
    const { graph } = buildWorkflowGraph(broken, {
      origin: { x: 0, y: 0 },
      newId: (kind) => kind,
      modelFor: () => 'm',
    })
    expect(graph.edges).toHaveLength(2)
    expect(graph.edges.every((edge) => edge.target !== undefined && edge.source !== undefined)).toBe(true)
  })
})

describe('案例库窗口：工作流入口', () => {
  it('有流程的案例出两颗按钮，没流程的只有一颗', async () => {
    catalog().mockResolvedValue(pageOf([flowCase(), plainCase()]))
    render(<CaseLibraryDialog onClose={vi.fn()} />)
    await waitFor(() => expect(screen.getByTestId('cl-card-official-flow')).toBeTruthy())

    fireEvent.click(screen.getByTestId('cl-card-official-flow'))
    expect(screen.getByTestId('cl-insert-flow')).toBeTruthy()
    expect(screen.getByTestId('cl-insert').textContent).toContain('只要提示词')

    fireEvent.click(screen.getByTestId('cl-card-plain'))
    expect(screen.queryByTestId('cl-insert-flow')).toBeNull()
    expect(screen.getByTestId('cl-insert').textContent).toContain('插入到画布')
  })

  it('点「把这条流程放到画布」按 nodes/edges 建节点并连线，一次 insertGraph', async () => {
    useCanvasStore.setState({
      nodes: [],
      edges: [],
      groups: [],
      canvasId: 'canvas-1',
      version: 1,
      viewport: { x: 0, y: 0, zoom: 1 },
      dirty: false,
      models: [
        { uid: 'm-text', id: 'm-text', kind: 'text' },
        { uid: 'm-image', id: 'm-image', kind: 'image' },
        { uid: 'm-video', id: 'm-video', kind: 'video' },
      ] as never,
    })
    const insertGraph = vi.fn(() => ({ added: 3, blocked: [] }))
    useCanvasStore.setState({ insertGraph } as never)

    catalog().mockResolvedValue(pageOf([flowCase()]))
    render(<CaseLibraryDialog onClose={vi.fn()} />)
    await waitFor(() => expect(screen.getByTestId('cl-card-official-flow')).toBeTruthy())
    fireEvent.click(screen.getByTestId('cl-card-official-flow'))
    fireEvent.click(screen.getByTestId('cl-insert-flow'))

    expect(insertGraph).toHaveBeenCalledTimes(1)
    const [graph, mode] = insertGraph.mock.calls[0] as unknown as [
      { nodes: { kind: string; params: { model_id?: string } }[]; edges: unknown[] },
      string,
    ]
    expect(mode).toBe('append')
    expect(graph.nodes).toHaveLength(3)
    expect(graph.edges).toHaveLength(2)
    expect(graph.nodes.map((node) => node.kind)).toEqual(['text', 'image', 'video'])
    expect(graph.nodes.map((node) => node.params.model_id)).toEqual(['m-text', 'm-image', 'm-video'])
    expect(screen.getByTestId('cl-notice').textContent).toContain('未生成、未扣费')
  })

  it('缺某个通道的模型时不插入，并说清缺什么', async () => {
    useCanvasStore.setState({
      nodes: [],
      edges: [],
      groups: [],
      canvasId: 'canvas-1',
      version: 1,
      viewport: { x: 0, y: 0, zoom: 1 },
      dirty: false,
      models: [{ uid: 'm-text', id: 'm-text', kind: 'text' }] as never,
    })
    const insertGraph = vi.fn(() => ({ added: 0, blocked: [] }))
    useCanvasStore.setState({ insertGraph } as never)

    catalog().mockResolvedValue(pageOf([flowCase()]))
    render(<CaseLibraryDialog onClose={vi.fn()} />)
    await waitFor(() => expect(screen.getByTestId('cl-card-official-flow')).toBeTruthy())
    fireEvent.click(screen.getByTestId('cl-card-official-flow'))
    fireEvent.click(screen.getByTestId('cl-insert-flow'))

    expect(insertGraph).not.toHaveBeenCalled()
    // 错误态用的 testid 是 cl-notice-error（窗口里 ok/error 两档分开，方便读屏区分）
    const notice = screen.getByTestId('cl-notice-error').textContent ?? ''
    expect(notice).toContain('image')
    expect(notice).toContain('video')
    expect(notice).toContain('没有插入')
  })
})
