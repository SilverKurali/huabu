import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import Models from '../pages/Models'
import type { ModelRow } from '../api'

const MODELS: ModelRow[] = [
  {
    uid: 'm1',
    id: 'agnes-image-2.5',
    provider: 'p1',
    provider_name: 'Agnes',
    display_name: 'Agnes 图片 2.5',
    kind: 'image',
    credit_rate: 15,
    supports_reference: true,
    enabled: true,
    cost_input: 0.36,
    cost_output: 0.36,
    cost_unit: 'per_image',
    margin: 1.2,
    is_free: false,
  },
  {
    uid: 'm2',
    id: 'gpt-4o-mini',
    provider: 'p1',
    provider_name: 'Agnes',
    display_name: 'GPT-4o mini',
    kind: 'text',
    credit_rate: 5,
    supports_reference: false,
    enabled: true,
    cost_input: 0.6,
    cost_output: 2.4,
    cost_unit: 'per_1m_token',
    margin: 1.2,
    is_free: false,
  },
  {
    uid: 'm3',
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

beforeEach(() => {
  vi.clearAllMocks()
  // 筛选会被记住（localStorage）：每个用例都要从"没有筛选"起步，否则上一个用例的搜索会漏过来
  localStorage.clear()
  api.getModels.mockResolvedValue(MODELS)
  api.getProviders.mockResolvedValue([])
  api.patchModel.mockResolvedValue(MODELS[0])
})

describe('模型/定价：列表只读，保存才发一次请求', () => {
  it('列表按三种计费语义分别说明，不把按 token 说成固定价', async () => {
    render(<Models />)
    expect(await screen.findByText('Agnes 图片 2.5')).toBeInTheDocument()
    expect(screen.getByText('15 / 次')).toBeInTheDocument()
    expect(screen.getByText('预扣 5 · 按量结算')).toBeInTheDocument()
    expect(screen.getByText('免费 1')).toBeInTheDocument()
  })

  it('下拉里的成本单位写明「仅成本口径」，不出现枚举名', async () => {
    render(<Models />)
    await screen.findByText('Agnes 图片 2.5')
    fireEvent.click(screen.getByText('Agnes 图片 2.5'))
    // 按当前选中项定位下拉（antd Select 的隐藏 input 会命中两次 label 查询）
    fireEvent.mouseDown(screen.getByText('按张记录成本'))
    expect(await screen.findByText(/按秒记录成本（仅成本口径，不参与计价）/)).toBeInTheDocument()
    expect(screen.queryByText(/per_second/)).not.toBeInTheDocument()
  })

  it('列表里没有可逐键落库的输入框', async () => {
    // 列表必须只读：所有输入都在抽屉里

    render(<Models />)
    await screen.findByText('Agnes 图片 2.5')
    // 列表内不得出现数字输入框：改价必须走抽屉草稿
    expect(screen.queryAllByRole('spinbutton')).toHaveLength(0)
  })

  it('改价不会在输入过程中落库，确认 diff 后才发一次 PUT', async () => {
    render(<Models />)
    await screen.findByText('Agnes 图片 2.5')

    fireEvent.click(screen.getByText('Agnes 图片 2.5'))
    const price = await screen.findByLabelText('每次扣多少积分')
    fireEvent.change(price, { target: { value: '20' } })

    // 输入过程中一次请求都不能发
    expect(api.patchModel).not.toHaveBeenCalled()

    // 按容器定位按钮：全页 byRole 会对文档里每个候选元素做可见性判定
    // （每次一次 getComputedStyle），jsdom + antd CSS-in-JS 下要 3.6s，本用例因此超时。
    const drawerFooter = document.querySelector('.ant-drawer-footer') as HTMLElement
    fireEvent.click(within(drawerFooter).getByRole('button', { name: /^保\s*存$/ }))

    // 弹 diff 确认：旧 → 新（用弹窗容器定位，抽屉里也有同名字段标签）
    await screen.findByText('确认保存这 1 处改动？')
    const modal = document.querySelector('.ant-modal') as HTMLElement
    expect(within(modal).getByText('每次扣多少积分')).toBeInTheDocument()
    expect(document.querySelector('.diff-before')).toHaveTextContent('15')
    expect(document.querySelector('.diff-after')).toHaveTextContent('20')
    expect(api.patchModel).not.toHaveBeenCalled()

    fireEvent.click(within(modal).getByRole('button', { name: '确认保存' }))
    await waitFor(() => expect(api.patchModel).toHaveBeenCalledTimes(1))
    expect(api.patchModel).toHaveBeenCalledWith('m1', { credit_rate: 20 })
  })

  it('固定价模型的抽屉：成本与扣费无关', async () => {
    render(<Models />)
    await screen.findByText('Agnes 图片 2.5')
    fireEvent.click(screen.getByText('Agnes 图片 2.5'))
    expect(
      await screen.findByText(/每次固定扣本页填的积分。成本价 \/ 毛利只作记录与对账，不影响用户扣费/),
    ).toBeInTheDocument()
  })

  it('付费文本模型的抽屉：成本价/毛利系数会改变用户实扣', async () => {
    render(<Models />)
    await screen.findByText('GPT-4o mini')
    fireEvent.click(screen.getByText('GPT-4o mini'))
    // 按量模型的输入框叫"预扣积分"，不是"每次扣多少积分"
    expect(await screen.findByLabelText('预扣积分（提交时先押）')).toBeInTheDocument()
    expect(
      await screen.findByText(/改成本价 \/ 毛利不会动它/),
    ).toBeInTheDocument()
  })

  it('没有改动时点保存不发请求', async () => {
    render(<Models />)
    await screen.findByText('Agnes 图片 2.5')
    fireEvent.click(screen.getByText('Agnes 图片 2.5'))
    fireEvent.click(await screen.findByRole('button', { name: /^保\s*存$/ }))
    expect(await screen.findByText('没有改动')).toBeInTheDocument()
    expect(api.patchModel).not.toHaveBeenCalled()
  })

  it('免费积分默认 1、最小 1；非免费通道时置灰但不清零', async () => {
    render(<Models />)
    await screen.findByText('Agnes 图片 2.5')
    fireEvent.click(screen.getByText('Agnes 图片 2.5'))

    const free = await screen.findByLabelText('免费积分/次')
    // rc-input-number 把上下界放在 aria-valuemin/max 上（原生 min 属性不一定有）
    expect(free.getAttribute('aria-valuemin') ?? free.getAttribute('min')).toBe('1')
    expect(free).toBeDisabled()

    fireEvent.click(screen.getByRole('switch', { name: '免费通道' }))
    expect(screen.getByLabelText('免费积分/次')).toBeEnabled()
  })

  it('只改毛利：弹窗只列毛利这一处，不出任何"预扣被重算"的提示', async () => {
    render(<Models />)
    await screen.findByText('Agnes 图片 2.5')
    fireEvent.click(screen.getByText('Agnes 图片 2.5'))

    fireEvent.change(await screen.findByLabelText('毛利系数'), { target: { value: '1.5' } })
    fireEvent.click(screen.getByRole('button', { name: /^保\s*存$/ }))

    expect(await screen.findByText('确认保存这 1 处改动？')).toBeInTheDocument()
    // 预扣只在显式改 credit_rate 时才变，所以这里不能出现任何重算提示
    expect(screen.queryByText(/按公式重算预扣/)).not.toBeInTheDocument()
    expect(document.querySelector('.diff-before')).toHaveTextContent('1.2')
    expect(document.querySelector('.diff-after')).toHaveTextContent('1.5')
  })
})

describe('筛选空态与取消草稿', () => {
  it('搜索没命中显示「没有匹配的模型」，与真正的空列表区分开', async () => {
    render(<Models />)
    await screen.findByText('Agnes 图片 2.5')

    fireEvent.change(screen.getByLabelText('搜索模型'), { target: { value: 'zzz-不存在' } })
    expect(await screen.findByText('没有匹配的模型')).toBeInTheDocument()
    expect(screen.queryByText('还没有上架任何模型')).toBeNull()
  })

  it('列表本身为空时才是「还没有上架任何模型」', async () => {
    api.getModels.mockResolvedValueOnce([])
    render(<Models />)

    expect(await screen.findByText('还没有上架任何模型')).toBeInTheDocument()
    expect(screen.queryByText('没有匹配的模型')).toBeNull()
  })

  it('改草稿→打开 diff→取消 diff 并关闭抽屉：重开仍是原值，patch 零次', async () => {
    render(<Models />)
    await screen.findByText('Agnes 图片 2.5')
    fireEvent.click(screen.getByText('Agnes 图片 2.5'))

    const price = await screen.findByLabelText('每次扣多少积分')
    fireEvent.change(price, { target: { value: '20' } })
    fireEvent.click(screen.getByRole('button', { name: /^保\s*存$/ }))

    // 1) diff 弹出来但这次取消：抽屉还在，草稿仍是 20，但一次请求都没发
    expect(await screen.findByText('确认保存这 1 处改动？')).toBeInTheDocument()
    const modal = document.querySelector('.ant-modal') as HTMLElement
    fireEvent.click(within(modal).getByRole('button', { name: /^取\s*消$/ }))
    expect(api.patchModel).not.toHaveBeenCalled()

    // 2) 再关掉抽屉
    const drawerFooter = document.querySelector('.ant-drawer-footer') as HTMLElement
    fireEvent.click(within(drawerFooter).getByRole('button', { name: /^取\s*消$/ }))
    await waitFor(() => expect(screen.queryByLabelText('每次扣多少积分')).toBeNull())

    // 3) 重新打开：草稿是新的，值回到服务端的原值
    fireEvent.click(screen.getByText('Agnes 图片 2.5'))
    const reopened = await screen.findByLabelText('每次扣多少积分') as HTMLInputElement
    expect(reopened.value).toBe('15')
    expect(api.patchModel).not.toHaveBeenCalled()
  })

})

describe('R90 生成参数：展示与编辑走一次 PUT', () => {
  it('列表展示能力摘要；改档位 → diff 确认 → PUT 结构化 supported_params', async () => {
    api.getModels.mockResolvedValue([
      {
        ...MODELS[0],
        supported_params: { ratios: ['1:1', '16:9'], resolutions: [1024], durations: [] },
      },
    ])
    render(<Models />)
    // 档位少时直接给全档摘要
    expect(await screen.findByText(/比例 1:1 \/ 16:9；分辨率 1024/)).toBeInTheDocument()

    fireEvent.click(screen.getByText('Agnes 图片 2.5'))
    const ratio = await screen.findByLabelText('比例档位')
    fireEvent.change(ratio, { target: { value: '1:1, 4:3, 2:3' } })
    const res = screen.getByLabelText('分辨率档位')
    fireEvent.change(res, { target: { value: '1024, 1536' } })

    const drawerFooter = document.querySelector('.ant-drawer-footer') as HTMLElement
    fireEvent.click(within(drawerFooter).getByRole('button', { name: /^保\s*存$/ }))
    await screen.findByText('确认保存这 1 处改动？')
    const modal = document.querySelector('.ant-modal') as HTMLElement
    expect(within(modal).getByText('生成参数（比例 / 分辨率 / 时长）')).toBeInTheDocument()
    fireEvent.click(within(modal).getByRole('button', { name: '确认保存' }))
    await waitFor(() => expect(api.patchModel).toHaveBeenCalledTimes(1))
    expect(api.patchModel).toHaveBeenCalledWith('m1', {
      supported_params: { ratios: ['1:1', '4:3', '2:3'], resolutions: [1024, 1536], durations: [] },
    })
  })

  it('未声明能力的模型显示通用默认，不发空请求', async () => {
    render(<Models />)
    await screen.findByText('Agnes 图片 2.5')
    // 三条模型都没声明 supported_params → 列里给兜底说明
    expect(await screen.findAllByText('通用默认')).toHaveLength(3)
  })
})

describe('已上架模型目录弹窗', () => {
  it('点击「已上架目录」调用 getModelCatalog() 并展示供应商名称与已上架模型 ID', async () => {
    api.getModelCatalog.mockResolvedValue({
      providers: [
        {
          provider_id: 'p1',
          provider_name: 'Agnes 主力通道',
          adapter: 'agnes',
          base_url: 'https://api.example.com',
          enabled: true,
          registered: ['agnes-image-2.5', 'gpt-4o-mini'],
        },
        {
          provider_id: 'p2',
          provider_name: 'Beta 备用通道',
          adapter: 'openai',
          base_url: 'https://beta.example.com',
          enabled: false,
          registered: [],
        },
      ],
      registered_models: ['agnes-image-2.5', 'gpt-4o-mini'],
    })

    render(<Models />)
    await screen.findByText('Agnes 图片 2.5')

    fireEvent.click(screen.getByRole('button', { name: '已上架目录' }))
    await waitFor(() => expect(api.getModelCatalog).toHaveBeenCalledTimes(1))

    expect(await screen.findByText('已上架模型目录')).toBeInTheDocument()
    const modal = document.querySelector('.ant-modal') as HTMLElement
    expect(within(modal).getByText('Agnes 主力通道')).toBeInTheDocument()
    expect(within(modal).getByText('agnes')).toBeInTheDocument()
    expect(within(modal).getByText('启用')).toBeInTheDocument()
    expect(within(modal).getByText('agnes-image-2.5')).toBeInTheDocument()
    expect(within(modal).getByText('gpt-4o-mini')).toBeInTheDocument()
    expect(within(modal).getByText('Beta 备用通道')).toBeInTheDocument()
    expect(within(modal).getByText('停用')).toBeInTheDocument()
    expect(within(modal).getByText('暂无已上架模型')).toBeInTheDocument()
  })

  it('getModelCatalog() 失败时展示错误提示，不崩溃', async () => {
    api.getModelCatalog.mockRejectedValueOnce(new Error('目录接口 500'))

    render(<Models />)
    await screen.findByText('Agnes 图片 2.5')

    fireEvent.click(screen.getByRole('button', { name: '已上架目录' }))
    await waitFor(() => expect(api.getModelCatalog).toHaveBeenCalledTimes(1))

    expect(await screen.findByText('目录接口 500')).toBeInTheDocument()
    const modal = document.querySelector('.ant-modal') as HTMLElement
    expect(within(modal).getByRole('button', { name: /^重\s*试$/ })).toBeInTheDocument()
  })

  it('筛选条收纳在 cfg-filter-box 内，模型行带可点击类名', async () => {
    render(<Models />)
    const rowText = await screen.findByText('Agnes 图片 2.5')
    expect(rowText.closest('tr')).toHaveClass('cfg-row-clickable')

    const box = document.querySelector('.cfg-filter-box')
    expect(box).not.toBeNull()
    expect(box?.querySelector('.cfg-kinds')).not.toBeNull()
    expect(box?.querySelector('.cfg-filterbar')).not.toBeNull()
    expect(box?.querySelector('.cfg-filters')).not.toBeNull()
  })
})
