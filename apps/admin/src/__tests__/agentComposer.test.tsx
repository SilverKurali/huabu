import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import Agent from '../pages/Agent'
import { StreamUnavailable, type ModelRow } from '../api'

/**
 * 输入框回归：Enter 是发送键，不能往框里插换行。
 * 线上表现是"上面一个光标、下边一个光标，两行" —— 按 Enter 时 antd 的 onPressEnter
 * 只发了请求、没拦截默认行为，换行留在框里；send() 里 text.trim() 为空就早退，
 * 于是空行越攒越多，光标停在最后一行。
 */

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
  cost_unit: 'per_1m_token',
}

const api = vi.hoisted(() => ({
  getModels: vi.fn(),
  agentChat: vi.fn(),
  streamAgentChat: vi.fn(),
}))

vi.mock('../api', async () => {
  const actual = await vi.importActual<typeof import('../api')>('../api')
  return { ...actual, ...api }
})

beforeEach(() => {
  vi.clearAllMocks()
  sessionStorage.clear()
  api.getModels.mockResolvedValue([TEXT_MODEL])
  // 走非流式回落，方便断言"到底有没有发出去"
  api.streamAgentChat.mockRejectedValue(new StreamUnavailable('流式接口不可用', 404))
  api.agentChat.mockResolvedValue({ reply: '收到' })
})

const composer = () => screen.getByLabelText('给管理 Agent 的话') as HTMLTextAreaElement

describe('管理 Agent 输入框：Enter 发送，不攒空行', () => {
  it('Enter 直接发送，输入框立刻清空（不残留换行）', async () => {
    render(<Agent />)
    await screen.findByText(/GPT-4o mini/)

    fireEvent.change(composer(), { target: { value: '改价' } })
    fireEvent.keyDown(composer(), { key: 'Enter' })

    expect(await screen.findByText('收到')).toBeInTheDocument()
    expect(api.agentChat).toHaveBeenCalledTimes(1)
    expect(composer().value).toBe('')
  })

  it('输入框里以换行开头的内容会被吃掉（历史遗留的空行不再占一行）', async () => {
    render(<Agent />)
    await screen.findByText(/GPT-4o mini/)

    fireEvent.change(composer(), { target: { value: '\n\n改价' } })
    expect(composer().value).toBe('改价')
  })

  it('Shift+Enter 只换行，不发送', async () => {
    render(<Agent />)
    await screen.findByText(/GPT-4o mini/)

    fireEvent.change(composer(), { target: { value: '第一行' } })
    fireEvent.keyDown(composer(), { key: 'Enter', shiftKey: true })

    expect(api.agentChat).not.toHaveBeenCalled()
    expect(api.streamAgentChat).not.toHaveBeenCalled()
  })

  it('输入法选词中的 Enter（isComposing）不发送', async () => {
    render(<Agent />)
    await screen.findByText(/GPT-4o mini/)

    fireEvent.change(composer(), { target: { value: 'sheng' } })
    fireEvent.keyDown(composer(), { key: 'Enter', isComposing: true } as KeyboardEventInit)

    expect(api.agentChat).not.toHaveBeenCalled()
    expect(api.streamAgentChat).not.toHaveBeenCalled()
  })
})
