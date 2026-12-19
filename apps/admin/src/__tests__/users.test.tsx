import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import Users from '../pages/Users'
import type { UserRow } from '../api'

const USERS: UserRow[] = [
  {
    id: 'u1',
    account: 'alice',
    role: 'user',
    credits: -120,
    free_credits: 38,
    status: 'active',
    created_at: '2026-10-01T10:00:00+08:00',
    task_count: 12,
    credits_spent: 130,
  },
  {
    id: 'u2',
    account: 'bob',
    role: 'user',
    credits: 500,
    status: 'active',
    created_at: '2026-10-02T10:00:00+08:00',
    task_count: 3,
    credits_spent: 20,
  },
]

const api = vi.hoisted(() => ({
  createUser: vi.fn(),
  getUsers: vi.fn(),
  patchUser: vi.fn(),
  grantCredits: vi.fn(),
  consoleTasks: vi.fn(),
  consoleLedger: vi.fn(),
}))

vi.mock('../api', async () => {
  const actual = await vi.importActual<typeof import('../api')>('../api')
  return { ...actual, ...api }
})

beforeEach(() => {
  vi.clearAllMocks()
  api.getUsers.mockResolvedValue({ items: USERS, total: 2, page: 1, size: 20 })
  api.consoleTasks.mockResolvedValue({ items: [], total: 0, page: 1, size: 20 })
  api.consoleLedger.mockResolvedValue({ items: [], total: 0, page: 1, size: 20 })
})

describe('用户/钱包：付费与免费两个独立额度', () => {
  it('付费为负显示欠款，免费缺字段时不崩', async () => {
    render(<Users />)
    await screen.findByText('alice')
    expect(screen.getByText('欠款 120')).toBeInTheDocument()
    expect(screen.getByText('38')).toBeInTheDocument()
    expect(screen.getAllByText('—').length).toBeGreaterThan(0)
  })

  it('详情抽屉按 user_id 查最近任务与账本', async () => {
    render(<Users />)
    await screen.findByText('alice')
    fireEvent.click(screen.getAllByRole('button', { name: '详情' })[0])
    await screen.findByText('用户详情')
    await waitFor(() => expect(api.consoleTasks).toHaveBeenCalledWith({ user_id: 'u1', size: 10 }))
    expect(api.consoleLedger).toHaveBeenCalledWith({ user_id: 'u1', size: 10 })
  })

  it('发积分说明扣的是付费钱包，不含数据库术语，并提供快捷档位与余额预览', async () => {
    render(<Users />)
    await screen.findByText('alice')
    fireEvent.click(screen.getAllByRole('button', { name: '发积分' })[0])
    expect(await screen.findByText(/只影响付费钱包/)).toBeInTheDocument()
    expect(screen.queryByText(/adjust 流水/)).toBeNull()

    // alice 当前欠款 120（-120），点 +500 档位后预计 380
    fireEvent.click(screen.getByRole('button', { name: '+500' }))
    expect((screen.getByLabelText('调整数量') as HTMLInputElement).value).toBe('500')
    expect(screen.getByText(/以服务端最终结果为准/)).toBeInTheDocument()
    expect(screen.getByText('380')).toBeInTheDocument()
  })

  it('清空已搜索的关键词自动恢复全量列表', async () => {
    render(<Users />)
    await screen.findByText('alice')

    fireEvent.change(screen.getByLabelText('搜索账号'), { target: { value: 'bob' } })
    fireEvent.click(screen.getByRole('button', { name: /^查\s*询$/ }))
    await waitFor(() => expect(api.getUsers).toHaveBeenLastCalledWith('bob', 1))

    fireEvent.change(screen.getByLabelText('搜索账号'), { target: { value: '' } })
    await waitFor(() => expect(api.getUsers).toHaveBeenLastCalledWith('', 1))
  })
})

