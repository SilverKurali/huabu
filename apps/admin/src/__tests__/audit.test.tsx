import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import AuditLog from '../pages/AuditLog'
import type { ConsoleAuditRow } from '../api'

const ROWS: ConsoleAuditRow[] = [
  {
    id: 'a1',
    actor_id: 'admin-1',
    actor_account: 'root',
    source: 'agent',
    action: 'model.update',
    summary: '把「Agnes 图片 2.5」售价从 15 调到 20',
    changes: [{ field: 'credit_rate', before: 15, after: 20 }],
    status: 'executed',
    created_at: '2026-10-31T09:30:00+08:00',
    proposal_id: 'prop-1',
  },
]

const api = vi.hoisted(() => ({ consoleAudit: vi.fn() }))

vi.mock('../api', async () => {
  const actual = await vi.importActual<typeof import('../api')>('../api')
  return { ...actual, ...api }
})

beforeEach(() => {
  vi.clearAllMocks()
  api.consoleAudit.mockResolvedValue({ items: ROWS, total: 1, page: 1, size: 20 })
})

describe('Agent 操作记录：只覆盖 Agent 提案确认的动作', () => {
  it('文案明确排除人工改价/改设置', async () => {
    render(<AuditLog />)
    await screen.findByText('root')
    expect(
      screen.getByText(/只覆盖管理 Agent 经提案确认执行的动作，人工改价、改设置暂未审计/),
    ).toBeInTheDocument()
  })

  it('列出动作、来源与提案号', async () => {
    render(<AuditLog />)
    await screen.findByText('root')
    expect(screen.getByText('model.update')).toBeInTheDocument()
    expect(screen.getByText('Agent')).toBeInTheDocument()
    expect(screen.getByText('prop-1')).toBeInTheDocument()
  })

  it('展开行显示真实变更 JSON，长内容不吞', async () => {
    render(<AuditLog />)
    await screen.findByText('root')

    const expand = document.querySelector('.ant-table-row-expand-icon') as HTMLElement
    expect(expand).not.toBeNull()
    fireEvent.click(expand)

    const json = await screen.findByText(/"credit_rate"/)
    expect(json).toBeInTheDocument()
    expect(json.textContent).toContain('15')
    expect(json.textContent).toContain('20')
  })

  it('接口未就绪时给出可读错误态，而不是空表格', async () => {
    api.consoleAudit.mockRejectedValueOnce(new Error('请求失败（404）'))
    render(<AuditLog />)
    expect(await screen.findByText('请求失败（404）')).toBeInTheDocument()
  })
})
