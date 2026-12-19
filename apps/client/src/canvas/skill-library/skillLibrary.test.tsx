import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  ApiError,
  fetchSkillCatalog,
  fetchSkillDetail,
  type SkillCatalogPage,
  type SkillCategory,
  type SkillDetail,
  type SkillSummary,
} from '@/api/client'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'

import { SkillLibraryDialog } from './SkillLibraryDialog'
import { SESSION_EXPIRED } from './skillPrompt'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  fetchSkillCatalog: vi.fn(),
  fetchSkillDetail: vi.fn(),
}))

const CATEGORIES: SkillCategory[] = [
  { key: 'audio', label: '音频与配音', total: 40 },
  { key: 'shot', label: '分镜与镜头', total: 120 },
  { key: 'other', label: '其他', total: 0 },
]

const summary = (id: string, patch: Partial<SkillSummary> = {}): SkillSummary => ({
  id,
  name: `技能${id}`,
  description: `描述${id}`,
  category: 'shot',
  category_label: '分镜与镜头',
  node_kind: 'text',
  scenario: `场景${id}`,
  cover_url: `https://cdn.test/${id}.png`,
  author: '作者',
  like_count: 12,
  use_pv: 3456,
  has_doc: true,
  ...patch,
})

const catalogPage = (
  items: SkillSummary[],
  patch: Partial<SkillCatalogPage> = {},
): SkillCatalogPage => ({
  items,
  total: items.length,
  page: 1,
  page_size: 24,
  categories: CATEGORIES,
  ...patch,
})

const detailOf = (id: string, patch: Partial<SkillDetail> = {}): SkillDetail => ({
  ...summary(id),
  version: '1.0.1',
  result_type: 1,
  input_spec: '输入一段画面描述',
  output_spec: '输出 9:16 竖版分镜脚本',
  eval_result: '机器评审 9/10',
  doc: '# 用法\n1. 先写分镜',
  doc_truncated: false,
  ...patch,
})

const node = (id: string, position = { x: 0, y: 0 }): CanvasNode => ({
  id,
  type: 'text',
  position,
  data: { kind: 'text', title: id, status: 'idle' },
})

