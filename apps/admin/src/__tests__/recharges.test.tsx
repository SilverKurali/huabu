import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import Recharges from '../pages/Recharges'
import type { RechargeRow } from '../api'

const api = vi.hoisted(() => ({
  getRecharges: vi.fn(),
  approveRecharge: vi.fn(),
  rejectRecharge: vi.fn(),
  getReceiptBlob: vi.fn(),
}))

vi.mock('../api', async () => {
  const actual = await vi.importActual<typeof import('../api')>('../api')
  return {
    ...actual,
    getRecharges: api.getRecharges,
    approveRecharge: api.approveRecharge,
    rejectRecharge: api.rejectRecharge,
    getReceiptBlob: api.getReceiptBlob,
  }
})

const revoke = vi.fn()
beforeEach(() => {
  vi.clearAllMocks()
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revoke })
  api.getRecharges.mockReset().mockResolvedValue([])
  api.approveRecharge.mockReset().mockResolvedValue({ credits: 40, credits_added: 40 })
  api.rejectRecharge.mockReset().mockResolvedValue({ status: 'rejected' })
  api.getReceiptBlob.mockReset().mockResolvedValue('blob:receipt')
})

function row(id: string, patch: Partial<RechargeRow> = {}): RechargeRow {
  return {
    id,
    user_id: 'u1',
    account: `user-${id}`,
    amount_cny: 10,
    credits: 1000,
    screenshot_key: null,
    note: null,
    status: 'pending',
    reject_reason: null,
    created_at: '2026-11-01T09:00:00+08:00',
    handled_at: null,
    ...patch,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('状态筛选与取数', () => {
  it('三个状态各传对应参数；切状态只发一次请求', async () => {
    render(<Recharges />)
    await waitFor(() => expect(api.getRecharges).toHaveBeenCalledTimes(1))
    expect(api.getRecharges).toHaveBeenLastCalledWith('pending')

    fireEvent.click(screen.getByText('已通过'))
    await waitFor(() => expect(api.getRecharges).toHaveBeenLastCalledWith('approved'))
    expect(api.getRecharges).toHaveBeenCalledTimes(2)

    fireEvent.click(screen.getByText('已驳回'))
    await waitFor(() => expect(api.getRecharges).toHaveBeenLastCalledWith('rejected'))
    expect(api.getRecharges).toHaveBeenCalledTimes(3)
  })

  it('旧状态的返回不会挂到新标签下', async () => {
    const slowPending = deferred<RechargeRow[]>()
    api.getRecharges.mockImplementation((s: string) =>
      s === 'pending' ? slowPending.promise : Promise.resolve([row('a1', { status: 'approved' })]),
    )
    render(<Recharges />)
    fireEvent.click(screen.getByText('已通过'))
    expect(await screen.findByText('user-a1')).toBeInTheDocument()

    await act(async () => { slowPending.resolve([row('p1', { account: '旧待处理用户' })]) })
    expect(screen.queryByText('旧待处理用户')).toBeNull()
    expect(screen.getByText('user-a1')).toBeInTheDocument()
  })

  it('读取失败给可重试错误态，重试后再按当前状态取一次', async () => {
    api.getRecharges.mockRejectedValueOnce(new Error('工单接口失败'))
    render(<Recharges />)
    expect(await screen.findByText('工单接口失败')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /^重\s*试$/ }))
    await waitFor(() => expect(api.getRecharges).toHaveBeenCalledTimes(2))
    expect(api.getRecharges).toHaveBeenLastCalledWith('pending')
  })

  it('读取中只说在读，不显示"没有工单"的空表', async () => {
    api.getRecharges.mockReturnValue(new Promise(() => {}))
    render(<Recharges />)
    expect(screen.getByRole('status')).toHaveTextContent('正在读取工单…')
    expect(screen.queryByText(/暂无.*工单/)).toBeNull()
  })
})

