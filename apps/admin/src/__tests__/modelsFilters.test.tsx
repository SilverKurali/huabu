import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import Models from '../pages/Models'
import type { ModelRow } from '../api'

/**
 * 模型页的分类 / 快捷筛选 / 分组 / 批量 / 筛选记忆。
 *
 * 这套用例盯的是「运营能不能一键找到那一类」，所以断言都落在
 * 界面上真实可见的东西（tab 上的数字、筛完还剩哪几行、组头写的数量、发了几次 PUT）。
 */

const MODELS: ModelRow[] = [
  {
    uid: 'a1',
    id: 'agnes-image',
    provider: 'p1',
    provider_name: 'Agnes',
    display_name: 'Agnes 图片',
    kind: 'image',
    credit_rate: 15,
    supports_reference: true,
    enabled: true,
    cost_unit: 'per_image',
    margin: 1.2,
    is_free: false,
  },
  {
    uid: 'a2',
    id: 'gpt-4o-mini',
    provider: 'p1',
    provider_name: 'Agnes',
    display_name: 'GPT-4o mini',
    kind: 'text',
    credit_rate: 5,
    supports_reference: false,
    enabled: false,
    cost_unit: 'per_1m_token',
    margin: 1.2,
    is_free: false,
  },
  {
    uid: 'a3',
    id: 'agnes-free-image',
    provider: 'p1',
    provider_name: 'Agnes',
    display_name: '免费图片通道',
    kind: 'image',
    credit_rate: 0,
    supports_reference: false,
    enabled: true,
    cost_unit: 'per_image',
    is_free: true,
    free_credit_rate: 1,
  },
  {
    uid: 'b1',
    id: 'beta-video',
    provider: 'p2',
    provider_name: 'Beta',
    display_name: 'Beta 视频',
    kind: 'video',
    credit_rate: 30,
    supports_reference: false,
    enabled: true,
    cost_unit: 'per_call',
    is_free: false,
  },
  {
    uid: 'b2',
    id: 'beta-audio',
    provider: 'p2',
    provider_name: 'Beta',
    display_name: 'Beta 音频',
    kind: 'audio',
    credit_rate: 3,
    supports_reference: false,
    enabled: false,
    cost_unit: 'per_call',
    is_free: false,
  },
  {
    // 历史遗留的未知类型：必须能被「其它」兜住，不能在任何 tab 下都看不见
    uid: 'c1',
    id: 'gamma-embed',
    provider: 'p3',
    provider_name: 'Gamma',
    display_name: 'Gamma 向量',
    kind: 'embedding',
    credit_rate: 1,
    supports_reference: false,
    enabled: true,
    cost_unit: 'per_call',
    is_free: false,
  },
]

const api = vi.hoisted(() => ({
  getModels: vi.fn(),
  patchModel: vi.fn(),
  getProviders: vi.fn(),
  createModel: vi.fn(),
  deleteModel: vi.fn(),
  getAvailableModels: vi.fn(),
  getModelCatalog: vi.fn(),
  bulkCreateModels: vi.fn(),
}))

vi.mock('../api', async () => {
  const actual = await vi.importActual<typeof import('../api')>('../api')
  return { ...actual, ...api }
})

const FILTER_KEY = 'huabu_admin_models_filters'

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  api.getModels.mockResolvedValue(MODELS)
  api.getProviders.mockResolvedValue([])
  api.patchModel.mockResolvedValue(MODELS[0])
})

/** 点分段控件里的某一项（antd Segmented 的可点元素是 label 包 radio） */
function pickSegmented(label: string) {
  const node = screen
    .getAllByText(label)
    .map((n) => n.closest('.ant-segmented-item'))
    .find(Boolean) as HTMLElement | undefined
  expect(node).toBeTruthy()
  fireEvent.click(node as HTMLElement)
}

function saved(): Record<string, unknown> {
  return JSON.parse(localStorage.getItem(FILTER_KEY) ?? '{}')
}

