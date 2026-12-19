import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import Agent from '../pages/Agent'
import { ApiError, StreamUnavailable, type AgentProposal, type ModelRow } from '../api'

const TEXT_MODEL: ModelRow = {
  uid: 'm-text',
  id: 'gpt-4o-mini',
  provider: 'p1',
  provider_name: 'Agnes',
  display_name: 'GPT-4o mini',
  kind: 'text',
  credit_rate: 5,
  supports_reference: false,
  enabled: true,
  // 按量文本：credit_rate 在这条路径上是"预扣"
  cost_unit: 'per_1m_token',
}

const IMAGE_MODEL: ModelRow = {
  uid: 'm1',
  id: 'agnes-image-2.5',
  provider: 'p1',
  provider_name: 'Agnes',
  display_name: 'Agnes 图片 2.5',
  kind: 'image',
  credit_rate: 15,
  supports_reference: true,
  enabled: true,
  cost_unit: 'per_image',
}

const PROPOSAL: AgentProposal = {
  id: 'prop-1',
  confirm_token: 'tok-abc',
  expires_at: '2026-10-31T10:00:00+08:00',
  summary: '把「Agnes 图片 2.5」售价从 15 调到 20',
  changes: [
    {
      target_id: 'm1',
      target_label: 'Agnes 图片 2.5',
      field: 'credit_rate',
      before: 15,
      after: 20,
    },
  ],
}

const api = vi.hoisted(() => ({
  getModels: vi.fn(),
  agentChat: vi.fn(),
  streamAgentChat: vi.fn(),
  confirmProposal: vi.fn(),
  getProposal: vi.fn(),
}))

vi.mock('../api', async () => {
  const actual = await vi.importActual<typeof import('../api')>('../api')
  return { ...actual, ...api }
})

beforeEach(() => {
  vi.clearAllMocks()
  sessionStorage.clear()
  api.getModels.mockResolvedValue([TEXT_MODEL, IMAGE_MODEL])
  // 本文件的老用例验证的是"回落之后的既有行为"：默认让流式通道表现为不可用
  // （真实场景 = 后端还没上 /chat/stream），send() 会静默回落到 agentChat。
  api.streamAgentChat.mockRejectedValue(new StreamUnavailable('流式接口不可用', 404))
})

