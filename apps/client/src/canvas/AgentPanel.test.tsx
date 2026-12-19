import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  agentChat,
  listLibrary,
  listModels,
  fetchAssetBlob,
  refreshBalances,
  uploadImage,
  type AgentReply,
  type ModelDto,
} from '@/api/client'
import { modelCreditLabel } from './balances'
import { pickOption } from '@/test/selectHelpers'
import { useCanvasStore } from '@/store/canvas'

import { AgentPanel, clearAgentTranscripts } from './AgentPanel'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  agentChat: vi.fn(), listLibrary: vi.fn(), listModels: vi.fn(), refreshBalances: vi.fn(),
  uploadImage: vi.fn(), fetchAssetBlob: vi.fn(),
}))

// jsdom 没有 matchMedia 和 scrollTo
if (!window.matchMedia) {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: (query: string) => ({
      matches: false, media: query, onchange: null,
      addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {},
      dispatchEvent: () => false,
    }),
  })
}
if (!Element.prototype.scrollTo) {
  Object.defineProperty(Element.prototype, 'scrollTo', { configurable: true, value: () => {} })
}

const freeText: ModelDto = {
  id: 't-free', uid: 't-free', provider: 'mock', provider_name: '模拟', display_name: '免费文本',
  kind: 'text', credit_rate: 0, is_free: true, free_credit_rate: 1, supports_reference: false,
}
const paidText: ModelDto = {
  id: 't-paid', uid: 't-paid', provider: 'mock', provider_name: '模拟', display_name: '付费文本',
  kind: 'text', credit_rate: 8, is_free: false, supports_reference: false,
}

const reply = (patch: Partial<AgentReply> = {}): AgentReply => ({
  reply: '好的', operations: [], raw: null, wallet: 'free',
  paid_credits_left: 0, free_credits_left: 0, credit_cost: 0, ...patch,
})

beforeEach(() => {
  // 对话现在是「按画布」存在模块级表里的（C2），测试之间必须显式清，否则上一条用例的
  // 消息会出现在下一条的列表里
  clearAgentTranscripts()
  vi.mocked(agentChat).mockReset().mockResolvedValue(reply())
  vi.mocked(listLibrary).mockReset().mockResolvedValue([])
  vi.mocked(listModels).mockReset().mockResolvedValue([freeText, paidText])
  vi.mocked(refreshBalances).mockReset().mockResolvedValue(null)
  vi.mocked(fetchAssetBlob).mockReset().mockResolvedValue('blob:thumb')
  vi.mocked(uploadImage).mockReset().mockResolvedValue({
    asset_id: 'asset-1', filename: '图.png', mime: 'image/png', bytes: 10,
  } as never)
  useCanvasStore.setState({
    nodes: [], edges: [], models: [], modelsLoaded: false,
    credits: 0, freeCredits: 0, freeWallet: null,
  })
})
afterEach(cleanup)

async function mount() {
  const utils = render(<AgentPanel />)
  await waitFor(() => expect(screen.getByLabelText('发送')).toBeInTheDocument())
  return utils
}

function type(text: string) {
  fireEvent.change(screen.getByPlaceholderText('开始你的创作，或者 @ 引用节点'), { target: { value: text } })
}