describe('创建用户（公开注册关闭后的开号入口）', () => {
  beforeEach(() => {
    api.createUser.mockResolvedValue({
      id: 'u3',
      account: 'creator01',
      role: 'user',
      credits: 0,
      status: 'active',
      created_at: '2026-10-31T10:00:00+08:00',
    })
  })

  it('填账号/密码后调用创建接口并刷新列表（不带初始积分）', async () => {
    render(<Users />)
    await screen.findByText('alice')
    fireEvent.click(screen.getByRole('button', { name: '创建用户' }))

    fireEvent.change(await screen.findByLabelText('新用户账号'), {
      target: { value: 'creator01' },
    })
    fireEvent.change(screen.getByLabelText('新用户初始密码'), {
      target: { value: 'creator-pass' },
    })
    fireEvent.click(screen.getByRole('button', { name: /^创\s*建$/ }))

    await waitFor(() =>
      expect(api.createUser).toHaveBeenCalledWith({
        account: 'creator01',
        password: 'creator-pass',
      }),
    )
    await waitFor(() => expect(api.getUsers).toHaveBeenCalled())
  })

  it('密码太短不请求接口', async () => {
    render(<Users />)
    await screen.findByText('alice')
    fireEvent.click(screen.getByRole('button', { name: '创建用户' }))
    fireEvent.change(await screen.findByLabelText('新用户账号'), { target: { value: 'x1' } })
    fireEvent.change(screen.getByLabelText('新用户初始密码'), { target: { value: '123' } })
    fireEvent.click(screen.getByRole('button', { name: /^创\s*建$/ }))
    expect(api.createUser).not.toHaveBeenCalled()
  })

  it('接口报错（账号已存在）时不假装成功后关闭', async () => {
    api.createUser.mockRejectedValueOnce(new Error('该账号已被注册'))
    render(<Users />)
    await screen.findByText('alice')
    fireEvent.click(screen.getByRole('button', { name: '创建用户' }))
    fireEvent.change(await screen.findByLabelText('新用户账号'), {
      target: { value: 'alice' },
    })
    fireEvent.change(screen.getByLabelText('新用户初始密码'), {
      target: { value: 'creator-pass' },
    })
    fireEvent.click(screen.getByRole('button', { name: /^创\s*建$/ }))
    await waitFor(() => expect(api.createUser).toHaveBeenCalled())
    expect(api.getUsers).toHaveBeenCalledTimes(1) // 只有首屏那次，没有刷新
  })
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('搜索与分页', () => {
  it('点「查询」与按 Enter 走同一条路径，每次只发一次请求且回到第 1 页', async () => {
    render(<Users />)
    await screen.findByText('alice')
    const before = api.getUsers.mock.calls.length

    fireEvent.change(screen.getByLabelText('搜索账号'), { target: { value: 'bob' } })
    fireEvent.click(screen.getByRole('button', { name: /^查\s*询$/ }))
    await waitFor(() => expect(api.getUsers).toHaveBeenLastCalledWith('bob', 1))
    expect(api.getUsers.mock.calls.length).toBe(before + 1)

    fireEvent.keyDown(screen.getByLabelText('搜索账号'), { key: 'Enter', code: 'Enter' })
    await waitFor(() => expect(api.getUsers.mock.calls.length).toBe(before + 2))
    expect(api.getUsers).toHaveBeenLastCalledWith('bob', 1)
  })
})

describe('用户详情的读取状态', () => {
  it('读取失败显示错误与重试，不冒充"没有任务/流水"', async () => {
    api.consoleTasks.mockRejectedValueOnce(new Error('任务接口失败'))
    render(<Users />)
    await screen.findByText('alice')
    fireEvent.click(screen.getAllByRole('button', { name: '详情' })[0])

    expect(await screen.findByText('任务接口失败')).toBeInTheDocument()
    expect(screen.queryByText('该用户还没有任务')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /^重\s*试$/ }))
    await waitFor(() => expect(api.consoleTasks).toHaveBeenCalledTimes(2))
  })

  it('A 的详情请求晚到不会污染后来打开的 B（按内容断言）', async () => {
    const task = (id: string, model: string) => ({
      id,
      model_id: model,
      wallet: 'paid',
      status: 'succeeded',
      phase: 'finalizing',
      created_at: '2026-11-01T09:00:00+08:00',
      account: 'x',
      user_id: 'u1',
      credit_cost: 1,
      error_code: null,
      error_message: null,
    })
    const slowA = deferred<{ items: unknown[]; total: number; page: number; size: number }>()
    api.consoleTasks.mockImplementation((q: { user_id: string }) =>
      q.user_id === 'u1'
        ? slowA.promise
        : Promise.resolve({ items: [task('t-b', 'model-of-B')], total: 1, page: 1, size: 10 }),
    )
    render(<Users />)
    await screen.findByText('alice')

    fireEvent.click(screen.getAllByRole('button', { name: '详情' })[0])
    fireEvent.click(screen.getByRole('button', { name: /^关\s*闭$/ }))
    fireEvent.click(screen.getAllByRole('button', { name: '详情' })[1])

    expect(await screen.findByText('model-of-B')).toBeInTheDocument()

    // A 的响应此刻才回来：不许把 A 的任务塞进 B 的详情
    await act(async () => {
      slowA.resolve({ items: [task('t-a', 'model-of-A')], total: 1, page: 1, size: 10 })
    })
    expect(screen.queryByText('model-of-A')).toBeNull()
    expect(screen.getByText('model-of-B')).toBeInTheDocument()
  })
})