describe('管理 Agent：提案与聊天分开，确认才执行', () => {
  it('没有可用文本模型时明确引导，不伪造 AI', async () => {
    api.getModels.mockResolvedValue([])
    render(<Agent />)
    expect(await screen.findByText(/请先在「模型\s*\/\s*定价」上架一个文本模型/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /发\s*送/ })).not.toBeInTheDocument()
  })

  it('回复与提案分开展示，提案标明尚未修改', async () => {
    api.agentChat.mockResolvedValue({ reply: '我建议把售价调成 20', proposal: PROPOSAL })
    render(<Agent />)
    await screen.findByText(/GPT-4o mini/)

    fireEvent.change(screen.getByLabelText('给管理 Agent 的话'), {
      target: { value: '把 Agnes 图片 2.5 调成 20' },
    })
    fireEvent.click(screen.getByRole('button', { name: /发\s*送/ }))

    expect(await screen.findByText('我建议把售价调成 20')).toBeInTheDocument()
    expect(screen.getByText('这是提案，尚未修改')).toBeInTheDocument()
    expect(screen.getByText('Agnes 图片 2.5')).toBeInTheDocument()
    // 目标是固定价模型：credit_rate 就是"每次扣多少积分"
    expect(screen.getByText('每次扣多少积分')).toBeInTheDocument()
    expect(screen.queryByText('预扣积分')).not.toBeInTheDocument()
    // 聊天里出现提案不等于执行
    expect(api.confirmProposal).not.toHaveBeenCalled()
  })

  it('确认时带 confirm_token，成功后提示去复核', async () => {
    api.agentChat.mockResolvedValue({ reply: '改价方案', proposal: PROPOSAL })
    api.confirmProposal.mockResolvedValue({
      status: 'executed',
      proposal_id: 'prop-1',
      changes: PROPOSAL.changes,
      executed_at: '2026-10-31T09:30:00+08:00',
    })
    render(<Agent />)
    await screen.findByText(/GPT-4o mini/)
    fireEvent.change(screen.getByLabelText('给管理 Agent 的话'), { target: { value: '改价' } })
    fireEvent.click(screen.getByRole('button', { name: /发\s*送/ }))
    await screen.findByText('这是提案，尚未修改')

    fireEvent.click(screen.getByRole('button', { name: '确认执行' }))
    await waitFor(() => expect(api.confirmProposal).toHaveBeenCalledWith('prop-1', 'tok-abc'))
    expect(await screen.findByText(/已执行/)).toBeInTheDocument()
    expect(screen.getByText(/去「公告与开关」/)).toBeInTheDocument()
    // 执行后提案区不能还挂着「确认执行」
    expect(screen.queryByRole('button', { name: '确认执行' })).not.toBeInTheDocument()
  })

  it('409 冲突给出「本次未执行，请重新发起」', async () => {
    api.agentChat.mockResolvedValue({ reply: '改价方案', proposal: PROPOSAL })
    api.confirmProposal.mockRejectedValue(new ApiError('change_conflict', '冲突', 409))
    render(<Agent />)
    await screen.findByText(/GPT-4o mini/)
    fireEvent.change(screen.getByLabelText('给管理 Agent 的话'), { target: { value: '改价' } })
    fireEvent.click(screen.getByRole('button', { name: /发\s*送/ }))
    await screen.findByText('这是提案，尚未修改')

    fireEvent.click(screen.getByRole('button', { name: '确认执行' }))
    expect(
      await screen.findByText(/有人在此期间改了同一项，本次未执行，请重新发起/),
    ).toBeInTheDocument()
  })

  it('410 过期给出「请重新发起」', async () => {
    api.agentChat.mockResolvedValue({ reply: '改价方案', proposal: PROPOSAL })
    api.confirmProposal.mockRejectedValue(new ApiError('proposal_expired', '过期', 410))
    render(<Agent />)
    await screen.findByText(/GPT-4o mini/)
    fireEvent.change(screen.getByLabelText('给管理 Agent 的话'), { target: { value: '改价' } })
    fireEvent.click(screen.getByRole('button', { name: /发\s*送/ }))
    await screen.findByText('这是提案，尚未修改')

    fireEvent.click(screen.getByRole('button', { name: '确认执行' }))
    expect(await screen.findByText(/提案已过期，请重新发起/)).toBeInTheDocument()
  })

  it('刷新后从未确认提案恢复，不丢状态', async () => {
    // 契约更新后的存法：最近一单指针 + 按「账号:id」存凭据
    localStorage.setItem('huabu_admin_account', 'root')
    sessionStorage.setItem('huabu_admin_agent_last', 'prop-1')
    sessionStorage.setItem('proposal:root:prop-1', 'tok-abc')
    api.getProposal.mockResolvedValue({
      id: 'prop-1',
      status: 'pending',
      summary: '把售价从 15 调到 20',
      expires_at: '2026-10-31T10:00:00+08:00',
      changes: PROPOSAL.changes,
    })
    render(<Agent />)

    expect(await screen.findByText('这是提案，尚未修改')).toBeInTheDocument()
    expect(api.getProposal).toHaveBeenCalledWith('prop-1')

    api.confirmProposal.mockResolvedValue({ status: 'executed', proposal_id: 'prop-1', changes: [], executed_at: 'x' })
    fireEvent.click(screen.getByRole('button', { name: '确认执行' }))
    await waitFor(() => expect(api.confirmProposal).toHaveBeenCalledWith('prop-1', 'tok-abc'))
  })

  it('确认按钮只发一次，不会自动确认或批量执行', async () => {
    api.agentChat.mockResolvedValue({ reply: 'ok', proposal: PROPOSAL })
    api.confirmProposal.mockResolvedValue({ status: 'executed', proposal_id: 'prop-1', changes: [], executed_at: 'x' })
    render(<Agent />)
    await screen.findByText(/GPT-4o mini/)
    fireEvent.change(screen.getByLabelText('给管理 Agent 的话'), { target: { value: '改价' } })
    fireEvent.click(screen.getByRole('button', { name: /发\s*送/ }))
    await screen.findByText('这是提案，尚未修改')
    const card = screen.getByTestId('agent-proposal')
    fireEvent.click(within(card).getByRole('button', { name: '确认执行' }))
    await waitFor(() => expect(api.confirmProposal).toHaveBeenCalledTimes(1))
  })

  it('模型提的修改被服务端拒绝时，把 rejected.message 给人看', async () => {
    api.agentChat.mockResolvedValue({
      reply: '我想把售价改成 -5',
      proposal: null,
      rejected: { code: 'invalid_value', message: '售价必须在 0..10000 之间，负数会被拒绝' },
    })
    render(<Agent />)
    await screen.findByText(/GPT-4o mini/)
    fireEvent.change(screen.getByLabelText('给管理 Agent 的话'), { target: { value: '改成 -5' } })
    fireEvent.click(screen.getByRole('button', { name: /发\s*送/ }))
    expect(await screen.findByText('售价必须在 0..10000 之间，负数会被拒绝')).toBeInTheDocument()
    expect(screen.queryByTestId('agent-proposal')).not.toBeInTheDocument()
  })

  it('公告清空在提案里显示为「（清空）」而不是空白', async () => {
    api.agentChat.mockResolvedValue({
      reply: '好的，清空公告',
      proposal: {
        id: 'prop-clear',
        confirm_token: 'tok-clear',
        expires_at: '2026-10-31T10:00:00+08:00',
        summary: '清空客户端公告',
        changes: [
          { target_id: 'settings', target_label: '客户端公告', field: 'client_notice', before: '今晚维护', after: '' },
        ],
      },
    })
    render(<Agent />)
    await screen.findByText(/GPT-4o mini/)
    fireEvent.change(screen.getByLabelText('给管理 Agent 的话'), { target: { value: '清空公告' } })
    fireEvent.click(screen.getByRole('button', { name: /发\s*送/ }))
    await screen.findByText('这是提案，尚未修改')
    expect(screen.getByText('（清空）')).toBeInTheDocument()
  })

  it('重复确认返回 replayed 时显示「此前已执行（重放结果）」而不是又改了一次', async () => {
    api.agentChat.mockResolvedValue({ reply: '改价', proposal: PROPOSAL })
    api.confirmProposal.mockResolvedValue({
      status: 'executed',
      proposal_id: 'prop-1',
      changes: PROPOSAL.changes,
      executed_at: '2026-10-31T09:30:00+08:00',
      replayed: true,
    })
    render(<Agent />)
    await screen.findByText(/GPT-4o mini/)
    fireEvent.change(screen.getByLabelText('给管理 Agent 的话'), { target: { value: '改价' } })
    fireEvent.click(screen.getByRole('button', { name: /发\s*送/ }))
    await screen.findByText('这是提案，尚未修改')
    fireEvent.click(screen.getByRole('button', { name: '确认执行' }))
    expect(await screen.findByText('此前已执行（重放结果）')).toBeInTheDocument()
    expect(screen.getByText(/没有二次写入/)).toBeInTheDocument()
  })

  it('确认凭据丢失时明确提示并禁用确认，绝不发空 token', async () => {
    // 只有"最近一单"指针，没有 proposal:{account}:{id} 的 token（换了标签页/登出过）
    sessionStorage.setItem('huabu_admin_agent_last', 'prop-1')
    api.getProposal.mockResolvedValue({
      id: 'prop-1',
      status: 'pending',
      summary: '把售价从 15 调到 20',
      expires_at: '2026-10-31T10:00:00+08:00',
      changes: PROPOSAL.changes,
    })
    render(<Agent />)
    await screen.findByText('这是提案，尚未修改')
    expect(screen.getByText(/该提案的确认凭据已不在本标签页.*请重新发起/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '确认执行' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '确认执行' }))
    expect(api.confirmProposal).not.toHaveBeenCalled()
  })

  it('请求在飞时再次触发发送不会并发，最终只落最后一次的响应', async () => {
    let resolveFirst: (v: unknown) => void = () => {}
    const first = new Promise((resolve) => {
      resolveFirst = resolve
    })
    api.agentChat.mockReturnValueOnce(first)
    api.agentChat.mockResolvedValueOnce({
      reply: '第二单',
      proposal: { ...PROPOSAL, id: 'prop-2', confirm_token: 'tok-2', summary: '第二单提案' },
    })
    render(<Agent />)
    await screen.findByText(/GPT-4o mini/)

    const box = screen.getByLabelText('给管理 Agent 的话')
    fireEvent.change(box, { target: { value: '第一单' } })
    fireEvent.click(screen.getByRole('button', { name: /发\s*送/ }))
    await waitFor(() => expect(api.agentChat).toHaveBeenCalledTimes(1))

    // 请求还没回来：再敲字 + 回车 + 点按钮都不该发出第二次请求，输入要保留
    fireEvent.change(box, { target: { value: '第二单' } })
    fireEvent.keyDown(box, { key: 'Enter', code: 'Enter' })
    fireEvent.click(screen.getByRole('button', { name: /发\s*送/ }))
    expect(api.agentChat).toHaveBeenCalledTimes(1)
    expect((box as HTMLTextAreaElement).value).toBe('第二单')

    await act(async () => {
      resolveFirst({
        reply: '第一单回复',
        proposal: { ...PROPOSAL, id: 'prop-1b', confirm_token: 'tok-b', summary: '第一单提案' },
      })
    })
    expect(await screen.findByText('第一单提案')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /发\s*送/ }))
    await waitFor(() => expect(api.agentChat).toHaveBeenCalledTimes(2))
    expect(await screen.findByText('第二单提案')).toBeInTheDocument()
    expect(screen.queryByText('第一单提案')).not.toBeInTheDocument()
  })

  it('按量文本模型的提案：credit_rate 显示为「预扣积分」', async () => {
    api.agentChat.mockResolvedValue({
      reply: '把 GPT-4o mini 的预扣调到 8',
      proposal: {
        id: 'prop-text',
        confirm_token: 'tok-text',
        expires_at: '2026-10-31T10:00:00+08:00',
        summary: '调整 GPT-4o mini 的预扣',
        changes: [
          {
            target_id: 'm-text',
            target_label: 'GPT-4o mini',
            field: 'credit_rate',
            before: 5,
            after: 8,
          },
          {
            target_id: 'm-text',
            target_label: 'GPT-4o mini',
            field: 'free_credit_rate',
            before: 1,
            after: 2,
          },
          {
            target_id: 'm-text',
            target_label: 'GPT-4o mini',
            field: 'is_free',
            before: false,
            after: true,
          },
        ],
      },
    })
    render(<Agent />)
    await screen.findByText(/GPT-4o mini/)
    fireEvent.change(screen.getByLabelText('给管理 Agent 的话'), { target: { value: '调预扣' } })
    fireEvent.click(screen.getByRole('button', { name: /发\s*送/ }))
    await screen.findByText('这是提案，尚未修改')

    expect(screen.getByText('预扣积分')).toBeInTheDocument()
    expect(screen.queryByText('每次扣多少积分')).not.toBeInTheDocument()
    // 另外两个字段的翻译保持不变
    expect(screen.getByText('每次扣多少免费积分')).toBeInTheDocument()
    expect(screen.getByText('是否走免费通道')).toBeInTheDocument()
  })

  it('固定价模型的提案：credit_rate 显示「每次扣多少积分」', async () => {
    api.agentChat.mockResolvedValue({ reply: '调图片价', proposal: PROPOSAL })
    render(<Agent />)
    await screen.findByText(/GPT-4o mini/)
    fireEvent.change(screen.getByLabelText('给管理 Agent 的话'), { target: { value: '调价' } })
    fireEvent.click(screen.getByRole('button', { name: /发\s*送/ }))
    await screen.findByText('这是提案，尚未修改')

    expect(screen.getByText('每次扣多少积分')).toBeInTheDocument()
    expect(screen.queryByText('预扣积分')).not.toBeInTheDocument()
  })

  it('目标模型查不到时兜底成「预扣 / 固定积分」，不猜成「每次扣多少积分」', async () => {
    api.agentChat.mockResolvedValue({
      reply: '改一个已经下架的模型',
      proposal: {
        id: 'prop-gone',
        confirm_token: 'tok-gone',
        expires_at: '2026-10-31T10:00:00+08:00',
        summary: '调整已删除模型的预扣',
        changes: [
          {
            target_id: 'uid-not-in-list',
            target_label: '已下架的模型',
            field: 'credit_rate',
            before: 5,
            after: 8,
          },
        ],
      },
    })
    render(<Agent />)
    await screen.findByText(/GPT-4o mini/)
    fireEvent.change(screen.getByLabelText('给管理 Agent 的话'), { target: { value: '调预扣' } })
    fireEvent.click(screen.getByRole('button', { name: /发\s*送/ }))
    await screen.findByText('这是提案，尚未修改')

    expect(screen.getByText('预扣 / 固定积分')).toBeInTheDocument()
    expect(screen.queryByText('每次扣多少积分')).not.toBeInTheDocument()
    expect(screen.queryByText('预扣积分')).not.toBeInTheDocument()
  })

  it('公告提案仍显示「公告内容」，不进入模型分支', async () => {
    api.agentChat.mockResolvedValue({
      reply: '改公告',
      proposal: {
        id: 'prop-notice',
        confirm_token: 'tok-notice',
        expires_at: '2026-10-31T10:00:00+08:00',
        summary: '更新客户端公告',
        changes: [
          {
            target_id: 'client_notice',
            target_label: '客户端公告',
            field: 'value',
            before: '旧公告',
            after: '新公告',
          },
        ],
      },
    })
    render(<Agent />)
    await screen.findByText(/GPT-4o mini/)
    fireEvent.change(screen.getByLabelText('给管理 Agent 的话'), { target: { value: '改公告' } })
    fireEvent.click(screen.getByRole('button', { name: /发\s*送/ }))
    await screen.findByText('这是提案，尚未修改')

    expect(screen.getByText('公告内容')).toBeInTheDocument()
    expect(screen.queryByText('预扣 / 固定积分')).not.toBeInTheDocument()
  })
  it('已处在新对话时把「＋ 新对话」藏起来，不留一个点不动的灰按钮', async () => {
    render(<Agent />)
    await screen.findByText(/GPT-4o mini/)
    // visibility:hidden 的元素不在无障碍树里，所以按文本找按钮而不是 getByRole
    const btn = screen.getByText(/新对话/).closest('button')
    expect(btn).not.toBeNull()
    expect(btn).toBeDisabled()
    expect(btn).toHaveStyle({ visibility: 'hidden' })
  })
})
