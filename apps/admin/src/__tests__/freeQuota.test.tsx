import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import FreeQuota from '../pages/FreeQuota'

/**
 * 免费额度页的四条底线，正好对应四个"按钮真的能用"的问题：
 * 1. 保存确实打到后端（而不是只改本地 state）；
 * 2. 全体发放前的预览数字 = 用户数 × 每日额度（运营靠它判断这一次要发多少）；
 * 3. 会调成负数的调整在**前端**就被拦住，不发请求；
 * 4. 后端拒绝时把服务端原话显示出来，不假装成功。
 */

const api = vi.hoisted(() => ({
  getFreeQuotaPolicy: vi.fn(),
  saveFreeQuotaPolicy: vi.fn(),
  previewFreeQuotaGrant: vi.fn(),
  grantFreeQuota: vi.fn(),
  getFreeQuotaUser: vi.fn(),
  listFreeQuotaAudits: vi.fn(),
  adjustFreeQuota: vi.fn(),
}))

vi.mock('../api', async () => {
  const actual = await vi.importActual<typeof import('../api')>('../api')
  return { ...actual, ...api }
})

const POLICY = {
  enabled: true,
  daily_grant: 40,
  grant_hour: 7,
  source: 'config',
  defaults: { daily_grant: 40, grant_hour: 7 },
}

const PREVIEW = { users: 120, daily_grant: 40, amount_total: 4800, day: '2026-10-31' }

const USER = {
  user_id: 'u-1',
  account: 'alice',
  status: 'active',
  paid_credits: 0,
  enabled: true,
  daily_grant: 40,
  grant_hour: 7,
  day: '2026-10-31',
  window_open: true,
  granted_today: true,
  balance: 10,
  grant_at: '2026-10-31T07:00:00+08:00',
  expires_at: '2026-11-01T00:00:00+08:00',
}

const AUDIT = {
  id: 'a-1',
  action: 'free_quota.grant',
  summary: '人工发放免费额度（全体）：3 人 × 40 分，跳过 0 人',
  actor_account: 'root',
  status: 'executed',
  changes: [],
  created_at: '2026-10-31T09:05:00+08:00',
}

beforeEach(() => {
  vi.clearAllMocks()
  api.getFreeQuotaPolicy.mockResolvedValue(POLICY)
  api.previewFreeQuotaGrant.mockResolvedValue(PREVIEW)
  api.getFreeQuotaUser.mockResolvedValue(USER)
  api.listFreeQuotaAudits.mockResolvedValue({ items: [AUDIT] })
})