describe('画布助手的双钱包判定', () => {
  const walletDto = (open: boolean) => ({
    balance: 0, daily_grant: 40, day: '2026-10-31', timezone: 'Asia/Shanghai',
    window_open: open, grant_at: '2026-10-31T07:00:00+08:00', expires_at: '2026-11-01T00:00:00+08:00',
  })
  const openWallet = () => walletDto(true)
  const closedWallet = () => walletDto(false)

  it('免费额度不足但付费够兜底：给半价兜底提示且仍可发送（服务端同规则）', async () => {
    useCanvasStore.setState({ credits: 500, freeCredits: 0, freeWallet: openWallet() })
    await mount()
    await waitFor(() => expect(screen.getByText(/半价兜底/)).toBeInTheDocument())
    type('帮我搭一条流程')
    expect(screen.getByLabelText('发送')).toBeEnabled()
  })

  it('免费窗口未开（07:00 前）：拦下并说明开放时间', async () => {
    useCanvasStore.setState({ credits: 500, freeCredits: 0, freeWallet: closedWallet() })
    await mount()
    await waitFor(() => expect(screen.getByText(/未到开放时间/)).toBeInTheDocument())
    type('帮我搭一条流程')
    expect(screen.getByLabelText('发送')).toBeDisabled()
    fireEvent.keyDown(screen.getByPlaceholderText('开始你的创作，或者 @ 引用节点'), { key: 'Enter' })
    expect(agentChat).not.toHaveBeenCalled()
  })

  it('免费模型不受付费欠款影响：有免费额度就能发送', async () => {
    useCanvasStore.setState({ credits: -50, freeCredits: 40 })
    // 回执不会再改回欠款状态，只是把用掉的免费积分扣掉
    vi.mocked(agentChat).mockResolvedValue(reply({ paid_credits_left: -50, free_credits_left: 35 }))
    await mount()
    await waitFor(() => expect(screen.queryByText(/付费欠/)).not.toBeInTheDocument())
    type('帮我搭一条流程')
    fireEvent.click(screen.getByLabelText('发送'))
    await waitFor(() => expect(agentChat).toHaveBeenCalledTimes(1))
    expect(screen.queryByText(/免费额度不足/)).not.toBeInTheDocument()
  })

  it('付费模型看付费余额：欠款时提示充值', async () => {
    useCanvasStore.setState({ credits: -50, freeCredits: 40, models: [paidText], modelsLoaded: true })
    vi.mocked(listModels).mockResolvedValue([paidText])
    await mount()
    await waitFor(() => expect(screen.getByText('付费欠 50 积分，充值后可继续')).toBeInTheDocument())
    type('帮我搭一条流程')
    expect(screen.getByLabelText('发送')).toBeDisabled()
  })

  it('回复后按返回的两个余额回填，并再拉一次双钱包', async () => {
    useCanvasStore.setState({ credits: 3, freeCredits: 40 })
    vi.mocked(agentChat).mockResolvedValue(reply({ paid_credits_left: 3, free_credits_left: 39 }))
    vi.mocked(refreshBalances).mockResolvedValue({
      credits: 3, freeCredits: 39,
      freeWallet: {
        balance: 39, daily_grant: 40, day: '2026-10-31', timezone: 'Asia/Shanghai',
        window_open: true, grant_at: '2026-10-31T07:00:00+08:00', expires_at: '2026-11-01T00:00:00+08:00',
      },
    })
    await mount()
    type('看一下画布')
    fireEvent.click(screen.getByLabelText('发送'))
    await waitFor(() => expect(useCanvasStore.getState().freeCredits).toBe(39))
    expect(useCanvasStore.getState().credits).toBe(3)
    expect(useCanvasStore.getState().freeWallet?.window_open).toBe(true)
    expect(refreshBalances).toHaveBeenCalled()
  })
})