describe('分类分段控件：每类带数量，点一下就只看这一类', () => {
  it('tab 计数与数据一致（含「其它」兜住未知类型）', async () => {
    render(<Models />)
    await screen.findByText('全部 6')

    expect(screen.getByText('文本 1')).toBeInTheDocument()
    expect(screen.getByText('图片 2')).toBeInTheDocument()
    expect(screen.getByText('编辑 0')).toBeInTheDocument()
    expect(screen.getByText('音频 1')).toBeInTheDocument()
    expect(screen.getByText('视频 1')).toBeInTheDocument()
    expect(screen.getByText('语音识别 0')).toBeInTheDocument()
    // kind='embedding' 不在 KIND_LABEL 里，必须落在「其它」
    expect(screen.getByText('其它 1')).toBeInTheDocument()
  })

  it('切到「图片」只剩图片行，计数文案同步', async () => {
    render(<Models />)
    await screen.findByText('Agnes 图片')

    pickSegmented('图片 2')

    await waitFor(() => expect(screen.queryByText('Beta 视频')).toBeNull())
    expect(screen.getByText('Agnes 图片')).toBeInTheDocument()
    expect(screen.getByText('免费图片通道')).toBeInTheDocument()
    expect(screen.queryByText('GPT-4o mini')).toBeNull()
    // 「共 N 个，筛选出 M 个」沿用原口径
    expect(screen.getByText('共 6 个模型，筛选出 2 个')).toBeInTheDocument()
    // 该 tab 变成已选条件回显
    expect(screen.getByText('类型：图片')).toBeInTheDocument()
  })

  it('「其它」tab 能看见未知类型的行', async () => {
    render(<Models />)
    await screen.findByText('Gamma 向量')

    pickSegmented('其它 1')

    await waitFor(() => expect(screen.queryByText('Agnes 图片')).toBeNull())
    expect(screen.getByText('Gamma 向量')).toBeInTheDocument()
  })
})

describe('快捷 chip：可多选、组合生效、可回显可清除', () => {
  it('计费「付费」+ 状态「已上架」两个 chip 组合，只剩两者都满足的行', async () => {
    render(<Models />)
    await screen.findByText('Agnes 图片')

    const paid = screen.getByRole('button', { name: '付费' })
    const online = screen.getByRole('button', { name: '已上架' })
    fireEvent.click(paid)
    fireEvent.click(online)

    expect(paid).toHaveAttribute('aria-pressed', 'true')
    expect(online).toHaveAttribute('aria-pressed', 'true')
    await waitFor(() => expect(screen.queryByText('GPT-4o mini')).toBeNull())
    // 付费 + 已上架：a1 / b1 / c1；免费通道的 a3 与停用的 a2、b2 都不该在
    expect(screen.getByText('Agnes 图片')).toBeInTheDocument()
    expect(screen.getByText('Beta 视频')).toBeInTheDocument()
    expect(screen.getByText('Gamma 向量')).toBeInTheDocument()
    expect(screen.queryByText('免费图片通道')).toBeNull()
    expect(screen.queryByText('Beta 音频')).toBeNull()
    expect(screen.getByText('共 6 个模型，筛选出 3 个')).toBeInTheDocument()

    // tab 上的数字也是"点下去会剩多少"
    expect(screen.getByText('图片 1')).toBeInTheDocument()
    expect(screen.getByText('文本 0')).toBeInTheDocument()
  })

  it('再点一下取消该 chip', async () => {
    render(<Models />)
    await screen.findByText('Agnes 图片')

    const free = screen.getByRole('button', { name: '免费' })
    fireEvent.click(free)
    await waitFor(() => expect(screen.queryByText('Agnes 图片')).toBeNull())
    expect(screen.getByText('免费图片通道')).toBeInTheDocument()

    fireEvent.click(free)
    expect(free).toHaveAttribute('aria-pressed', 'false')
    await waitFor(() => expect(screen.getByText('Agnes 图片')).toBeInTheDocument())
  })

  it('「清除全部」把所有条件复原，并把默认值写回记忆', async () => {
    render(<Models />)
    await screen.findByText('Agnes 图片')

    pickSegmented('图片 2')
    fireEvent.click(screen.getByRole('button', { name: '付费' }))
    await waitFor(() => expect(screen.queryByText('Gamma 向量')).toBeNull())
    expect(screen.getByText('类型：图片')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '清除全部' }))

    await waitFor(() => expect(screen.getByText('Gamma 向量')).toBeInTheDocument())
    expect(screen.getByText('Beta 音频')).toBeInTheDocument()
    expect(screen.queryByText('类型：图片')).toBeNull()
    expect(screen.getByText('共 6 个模型')).toBeInTheDocument()
    expect(saved()).toMatchObject({ kind: 'all', billing: [], status: [], providers: [] })
  })

  it('已选条件用可删除 chip 回显，单独删掉一条不影响其它', async () => {
    render(<Models />)
    await screen.findByText('Agnes 图片')

    fireEvent.click(screen.getByRole('button', { name: '付费' }))
    fireEvent.click(screen.getByRole('button', { name: '已上架' }))
    await waitFor(() => expect(screen.getByText('共 6 个模型，筛选出 3 个')).toBeInTheDocument())

    // 回显区里的「付费」是 chip 本体，回显 Tag 是另一个元素：按容器定位后点它的关闭图标
    const echo = screen.getByRole('group', { name: '已选筛选条件' })
    const tags = [...echo.querySelectorAll('.ant-tag')]
    expect(tags.map((t) => t.textContent)).toEqual(['付费', '已上架'])
    const closeBtn = tags[0].querySelector('.ant-tag-close-icon') as HTMLElement
    fireEvent.click(closeBtn)

    await waitFor(() =>
      expect(screen.getByRole('button', { name: '付费' })).toHaveAttribute('aria-pressed', 'false'),
    )
    // 只去掉「付费」，还留着「已上架」→ 4 行
    expect(screen.getByText('共 6 个模型，筛选出 4 个')).toBeInTheDocument()
  })
})