describe('免费额度：策略 / 发放 / 调整', () => {
  it('预览影响面 = 活跃用户数 × 每日额度', async () => {
    render(<FreeQuota />)
    expect(await screen.findByText('120 位活跃用户 × 40 分 = 合计 4800 分')).toBeInTheDocument()
    // 最近的发放记录能读出来
    expect(screen.getByText(/人工发放免费额度/)).toBeInTheDocument()
  })

  it('改完参数点保存，只把改动字段 PUT 到后端', async () => {
    api.saveFreeQuotaPolicy.mockResolvedValue({ ...POLICY, daily_grant: 60, source: 'app_settings' })
    render(<FreeQuota />)
    const daily = await screen.findByLabelText('每日额度')
    fireEvent.change(daily, { target: { value: '60' } })
    fireEvent.click(screen.getByRole('button', { name: '保存策略' }))

    await waitFor(() => expect(api.saveFreeQuotaPolicy).toHaveBeenCalledTimes(1))
    // grant_hour 没动，就不该出现在请求体里（避免制造无意义的审计记录）
    expect(api.saveFreeQuotaPolicy).toHaveBeenCalledWith({ daily_grant: 60 })
    // 保存后必须回读服务器值
    await waitFor(() => expect(api.getFreeQuotaPolicy).toHaveBeenCalledTimes(2))
  })

  it('把免费额度调成负数会被前端拦住，不请求后端', async () => {
    render(<FreeQuota />)
    fireEvent.change(await screen.findByLabelText('用户账号'), { target: { value: 'alice' } })
    fireEvent.click(screen.getByRole('button', { name: '查询余额' }))
    expect(await screen.findByText(/今日免费/)).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('调整量'), { target: { value: '-20' } })
    fireEvent.change(screen.getByLabelText('调整备注'), { target: { value: '压测扣减' } })
    fireEvent.click(screen.getByRole('button', { name: '提交调整' }))

    expect(await screen.findByText(/免费积分不能为负/)).toBeInTheDocument()
    expect(api.adjustFreeQuota).not.toHaveBeenCalled()
  })

  it('备注为空时拒绝提交', async () => {
    render(<FreeQuota />)
    fireEvent.change(await screen.findByLabelText('用户账号'), { target: { value: 'alice' } })
    fireEvent.click(screen.getByRole('button', { name: '查询余额' }))
    await screen.findByText(/今日免费/)

    fireEvent.change(screen.getByLabelText('调整量'), { target: { value: '5' } })
    fireEvent.click(screen.getByRole('button', { name: '提交调整' }))

    expect(await screen.findByText(/必须填写备注/)).toBeInTheDocument()
    expect(api.adjustFreeQuota).not.toHaveBeenCalled()
  })

  it('全体发放要二次确认，确认后按 scope=all 打到后端', async () => {
    api.grantFreeQuota.mockResolvedValue({
      day: '2026-10-31',
      scope: 'all',
      requested: 120,
      granted: 117,
      skipped: 3,
      amount_total: 4680,
      daily_grant: 40,
    })
    render(<FreeQuota />)
    await screen.findByText('120 位活跃用户 × 40 分 = 合计 4800 分')
    fireEvent.click(screen.getByRole('button', { name: '立即给全体发放一轮' }))

    const confirm = await screen.findByRole('button', { name: '确认发放' })
    // 弹窗里也要把影响面再写一遍，避免手滑
    expect(screen.getAllByText(/合计 4800 分/).length).toBeGreaterThan(1)
    fireEvent.click(confirm)

    await waitFor(() => expect(api.grantFreeQuota).toHaveBeenCalledWith({ scope: 'all' }))
    expect(await screen.findByText(/实发 117 人/)).toBeInTheDocument()
  })

  it('后端拒绝时显示服务端原话，不假装保存成功', async () => {
    api.saveFreeQuotaPolicy.mockRejectedValue(new Error('每日额度必须在 0..100000 之间'))
    render(<FreeQuota />)
    const hour = await screen.findByLabelText('发放小时')
    fireEvent.change(hour, { target: { value: '5' } })
    fireEvent.click(screen.getByRole('button', { name: '保存策略' }))

    expect(await screen.findByText('每日额度必须在 0..100000 之间')).toBeInTheDocument()
    expect(screen.queryByText(/策略已保存/)).not.toBeInTheDocument()
  })

  it('查询不存在的账号时显示后端错误', async () => {
    const { ApiError } = await import('../api')
    api.getFreeQuotaUser.mockRejectedValue(new ApiError('user_not_found', '用户不存在', 404))
    render(<FreeQuota />)
    fireEvent.change(await screen.findByLabelText('用户账号'), { target: { value: 'ghost' } })
    fireEvent.click(screen.getByRole('button', { name: '查询余额' }))
    expect(await screen.findByText('用户不存在')).toBeInTheDocument()
  })

  it('全体发放按钮降级为普通按钮；修改策略显示未保存提示且可撤销', async () => {
    render(<FreeQuota />)
    await screen.findByText('120 位活跃用户 × 40 分 = 合计 4800 分')

    expect(screen.getByRole('button', { name: '保存策略' })).toHaveClass('ant-btn-primary')
    expect(screen.getByRole('button', { name: '立即给全体发放一轮' })).not.toHaveClass('ant-btn-primary')

    expect(screen.queryByText(/有未保存修改/)).toBeNull()
    fireEvent.change(screen.getByLabelText('每日额度'), { target: { value: '80' } })
    expect(screen.getByText(/有未保存修改/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '撤销修改' }))
    expect(screen.queryByText(/有未保存修改/)).toBeNull()
  })

  it('单用户调整展示结果预览并经二次确认后再提交', async () => {
    api.adjustFreeQuota.mockResolvedValue({ amount: 25, balance_after: 35 })
    render(<FreeQuota />)
    fireEvent.change(await screen.findByLabelText('用户账号'), { target: { value: 'alice' } })
    fireEvent.click(screen.getByRole('button', { name: '查询余额' }))
    await screen.findByText(/今日免费/)

    fireEvent.change(screen.getByLabelText('调整量'), { target: { value: '25' } })
    fireEvent.change(screen.getByLabelText('调整备注'), { target: { value: '活动补偿' } })
    expect(screen.getByText(/当前/)).toBeInTheDocument()
    expect(screen.getByText('35 分')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '提交调整' }))
    expect(await screen.findByText('确认调整单用户免费额度')).toBeInTheDocument()
    expect(api.adjustFreeQuota).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '确认提交' }))
    await waitFor(() =>
      expect(api.adjustFreeQuota).toHaveBeenCalledWith({
        user_id: 'u-1',
        amount: 25,
        note: '活动补偿',
      }),
    )
    expect(await screen.findByText(/已调整 \+25，当前 35 分/)).toBeInTheDocument()
  })
})