describe('输入区的真实状态', () => {
  it('空态任务区保留「30 秒图解」入口：点击打开节点图解', async () => {
    await mount()
    const { useNodeGuide } = await import('@/onboarding/nodeGuideStore')
    useNodeGuide.getState().close()
    fireEvent.click(screen.getByTestId('agent-node-guide'))
    expect(useNodeGuide.getState().open).toBe(true)
    useNodeGuide.getState().close()
  })

  it('上传失败时即使还没有任何消息，错误也必须可见', async () => {
    vi.mocked(uploadImage).mockRejectedValue(new Error('图片太大，上限 10MB'))
    await mount()

    // 空态仍然在（没有消息），但错误行不受空态分支影响
    expect(screen.getByText('把想法落成节点流程')).toBeInTheDocument()
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, {
      target: { files: [new File(['x'], 'a.png', { type: 'image/png' })] },
    })

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('图片太大，上限 10MB')
    // 仍停在空态：失败的这次上传没有伪造出一条消息
    expect(screen.getByText('把想法落成节点流程')).toBeInTheDocument()
  })

  it('禁用发送按钮时仍可通过外层焦点读取费用阻断原因', async () => {
    vi.mocked(listModels).mockResolvedValue([paidText])
    useCanvasStore.setState({
      credits: -50, freeCredits: 40, models: [paidText], modelsLoaded: true,
    })
    await mount()
    type('帮我搭一条流程')
    const send = screen.getByLabelText('发送')

    expect(send).toBeDisabled()
    expect(send).not.toHaveAttribute('title')
    fireEvent.focus(send.parentElement!)
    expect(screen.getByRole('tooltip')).toHaveTextContent('付费欠 50 积分，充值后可继续')
  })

  it('中文输入法组合时 Enter 不发送，组合结束后才发送', async () => {
    vi.mocked(listModels).mockResolvedValue([freeText])
    useCanvasStore.setState({
      credits: 100, freeCredits: 40, models: [freeText], modelsLoaded: true,
    })
    await mount()
    type('中文输入')
    const input = screen.getByPlaceholderText('开始你的创作，或者 @ 引用节点')
    await waitFor(() => expect(screen.getByLabelText('发送')).toBeEnabled())

    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    expect(agentChat).not.toHaveBeenCalled()

    fireEvent.keyDown(input, { key: 'Enter', isComposing: false })
    await waitFor(() => expect(agentChat).toHaveBeenCalledTimes(1))
  })

  it('模式层 Esc 关闭并把焦点还给触发按钮；选模式不会发送', async () => {
    await mount()
    const trigger = screen.getByRole('button', { name: /全能创作/ })
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    // 不是完整 menu：不声明 haspopup，只保留 expanded/controls
    expect(trigger).not.toHaveAttribute('aria-haspopup')
    expect(trigger).toHaveAttribute('aria-controls', 'ap-mode-menu')

    fireEvent.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')

    // 选择「只出方案」：不改画布语义由原后缀负责，这里只确认没有触发发送
    fireEvent.click(screen.getByRole('button', { name: /只出方案/ }))
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(trigger).toHaveTextContent('只出方案')
    // 弹层用带标签的 group，不用 role=menu
    fireEvent.click(trigger)
    const group = screen.getByRole('group', { name: '创作模式' })
    expect(group).toBeInTheDocument()
    fireEvent.keyDown(trigger, { key: 'Escape' })
    expect(agentChat).not.toHaveBeenCalled()

    /*
     * 真实路径：打开后焦点仍在触发按钮上（弹层是它的兄弟节点），
     * 所以 Esc 必须在触发按钮上就生效，不能只挂在弹层里。
     */
    trigger.focus()
    fireEvent.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(document.activeElement).toBe(trigger)

    fireEvent.keyDown(trigger, { key: 'Escape' })
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(document.getElementById('ap-mode-menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)

    // 焦点在弹层内（键盘 Tab 进去后）同样能关掉并回焦
    fireEvent.click(trigger)
    const menu = document.getElementById('ap-mode-menu') as HTMLElement
    const inside = menu.querySelector('button') as HTMLButtonElement
    inside.focus()
    fireEvent.keyDown(inside, { key: 'Escape' })
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(document.activeElement).toBe(trigger)
  })

  it('点击引用候选只插入一次，键盘激活同样只执行一次', async () => {
    useCanvasStore.setState({
      credits: 100,
      freeCredits: 40,
      nodes: [{
        id: 'n1', type: 'text', position: { x: 0, y: 0 },
        data: { kind: 'text', title: '文案A', status: 'idle' },
      }],
    })
    await mount()

    const ta = screen.getByPlaceholderText('开始你的创作，或者 @ 引用节点') as HTMLTextAreaElement
    fireEvent.change(ta, { target: { value: '@' } })
    ta.setSelectionRange(1, 1)
    fireEvent.click(ta)

    const candidate = await screen.findByRole('button', { name: /文案A/ })
    // 鼠标：mousedown 只保焦点，选中只在 click 发生一次
    fireEvent.mouseDown(candidate)
    fireEvent.click(candidate)
    expect(ta.value).toBe('@文案A ')

    // 键盘激活（Enter/Space 在浏览器里表现为 click）：同样只执行一次
    fireEvent.change(ta, { target: { value: '@' } })
    ta.setSelectionRange(1, 1)
    fireEvent.click(ta)
    const again = await screen.findByRole('button', { name: /文案A/ })
    again.focus()
    fireEvent.click(again)
    expect(ta.value).toBe('@文案A ')
  })

  it('附件可以移除，移除按钮有明确的可访问名', async () => {
    await mount()
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, {
      target: { files: [new File(['x'], '图.png', { type: 'image/png' })] },
    })

    const remove = await screen.findByRole('button', { name: '移除附件 图.png' })
    fireEvent.click(remove)
    expect(screen.queryByRole('button', { name: '移除附件 图.png' })).toBeNull()
  })
})