describe('分页与操作可用性', () => {
  it('21 条时第二页只有 1 条；切状态回到第 1 页', async () => {
    const rows = Array.from({ length: 21 }, (_, i) => row(`r${String(i + 1).padStart(2, '0')}`))
    api.getRecharges.mockResolvedValue(rows)
    render(<Recharges />)
    await screen.findByText('user-r01')
    expect(screen.queryByText('user-r21')).toBeNull()

    fireEvent.click(screen.getByTitle('2'))
    expect(await screen.findByText('user-r21')).toBeInTheDocument()
    expect(screen.queryByText('user-r01')).toBeNull()

    fireEvent.click(screen.getByText('已通过'))
    await waitFor(() => expect(api.getRecharges).toHaveBeenLastCalledWith('approved'))
    // 回到第 1 页：新状态的第一条可见（此处返回同样的 21 条）
    expect(await screen.findByText('user-r01')).toBeInTheDocument()
  })

  it('只有待处理行有确认/驳回动作，且行内确认到账按钮不占主强调色', async () => {
    api.getRecharges.mockResolvedValue([
      row('p1'),
      row('a1', { status: 'approved', handled_at: '2026-11-01T10:00:00+08:00' }),
      row('j1', { status: 'rejected', reject_reason: '金额不符' }),
    ])
    render(<Recharges />)
    await screen.findByText('user-p1')
    const approveBtns = screen.getAllByRole('button', { name: '确认到账' })
    expect(approveBtns).toHaveLength(1)
    expect(approveBtns[0]).not.toHaveClass('ant-btn-primary')
    expect(screen.getAllByRole('button', { name: /^驳\s*回$/ })).toHaveLength(1)
    expect(screen.getByText('金额不符')).toBeInTheDocument()
  })
})

describe('批准与驳回', () => {
  it('确认前零请求，确认后只发一次 approve', async () => {
    api.getRecharges.mockResolvedValue([row('p1')])
    render(<Recharges />)
    await screen.findByText('user-p1')

    fireEvent.click(screen.getByRole('button', { name: '确认到账' }))
    expect(api.approveRecharge).not.toHaveBeenCalled()

    const ok = await screen.findByRole('button', { name: /OK|确\s*定/ })
    fireEvent.click(ok)
    await waitFor(() => expect(api.approveRecharge).toHaveBeenCalledWith('p1'))
    expect(api.approveRecharge).toHaveBeenCalledTimes(1)
  })

  it('驳回：原因按原值提交，取消零写；弹窗展示工单对象', async () => {
    api.getRecharges.mockResolvedValue([row('p1', { amount_cny: 88, credits: 8800 })])
    render(<Recharges />)
    await screen.findByText('user-p1')

    fireEvent.click(screen.getByRole('button', { name: /^驳\s*回$/ }))
    expect(await screen.findByText(/这张工单/)).toBeInTheDocument()
    expect(screen.getByText('¥88 / 8800 积分')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /^取\s*消$/ }))
    expect(api.rejectRecharge).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: /^驳\s*回$/ }))
    fireEvent.change(await screen.findByLabelText('驳回原因'), { target: { value: '未收到转账' } })
    fireEvent.click(screen.getByRole('button', { name: '确认驳回' }))
    await waitFor(() => expect(api.rejectRecharge).toHaveBeenCalledWith('p1', '未收到转账'))
  })

  it('同一工单的两个动作共享一把锁：approve 在飞时该行驳回被禁用', async () => {
    const pending = deferred<{ credits: number; credits_added: number }>()
    api.approveRecharge.mockReturnValue(pending.promise)
    api.getRecharges.mockResolvedValue([row('p1'), row('p2')])
    render(<Recharges />)
    await screen.findByText('user-p1')

    fireEvent.click(screen.getAllByRole('button', { name: '确认到账' })[0])
    fireEvent.click(await screen.findByRole('button', { name: /OK|确\s*定/ }))
    await waitFor(() => expect(api.approveRecharge).toHaveBeenCalledTimes(1))

    // 同一行两个按钮都禁用；另一张工单不受影响
    expect(screen.getAllByRole('button', { name: /^驳\s*回$/ })[0]).toBeDisabled()
    expect(screen.getAllByRole('button', { name: '确认到账' })[1]).toBeEnabled()

    await act(async () => { pending.resolve({ credits: 1, credits_added: 1 }) })
  })

  it('A 工单处理在飞不阻塞 B 工单的处理', async () => {
    const pending = deferred<{ credits: number; credits_added: number }>()
    api.approveRecharge.mockReturnValueOnce(pending.promise)
    api.getRecharges.mockResolvedValue([row('p1'), row('p2')])
    render(<Recharges />)
    await screen.findByText('user-p1')

    fireEvent.click(screen.getAllByRole('button', { name: '确认到账' })[0])
    fireEvent.click(await screen.findByRole('button', { name: /OK|确\s*定/ }))
    await waitFor(() => expect(api.approveRecharge).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getAllByRole('button', { name: '确认到账' })[1])
    const ok = await screen.findByRole('button', { name: /OK|确\s*定/ })
    fireEvent.click(ok)
    await waitFor(() => expect(api.approveRecharge).toHaveBeenCalledTimes(2))
    expect(api.approveRecharge).toHaveBeenLastCalledWith('p2')

    await act(async () => { pending.resolve({ credits: 1, credits_added: 1 }) })
  })

  it('旧工单的驳回完成后不会关掉新工单的弹窗、也不清新原因', async () => {
    const slow = deferred<{ status: string }>()
    api.rejectRecharge.mockReturnValueOnce(slow.promise)
    api.getRecharges.mockResolvedValue([row('p1'), row('p2')])
    render(<Recharges />)
    await screen.findByText('user-p1')

    // A：填原因并提交（在飞）
    fireEvent.click(screen.getAllByRole('button', { name: /^驳\s*回$/ })[0])
    fireEvent.change(await screen.findByLabelText('驳回原因'), { target: { value: 'A 的原因' } })
    fireEvent.click(screen.getByRole('button', { name: '确认驳回' }))
    await waitFor(() => expect(api.rejectRecharge).toHaveBeenCalledTimes(1))

    // 关掉（此时 A 仍在飞），打开 B 并填新原因
    fireEvent.click(screen.getByRole('button', { name: /^取\s*消$/ }))
    fireEvent.click(screen.getAllByRole('button', { name: /^驳\s*回$/ })[1])
    fireEvent.change(await screen.findByLabelText('驳回原因'), { target: { value: 'B 的原因' } })

    await act(async () => { slow.resolve({ status: 'rejected' }) })

    // B 的弹窗还在，原因没被旧完成清掉
    expect((screen.getByLabelText('驳回原因') as HTMLTextAreaElement).value).toBe('B 的原因')
    expect(screen.getByText(/驳回工单 · user-p2/)).toBeInTheDocument()
  })
})