describe('调整积分：会话隔离与 pending', () => {
  it('正数调整与负数扣减都按原 payload 提交，负数弹窗有文字提示', async () => {
    api.grantCredits.mockResolvedValue({ credits: 120 })
    render(<Users />)
    await screen.findByText('alice')

    fireEvent.click(screen.getAllByRole('button', { name: '发积分' })[0])
    fireEvent.change(await screen.findByLabelText('调整数量'), { target: { value: '50' } })
    fireEvent.change(screen.getByLabelText('调整原因'), { target: { value: '补偿' } })
    fireEvent.click(screen.getByRole('button', { name: /^确认调整$/ }))
    await waitFor(() => expect(api.grantCredits).toHaveBeenCalledWith('u1', 50, '补偿'))

    fireEvent.click(screen.getAllByRole('button', { name: '发积分' })[0])
    fireEvent.change(await screen.findByLabelText('调整数量'), { target: { value: '-30' } })
    expect(await screen.findByText(/这次是扣减 30 积分/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^确认调整$/ }))
    await waitFor(() => expect(api.grantCredits).toHaveBeenLastCalledWith('u1', -30, '后台发放'))
  })

  it('取消不发请求；请求在飞时连点只提交一次', async () => {
    const pending = deferred<{ credits: number }>()
    api.grantCredits.mockReturnValue(pending.promise)
    render(<Users />)
    await screen.findByText('alice')

    fireEvent.click(screen.getAllByRole('button', { name: '发积分' })[0])
    fireEvent.click(await screen.findByRole('button', { name: /^取\s*消$/ }))
    expect(api.grantCredits).not.toHaveBeenCalled()

    fireEvent.click(screen.getAllByRole('button', { name: '发积分' })[0])
    const ok = await screen.findByRole('button', { name: /^确认调整$/ })
    fireEvent.click(ok)
    await waitFor(() => expect(api.grantCredits).toHaveBeenCalledTimes(1))
    fireEvent.click(ok)
    expect(api.grantCredits).toHaveBeenCalledTimes(1)

    await act(async () => { pending.resolve({ credits: 100 }) })
  })

  it('旧目标的调整迟到完成，不会关掉新目标的弹窗', async () => {
    const pendingA = deferred<{ credits: number }>()
    api.grantCredits.mockReturnValueOnce(pendingA.promise)
    render(<Users />)
    await screen.findByText('alice')

    fireEvent.click(screen.getAllByRole('button', { name: '发积分' })[0])
    fireEvent.click(await screen.findByRole('button', { name: /^确认调整$/ }))
    await waitFor(() => expect(api.grantCredits).toHaveBeenCalledTimes(1))

    // 取消 A，打开 B 并改一个原因
    fireEvent.click(screen.getByRole('button', { name: /^取\s*消$/ }))
    fireEvent.click(screen.getAllByRole('button', { name: '发积分' })[1])
    fireEvent.change(await screen.findByLabelText('调整原因'), { target: { value: 'B 的原因' } })

    await act(async () => { pendingA.resolve({ credits: 999 }) })
    // B 的弹窗与输入都还在
    expect(screen.getByText(/调整积分 · bob/)).toBeInTheDocument()
    expect((screen.getByLabelText('调整原因') as HTMLInputElement).value).toBe('B 的原因')
  })
})