describe('当前模型与费用摘要', () => {
  it('模型名只留在选择器，费用摘要复用 modelCreditLabel 且完整可读', async () => {
    const longModel: ModelDto = {
      ...paidText,
      id: 't-long', uid: 't-long',
      display_name: '离线模拟文本（非真实模型）超长名称用于验证换行',
      credit_rate: 8,
    }
    vi.mocked(listModels).mockResolvedValue([longModel])
    useCanvasStore.setState({ credits: 100, freeCredits: 40, models: [longModel], modelsLoaded: true })
    await mount()

    expect(screen.getByRole('combobox', { name: '模型' })).toHaveTextContent(longModel.display_name)
    const summary = document.querySelector('.ap-model-summary') as HTMLElement
    expect(summary).not.toBeNull()
    expect(summary).toHaveAttribute('title', `${longModel.display_name} · ${modelCreditLabel(longModel)}`)
    expect(summary.querySelector('.ap-model-name')).toBeNull()
    expect(summary.querySelector('.ap-model-cost')).toHaveTextContent(modelCreditLabel(longModel))
    expect(modelCreditLabel(longModel)).toBe('预扣 8付费积分')
  })

  it('免费模型显示免费积分口径', async () => {
    vi.mocked(listModels).mockResolvedValue([freeText])
    useCanvasStore.setState({ credits: 100, freeCredits: 40, models: [freeText], modelsLoaded: true })
    await mount()

    const cost = document.querySelector('.ap-model-cost') as HTMLElement
    expect(cost).toHaveTextContent(modelCreditLabel(freeText))
    expect(cost.textContent).toBe('1免费积分')
  })
})

