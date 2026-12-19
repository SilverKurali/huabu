import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fetchCaseCatalog, type CaseCatalogPage, type CaseSummary } from '@/api/client'
import { useCanvasStore } from '@/store/canvas'

import { CaseLibraryDialog } from './CaseLibraryDialog'
import { AUTH_EXPIRED_HINT, NO_MATCH_HINT } from './casePrompt'

/**
 * 案例库窗口的用例。
 *
 * 全部 mock `@/api/client`：后端接口是并行开发的，窗口单测不该依赖任何在跑的服务。
 * 断言重点在契约上：请求参数（q / tag / page / page_size）、错误不得伪装成空列表、
 * 401 的专属文案，以及「插入到画布」到底调了哪个 store 动作、写了什么提示词。
 */
vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  fetchCaseCatalog: vi.fn(),
}))

const TAGS = [
  { key: '短片剧集', label: '短片剧集', total: 119 },
  { key: '仿真人', label: '仿真人', total: 88 },
]

const caseItem = (id: string, patch: Partial<CaseSummary> = {}): CaseSummary => ({
  id,
  name: `案例 ${id}`,
  description: `关于 ${id} 的故事`,
  cover_url: `https://cdn.example/${id}.jpg`,
  final_output: `https://cdn.example/${id}.mp4`,
  author: 'Chuwei',
  like_count: 108,
  tags: ['仿真人', '全网点赞30万+'],
  published_at: '2026年10月26日 12:13',
  ...patch,
})

const pageOf = (items: CaseSummary[], patch: Partial<CaseCatalogPage> = {}): CaseCatalogPage => ({
  items,
  total: items.length,
  page: 1,
  page_size: 24,
  tags: TAGS,
  ...patch,
})

function seed() {
  useCanvasStore.setState({
    nodes: [],
    edges: [],
    groups: [],
    canvasId: 'canvas-1',
    version: 1,
    viewport: { x: 0, y: 0, zoom: 1 },
    dirty: false,
  })
}

let onClose: ReturnType<typeof vi.fn>

function mount() {
  return render(<CaseLibraryDialog onClose={onClose} />)
}

const catalog = () => vi.mocked(fetchCaseCatalog)
const lastQuery = () => catalog().mock.calls[catalog().mock.calls.length - 1][0]