describe('创建用户：页码与迟到完成', () => {
  it('创建成功后列表回到第 1 页（先在第 2 页，API 与 UI 页码一致）', async () => {
    // total=21：真的存在第 2 页
    api.getUsers.mockResolvedValue({ items: USERS, total: 21, page: 1, size: 20 })
    api.createUser.mockResolvedValue({ id: 'u3', account: 'creator01', role: 'user', credits: 0, status: 'active' })
    render(<Users />)
    await screen.findByText('alice')

    fireEvent.click(screen.getByTitle('2'))
    await waitFor(() => expect(api.getUsers).toHaveBeenLastCalledWith('', 2))
    expect(document.querySelector('.ant-pagination-item-active')?.textContent).toBe('2')

    fireEvent.click(screen.getByRole('button', { name: '创建用户' }))
    fireEvent.change(await screen.findByLabelText('新用户账号'), { target: { value: 'creator01' } })
    fireEvent.change(screen.getByLabelText('新用户初始密码'), { target: { value: 'creator-pass' } })
    fireEvent.click(screen.getByRole('button', { name: /^创\s*建$/ }))

    await waitFor(() => expect(api.createUser).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(api.getUsers).toHaveBeenLastCalledWith('', 1))
    expect(document.querySelector('.ant-pagination-item-active')?.textContent).toBe('1')
  })

  it('搜索 A 慢、B 快：A 晚回不覆盖 B', async () => {
    const slowA = deferred<{ items: UserRow[]; total: number; page: number; size: number }>()
    api.getUsers.mockImplementation((q: string) => {
      if (q === 'A') return slowA.promise
      // 首屏（q=''）返回完整列表；搜索 B 只返回 bob
      return Promise.resolve({ items: q === '' ? USERS : [USERS[1]], total: USERS.length, page: 1, size: 20 })
    })
    render(<Users />)
    await screen.findByText('alice')

    fireEvent.change(screen.getByLabelText('搜索账号'), { target: { value: 'A' } })
    fireEvent.click(screen.getByRole('button', { name: /^查\s*询$/ }))
    fireEvent.change(screen.getByLabelText('搜索账号'), { target: { value: 'B' } })
    fireEvent.click(screen.getByRole('button', { name: /^查\s*询$/ }))
    expect(await screen.findByText('bob')).toBeInTheDocument()

    await act(async () => { slowA.resolve({ items: [USERS[0]], total: 1, page: 1, size: 20 }) })
    // A 的结果里是 alice：不应该出现（当前是 B 的列表）
    expect(screen.queryByText('alice')).toBeNull()
    expect(screen.getByText('bob')).toBeInTheDocument()
  })

  it('创建 A 在飞→关闭→查询 B→A 完成：按 B 刷新且不重置新表单/页码', async () => {
    const pendingCreate = deferred<{ id: string; account: string; role: string; credits: number; status: string }>()
    api.createUser.mockReturnValue(pendingCreate.promise)
    api.getUsers.mockResolvedValue({ items: USERS, total: 21, page: 1, size: 20 })
    render(<Users />)
    await screen.findByText('alice')

    // 在第 2 页发起创建
    fireEvent.click(screen.getByTitle('2'))
    await waitFor(() => expect(api.getUsers).toHaveBeenLastCalledWith('', 2))

    fireEvent.click(screen.getByRole('button', { name: '创建用户' }))
    fireEvent.change(await screen.findByLabelText('新用户账号'), { target: { value: 'a-slow' } })
    fireEvent.change(screen.getByLabelText('新用户初始密码'), { target: { value: 'pass-a' } })
    fireEvent.click(screen.getByRole('button', { name: /^创\s*建$/ }))
    await waitFor(() => expect(api.createUser).toHaveBeenCalledTimes(1))

    // 关掉创建，改搜索 B
    fireEvent.click(screen.getByRole('button', { name: /^取\s*消$/ }))
    fireEvent.change(screen.getByLabelText('搜索账号'), { target: { value: 'B' } })
    fireEvent.click(screen.getByRole('button', { name: /^查\s*询$/ }))
    await waitFor(() => expect(api.getUsers).toHaveBeenLastCalledWith('B', 1))

    const before = api.getUsers.mock.calls.length
    await act(async () => {
      pendingCreate.resolve({ id: 'u9', account: 'a-slow', role: 'user', credits: 0, status: 'active' })
    })

    // 旧会话完成：刷新按当前上下文（B, 第 1 页），不把页面重置/跳回旧列表
    await waitFor(() => expect(api.getUsers.mock.calls.length).toBe(before + 1))
    expect(api.getUsers).toHaveBeenLastCalledWith('B', 1)
    expect((screen.getByLabelText('搜索账号') as HTMLInputElement).value).toBe('B')
    // 创建弹窗没有被旧完成打开或关闭出奇怪状态
    expect(screen.queryByText(/已创建 a-slow/)).toBeNull()
  })

  it('取消会清掉未提交的密码；迟到的创建完成不会关掉新表单', async () => {
    const pending = deferred<{ id: string; account: string; role: string; credits: number; status: string }>()
    api.createUser.mockReturnValue(pending.promise)
    render(<Users />)
    await screen.findByText('alice')

    fireEvent.click(screen.getByRole('button', { name: '创建用户' }))
    fireEvent.change(await screen.findByLabelText('新用户账号'), { target: { value: 'a1' } })
    fireEvent.change(screen.getByLabelText('新用户初始密码'), { target: { value: 'pass-a1' } })
    fireEvent.click(screen.getByRole('button', { name: /^创\s*建$/ }))
    await waitFor(() => expect(api.createUser).toHaveBeenCalledTimes(1))

    // 取消后重新打开，填写另一套内容
    fireEvent.click(screen.getByRole('button', { name: /^取\s*消$/ }))
    fireEvent.click(screen.getByRole('button', { name: '创建用户' }))
    // antd 关闭的 Modal 仍留在 DOM 里：取最新那个输入框
    const passwordInputs = await screen.findAllByLabelText('新用户初始密码')
    expect((passwordInputs[passwordInputs.length - 1] as HTMLInputElement).value).toBe('')
    fireEvent.change(screen.getAllByLabelText('新用户账号').at(-1)!, { target: { value: 'b1' } })

    await act(async () => { pending.resolve({ id: 'u9', account: 'a1', role: 'user', credits: 0, status: 'active' }) })
    // 新表单还在，账号是 b1
    const accountInputs = screen.getAllByLabelText('新用户账号')
    expect((accountInputs[accountInputs.length - 1] as HTMLInputElement).value).toBe('b1')
  })
})