describe('Agent 建节点的外部输入防御（白屏回归）', () => {
  // 免费模型默认额度 0 会被闸门拦下，先给点免费额度
  beforeEach(() => {
    useCanvasStore.setState({ freeCredits: 5 })
  })

  it('模型编造的非法 kind 被丢弃，合法节点照常落画布', async () => {
    vi.mocked(agentChat).mockResolvedValue(reply({
      operations: [
        { op: 'add_node', kind: 'storyboard', title: '坏节点' },   // 未注册类型
        { op: 'add_node', kind: '图片', title: '中文别名' },        // 中文别名
        { op: 'add_node', kind: 'image', title: '好节点', prompt: '猫' },  // 合法
      ] as never,
    }))
    await mount()
    type('搭个工作流')
    fireEvent.click(screen.getByLabelText('发送'))
    await waitFor(() => expect(screen.getByText('好的')).toBeInTheDocument())

    const nodes = useCanvasStore.getState().nodes
    // 只有合法 kind 进了画布；坏操作丢弃而不是抛异常/白屏
    expect(nodes).toHaveLength(1)
    expect(nodes[0].data.kind).toBe('image')
    expect(nodes[0].data.title).toBe('好节点')
  })

  it('run 操作 ids 不是数组时不抛异常，正常操作仍计入', async () => {
    vi.mocked(agentChat).mockResolvedValue(reply({
      operations: [
        { op: 'add_node', kind: 'text', title: '文案' },
        { op: 'run', ids: 'not-an-array' },   // 模型输出坏字段
      ] as never,
    }))
    await mount()
    type('跑起来')
    fireEvent.click(screen.getByLabelText('发送'))
    await waitFor(() => expect(useCanvasStore.getState().nodes).toHaveLength(1))
    expect(useCanvasStore.getState().nodes[0].data.kind).toBe('text')
  })

  it('loadFromServer 滤掉服务器上的存量脏 kind，画布照常打开', () => {
    // 历史事故现场：脏节点已被自动保存，刷新后每次渲染都崩。
    // 现在载入时直接滤掉，用户至少能打开画布继续干活。
    useCanvasStore.getState().loadFromServer({
      canvas_id: 'c1', version: 3,
      viewport: { x: 0, y: 0, zoom: 1 },
      nodes: [
        { id: 'bad-1', kind: 'storyboard', title: '脏', x: 0, y: 0, status: 'idle', params: {} },
        { id: 'good-1', kind: 'image', title: '好', x: 100, y: 0, status: 'idle', params: {} },
      ],
      edges: [{ id: 'e1', source: 'bad-1', target: 'good-1' }],
    } as never)
    const state = useCanvasStore.getState()
    expect(state.nodes.map((n) => n.data.kind)).toEqual(['image'])
    // 指向被滤节点的连线也一并消失
    expect(state.edges).toHaveLength(0)
  })
})

describe('对话按画布保存（C2）', () => {
  // 免费模型默认额度 0 会被闸门拦下，先给点额度，让 send() 真能发出去
  beforeEach(() => {
    useCanvasStore.setState({ credits: 100, freeCredits: 40 })
  })

  it('切页签（组件卸载）再回来，回复还在', async () => {
    const first = await mount()
    type('留一条消息')
    fireEvent.click(screen.getByLabelText('发送'))
    await waitFor(() => expect(screen.getByText('好的')).toBeInTheDocument())

    // SidePanel 切到「大纲」会真的卸载本组件
    first.unmount()
    await mount()
    expect(screen.getByText('好的')).toBeInTheDocument()
    expect(screen.getByText('留一条消息')).toBeInTheDocument()
  })

  it('换画布不串台：B 看不到 A 的对话，切回 A 还在', async () => {
    useCanvasStore.setState({ canvasId: 'canvas-a' })
    await mount()
    type('A 画布的提问')
    fireEvent.click(screen.getByLabelText('发送'))
    await waitFor(() => expect(screen.getByText('好的')).toBeInTheDocument())

    useCanvasStore.setState({ canvasId: 'canvas-b' })
    await waitFor(() => expect(screen.queryByText('A 画布的提问')).toBeNull())
    expect(screen.queryByText('好的')).toBeNull()
    expect(screen.getByText('把想法落成节点流程')).toBeInTheDocument()

    useCanvasStore.setState({ canvasId: 'canvas-a' })
    await waitFor(() => expect(screen.getByText('好的')).toBeInTheDocument())
  })

  it('新对话只清当前画布', async () => {
    useCanvasStore.setState({ canvasId: 'canvas-a' })
    await mount()
    type('A 的提问')
    fireEvent.click(screen.getByLabelText('发送'))
    await waitFor(() => expect(screen.getByText('好的')).toBeInTheDocument())

    // 已有一条回复、余额被回执写成 0 时闸门会拦住发送（真实行为），这里补回额度
    useCanvasStore.setState({ canvasId: 'canvas-b', credits: 100, freeCredits: 40 })
    await waitFor(() => expect(screen.getByText('把想法落成节点流程')).toBeInTheDocument())
    type('B 的提问')
    fireEvent.click(screen.getByLabelText('发送'))
    await waitFor(() => expect(screen.getByText('好的')).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: /新对话/ }))
    await waitFor(() => expect(screen.getByText('把想法落成节点流程')).toBeInTheDocument())

    useCanvasStore.setState({ canvasId: 'canvas-a' })
    await waitFor(() => expect(screen.getByText('A 的提问')).toBeInTheDocument())
  })
})