describe('分组视图：组头给数量，本组全选可用', () => {
  it('按供应商分组，组头写清「多少个 · 其中免费几个」', async () => {
    render(<Models />)
    await screen.findByText('Agnes 图片')

    pickSegmented('按供应商分组')

    await waitFor(() => expect(screen.getByTestId('models-grouped')).toBeInTheDocument())
    const titles = [...document.querySelectorAll('.cfg-group-title')].map((n) => n.textContent)
    expect(titles).toEqual([
      'Agnes · 3 个模型 · 其中免费 1 个',
      'Beta · 2 个模型 · 其中免费 0 个',
      'Gamma · 1 个模型 · 其中免费 0 个',
    ])
  })

  it('本组全选勾上后进入批量选择，取消后操作条消失', async () => {
    render(<Models />)
    await screen.findByText('Agnes 图片')

    pickSegmented('按供应商分组')
    const groupAll = await screen.findByLabelText('本组全选：Agnes')
    fireEvent.click(groupAll)

    await waitFor(() =>
      expect(screen.getByTestId('models-batch-bar')).toHaveTextContent('已选 3 个'),
    )

    fireEvent.click(screen.getByLabelText('本组全选：Agnes'))
    await waitFor(() => expect(screen.queryByTestId('models-batch-bar')).toBeNull())
  })
})