describe('调整积分的后续提交与非法输入', () => {
  it('连续两次成功调整都能再次提交（锁与 pending 已复位）', async () => {
    api.grantCredits.mockResolvedValue({ credits: 120 })
    render(<Users />)
    await screen.findByText('alice')

    fireEvent.click(screen.getAllByRole('button', { name: '发积分' })[0])
    fireEvent.change(await screen.findByLabelText('调整数量'), { target: { value: '10' } })
    fireEvent.click(screen.getByRole('button', { name: /^确认调整$/ }))
    await waitFor(() => expect(api.grantCredits).toHaveBeenCalledTimes(1))

    // 第二次：如果锁/pending 没复位，这里会卡住不再提交
    fireEvent.click(screen.getAllByRole('button', { name: '发积分' })[0])
    fireEvent.change(await screen.findByLabelText('调整数量'), { target: { value: '20' } })
    fireEvent.click(screen.getByRole('button', { name: /^确认调整$/ }))
    await waitFor(() => expect(api.grantCredits).toHaveBeenCalledTimes(2))
    expect(api.grantCredits).toHaveBeenLastCalledWith('u1', 20, '后台发放')
  })

  it('数量为 0 或非整数时不发请求（后端会 ValueError）', async () => {
    render(<Users />)
    await screen.findByText('alice')

    fireEvent.click(screen.getAllByRole('button', { name: '发积分' })[0])
    fireEvent.change(await screen.findByLabelText('调整数量'), { target: { value: '0' } })
    fireEvent.click(screen.getByRole('button', { name: /^确认调整$/ }))
    expect(api.grantCredits).not.toHaveBeenCalled()

    fireEvent.change(screen.getByLabelText('调整数量'), { target: { value: '1.5' } })
    fireEvent.click(screen.getByRole('button', { name: /^确认调整$/ }))
    expect(api.grantCredits).not.toHaveBeenCalled()
  })
})