function seed(nodes: CanvasNode[] = [node('old')]) {
  useCanvasStore.setState({
    nodes,
    edges: [],
    groups: [],
    canvasId: 'canvas-1',
    version: 2,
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

let onClose: ReturnType<typeof vi.fn>

function mount() {
  return render(<SkillLibraryDialog onClose={onClose} />)
}

const nodesNow = () => useCanvasStore.getState().nodes
const button = (testId: string) => screen.getByTestId(testId)
const listCalls = () => vi.mocked(fetchSkillCatalog).mock.calls

beforeEach(() => {
  localStorage.clear()
  // 必须是能解出 sub 的假 JWT：canvasBinding() 依赖身份，'token-a' 这种明文解不出 sub
  localStorage.setItem(
    'huabu_token',
    `header.${btoa(JSON.stringify({ sub: 'user-a' })).replace(/=+$/, '')}.sig`,
  )
  onClose = vi.fn()
  seed()
  vi.mocked(fetchSkillCatalog).mockReset().mockResolvedValue(catalogPage([summary('s1')]))
  vi.mocked(fetchSkillDetail).mockReset().mockImplementation(async (id: string) => detailOf(id))
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  localStorage.clear()
})

describe('技能库：列表与搜索', () => {
  it('首屏按第 1 页拉 24 条，卡片给出名称/分类/节点类型/点赞与使用量/封面', async () => {
    vi.mocked(fetchSkillCatalog).mockResolvedValue(catalogPage([
      summary('s1', { name: '黏土风定妆', node_kind: 'image', like_count: 12345, use_pv: 987 }),
    ]))
    mount()

    await waitFor(() => expect(button('sk-grid')).toBeTruthy())
    const query = listCalls()[0][0]
    expect(query).toMatchObject({ page: 1, page_size: 24 })
    // 没有搜索词、没有分类时不该往查询串里塞空参数
    expect(query?.q).toBeUndefined()
    expect(query?.category).toBeUndefined()

    expect(button('sk-name-s1').textContent).toBe('黏土风定妆')
    const card = button('sk-card-s1')
    expect(card.textContent).toContain('分镜与镜头')
    expect(card.textContent).toContain('图片')
    expect(card.textContent).toContain('1.2万')
    expect(card.textContent).toContain('987')

    const cover = card.querySelector('img')
    expect(cover?.getAttribute('alt')).toBe('黏土风定妆')
    expect(cover?.getAttribute('src')).toBe('https://cdn.test/s1.png')
    // 分类标签栏是「全部」+ 服务端给的 3 个分类
    expect(screen.getByTestId('sk-cat-all')).toBeTruthy()
    expect(screen.getByTestId('sk-cat-audio')).toBeTruthy()
    expect(screen.getByTestId('sk-cat-other')).toBeTruthy()
  })

  it('封面加载失败静默处理：卡片还在，图被换成占位', async () => {
    mount()
    await waitFor(() => expect(button('sk-grid')).toBeTruthy())
    const cover = button('sk-card-s1').querySelector('img')
    expect(cover).not.toBeNull()
    await act(async () => {
      fireEvent.error(cover!)
    })
    expect(button('sk-card-s1').querySelector('img')).toBeNull()
    expect(button('sk-card-s1').querySelector('.sk-cover--empty')).not.toBeNull()
  })

  it('搜索 300ms 后才发请求，连续输入只发一次，清空回到全量', async () => {
    mount()
    await waitFor(() => expect(button('sk-grid')).toBeTruthy())
    const before = listCalls().length

    act(() => {
      fireEvent.change(screen.getByTestId('sk-search'), { target: { value: '分' } })
      fireEvent.change(screen.getByTestId('sk-search'), { target: { value: '分镜' } })
    })
    // 防抖窗口内一个请求都不该发
    expect(listCalls().length).toBe(before)

    await waitFor(() => expect(listCalls().at(-1)?.[0]?.q).toBe('分镜'))
    expect(listCalls().length).toBe(before + 1)
    expect(listCalls().at(-1)?.[0]?.page).toBe(1)

    await act(async () => { fireEvent.click(button('sk-search-clear')) })
    await waitFor(() => expect(listCalls().at(-1)?.[0]?.q).toBeUndefined())
    expect((screen.getByTestId('sk-search') as HTMLInputElement).value).toBe('')
  })

  it('切换分类带 category 并回到第 1 页', async () => {
    vi.mocked(fetchSkillCatalog).mockImplementation(async (query) => catalogPage(
      [summary('s1')],
      { total: 200, page: query?.page ?? 1 },
    ))
    mount()
    await waitFor(() => expect(button('sk-grid')).toBeTruthy())

    await act(async () => { fireEvent.click(button('sk-next')) })
    await waitFor(() => expect(listCalls().at(-1)?.[0]?.page).toBe(2))

    await act(async () => { fireEvent.click(button('sk-cat-audio')) })
    const last = listCalls().at(-1)?.[0]
    expect(last?.category).toBe('audio')
    expect(last?.page).toBe(1)
    expect(button('sk-cat-audio').getAttribute('aria-pressed')).toBe('true')
  })

  it('翻页：第 1 页不能上一页，翻到第 2 页后可以翻回来', async () => {
    vi.mocked(fetchSkillCatalog).mockImplementation(async (query) => catalogPage(
      [summary(`p${query?.page ?? 1}`)],
      { total: 50, page: query?.page ?? 1 },
    ))
    mount()
    await waitFor(() => expect(button('sk-grid')).toBeTruthy())
    expect(button('sk-prev').hasAttribute('disabled')).toBe(true)
    expect(button('sk-page-text').textContent).toContain('第 1-24 条 / 共 50 条')

    await act(async () => { fireEvent.click(button('sk-next')) })
    await waitFor(() => expect(button('sk-name-p2')).toBeTruthy())
    expect(listCalls().at(-1)?.[0]?.page).toBe(2)
    // 第 2 页是 25-48（每页 24 条），共 50 条 → 3 页
    expect(button('sk-page-text').textContent).toContain('第 25-48 条 / 共 50 条')
    expect(button('sk-page-text').textContent).toContain('第 2/3 页')

    await act(async () => { fireEvent.click(button('sk-prev')) })
    await waitFor(() => expect(listCalls().at(-1)?.[0]?.page).toBe(1))
  })

  it('搜索无结果给中文空态，错误态不会伪装成空列表', async () => {
    mount()
    await waitFor(() => expect(button('sk-grid')).toBeTruthy())
    vi.mocked(fetchSkillCatalog).mockResolvedValue(catalogPage([]))

    act(() => {
      fireEvent.change(screen.getByTestId('sk-search'), { target: { value: '不存在的关键词' } })
    })
    await waitFor(() => expect(button('sk-empty')).toBeTruthy())
    expect(button('sk-empty').textContent).toContain('这个关键词下没有技能')
    expect(screen.queryByTestId('sk-list-error')).toBeNull()
  })

  it('列表失败给重试按钮，重试成功才渲染列表', async () => {
    vi.mocked(fetchSkillCatalog)
      .mockRejectedValueOnce(new Error('服务器打盹'))
      .mockResolvedValueOnce(catalogPage([summary('s1')]))
    mount()

    await waitFor(() => expect(button('sk-list-error')).toBeTruthy())
    expect(button('sk-list-error').textContent).toContain('服务器打盹')
    // 失败不是空列表：不能出现「没有技能」
    expect(screen.queryByTestId('sk-empty')).toBeNull()

    await act(async () => { fireEvent.click(button('sk-list-retry')) })
    await waitFor(() => expect(button('sk-grid')).toBeTruthy())
    expect(listCalls().length).toBe(2)
  })

  it('401 直接告诉用户去重新登录', async () => {
    vi.mocked(fetchSkillCatalog).mockRejectedValue(new ApiError('unauthorized', '未登录', 401))
    mount()
    await waitFor(() => expect(button('sk-list-error')).toBeTruthy())
    expect(button('sk-list-error').textContent).toContain(SESSION_EXPIRED)
    expect(button('sk-list-retry')).toBeTruthy()
  })
})

describe('技能库：详情', () => {
  it('点卡片取详情并逐段展示，正文按 Markdown 原文放进 pre', async () => {
    mount()
    await waitFor(() => expect(button('sk-grid')).toBeTruthy())
    expect(screen.queryByTestId('sk-detail')).toBeNull()

    await act(async () => { fireEvent.click(button('sk-card-s1')) })
    await waitFor(() => expect(button('sk-detail-body')).toBeTruthy())

    expect(fetchSkillDetail).toHaveBeenCalledWith('s1')
    const body = button('sk-detail').textContent
    expect(body).toContain('描述s1')
    expect(body).toContain('场景s1')
    expect(body).toContain('输入一段画面描述')
    expect(body).toContain('输出 9:16 竖版分镜脚本')
    expect(body).toContain('机器评审 9/10')

    // 不渲染 Markdown：`# 用法` 原样作为字符出现
    expect(button('sk-doc').textContent).toContain('# 用法')
    expect(button('sk-doc').tagName).toBe('PRE')
  })

  it('doc 为空时明确写「这条技能没有附带正文」', async () => {
    vi.mocked(fetchSkillDetail).mockResolvedValue(detailOf('s1', { doc: '', has_doc: false }))
    mount()
    await waitFor(() => expect(button('sk-grid')).toBeTruthy())
    await act(async () => { fireEvent.click(button('sk-card-s1')) })

    await waitFor(() => expect(button('sk-doc-empty')).toBeTruthy())
    expect(button('sk-doc-empty').textContent).toBe('这条技能没有附带正文')
    expect(screen.queryByTestId('sk-doc')).toBeNull()
  })

  it('doc_truncated 为真时提示正文过长已截断', async () => {
    vi.mocked(fetchSkillDetail).mockResolvedValue(detailOf('s1', { doc_truncated: true }))
    mount()
    await waitFor(() => expect(button('sk-grid')).toBeTruthy())
    await act(async () => { fireEvent.click(button('sk-card-s1')) })

    await waitFor(() => expect(button('sk-doc-truncated')).toBeTruthy())
    expect(button('sk-doc-truncated').textContent).toContain('正文过长已截断')
    expect(button('sk-doc')).toBeTruthy()
  })

  it('详情失败给重试，重试成功后展示内容', async () => {
    vi.mocked(fetchSkillDetail)
      .mockRejectedValueOnce(new ApiError('boom', '详情炸了', 500))
      .mockResolvedValueOnce(detailOf('s1'))
    mount()
    await waitFor(() => expect(button('sk-grid')).toBeTruthy())
    await act(async () => { fireEvent.click(button('sk-card-s1')) })

    await waitFor(() => expect(button('sk-detail-error')).toBeTruthy())
    expect(button('sk-detail-error').textContent).toContain('技能详情加载失败')
    // 详情没到手就不该出现插入按钮：否则会插一个没有提示词的节点
    expect(screen.queryByTestId('sk-insert')).toBeNull()

    await act(async () => { fireEvent.click(button('sk-detail-retry')) })
    await waitFor(() => expect(button('sk-detail-body')).toBeTruthy())
    expect(button('sk-insert')).toBeTruthy()
  })
})

describe('技能库：插入画布', () => {
  it('插入只调一次 addFilledNode：节点类型/标题/提示词都对，窗口不关，一次撤销可整体移除', async () => {
    mount()
    await waitFor(() => expect(button('sk-grid')).toBeTruthy())
    await act(async () => { fireEvent.click(button('sk-card-s1')) })
    await waitFor(() => expect(button('sk-insert')).toBeTruthy())

    await act(async () => { fireEvent.click(button('sk-insert')) })

    const nodes = nodesNow()
    expect(nodes).toHaveLength(2)
    const added = nodes[1]
    expect(added.type).toBe('text')
    expect(added.data.title).toBe('技能s1')
    expect(added.data.prompt).toContain('技能s1')
    expect(added.data.prompt).toContain('描述s1')
    expect(added.data.prompt).toContain('场景s1')
    expect(added.data.prompt).toContain('输出 9:16 竖版分镜脚本')
    // 落点不是原点：不能压在已有的 (0,0) 节点上
    expect(added.position).not.toEqual({ x: 0, y: 0 })

    expect(button('sk-notice').textContent).toContain('已插入「技能s1」到画布')
    expect(onClose).not.toHaveBeenCalled()

    act(() => { useCanvasStore.getState().undo() })
    expect(nodesNow()).toHaveLength(1)
  })

  it('node_kind 决定节点类型；连插两条沿右下错开不重叠', async () => {
    vi.mocked(fetchSkillDetail).mockResolvedValue(detailOf('s1', { node_kind: 'video' }))
    mount()
    await waitFor(() => expect(button('sk-grid')).toBeTruthy())
    await act(async () => { fireEvent.click(button('sk-card-s1')) })
    await waitFor(() => expect(button('sk-insert')).toBeTruthy())

    await act(async () => { fireEvent.click(button('sk-insert')) })
    await act(async () => { fireEvent.click(button('sk-insert')) })

    const added = nodesNow().slice(1)
    expect(added).toHaveLength(2)
    expect(added.every((entry) => entry.type === 'video')).toBe(true)
    expect(added[1].position.x).toBe(added[0].position.x + 40)
    expect(added[1].position.y).toBe(added[0].position.y + 40)
  })
})

describe('技能库：剧本类技能落到剧本节点', () => {
  it('category 是 script 时插脚本节点，标签与提示都如实写「剧本」', async () => {
    vi.mocked(fetchSkillCatalog).mockResolvedValue(catalogPage([
      summary('s9', { category: 'script', category_label: '剧本创作', node_kind: 'text' }),
    ]))
    vi.mocked(fetchSkillDetail).mockImplementation(async (id: string) => detailOf(id, {
      category: 'script',
      category_label: '剧本创作',
      node_kind: 'text',
    }))
    mount()
    await waitFor(() => expect(button('sk-grid')).toBeTruthy())

    // 卡片上的类型标签必须是剧本，不能照 node_kind 显示成「文本」
    expect(button('sk-card-s9').textContent).toContain('剧本')
    expect(button('sk-card-s9').textContent).not.toContain('文本')

    await act(async () => { fireEvent.click(button('sk-card-s9')) })
    await waitFor(() => expect(button('sk-detail-body')).toBeTruthy())
    expect(button('sk-detail-body').textContent).toContain('剧本')

    await act(async () => { fireEvent.click(button('sk-insert')) })
    const added = nodesNow().slice(1)
    expect(added).toHaveLength(1)
    expect(added[0].type).toBe('script')
    expect(added[0].data.kind).toBe('script')
    expect(added[0].data.title).toBe('技能s9')
    expect(added[0].data.prompt).toContain('技能s9')
    expect(button('sk-notice').textContent).toBe('已插入「技能s9」剧本节点，可直接拆镜')
  })

  it('非 script 分类仍按 node_kind 插入（回归）', async () => {
    vi.mocked(fetchSkillCatalog).mockResolvedValue(catalogPage([
      summary('s2', { category: 'shot', node_kind: 'image' }),
    ]))
    vi.mocked(fetchSkillDetail).mockImplementation(
      async (id: string) => detailOf(id, { node_kind: 'image' }),
    )
    mount()
    await waitFor(() => expect(button('sk-grid')).toBeTruthy())
    expect(button('sk-card-s2').textContent).toContain('图片')

    await act(async () => { fireEvent.click(button('sk-card-s2')) })
    await waitFor(() => expect(button('sk-insert')).toBeTruthy())
    await act(async () => { fireEvent.click(button('sk-insert')) })

    const added = nodesNow().slice(1)
    expect(added).toHaveLength(1)
    expect(added[0].type).toBe('image')
    expect(button('sk-notice').textContent).toBe('已插入「技能s2」到画布')
  })
})

describe('技能库：窗口语义', () => {
  it('是带 aria-label 的模态对话框', async () => {
    mount()
    await waitFor(() => expect(button('sk-grid')).toBeTruthy())
    const dialog = button('skill-library')
    expect(dialog.getAttribute('role')).toBe('dialog')
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(dialog.getAttribute('aria-label')).toBe('技能库')
  })

  it('Esc 关闭', async () => {
    mount()
    await waitFor(() => expect(button('sk-grid')).toBeTruthy())
    act(() => {
      fireEvent.keyDown(button('skill-library'), { key: 'Escape' })
    })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('点遮罩空白处关闭', async () => {
    mount()
    await waitFor(() => expect(button('sk-grid')).toBeTruthy())
    const backdrop = document.querySelector('.sk-backdrop')!
    act(() => { fireEvent.mouseDown(backdrop) })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('「关闭」按钮关闭', async () => {
    mount()
    await waitFor(() => expect(button('sk-grid')).toBeTruthy())
    act(() => { fireEvent.click(button('sk-close')) })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('卸载后晚到的响应不再写状态（用 console.error 探针 + 不抛错断言）', async () => {
    // React 18 起对"卸载后 setState"不再告警，所以这里断言的是：
    // 晚到响应既不抛错、也不触发 React 的任何告警；真正的闸门是组件里的 unmountedRef。
    let resolveList: ((value: SkillCatalogPage) => void) | null = null
    vi.mocked(fetchSkillCatalog).mockImplementation(
      () => new Promise<SkillCatalogPage>((resolve) => { resolveList = resolve }),
    )
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const view = mount()
    await waitFor(() => expect(fetchSkillCatalog).toHaveBeenCalled())
    view.unmount()

    await act(async () => {
      resolveList?.(catalogPage([summary('s1')]))
      await Promise.resolve()
    })

    expect(errorSpy).not.toHaveBeenCalled()
    expect(screen.queryByTestId('skill-library')).toBeNull()
    expect(screen.queryByTestId('sk-grid')).toBeNull()
  })
})

describe('技能「插入并生成」', () => {
  it('选好模型后插入节点、落盘、再交给运行器只跑这一个节点', async () => {
    const run = vi.fn(async () => {})
    const flushSave = vi.fn(async () => {})
    // 目录里要有 image 模型，否则「插入并生成」会按"没有可用模型"直接拒绝
    useCanvasStore.setState({
      flushSave,
      modelsLoaded: true,
      models: [{
        uid: 'm-text', id: 'txt-1', provider: 'p', display_name: '文本模型',
        kind: 'text', credit_rate: 2, supports_reference: false,
      }],
    })
    // 运行器是独立 store：这里换成桩，断言"调用了、且只传这一个 id"
    const { useRunner } = await import('@/canvas/runnerStore')
    useRunner.setState({ run })

    mount()
    await waitFor(() => expect(button('sk-grid')).toBeTruthy())
    await act(async () => { fireEvent.click(button(`sk-card-${'s1'}`)) })
    await waitFor(() => expect(button('sk-insert-run')).toBeTruthy())

    await act(async () => { fireEvent.click(button('sk-insert-run')) })

    const nodes = nodesNow()
    const created = nodes.find((node) => node.id !== 'old')
    expect(created).toBeTruthy()
    // 节点必须带 modelId，否则运行器会判"没有模型"跳过
    expect(created?.data.modelId).toBeTruthy()
    expect(flushSave).toHaveBeenCalled()
    expect(run).toHaveBeenCalledWith([created!.id])
  })

  it('保存失败：撤回插入、说明这次没提交，再点一次也不会插出第二个节点', async () => {
    const run = vi.fn(async () => {})
    const flushSave = vi.fn(async () => {
      throw new Error('网络断了')
    })
    useCanvasStore.setState({
      flushSave,
      modelsLoaded: true,
      models: [{
        uid: 'm-text', id: 'txt-1', provider: 'p', display_name: '文本模型',
        kind: 'text', credit_rate: 2, supports_reference: false,
      }],
    })
    const { useRunner } = await import('@/canvas/runnerStore')
    useRunner.setState({ run })

    mount()
    await waitFor(() => expect(button('sk-grid')).toBeTruthy())
    await act(async () => { fireEvent.click(button('sk-card-s1')) })
    await waitFor(() => expect(button('sk-insert-run')).toBeTruthy())

    const before = nodesNow().length
    await act(async () => { fireEvent.click(button('sk-insert-run')) })

    // ① 用户看得见：报错说清"这次生成没有提交"，并带上服务端/网络给的原因
    await waitFor(() => expect(button('sk-notice-error')).toBeTruthy())
    const text = button('sk-notice-error').textContent ?? ''
    expect(text).toContain('保存没成功')
    expect(text).toContain('这次生成没有提交')
    expect(text).toContain('网络断了')

    // ② 没走到运行器 = 没有任何提交、没有计费可能
    expect(run).not.toHaveBeenCalled()
    // ③ 插入被撤回：节点数回到点击前，所以"再点一次"是安全的重试而不是第二条
    expect(nodesNow()).toHaveLength(before)

    await act(async () => { fireEvent.click(button('sk-insert-run')) })
    await waitFor(() => expect(flushSave).toHaveBeenCalledTimes(2))
    expect(run).not.toHaveBeenCalled()
    expect(nodesNow()).toHaveLength(before)
  })

  it('已提交后运行器出错：不说"可以重试"，而是明说已经提交、别再点', async () => {
    const run = vi.fn(async () => {
      throw new Error('提交超时')
    })
    const flushSave = vi.fn(async () => {})
    useCanvasStore.setState({
      flushSave,
      modelsLoaded: true,
      models: [{
        uid: 'm-text', id: 'txt-1', provider: 'p', display_name: '文本模型',
        kind: 'text', credit_rate: 2, supports_reference: false,
      }],
    })
    const { useRunner } = await import('@/canvas/runnerStore')
    useRunner.setState({ run })

    mount()
    await waitFor(() => expect(button('sk-grid')).toBeTruthy())
    await act(async () => { fireEvent.click(button('sk-card-s1')) })
    await waitFor(() => expect(button('sk-insert-run')).toBeTruthy())
    const before = nodesNow().length
    await act(async () => { fireEvent.click(button('sk-insert-run')) })

    await waitFor(() => expect(button('sk-notice-error')).toBeTruthy())
    const text = button('sk-notice-error').textContent ?? ''
    expect(text).toContain('不要再点一次')
    // 已经提交的节点必须留着：撤掉会让用户以为"没生成"，从而重试造成重复扣费
    expect(nodesNow()).toHaveLength(before + 1)
  })

  it('画布没有绑定时不插入任何节点，并说明原因', async () => {
    // 没有画布 → canvasBinding() 为 null（比删 token 更直接：身份解析不走 mock）
    useCanvasStore.setState({
      canvasId: null,
      modelsLoaded: true,
      models: [{
        uid: 'm-text', id: 'txt-1', provider: 'p', display_name: '文本模型',
        kind: 'text', credit_rate: 2, supports_reference: false,
      }],
    })
    mount()
    await waitFor(() => expect(button('sk-grid')).toBeTruthy())
    await act(async () => { fireEvent.click(button(`sk-card-${'s1'}`)) })
    await waitFor(() => expect(button('sk-insert-run')).toBeTruthy())

    const before = nodesNow().length
    await act(async () => { fireEvent.click(button('sk-insert-run')) })

    expect(nodesNow()).toHaveLength(before)
    expect(button('sk-notice-error').textContent).toContain('画布还没准备好')
  })
})

describe('技能库：分条折叠（长文档切片）', () => {
  // 服务端**不折**（total 是真实条目数 1648）：折叠发生在客户端渲染层——
  // 入口条目成卡，分条收进详情页的小节导航
  const PARTS = [
    { id: 'root-a1', part: 'A1', title: '输出语言与资产命名' },
    { id: 'root-a5', part: 'A5', title: '站位：世界坐标 + 画面坐标' },
  ]

  function mockSplitDoc() {
    vi.mocked(fetchSkillCatalog).mockResolvedValue(catalogPage([
      summary('root', { name: '画布制作工作流' }),
    ]))
    vi.mocked(fetchSkillDetail).mockImplementation(async (id: string) => (
      id === 'root'
        ? detailOf('root', { doc: '## 总览\n| 条目 | 分条 |', parts: PARTS })
        : detailOf(id, { doc: `# ${id} 的正文` })
    ))
  }

  it('分条不单独成卡：列表只有入口条目，分条收在详情页的小节导航里', async () => {
    // 故意把分条也塞进列表响应：客户端必须再兜一层，不让碎卡片冒出来
    vi.mocked(fetchSkillCatalog).mockResolvedValue(catalogPage([
      summary('root', { name: '画布制作工作流' }),
      summary('root-a1', { name: 'A1 · 输出语言', parent: 'root', part: 'A1' }),
      summary('root-a5', { name: 'A5 · 站位', parent: 'root', part: 'A5' }),
    ]))
    vi.mocked(fetchSkillDetail).mockImplementation(async (id: string) => (
      id === 'root'
        ? detailOf('root', { doc: '## 总览\n| 条目 | 分条 |', parts: PARTS })
        : detailOf(id, { doc: `# ${id} 的正文` })
    ))
    mount()
    await waitFor(() => expect(button('sk-grid')).toBeTruthy())

    expect(screen.queryByTestId('sk-card-root-a1')).toBeNull()
    expect(screen.queryByTestId('sk-card-root-a5')).toBeNull()
    expect(button('sk-card-root')).toBeTruthy()

    await act(async () => { fireEvent.click(button('sk-card-root')) })
    await waitFor(() => expect(button('sk-parts')).toBeTruthy())
    expect(button('sk-part-A1').textContent).toContain('输出语言与资产命名')
    expect(button('sk-part-A5').textContent).toContain('站位：世界坐标 + 画面坐标')
    // 入口条目自己的正文（总览 + 索引）照旧显示，没有被分条顶掉
    expect(button('sk-doc').textContent).toContain('## 总览')
    // 还没钻进分条时不显示「回到总览」
    expect(screen.queryByTestId('sk-part-back')).toBeNull()
  })

  it('点小节钻进分条：拉那条的详情、给出面包屑与「回到总览」，返回后导航还在', async () => {
    mockSplitDoc()
    mount()
    await waitFor(() => expect(button('sk-grid')).toBeTruthy())
    await act(async () => { fireEvent.click(button('sk-card-root')) })
    await waitFor(() => expect(button('sk-part-A5')).toBeTruthy())

    await act(async () => { fireEvent.click(button('sk-part-A5')) })
    await waitFor(() => expect(vi.mocked(fetchSkillDetail).mock.calls.at(-1)?.[0]).toBe('root-a5'))
    await waitFor(() => expect(button('sk-detail-breadcrumb')).toBeTruthy())
    expect(button('sk-detail-breadcrumb').textContent).toContain('A5')
    expect(button('sk-detail-breadcrumb').textContent).toContain('画布制作工作流')
    expect(button('sk-doc').textContent).toBe('# root-a5 的正文')
    // 分条自己不再往下拆：导航区消失
    expect(screen.queryByTestId('sk-parts')).toBeNull()

    await act(async () => { fireEvent.click(button('sk-part-back')) })
    await waitFor(() => expect(vi.mocked(fetchSkillDetail).mock.calls.at(-1)?.[0]).toBe('root'))
    await waitFor(() => expect(button('sk-parts')).toBeTruthy())
    expect(button('sk-doc').textContent).toContain('## 总览')
    expect(screen.queryByTestId('sk-part-back')).toBeNull()
  })

  it('父条目不在本页：拿分条兜底成一张卡，点进去落到入口条目再钻进这一节', async () => {
    // 页边界把父条切成另一页：列表里只剩这条分条
    vi.mocked(fetchSkillCatalog).mockResolvedValue(catalogPage([
      summary('root-a5', { name: 'A5 · 站位', parent: 'root', part: 'A5' }),
    ]))
    vi.mocked(fetchSkillDetail).mockImplementation(async (id: string) => (
      id === 'root'
        ? detailOf('root', { doc: '## 总览', parts: PARTS })
        : detailOf(id, { doc: `# ${id} 的正文` })
    ))
    mount()
    await waitFor(() => expect(button('sk-grid')).toBeTruthy())

    // 卡片 id 指回入口条目，分条自己的卡片不出现
    expect(screen.queryByTestId('sk-card-root-a5')).toBeNull()
    expect(button('sk-card-root')).toBeTruthy()

    await act(async () => { fireEvent.click(button('sk-card-root')) })
    // 先取入口条目详情，再自动钻进命中的那一节
    await waitFor(() => expect(vi.mocked(fetchSkillDetail).mock.calls.at(-1)?.[0]).toBe('root-a5'))
    await waitFor(() => expect(button('sk-detail-breadcrumb').textContent).toContain('A5'))
  })

  it('搜索命中小节：卡片标出命中小节，点开自动落到那一节并高亮', async () => {
    vi.mocked(fetchSkillCatalog).mockResolvedValue(catalogPage([
      summary('root', { name: '画布制作工作流', matched_parts: ['A5'] }),
    ]))
    vi.mocked(fetchSkillDetail).mockImplementation(async (id: string) => (
      id === 'root'
        ? detailOf('root', { doc: '## 总览', parts: PARTS })
        : detailOf(id, { doc: `# ${id} 的正文` })
    ))
    mount()
    await waitFor(() => expect(button('sk-grid')).toBeTruthy())

    // 卡片上直接说明是因为哪个小节对上了关键词
    expect(button('sk-hit-root').textContent).toContain('命中小节 A5')

    await act(async () => { fireEvent.click(button('sk-card-root')) })
    // 详情一到就自动钻进命中的那一节，不用用户自己再点一次
    await waitFor(() => expect(vi.mocked(fetchSkillDetail).mock.calls.at(-1)?.[0]).toBe('root-a5'))
    await waitFor(() => expect(button('sk-detail-breadcrumb').textContent).toContain('A5'))
    expect(button('sk-part-back')).toBeTruthy()

    // 回到总览：命中小节的标记还在（来处的 summary 带着 matched_parts）
    await act(async () => { fireEvent.click(button('sk-part-back')) })
    await waitFor(() => expect(button('sk-part-A5')).toBeTruthy())
    expect(button('sk-part-A5').getAttribute('data-hit')).toBe('true')
    expect(button('sk-part-A1').getAttribute('data-hit')).toBeNull()
  })

  it('插入用的是当前查看的那一条：钻进分条后插入的是分条的提示词', async () => {
    mockSplitDoc()
    useCanvasStore.setState({
      modelsLoaded: true,
      models: [],
    })
    mount()
    await waitFor(() => expect(button('sk-grid')).toBeTruthy())
    await act(async () => { fireEvent.click(button('sk-card-root')) })
    await waitFor(() => expect(button('sk-part-A5')).toBeTruthy())
    await act(async () => { fireEvent.click(button('sk-part-A5')) })
    await waitFor(() => expect(button('sk-doc').textContent).toBe('# root-a5 的正文'))

    const before = nodesNow().length
    await act(async () => { fireEvent.click(button('sk-insert')) })
    expect(nodesNow()).toHaveLength(before + 1)
    const created = nodesNow().at(-1)!
    // 落的是分条那条的详情（名字来自服务端的分条条目），不是入口条目
    expect(created.data.title).toBe('技能root-a5')
  })
})

/**
 * 来源分段：全库只有两类来源（LibTV 模板 1601 条、Toonflow 方法论 47 条）。
 *
 * 为什么要在展示层分段：列表按全局热度（`use_pv`）降序，方法论是本地语料、
 * `use_pv=0`，搜「分镜」时第一条方法论在第 368 位。改排序会动数据层、波及 1601 条
 * 老条目，所以只加一个来源筛选 —— 默认「全部」，行为与改造前一致。
 */
describe('技能库：来源分段（模板 / 方法论）', () => {
  it('默认「全部」：请求不带 source，给出混排提示', async () => {
    vi.mocked(fetchSkillCatalog).mockResolvedValue(catalogPage([summary('a1')]))
    mount()
    await waitFor(() => expect(button('sk-grid')).toBeTruthy())

    // 不过滤就不该往查询串里塞空参数
    expect(listCalls()[0][0]?.source).toBeUndefined()
    expect(button('sk-source-all').getAttribute('aria-pressed')).toBe('true')
    expect(button('sk-source-hint').textContent).toContain('方法论')
  })

  it('切到「方法论」：带 source=toonflow 且回到第 1 页，混排提示消失', async () => {
    vi.mocked(fetchSkillCatalog).mockImplementation(async (query) => catalogPage(
      [summary('t1')],
      { total: 200, page: query?.page ?? 1 },
    ))
    mount()
    await waitFor(() => expect(button('sk-grid')).toBeTruthy())

    await act(async () => { fireEvent.click(button('sk-next')) })
    await waitFor(() => expect(listCalls().at(-1)?.[0]?.page).toBe(2))

    await act(async () => { fireEvent.click(button('sk-source-toonflow')) })
    const last = listCalls().at(-1)?.[0]
    expect(last?.source).toBe('toonflow')
    // 换来源必须回第 1 页，否则会请求「新来源的第 2 页」
    expect(last?.page).toBe(1)
    expect(button('sk-source-toonflow').getAttribute('aria-pressed')).toBe('true')
    expect(screen.queryByTestId('sk-source-hint')).toBeNull()
  })

  it('切到「模板」：带 source=liblib，空态文案指明当前来源', async () => {
    vi.mocked(fetchSkillCatalog).mockResolvedValue(catalogPage([summary('l1')]))
    mount()
    await waitFor(() => expect(button('sk-grid')).toBeTruthy())

    await act(async () => { fireEvent.click(button('sk-source-liblib')) })
    expect(listCalls().at(-1)?.[0]?.source).toBe('liblib')

    // 该来源下没有内容时，空态要说清「是模板里没有」，别让人以为整库空了
    vi.mocked(fetchSkillCatalog).mockResolvedValue(catalogPage([]))
    await act(async () => { fireEvent.click(button('sk-source-toonflow')) })
    await waitFor(() => expect(button('sk-source-toonflow').getAttribute('aria-pressed')).toBe('true'))
    expect(button('sk-empty').textContent).toContain('方法论')
    expect(button('sk-empty').textContent).toContain('全部')
  })
})

describe('技能库：模型目录三态（读失败 / 没有可用模型 / 正在读）', () => {
  const MODELS = [{
    uid: 'm-text', id: 'txt-1', provider: 'p', display_name: '文本模型',
    kind: 'text', credit_rate: 2, supports_reference: false,
  }]

  /** 打开详情并等模型区渲染出来（三态提示都在详情里） */
  async function openDetail() {
    mount()
    await waitFor(() => expect(button('sk-grid')).toBeTruthy())
    await act(async () => { fireEvent.click(button('sk-card-s1')) })
    await waitFor(() => expect(button('sk-detail')).toBeTruthy())
  }

  it('读取失败：说「读不到模型目录」并**在弹窗里**给重试按钮，下拉禁用', async () => {
    // store 的口径：失败时刻意不把 modelsLoaded 置真，只写 modelsError
    useCanvasStore.setState({ models: [], modelsLoaded: false, modelsError: '模型目录请求超时' })
    await openDetail()

    const text = button('sk-models-error').textContent ?? ''
    expect(text).toContain('读不到模型目录')
    // 原因要带上，别只说"失败了"
    expect(text).toContain('模型目录请求超时')
    // 重试按钮必须在弹窗里：弹窗盖住顶栏，只让用户去点顶栏等于没给
    expect(button('sk-models-retry')).toBeTruthy()
    // 读失败 ≠ 后台没有启用模型，两句话不能混
    expect(text).not.toContain('没有启用')
    expect((button('sk-model') as HTMLButtonElement).disabled).toBe(true)
  })

  it('读到了但这类节点没有可用模型：说「后台没有启用」，不说「读不到」', async () => {
    // 目录读成功、但里面没有 text 通道的模型
    useCanvasStore.setState({ models: [], modelsLoaded: true, modelsError: '' })
    await openDetail()

    const text = button('sk-models-empty').textContent ?? ''
    expect(text).toContain('后台没有启用')
    expect(text).not.toContain('读不到')
    // 这种情况重试没有意义，不给重试按钮（给了等于骗用户再试一次）
    expect(screen.queryByTestId('sk-models-retry')).toBeNull()
  })

  it('还没有结论：维持「正在读取模型目录…」，既不报错也不说没有模型', async () => {
    const loadModels = vi.fn(async () => {})
    useCanvasStore.setState({ models: [], modelsLoaded: false, modelsError: '', loadModels })
    await openDetail()

    expect(button('sk-models-loading').textContent ?? '').toContain('正在读取模型目录')
    expect(screen.queryByTestId('sk-models-error')).toBeNull()
    expect(screen.queryByTestId('sk-models-empty')).toBeNull()
    // 读不动的时候不该重复触发加载（否则失败一次就自旋）
    expect(loadModels).toHaveBeenCalledTimes(1)
  })

  it('点弹窗里的重试后成功：错误消失、下拉可用且有内容', async () => {
    const retryModels = vi.fn(async () => {
      useCanvasStore.setState({ models: MODELS, modelsLoaded: true, modelsError: '' })
    })
    useCanvasStore.setState({ models: [], modelsLoaded: false, modelsError: '网络断了', retryModels })
    await openDetail()
    expect(button('sk-models-error')).toBeTruthy()

    await act(async () => { fireEvent.click(button('sk-models-retry')) })

    await waitFor(() => expect(screen.queryByTestId('sk-models-error')).toBeNull())
    expect(retryModels).toHaveBeenCalledTimes(1)
    const select = button('sk-model') as HTMLButtonElement
    expect(select.disabled).toBe(false)
    // 目录回来了，下拉里就有东西了（这条技能是 text 节点，MODELS 里正好有 text 模型）
    expect(select.textContent ?? '').toContain('文本模型')
  })
})
