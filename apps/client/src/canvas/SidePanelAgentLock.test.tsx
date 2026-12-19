/**
 * 回归测试：切 tab 卸载面板后，「这一轮正在跑」的禁用状态不能丢。
 *
 * 真实病灶（`docs/verification/ux-walkthrough-2026-11-15.md`）：`SidePanel` 切到
 * 「大纲」时会把 `AgentPanel` 卸载，`busy` 曾是组件本地 state，跟着一起没了；
 * 切回「对话」后按钮恢复可点 → 第二轮和还在跑的第一轮并行 → **双扣积分**。
 *
 * 这里**不 mock AgentPanel**（`SidePanel.test.tsx` 里那个 mock 恰好会掩盖这个 bug），
 * 走真实组件树：真 store、真 tab 切换、真锁。变异验证见报告：把锁换回本地
 * state 后，本文件里的"重挂后仍禁用"必须变红。
 */

import { ReactFlowProvider } from '@xyflow/react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { agentChat, listLibrary, listModels, refreshBalances, type AgentReply, type ModelDto } from '@/api/client'
import { resetTurnLocks } from './agent-tools'
import { useCanvasStore } from '@/store/canvas'

import { SidePanel } from './SidePanel'

vi.mock('@/api/client', async (original) => ({
  ...(await original<typeof import('@/api/client')>()),
  agentChat: vi.fn(),
  listLibrary: vi.fn(),
  listModels: vi.fn(),
  refreshBalances: vi.fn(),
  uploadImage: vi.fn(),
  fetchAssetBlob: vi.fn(),
}))

// jsdom 缺这两个（媒体查询与消息列表 scrollTo）
if (!window.matchMedia) {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent: () => false,
    }),
  })
}
if (!Element.prototype.scrollTo) {
  Object.defineProperty(Element.prototype, 'scrollTo', { configurable: true, value: () => {} })
}

const freeText: ModelDto = {
  id: 't-free',
  uid: 't-free',
  provider: 'mock',
  provider_name: '模拟',
  display_name: '免费文本',
  kind: 'text',
  credit_rate: 0,
  is_free: true,
  free_credit_rate: 1,
  supports_reference: false,
}

const reply = (patch: Partial<AgentReply> = {}): AgentReply => ({
  reply: '好的',
  operations: [],
  raw: null,
  wallet: 'free',
  paid_credits_left: 0,
  free_credits_left: 0,
  credit_cost: 0,
  ...patch,
})

/** 挂起中的请求：测试自己决定什么时候让它返回 */
let releaseRun: ((value: AgentReply) => void) | null = null

beforeEach(() => {
  resetTurnLocks()
  releaseRun = null
  vi.mocked(listLibrary).mockReset().mockResolvedValue([])
  vi.mocked(listModels).mockReset().mockResolvedValue([freeText])
  vi.mocked(refreshBalances).mockReset().mockResolvedValue(null)
  vi.mocked(agentChat)
    .mockReset()
    .mockImplementation(
      () =>
        new Promise<AgentReply>((resolve) => {
          releaseRun = resolve
        }),
    )
  useCanvasStore.setState({
    nodes: [],
    edges: [],
    models: [],
    modelsLoaded: false,
    credits: 0,
    // 免费桶得有额度：0 会被 walletGate 判成"免费用完且付费不够兜底"，按钮一开始就禁用，
    // 后面的断言就验不到锁了（不是本用例要测的东西）
    freeCredits: 40,
    freeWallet: null,
  })
})
afterEach(() => {
  cleanup()
  resetTurnLocks()
})

function mount() {
  render(
    <ReactFlowProvider>
      <SidePanel />
    </ReactFlowProvider>,
  )
}

async function startTurn() {
  mount()
  const box = await screen.findByPlaceholderText('开始你的创作，或者 @ 引用节点')
  fireEvent.change(box, { target: { value: '读一下画布' } })
  const send = screen.getByLabelText('发送')
  await waitFor(() => expect(send).not.toBeDisabled())
  fireEvent.click(send)
  // 请求发出去 = 这一轮真的在跑
  await waitFor(() => expect(vi.mocked(agentChat)).toHaveBeenCalledTimes(1))
  await waitFor(() => expect(screen.getByLabelText('发送')).toBeDisabled())
  return send
}

describe('切 tab 不能把「正在跑」弄丢', () => {
  it('卸载再挂载（对话 → 大纲 → 对话）后发送按钮仍然禁用', async () => {
    await startTurn()

    // 切到「大纲」：AgentPanel 被卸载
    fireEvent.click(screen.getByRole('button', { name: '大纲' }))
    expect(screen.queryByPlaceholderText('开始你的创作，或者 @ 引用节点')).not.toBeInTheDocument()

    // 切回「对话」：全新的 AgentPanel 实例
    fireEvent.click(screen.getByRole('button', { name: '对话' }))
    const box = await screen.findByPlaceholderText('开始你的创作，或者 @ 引用节点')
    const send = screen.getByLabelText('发送')

    // 关键断言：新实例一挂载就必须是禁用态（锁活在组件外面）
    expect(send).toBeDisabled()
    // 输入内容也不该把按钮点亮：已经在跑第二轮了
    fireEvent.change(box, { target: { value: '再建一个节点' } })
    expect(screen.getByLabelText('发送')).toBeDisabled()
  })

  it('这一轮结束后按钮恢复可点（不是永久卡死）', async () => {
    await startTurn()
    fireEvent.click(screen.getByRole('button', { name: '大纲' }))
    fireEvent.click(screen.getByRole('button', { name: '对话' }))
    const box = await screen.findByPlaceholderText('开始你的创作，或者 @ 引用节点')
    fireEvent.change(box, { target: { value: '再建一个节点' } })
    expect(screen.getByLabelText('发送')).toBeDisabled()

    // 让挂起的那次请求返回。回执里必须带上剩余免费额度：面板会用它回填钱包，
    // 回成 0 的话按钮会因为"免费用完且付费不够兜底"一直禁用（与锁无关）
    await waitFor(() => expect(releaseRun).not.toBeNull())
    releaseRun?.(reply({ free_credits_left: 40 }))
    await waitFor(() => expect(screen.getByLabelText('发送')).not.toBeDisabled())
  })

  it('重挂后仍能正常发新的一轮（锁没被僵尸兜底误伤）', async () => {
    await startTurn()
    fireEvent.click(screen.getByRole('button', { name: '大纲' }))
    fireEvent.click(screen.getByRole('button', { name: '对话' }))
    await waitFor(() => expect(releaseRun).not.toBeNull())
    releaseRun?.(reply({ free_credits_left: 40 }))

    const box = await screen.findByPlaceholderText('开始你的创作，或者 @ 引用节点')
    fireEvent.change(box, { target: { value: '再读一次' } })
    const send = screen.getByLabelText('发送')
    await waitFor(() => expect(send).not.toBeDisabled())
    fireEvent.click(send)
    await waitFor(() => expect(vi.mocked(agentChat)).toHaveBeenCalledTimes(2))
  })
})