describe('转账凭证', () => {
  it('读取失败可重试；重试成功后显示图片', async () => {
    api.getRecharges.mockResolvedValue([row('p1', { screenshot_key: 'key-1' })])
    api.getReceiptBlob.mockRejectedValueOnce(new Error('凭证读取失败'))
    render(<Recharges />)
    await screen.findByText('user-p1')

    fireEvent.click(screen.getByRole('button', { name: '查看凭证' }))
    expect(await screen.findByText('凭证读取失败')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /^重\s*试$/ }))
    await waitFor(() => expect(api.getReceiptBlob).toHaveBeenCalledTimes(2))
    expect(await screen.findByAltText('转账凭证')).toBeInTheDocument()
  })

  it('关闭与晚到凭证都会释放 blob URL', async () => {
    const slow = deferred<string>()
    api.getRecharges.mockResolvedValue([
      row('p1', { screenshot_key: 'key-1' }),
      row('p2', { screenshot_key: 'key-2' }),
    ])
    api.getReceiptBlob.mockReturnValueOnce(slow.promise).mockResolvedValueOnce('blob:second')
    render(<Recharges />)
    await screen.findByText('user-p1')

    // A：很慢
    fireEvent.click(screen.getAllByRole('button', { name: '查看凭证' })[0])
    // 关闭后 A 迟到：丢弃并释放
    fireEvent.click(screen.getByRole('button', { name: /^关\s*闭$/ }))
    await act(async () => { slow.resolve('blob:late') })
    expect(revoke).toHaveBeenCalledWith('blob:late')

    // B：正常显示后关闭，释放当前 URL
    fireEvent.click(screen.getAllByRole('button', { name: '查看凭证' })[1])
    expect(await screen.findByAltText('转账凭证')).toBeInTheDocument()
    fireEvent.click(within(document.querySelector('.ant-modal') as HTMLElement).getByRole('button', { name: /^关\s*闭$/ }))
    expect(revoke).toHaveBeenCalledWith('blob:second')
  })

  it('组件卸载会释放当前凭证 URL', async () => {
    api.getRecharges.mockResolvedValue([row('p1', { screenshot_key: 'key-1' })])
    const view = render(<Recharges />)
    await screen.findByText('user-p1')

    fireEvent.click(screen.getByRole('button', { name: '查看凭证' }))
    expect(await screen.findByAltText('转账凭证')).toBeInTheDocument()

    view.unmount()
    expect(revoke).toHaveBeenCalledWith('blob:receipt')
  })
})