describe('助手空态', () => {
  it('四个建议保留，但不再是四张灰卡', async () => {
    await mount()
    expect(screen.getByText('把想法落成节点流程')).toBeInTheDocument()
    const group = screen.getByRole('group', { name: '快捷操作' })
    expect(within(group).getAllByRole('button')).toHaveLength(4)
    // 旧卡片结构（图标块 + 箭头 + 边框）整体下线
    expect(document.querySelector('.ap-cap')).toBeNull()
    expect(document.querySelector('.ap-cap-icon')).toBeNull()
    // 说明「对话按画布保存」，用户不会误以为切走就丢
    expect(screen.getByText('对话按画布分开保存：切到别的画布不串台，切回来还在。')).toBeInTheDocument()
  })

  it('点建议仍然走发送', async () => {
    useCanvasStore.setState({ credits: 500, freeCredits: 40, freeWallet: { balance: 40, daily_grant: 40, day: '2026-10-31', timezone: 'Asia/Shanghai', window_open: true, grant_at: '2026-10-31T07:00:00+08:00', expires_at: '2026-11-01T00:00:00+08:00' } })
    await mount()
    const group = screen.getByRole('group', { name: '快捷操作' })
    fireEvent.click(within(group).getByRole('button', { name: /看图写文案/ }))
    await waitFor(() => expect(agentChat).toHaveBeenCalled())
  })

  it('空态下禁用的「新对话」按钮可通过外层焦点读取禁用原因提示', async () => {
    await mount()
    const btn = screen.getByRole('button', { name: /新对话/ })
    expect(btn).toBeDisabled()
    fireEvent.keyDown(document, { key: 'Tab' })
    fireEvent.focus(btn.parentElement!)
    expect(screen.getByRole('tooltip')).toHaveTextContent('当前已经是新对话')
  })

  it('追问卡 select 题使用自绘 Select（无原生 <select>），选完后可提交', async () => {
    useCanvasStore.setState({ credits: 100, freeCredits: 40 })
    vi.mocked(agentChat)
      .mockResolvedValueOnce(reply({
        reply: '先确认风格',
        paid_credits_left: 100,
        free_credits_left: 39,
        operations: [
          {
            op: 'ask_user',
            questions: [
              { field: 'style', title: '画面风格', type: 'select', required: true, options: ['电影感', '水彩风'] },
            ],
          } as never,
        ],
      }))
      .mockResolvedValueOnce(reply({ reply: '已按风格规划', paid_credits_left: 100, free_credits_left: 38 }))
    await mount()
    type('帮我做海报')
    fireEvent.click(screen.getByLabelText('发送'))

    const askGroup = await screen.findByRole('group', { name: '助手提问' })
    expect(askGroup.querySelector('select')).toBeNull()
    const combo = within(askGroup).getByRole('combobox', { name: '画面风格' })
    pickOption(combo, '电影感')
    expect(combo).toHaveAttribute('data-value', '电影感')

    const submit = within(askGroup).getByRole('button', { name: '提交回答' })
    expect(submit).toBeEnabled()
    fireEvent.click(submit)
    await waitFor(() => expect(agentChat).toHaveBeenCalledTimes(2))
  })
})
