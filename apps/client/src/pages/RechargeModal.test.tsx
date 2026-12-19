import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getBillingInfo, getMyRecharges, submitRecharge, uploadReceipt } from '@/api/client'

import { RechargeModal } from './RechargeModal'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  getBillingInfo: vi.fn(),
  getMyRecharges: vi.fn(),
  submitRecharge: vi.fn(),
  uploadReceipt: vi.fn(),
}))

const PLANS = [
  { credits: 1000, cny: 10, label: '体验包', bonus: 0 },
  { credits: 5000, cny: 50, label: '标准包', bonus: 300 },
  { credits: 12000, cny: 100, label: '专业包', bonus: 1200 },
  { credits: 40000, cny: 300, label: '团队包', bonus: 6000 },
]

function renderModal(overrides: { onClose?: () => void; onDone?: () => void } = {}) {
  const onClose = overrides.onClose ?? vi.fn()
  const onDone = overrides.onDone ?? vi.fn()
  render(
    <RechargeModal
      onClose={onClose}
      onDone={onDone}
      balances={{ paid: 1200, free: 40 }}
    />,
  )
  return { onClose, onDone }
}

beforeEach(() => {
  vi.mocked(getBillingInfo).mockReset().mockResolvedValue({
    plans: PLANS,
    payment: { methods: [{ type: 'wechat', label: '微信转账', account: 'huabu-pay' }], note: '转账后请上传截图' },
  })
  vi.mocked(getMyRecharges).mockReset().mockResolvedValue([])
  vi.mocked(submitRecharge).mockReset().mockResolvedValue({ id: 'r1', status: 'pending' })
  vi.mocked(uploadReceipt).mockReset().mockResolvedValue({ screenshot_key: 'k1' })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('充值弹窗 · 双钱包与四步流程', () => {
  it('顶部把付费积分与免费积分分开显示', async () => {
    renderModal()
    expect(await screen.findByTestId('recharge-paid')).toHaveTextContent('1200')
    expect(screen.getByTestId('recharge-free')).toHaveTextContent('40')
  })

  it('四步流程当前步高亮，完成一步后前进一步', async () => {
    renderModal()
    // 初始停在「选金额」
    expect(screen.getByTestId('recharge-step-1')).toHaveAttribute('aria-current', 'step')
    expect(screen.getByTestId('recharge-step-2')).not.toHaveAttribute('aria-current')

    const cta = await screen.findByTestId('recharge-create-order')
    fireEvent.click(cta)

    // 生成订单后进入第 2 步，并出现订单信息块
    expect(screen.getByTestId('recharge-step-2')).toHaveAttribute('aria-current', 'step')
    expect(screen.getByTestId('recharge-step-1')).not.toHaveAttribute('aria-current')
    expect(screen.getByTestId('recharge-order')).toBeInTheDocument()
    expect(screen.getByText('订单号')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('recharge-transfer-done'))
    expect(screen.getByTestId('recharge-step-3')).toHaveAttribute('aria-current', 'step')
  })

  it('转账信息可复制并给出反馈', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })
    renderModal()
    fireEvent.click(await screen.findByTestId('recharge-create-order'))

    fireEvent.click(screen.getByRole('button', { name: '复制订单号' }))
    await waitFor(() => expect(screen.getByText('已复制到剪贴板')).toBeInTheDocument())
    expect(writeText).toHaveBeenCalledTimes(1)
    expect(String(writeText.mock.calls[0][0])).toMatch(/^HB\d+$/)
    expect(screen.getByRole('button', { name: '复制订单号' })).toHaveTextContent('已复制')

    fireEvent.click(screen.getByRole('button', { name: '复制收款方' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2))
    expect(writeText.mock.calls[1][0]).toBe('huabu-pay')
  })

  it('提交后进入成功态，写清增加多少与余额变化', async () => {
    const onDone = vi.fn()
    renderModal({ onDone })
    fireEvent.click(await screen.findByTestId('recharge-create-order'))
    fireEvent.click(screen.getByTestId('recharge-transfer-done'))

    // 未上传截图不能提交
    expect(screen.getByTestId('recharge-submit')).toBeDisabled()

    const file = new File(['x'], 'receipt.png', { type: 'image/png' })
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [file] } })
    await waitFor(() => expect(screen.getByText(/已上传：receipt.png/)).toBeInTheDocument())

    fireEvent.click(screen.getByTestId('recharge-submit'))
    expect(await screen.findByTestId('recharge-done')).toBeInTheDocument()
    // 标准包 5000 + 300 赠送 → 付费积分 1200 → 6500
    expect(screen.getByTestId('recharge-paid-after')).toHaveTextContent('6500')
    // 顶部双钱包同步显示新余额，避免成功态与顶部数字互相打架
    expect(screen.getByTestId('recharge-paid')).toHaveTextContent('6500')
    expect(screen.getByText(/本次将增加 5300 付费积分/)).toBeInTheDocument()
    await waitFor(() => expect(onDone).toHaveBeenCalled())
    expect(vi.mocked(submitRecharge)).toHaveBeenCalledWith(
      expect.objectContaining({ amount_cny: 50, credits: 5300, screenshot_key: 'k1' }),
    )
  })

  it('充值记录用「付费积分」口径展示入账数量', async () => {
    vi.mocked(getMyRecharges).mockResolvedValue([
      {
        id: 'r9',
        amount_cny: 50,
        credits: 5300,
        status: 'approved',
        reject_reason: null,
        created_at: '2026-11-30T10:00:00+08:00',
        handled_at: '2026-11-30T10:05:00+08:00',
      },
    ])
    renderModal()
    expect(await screen.findByText('+5300 付费积分')).toBeInTheDocument()
    expect(screen.getByText('已到账')).toBeInTheDocument()
  })

  it('第 4 步点「查看充值记录」滚动聚焦到记录区，不关闭弹窗', async () => {
    const onClose = vi.fn()
    renderModal({ onClose })
    fireEvent.click(await screen.findByTestId('recharge-create-order'))
    fireEvent.click(screen.getByTestId('recharge-transfer-done'))

    const file = new File(['x'], 'receipt.png', { type: 'image/png' })
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [file] } })
    await waitFor(() => expect(screen.getByText(/已上传：receipt.png/)).toBeInTheDocument())

    fireEvent.click(screen.getByTestId('recharge-submit'))
    await screen.findByTestId('recharge-done')

    const recordsEl = screen.getByTestId('recharge-records')
    const scrollIntoView = vi.fn()
    recordsEl.scrollIntoView = scrollIntoView

    fireEvent.click(screen.getByRole('button', { name: '查看充值记录' }))
    expect(onClose).not.toHaveBeenCalled()
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
    expect(recordsEl).toHaveFocus()
  })
})