beforeEach(() => {
  onClose = vi.fn()
  seed()
  catalog().mockReset().mockResolvedValue(pageOf([caseItem('a1'), caseItem('a2')]))
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('首屏', () => {
  it('按默认条件拉第 1 页，并渲染名称/作者/点赞数/标签', async () => {
    mount()

    const grid = await screen.findByTestId('cl-grid')
    expect(catalog()).toHaveBeenCalledTimes(1)
    // 空搜索词不往查询串里塞 q；空标签不塞 tag
    expect(catalog().mock.calls[0][0]).toEqual({
      q: undefined,
      tag: undefined,
      page: 1,
      page_size: 24,
    })

    expect(within(grid).getByTestId('cl-name-a1')).toHaveTextContent('案例 a1')
    expect(within(grid).getByTestId('cl-author-a1')).toHaveTextContent('Chuwei')
    expect(within(grid).getByTestId('cl-likes-a1')).toHaveTextContent('108 赞')
    expect(screen.getByTestId('cl-page-text')).toHaveTextContent('第 1-2 条 / 共 2 条')
    expect(screen.getByRole('dialog', { name: '案例库' })).toBeInTheDocument()
  })

  it('标签栏来自服务端返回的 tags（全部 + 每个 label），不是写死的', async () => {
    mount()
    await screen.findByTestId('cl-grid')

    expect(screen.getByTestId('cl-tag-all')).toHaveTextContent('全部')
    expect(screen.getByTestId('cl-tag-短片剧集')).toHaveTextContent('短片剧集')
    expect(screen.getByTestId('cl-tag-仿真人')).toHaveTextContent('仿真人')
    // 服务端没给的标签不该凭空出现
    expect(screen.queryByTestId('cl-tag-音乐')).toBeNull()
  })

  it('卡片只显示前 3 个标签，多出的折成「+N」', async () => {
    catalog().mockResolvedValue(
      pageOf([caseItem('many', { tags: ['一', '二', '三', '四', '五'] })]),
    )
    mount()
    const tags = await screen.findByTestId('cl-tags-many')

    expect(within(tags).getByText('一')).toBeInTheDocument()
    expect(within(tags).getByText('三')).toBeInTheDocument()
    expect(within(tags).queryByText('四')).toBeNull()
    expect(screen.getByTestId('cl-tags-more-many')).toHaveTextContent('+2')
  })

  it('封面是外部 URL，加载失败静默留白（不留裂图、不抛错）', async () => {
    mount()
    const grid = await screen.findByTestId('cl-grid')
    const card = within(grid).getByTestId('cl-card-a1')
    const cover = card.querySelector('img')
    expect(cover).not.toBeNull()
    expect(cover).toHaveAttribute('src', 'https://cdn.example/a1.jpg')

    fireEvent.error(cover as Element)
    await waitFor(() => {
      expect(within(grid).getByTestId('cl-card-a1').querySelector('img')).toBeNull()
    })
    expect(within(grid).getByTestId('cl-cover-fallback-a1')).toBeInTheDocument()
  })

  it('无封面的案例渲染石墨兜底占位，不渲染空 <img>', async () => {
    catalog().mockResolvedValue(
      pageOf([caseItem('no-cover', { cover_url: '' })]),
    )
    mount()
    const grid = await screen.findByTestId('cl-grid')
    const card = within(grid).getByTestId('cl-card-no-cover')
    expect(card.querySelector('img')).toBeNull()
    expect(within(card).getByTestId('cl-cover-fallback-no-cover')).toHaveTextContent('提示词案例')
  })
})

describe('搜索', () => {
  it('输入后 300ms 才带着 q 重查，并把页码拉回第 1 页', async () => {
    catalog().mockResolvedValue(pageOf([caseItem('a1')], { total: 60 }))
    mount()
    await screen.findByTestId('cl-grid')
    // 先翻到第 2 页，验证搜索会重置页码
    fireEvent.click(screen.getByTestId('cl-next'))
    await waitFor(() => expect(lastQuery()).toMatchObject({ page: 2 }))
    const before = catalog().mock.calls.length

    fireEvent.change(screen.getByTestId('cl-search'), { target: { value: '死神' } })
    // 防抖期内不该发请求
    expect(catalog().mock.calls.length).toBe(before)

    await waitFor(() => expect(catalog().mock.calls.length).toBe(before + 1))
    expect(lastQuery()).toMatchObject({ q: '死神', page: 1 })
  })

  it('搜索词去首尾空白后再发出去', async () => {
    mount()
    await screen.findByTestId('cl-grid')

    fireEvent.change(screen.getByTestId('cl-search'), { target: { value: '  剧集  ' } })
    await waitFor(() => expect(lastQuery()).toMatchObject({ q: '剧集' }))
  })

  it('搜索无结果给中文说明，而不是伪装成"库是空的"', async () => {
    mount()
    await screen.findByTestId('cl-grid')

    catalog().mockResolvedValue(pageOf([]))
    fireEvent.change(screen.getByTestId('cl-search'), { target: { value: '不存在的词' } })

    const empty = await screen.findByTestId('cl-empty')
    expect(empty).toHaveTextContent(NO_MATCH_HINT)
    // 有筛选条件时不能显示"案例库暂时没有内容"
    expect(empty).not.toHaveTextContent('案例库暂时没有内容')
  })

  it('清空搜索回到全量第 1 页', async () => {
    mount()
    await screen.findByTestId('cl-grid')
    fireEvent.change(screen.getByTestId('cl-search'), { target: { value: '剧集' } })
    await waitFor(() => expect(lastQuery()).toMatchObject({ q: '剧集' }))

    fireEvent.click(screen.getByTestId('cl-search-clear'))
    await waitFor(() => expect(lastQuery()).toMatchObject({ q: undefined, page: 1 }))
  })
})

describe('标签筛选与翻页', () => {
  it('点标签带上 tag 并回到第 1 页', async () => {
    catalog().mockResolvedValue(pageOf([caseItem('a1')], { total: 60 }))
    mount()
    await screen.findByTestId('cl-grid')
    fireEvent.click(screen.getByTestId('cl-next'))
    await waitFor(() => expect(lastQuery()).toMatchObject({ page: 2 }))

    fireEvent.click(screen.getByTestId('cl-tag-仿真人'))
    await waitFor(() => expect(lastQuery()).toMatchObject({ tag: '仿真人', page: 1 }))
    expect(screen.getByTestId('cl-tag-仿真人')).toHaveAttribute('aria-pressed', 'true')
  })

  it('点「全部」清掉 tag', async () => {
    mount()
    await screen.findByTestId('cl-grid')
    fireEvent.click(screen.getByTestId('cl-tag-短片剧集'))
    await waitFor(() => expect(lastQuery()).toMatchObject({ tag: '短片剧集' }))

    fireEvent.click(screen.getByTestId('cl-tag-all'))
    await waitFor(() => expect(lastQuery()).toMatchObject({ tag: undefined, page: 1 }))
  })

  it('翻页带上新页码，第 1 页时「上一页」不可点', async () => {
    catalog().mockResolvedValue(pageOf([caseItem('a1')], { total: 60 }))
    mount()
    await screen.findByTestId('cl-grid')

    expect(screen.getByTestId('cl-prev')).toBeDisabled()
    fireEvent.click(screen.getByTestId('cl-next'))
    await waitFor(() => expect(lastQuery()).toMatchObject({ page: 2 }))
    expect(screen.getByTestId('cl-prev')).not.toBeDisabled()
    expect(screen.getByTestId('cl-page-text')).toHaveTextContent('第 25-48 条 / 共 60 条')

    fireEvent.click(screen.getByTestId('cl-prev'))
    await waitFor(() => expect(lastQuery()).toMatchObject({ page: 1 }))
  })

  it('最后一页的「下一页」不可点', async () => {
    catalog().mockResolvedValue(pageOf([caseItem('a1')], { total: 2 }))
    mount()
    await screen.findByTestId('cl-grid')
    expect(screen.getByTestId('cl-next')).toBeDisabled()
  })
})

describe('详情', () => {
  it('点卡片展开右侧面板：描述、全部标签、发布时间', async () => {
    catalog().mockResolvedValue(
      pageOf([caseItem('a1', { tags: ['一', '二', '三', '四'] })]),
    )
    mount()
    await screen.findByTestId('cl-grid')
    expect(screen.getByTestId('cl-detail-empty')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('cl-card-a1'))

    expect(screen.getByTestId('cl-detail-name')).toHaveTextContent('案例 a1')
    expect(screen.getByTestId('cl-detail-desc')).toHaveTextContent('关于 a1 的故事')
    // 详情给全部标签，不做「+N」折叠
    const tags = screen.getByTestId('cl-detail-tags')
    expect(within(tags).getByText('四')).toBeInTheDocument()
    expect(screen.getByTestId('cl-detail')).toHaveTextContent('2026年10月26日 12:13')
  })

  it('「看成片」是新窗口文案链接，不内嵌任何播放器', async () => {
    mount()
    await screen.findByTestId('cl-grid')
    fireEvent.click(screen.getByTestId('cl-card-a1'))

    const link = screen.getByTestId('cl-final-output')
    expect(link).toHaveTextContent('看成片')
    expect(link).toHaveAttribute('href', 'https://cdn.example/a1.mp4')
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noreferrer')

    const detail = screen.getByTestId('cl-detail')
    expect(detail.querySelector('video')).toBeNull()
    expect(detail.querySelector('img')).toBeNull()
  })

  it('翻页后详情自动收起，避免指向上一页的条目', async () => {
    catalog().mockResolvedValue(pageOf([caseItem('a1')], { total: 60 }))
    mount()
    await screen.findByTestId('cl-grid')
    fireEvent.click(screen.getByTestId('cl-card-a1'))
    expect(screen.getByTestId('cl-detail-name')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('cl-next'))
    await waitFor(() => expect(screen.getByTestId('cl-detail-empty')).toBeInTheDocument())
  })
})

describe('插入到画布', () => {
  it('走一次 addFilledNode(text, …, { title, prompt })，提示词含名称与标签，且不关窗', async () => {
    mount()
    await screen.findByTestId('cl-grid')

    const addFilled = vi.spyOn(useCanvasStore.getState(), 'addFilledNode')
    fireEvent.click(screen.getByTestId('cl-card-a1'))
    fireEvent.click(screen.getByTestId('cl-insert'))

    expect(addFilled).toHaveBeenCalledTimes(1)
    const [kind, position, patch] = addFilled.mock.calls[0]
    expect(kind).toBe('text')
    // 落点由视口算出，不是写死的原点
    expect(position).not.toEqual({ x: 0, y: 0 })
    expect(typeof position.x).toBe('number')
    expect(typeof position.y).toBe('number')
    expect(patch.title).toBe('案例 a1')
    expect(patch.prompt).toContain('案例 a1')
    expect(patch.prompt).toContain('仿真人')
    expect(patch.prompt).toContain('关于 a1 的故事')

    // 真实写进了画布（spy 未替换实现）
    const node = useCanvasStore.getState().nodes[0]
    expect(node.type).toBe('text')
    expect(node.data.title).toBe('案例 a1')
    expect(node.data.prompt).toBe(patch.prompt)

    // 插完不关窗，并给中文状态提示
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByTestId('cl-notice')).toHaveTextContent('已插入到画布')
    expect(screen.getByTestId('case-library')).toBeInTheDocument()
  })
})

describe('错误态', () => {
  it('列表失败给「重试」，不伪装成空列表；重试成功后正常渲染', async () => {
    catalog().mockRejectedValueOnce(new Error('网络开小差了'))
    mount()

    const error = await screen.findByTestId('cl-error')
    expect(error).toHaveTextContent('网络开小差了')
    expect(screen.queryByTestId('cl-empty')).toBeNull()
    expect(screen.queryByTestId('cl-grid')).toBeNull()

    fireEvent.click(screen.getByTestId('cl-retry'))
    await screen.findByTestId('cl-grid')
    expect(screen.getByTestId('cl-name-a1')).toHaveTextContent('案例 a1')
  })

  it('401 提示登录状态已失效，且不提供无意义的重试', async () => {
    catalog().mockRejectedValueOnce(Object.assign(new Error('请先登录'), { status: 401 }))
    mount()

    const error = await screen.findByTestId('cl-error')
    expect(error).toHaveTextContent(AUTH_EXPIRED_HINT)
    expect(AUTH_EXPIRED_HINT).toBe('登录状态已失效，请重新登录')
    expect(screen.queryByTestId('cl-retry')).toBeNull()
    expect(screen.queryByTestId('cl-empty')).toBeNull()
  })
})

describe('无障碍与关闭', () => {
  it('role=dialog + aria-label，Esc 关闭', async () => {
    const { container } = mount()
    await screen.findByTestId('cl-grid')

    const dialog = screen.getByRole('dialog', { name: '案例库' })
    expect(dialog).toHaveAttribute('aria-modal', 'true')

    fireEvent.keyDown(dialog, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[data-testid="case-library"]')).toBeNull()
  })

  it('点遮罩关闭，点面板内部不关闭', async () => {
    mount()
    await screen.findByTestId('cl-grid')

    fireEvent.mouseDown(screen.getByRole('dialog', { name: '案例库' }))
    expect(onClose).not.toHaveBeenCalled()

    fireEvent.mouseDown(screen.getByTestId('cl-backdrop'))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('卸载后晚到的列表响应不写状态、不报错', async () => {
    let resolveLate: (value: CaseCatalogPage) => void = () => {}
    catalog().mockImplementation(() => new Promise<CaseCatalogPage>((resolve) => {
      resolveLate = resolve
    }))

    const { unmount } = mount()
    unmount()
    // 卸载之后才回来的响应：作废标记必须接住它
    resolveLate(pageOf([caseItem('late')]))
    await Promise.resolve()
    expect(onClose).not.toHaveBeenCalled()
  })
})