describe('批量上架 / 下架：只对状态不对的行串行发一次 PUT', () => {
  it('全选 6 个后点批量上架：只给 2 个停用的行发请求，进度 2/2', async () => {
    render(<Models />)
    await screen.findByText('Agnes 图片')

    const selectAll = document.querySelector('.ant-table-thead .ant-checkbox-input') as HTMLElement
    fireEvent.click(selectAll)
    await waitFor(() =>
      expect(screen.getByTestId('models-batch-bar')).toHaveTextContent('已选 6 个'),
    )

    fireEvent.click(screen.getByRole('button', { name: '批量上架' }))

    await waitFor(() => expect(api.patchModel).toHaveBeenCalledTimes(2))
    expect(api.patchModel).toHaveBeenNthCalledWith(1, 'a2', { enabled: true })
    expect(api.patchModel).toHaveBeenNthCalledWith(2, 'b2', { enabled: true })
    // 已经是上架状态的行不该白跑一遍
    expect(api.patchModel).not.toHaveBeenCalledWith('a1', { enabled: true })
    await waitFor(() =>
      expect(screen.getByTestId('models-batch-progress')).toHaveTextContent('已完成 2/2'),
    )
  })

  it('批量下架：给 4 个已上架的行各发一次 enabled=false', async () => {
    render(<Models />)
    await screen.findByText('Agnes 图片')

    fireEvent.click(document.querySelector('.ant-table-thead .ant-checkbox-input') as HTMLElement)
    await waitFor(() =>
      expect(screen.getByTestId('models-batch-bar')).toHaveTextContent('已选 6 个'),
    )

    fireEvent.click(screen.getByRole('button', { name: '批量下架' }))
    // 只弹确认，不动数据
    expect(api.patchModel).not.toHaveBeenCalled()

    // 下架会让用户侧立刻看不到模型 → 先过一次确认弹层
    const pop = [...document.querySelectorAll('.ant-popover')]
      .filter((p) => !p.classList.contains('ant-popover-hidden'))
      .pop() as HTMLElement
    expect(pop).toBeTruthy()
    fireEvent.click(pop.querySelector('.ant-btn-primary') as HTMLElement)

    await waitFor(() => expect(api.patchModel).toHaveBeenCalledTimes(4))
    expect(api.patchModel.mock.calls.map((c) => c[0])).toEqual(['a1', 'a3', 'b1', 'c1'])
    for (const call of api.patchModel.mock.calls) expect(call[1]).toEqual({ enabled: false })
  })

  it('单条失败不中断：其余照跑，失败数量可见', async () => {
    api.patchModel
      .mockResolvedValueOnce(MODELS[0])
      .mockRejectedValueOnce(new Error('供应商接口 502'))
    render(<Models />)
    await screen.findByText('Agnes 图片')

    fireEvent.click(document.querySelector('.ant-table-thead .ant-checkbox-input') as HTMLElement)
    await waitFor(() =>
      expect(screen.getByTestId('models-batch-bar')).toHaveTextContent('已选 6 个'),
    )
    fireEvent.click(screen.getByRole('button', { name: '批量上架' }))

    await waitFor(() => expect(api.patchModel).toHaveBeenCalledTimes(2))
    await waitFor(() =>
      expect(screen.getByTestId('models-batch-progress')).toHaveTextContent('已完成 2/2'),
    )
    // 失败数写在批量条里（message 也有一句，所以按容器断言，避免多元素歧义）
    expect(screen.getByTestId('models-batch-bar')).toHaveTextContent('失败 1 个')
  })
})

describe('筛选记忆：刷新回来还是上次那一类', () => {
  it('首屏按 localStorage 里的条件筛好（含分组与每页条数）', async () => {
    localStorage.setItem(
      FILTER_KEY,
      JSON.stringify({
        search: '',
        kind: 'video',
        billing: [],
        status: [],
        providers: [],
        grouped: false,
        pageSize: 50,
      }),
    )
    render(<Models />)

    // 直接就是「视频」这一类：只剩 Beta 视频
    await waitFor(() => expect(screen.queryByText('Agnes 图片')).toBeNull())
    expect(screen.getByText('Beta 视频')).toBeInTheDocument()
    expect(screen.getByText('类型：视频')).toBeInTheDocument()
    expect(screen.getByText('共 6 个模型，筛选出 1 个')).toBeInTheDocument()
    // 每页条数也记住了（读回来原样写回，不被默认 20 覆盖）
    await waitFor(() => expect(saved()).toMatchObject({ pageSize: 50, kind: 'video' }))
  })

  it('点 chip / 切分组后立刻写入记忆，下一次挂载直接生效', async () => {
    const { unmount } = render(<Models />)
    await screen.findByText('Agnes 图片')

    fireEvent.click(screen.getByRole('button', { name: '免费' }))
    pickSegmented('按供应商分组')

    await waitFor(() => expect(saved()).toMatchObject({ billing: ['free'], grouped: true }))
    unmount()

    render(<Models />)
    await waitFor(() => expect(screen.getByTestId('models-grouped')).toBeInTheDocument())
    expect(screen.getByRole('button', { name: '免费' })).toHaveAttribute('aria-pressed', 'true')
    // 免费 + 分组：只剩 Agnes 组里的那一行
    expect(screen.getByText('免费图片通道')).toBeInTheDocument()
    expect(screen.queryByText('Agnes 图片')).toBeNull()
    const titles = [...document.querySelectorAll('.cfg-group-title')].map((n) => n.textContent)
    expect(titles).toEqual(['Agnes · 1 个模型 · 其中免费 1 个'])
  })

  it('记忆里塞了坏值也不该把页面弄白', async () => {
    localStorage.setItem(FILTER_KEY, '{"kind":123,"billing":"free","pageSize":7}')
    render(<Models />)

    expect(await screen.findByText('Agnes 图片')).toBeInTheDocument()
    expect(screen.getByText('全部 6')).toBeInTheDocument()
    expect(saved()).toMatchObject({ kind: 'all', billing: [], pageSize: 20 })
  })
})
