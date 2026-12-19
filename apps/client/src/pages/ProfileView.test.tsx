import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import ProfileView from './ProfileView'

const mocks = vi.hoisted(() => ({
  me: vi.fn(),
  setServerBase: vi.fn(),
  goHome: vi.fn(),
  submitFeedback: vi.fn(),
  listAnnouncements: vi.fn(),
  markAnnouncementRead: vi.fn(),
  listMyMessages: vi.fn(),
  markMessageRead: vi.fn(),
  listForumCategories: vi.fn(),
  listForumTopics: vi.fn(),
  getForumTopic: vi.fn(),
  createForumTopic: vi.fn(),
  createForumPost: vi.fn(),
  toggleForumLike: vi.fn(),
  toggleForumFavorite: vi.fn(),
  listForumFavorites: vi.fn(),
  uploadForumImage: vi.fn(),
  changePassword: vi.fn(),
  sendBindEmailCode: vi.fn(),
  bindEmail: vi.fn(),
  updatePhone: vi.fn(),
  uploadAvatar: vi.fn(),
  removeAvatar: vi.fn(),
  getBillingInfo: vi.fn(),
  getMyRecharges: vi.fn(),
  submitRecharge: vi.fn(),
  uploadReceipt: vi.fn(),
  listPluginKeys: vi.fn(),
  issuePluginKey: vi.fn(),
  rotatePluginKey: vi.fn(),
  revokePluginKey: vi.fn(),
  listMyCaseSubmissions: vi.fn(),
  deleteCaseSubmission: vi.fn(),
}))

vi.mock('@/api/client', () => ({
  me: (...args: unknown[]) => mocks.me(...args),
  getServerBase: () => 'http://localhost:8000',
  getDefaultServerBase: () => 'http://localhost:8000',
  setServerBase: (url: string) => mocks.setServerBase(url),
  avatarSrc: (u: { avatar_url?: string | null }) =>
    u.avatar_url ? `http://localhost:8000${u.avatar_url}` : null,
  changePassword: (oldPassword: string, newPassword: string) =>
    mocks.changePassword(oldPassword, newPassword),
  sendBindEmailCode: (email: string) => mocks.sendBindEmailCode(email),
  bindEmail: (email: string, code: string) => mocks.bindEmail(email, code),
  updatePhone: (phone: string) => mocks.updatePhone(phone),
  uploadAvatar: (file: File) => mocks.uploadAvatar(file),
  removeAvatar: () => mocks.removeAvatar(),
  submitFeedback: (content: string, contact?: string) =>
    mocks.submitFeedback(content, contact),
  listAnnouncements: () => mocks.listAnnouncements(),
  markAnnouncementRead: (id: string) => mocks.markAnnouncementRead(id),
  listMyMessages: () => mocks.listMyMessages(),
  markMessageRead: (id: string) => mocks.markMessageRead(id),
  listForumCategories: () => mocks.listForumCategories(),
  listForumTopics: (categoryId?: string) => mocks.listForumTopics(categoryId),
  getForumTopic: (id: string) => mocks.getForumTopic(id),
  createForumTopic: (categoryId: string, title: string, content: string) =>
    mocks.createForumTopic(categoryId, title, content),
  createForumPost: (topicId: string, content: string) =>
    mocks.createForumPost(topicId, content),
  toggleForumLike: (topicId: string) => mocks.toggleForumLike(topicId),
  toggleForumFavorite: (topicId: string) => mocks.toggleForumFavorite(topicId),
  listForumFavorites: (page?: number, pageSize?: number) =>
    mocks.listForumFavorites(page, pageSize),
  uploadForumImage: (file: File) => mocks.uploadForumImage(file),
  // 充值弹窗由个人中心挂载，这里一并给出最小 mock（不接真实支付）
  getBillingInfo: () => mocks.getBillingInfo(),
  getMyRecharges: () => mocks.getMyRecharges(),
  submitRecharge: (req: unknown) => mocks.submitRecharge(req),
  uploadReceipt: (file: File) => mocks.uploadReceipt(file),
  // 「Agent 接入」分区：这里只给最小桩，具体行为由 AgentAccessSection.test.tsx 覆盖
  listPluginKeys: () => mocks.listPluginKeys(),
  issuePluginKey: () => mocks.issuePluginKey(),
  rotatePluginKey: () => mocks.rotatePluginKey(),
  revokePluginKey: (id: string) => mocks.revokePluginKey(id),
  // 「我发布的案例」小组件在这一层只给最小桩，状态/撤回行为见 MyCaseSubmissions.test.tsx
  listMyCaseSubmissions: () => mocks.listMyCaseSubmissions(),
  deleteCaseSubmission: (id: string) => mocks.deleteCaseSubmission(id),
}))

vi.mock('@/project/store', () => ({
  useProjectStore: (sel: (s: { goHome: () => void }) => unknown) =>
    sel({ goHome: mocks.goHome }),
}))

vi.mock('@/onboarding/Onboarding', () => ({
  Onboarding: ({ onFinish }: { onFinish: () => void }) => (
    <button type="button" onClick={onFinish}>
      onboarding-finish
    </button>
  ),
}))

vi.mock('@/onboarding/steps', () => ({
  resetOnboarding: vi.fn(),
}))

// 节点图解弹窗本体有一整套 SVG/动画，个人中心这层只关心"入口有没有把 store 打开"。
vi.mock('@/onboarding/NodeGuide', () => ({
  NodeGuide: () => null,
}))

function renderView(onLogout = vi.fn()) {
  return render(<ProfileView onLogout={onLogout} />)
}

describe('个人中心', () => {
  beforeEach(() => {
    mocks.me.mockReset()
    mocks.setServerBase.mockReset()
    mocks.goHome.mockReset()
    mocks.submitFeedback.mockReset()
    mocks.listAnnouncements.mockReset()
    mocks.markAnnouncementRead.mockReset()
    mocks.listMyMessages.mockReset()
    mocks.markMessageRead.mockReset()
    mocks.listForumCategories.mockReset()
    mocks.listForumTopics.mockReset()
    mocks.getForumTopic.mockReset()
    mocks.createForumTopic.mockReset()
    mocks.createForumPost.mockReset()
    mocks.toggleForumLike.mockReset()
    mocks.toggleForumFavorite.mockReset()
    mocks.listForumFavorites.mockReset()
    mocks.uploadForumImage.mockReset()
    mocks.changePassword.mockReset()
    mocks.sendBindEmailCode.mockReset()
    mocks.bindEmail.mockReset()
    mocks.updatePhone.mockReset()
    mocks.uploadAvatar.mockReset()
    mocks.removeAvatar.mockReset()
    mocks.listMyCaseSubmissions.mockReset()
    mocks.deleteCaseSubmission.mockReset()
    mocks.getBillingInfo.mockReset()
    mocks.getMyRecharges.mockReset()
    mocks.submitRecharge.mockReset()
    mocks.uploadReceipt.mockReset()
    mocks.getBillingInfo.mockResolvedValue({
      plans: [{ credits: 5000, cny: 50, label: '标准包', bonus: 300 }],
      payment: { methods: [{ type: 'wechat', label: '微信转账', account: 'huabu-pay' }], note: '' },
    })
    mocks.getMyRecharges.mockResolvedValue([])
    mocks.submitRecharge.mockResolvedValue({ id: 'r1', status: 'pending' })
    mocks.uploadReceipt.mockResolvedValue({ screenshot_key: 'k1' })
    mocks.listMyCaseSubmissions.mockResolvedValue([])
    mocks.listAnnouncements.mockResolvedValue({ items: [], total: 0, unread: 0 })
    mocks.listMyMessages.mockResolvedValue({ items: [], total: 0, unread: 0 })
    mocks.markAnnouncementRead.mockResolvedValue({ ok: true })
    mocks.listForumCategories.mockResolvedValue({ items: [], total: 0 })
    mocks.listForumTopics.mockResolvedValue({
      items: [],
      total: 0,
      page: 1,
      page_size: 50,
    })
    mocks.listForumFavorites.mockResolvedValue({
      items: [],
      total: 0,
      page: 1,
      page_size: 20,
    })
  })

  it('加载并渲染账号信息（邮箱/手机号/积分）', async () => {
    mocks.me.mockResolvedValue({
      id: 'u1',
      account: 'alice',
      role: 'user',
      credits: 10,
      free_credits: 40,
      free_wallet: null,
      email: 'alice@example.com',
      phone: '13800000000',
    })
    renderView()

    expect(await screen.findByText('alice')).toBeInTheDocument()
    expect(screen.getByText('alice@example.com')).toBeInTheDocument()
    expect(screen.getByText('13800000000')).toBeInTheDocument()
    // 双钱包分开显示：付费积分与免费积分各一张卡（术语统一后不再混成「积分」一行）
    expect(screen.getByTestId('wallet-paid')).toHaveTextContent('10')
    expect(screen.getByTestId('wallet-free')).toHaveTextContent('40')
    expect(screen.getByText('用户')).toBeInTheDocument()
  })

  it('邮箱/手机号为空时显示未填写', async () => {
    mocks.me.mockResolvedValue({
      id: 'u1',
      account: 'bob',
      role: 'user',
      credits: 0,
      free_credits: 0,
      free_wallet: null,
      email: null,
      phone: null,
    })
    renderView()

    expect(await screen.findByText('bob')).toBeInTheDocument()
    expect(screen.getAllByText('未填写')).toHaveLength(2)
  })

  it('退出登录按钮触发 onLogout 回调', async () => {
    mocks.me.mockResolvedValue({
      id: 'u1',
      account: 'alice',
      role: 'user',
      credits: 0,
      free_credits: 0,
      free_wallet: null,
      email: null,
      phone: null,
    })
    const onLogout = vi.fn()
    renderView(onLogout)

    await screen.findByText('alice')
    fireEvent.click(screen.getByText('退出登录'))
    expect(onLogout).toHaveBeenCalledTimes(1)
  })

  it('设置页的节点图解入口把图解弹窗打开', async () => {
    mocks.me.mockResolvedValue({
      id: 'u1',
      account: 'alice',
      role: 'user',
      credits: 0,
      free_credits: 0,
      free_wallet: null,
      email: null,
      phone: null,
    })
    const { useNodeGuide } = await import('@/onboarding/nodeGuideStore')
    useNodeGuide.getState().close()
    renderView()

    await screen.findByText('alice')
    fireEvent.click(screen.getByTestId('profile-node-guide'))
    expect(useNodeGuide.getState().open).toBe(true)
    useNodeGuide.getState().close()
  })

  it('保存服务器地址调用 setServerBase', async () => {
    mocks.me.mockResolvedValue({
      id: 'u1',
      account: 'alice',
      role: 'user',
      credits: 0,
      free_credits: 0,
      free_wallet: null,
      email: null,
      phone: null,
    })
    renderView()

    await screen.findByText('alice')
    const input = screen.getByLabelText('服务器地址')
    fireEvent.change(input, { target: { value: 'http://example:9999' } })
    fireEvent.click(screen.getByTestId('server-save'))
    expect(mocks.setServerBase).toHaveBeenCalledWith('http://example:9999')
    expect(await screen.findByText(/已保存/)).toBeInTheDocument()
  })

  it('站内信显示公告列表，未读点击后标记已读', async () => {
    mocks.me.mockResolvedValue({
      id: 'u1',
      account: 'alice',
      role: 'user',
      credits: 0,
      free_credits: 0,
      free_wallet: null,
      email: null,
      phone: null,
    })
    mocks.listAnnouncements.mockResolvedValue({
      items: [
        {
          id: 'a1',
          title: '版本更新',
          content: 'v0.4.0 上线了',
          created_at: '2026-11-04T00:00:00+00:00',
          read: false,
        },
      ],
      total: 1,
      unread: 1,
    })
    renderView()

    await screen.findByText('alice')
    fireEvent.click(screen.getByText('站内信'))

    expect(await screen.findByText('版本更新')).toBeInTheDocument()
    expect(screen.getByLabelText('未读')).toBeInTheDocument()

    fireEvent.click(screen.getByText('版本更新'))
    await waitFor(() => expect(mocks.markAnnouncementRead).toHaveBeenCalledWith('a1'))
    expect(await screen.findByText('v0.4.0 上线了')).toBeInTheDocument()
  })

  it('站内信为空时显示暂无公告', async () => {
    mocks.me.mockResolvedValue({
      id: 'u1',
      account: 'alice',
      role: 'user',
      credits: 0,
      free_credits: 0,
      free_wallet: null,
      email: null,
      phone: null,
    })
    renderView()

    await screen.findByText('alice')
    fireEvent.click(screen.getByText('站内信'))
    expect(await screen.findByText('暂无公告')).toBeInTheDocument()
  })

  it('提交意见反馈调用 submitFeedback 并提示成功', async () => {
    mocks.me.mockResolvedValue({
      id: 'u1',
      account: 'alice',
      role: 'user',
      credits: 0,
      free_credits: 0,
      free_wallet: null,
      email: 'alice@example.com',
      phone: null,
    })
    mocks.submitFeedback.mockResolvedValue({
      id: 'f1',
      content: '希望支持批量导出',
      contact: 'alice@example.com',
      status: 'pending',
      created_at: '2026-11-04T00:00:00+00:00',
    })
    renderView()

    await screen.findByText('alice')
    fireEvent.click(screen.getByText('意见反馈'))

    fireEvent.change(screen.getByLabelText('反馈内容'), {
      target: { value: '希望支持批量导出' },
    })
    fireEvent.click(screen.getByText('提交反馈'))

    await waitFor(() => expect(mocks.submitFeedback).toHaveBeenCalledTimes(1))
    expect(mocks.submitFeedback).toHaveBeenCalledWith('希望支持批量导出', undefined)
    expect(await screen.findByText(/已提交/)).toBeInTheDocument()
  })

  it('反馈内容为空时不提交', async () => {
    mocks.me.mockResolvedValue({
      id: 'u1',
      account: 'alice',
      role: 'user',
      credits: 0,
      free_credits: 0,
      free_wallet: null,
      email: null,
      phone: null,
    })
    renderView()

    await screen.findByText('alice')
    fireEvent.click(screen.getByText('意见反馈'))
    fireEvent.click(screen.getByText('提交反馈'))

    expect(mocks.submitFeedback).not.toHaveBeenCalled()
    expect(await screen.findByText(/请先填写反馈内容/)).toBeInTheDocument()
  })

  it('返回主页调用 goHome', async () => {
    mocks.me.mockResolvedValue({
      id: 'u1',
      account: 'alice',
      role: 'user',
      credits: 0,
      free_credits: 0,
      free_wallet: null,
      email: null,
      phone: null,
    })
    renderView()

    await screen.findByText('alice')
    fireEvent.click(screen.getByText('返回主页'))
    expect(mocks.goHome).toHaveBeenCalledTimes(1)
  })

  it('论坛 Tab 加载并展示版块，点击版块进入帖子列表', async () => {
    mocks.me.mockResolvedValue({
      id: 'u1',
      account: 'alice',
      role: 'user',
      credits: 0,
      free_credits: 0,
      free_wallet: null,
      email: null,
      phone: null,
    })
    mocks.listForumCategories.mockResolvedValue({
      items: [
        {
          id: 'c1',
          name: '使用交流',
          description: '随便聊',
          sort_order: 0,
          topic_count: 1,
          created_at: '2026-11-04T00:00:00Z',
        },
      ],
      total: 1,
    })
    mocks.listForumTopics.mockResolvedValue({
      items: [
        {
          id: 't1',
          category_id: 'c1',
          title: '第一帖',
          content: '大家好',
          view_count: 0,
          reply_count: 0,
          author: 'alice',
          created_at: '2026-11-04T00:00:00Z',
          updated_at: '2026-11-04T00:00:00Z',
        },
      ],
      total: 1,
      page: 1,
      page_size: 50,
    })
    renderView()

    await screen.findByText('alice')
    fireEvent.click(screen.getByText('论坛'))
    expect(await screen.findByText('使用交流')).toBeInTheDocument()

    fireEvent.click(screen.getByText('使用交流'))
    expect(await screen.findByText('第一帖')).toBeInTheDocument()
    expect(mocks.listForumTopics).toHaveBeenCalledWith('c1')
  })

  it('论坛发帖：标题内容为空时不提交', async () => {
    mocks.me.mockResolvedValue({
      id: 'u1',
      account: 'alice',
      role: 'user',
      credits: 0,
      free_credits: 0,
      free_wallet: null,
      email: null,
      phone: null,
    })
    mocks.listForumCategories.mockResolvedValue({
      items: [
        {
          id: 'c1',
          name: '使用交流',
          description: '',
          sort_order: 0,
          topic_count: 0,
          created_at: '2026-11-04T00:00:00Z',
        },
      ],
      total: 1,
    })
    renderView()

    await screen.findByText('alice')
    fireEvent.click(screen.getByText('论坛'))
    fireEvent.click(await screen.findByText('使用交流'))
    fireEvent.click(await screen.findByTestId('forum-new-topic'))
    fireEvent.click(screen.getByTestId('forum-submit-topic'))

    expect(mocks.createForumTopic).not.toHaveBeenCalled()
    expect(await screen.findByText(/标题和内容都不能为空/)).toBeInTheDocument()
  })
})

describe('个人中心 · 账号安全（R79）', () => {
  function meFixture(over: Record<string, unknown> = {}) {
    return {
      id: 'u1',
      account: 'alice',
      role: 'user',
      credits: 0,
      free_credits: 0,
      free_wallet: null,
      email: 'alice@example.com',
      phone: '13800000000',
      ...over,
    }
  }

  beforeEach(() => {
    mocks.me.mockReset()
    mocks.changePassword.mockReset()
    mocks.sendBindEmailCode.mockReset()
    mocks.bindEmail.mockReset()
    mocks.updatePhone.mockReset()
    mocks.uploadAvatar.mockReset()
    mocks.removeAvatar.mockReset()
  })

  it('修改密码：校验通过后调用接口并提示成功', async () => {
    mocks.me.mockResolvedValue(meFixture())
    mocks.changePassword.mockResolvedValue(meFixture())
    renderView()

    await screen.findByText('alice')
    fireEvent.change(screen.getByTestId('pwd-old'), { target: { value: 'secret123' } })
    fireEvent.change(screen.getByTestId('pwd-new'), { target: { value: 'newpass456' } })
    fireEvent.change(screen.getByTestId('pwd-confirm'), { target: { value: 'newpass456' } })
    fireEvent.click(screen.getByTestId('pwd-submit'))

    await waitFor(() =>
      expect(mocks.changePassword).toHaveBeenCalledWith('secret123', 'newpass456'),
    )
    expect(await screen.findByText(/密码已修改/)).toBeInTheDocument()
  })

  it('修改密码：两次新密码不一致时不调用接口', async () => {
    mocks.me.mockResolvedValue(meFixture())
    renderView()

    await screen.findByText('alice')
    fireEvent.change(screen.getByTestId('pwd-old'), { target: { value: 'secret123' } })
    fireEvent.change(screen.getByTestId('pwd-new'), { target: { value: 'newpass456' } })
    fireEvent.change(screen.getByTestId('pwd-confirm'), { target: { value: 'different9' } })
    fireEvent.click(screen.getByTestId('pwd-submit'))

    expect(await screen.findByText('两次输入的新密码不一致')).toBeInTheDocument()
    expect(mocks.changePassword).not.toHaveBeenCalled()
  })

  it('换绑邮箱：发码进入倒计时，携码保存后当前邮箱同步刷新', async () => {
    mocks.me.mockResolvedValue(meFixture())
    mocks.sendBindEmailCode.mockResolvedValue({ ok: true, expires_in: 600 })
    mocks.bindEmail.mockResolvedValue(meFixture({ email: 'new@example.com' }))
    renderView()

    await screen.findByText('alice')
    expect(screen.getByText('换绑邮箱（当前：alice@example.com）')).toBeInTheDocument()

    fireEvent.change(screen.getByTestId('email-new'), { target: { value: 'new@example.com' } })
    fireEvent.click(screen.getByTestId('email-send-code'))
    await waitFor(() => expect(mocks.sendBindEmailCode).toHaveBeenCalledWith('new@example.com'))
    expect(await screen.findByText(/后可重发/)).toBeInTheDocument()

    fireEvent.change(screen.getByTestId('email-code'), { target: { value: '123456' } })
    fireEvent.click(screen.getByTestId('email-submit'))
    await waitFor(() => expect(mocks.bindEmail).toHaveBeenCalledWith('new@example.com', '123456'))
    expect(await screen.findByText('邮箱已更新')).toBeInTheDocument()
    expect(screen.getByText('换绑邮箱（当前：new@example.com）')).toBeInTheDocument()
  })

  it('换绑邮箱：与当前邮箱相同不给发码', async () => {
    mocks.me.mockResolvedValue(meFixture())
    renderView()

    await screen.findByText('alice')
    fireEvent.change(screen.getByTestId('email-new'), {
      target: { value: 'alice@example.com' },
    })
    fireEvent.click(screen.getByTestId('email-send-code'))

    expect(await screen.findByText('该邮箱已是当前绑定邮箱')).toBeInTheDocument()
    expect(mocks.sendBindEmailCode).not.toHaveBeenCalled()
  })

  it('未绑定邮箱时显示「绑定邮箱」，且账号安全字段带持久标签', async () => {
    mocks.me.mockResolvedValue(meFixture({ email: null, phone: null }))
    renderView()

    await screen.findByText('alice')
    expect(screen.getByText('绑定邮箱（当前：未绑定）')).toBeInTheDocument()
    expect(screen.queryByText(/换绑邮箱/)).not.toBeInTheDocument()
    expect(screen.getByLabelText('旧密码')).toBe(screen.getByTestId('pwd-old'))
    expect(screen.getByLabelText('新密码')).toBe(screen.getByTestId('pwd-new'))
    expect(screen.getByLabelText('确认新密码')).toBe(screen.getByTestId('pwd-confirm'))
    expect(screen.getByLabelText('邮箱地址')).toBe(screen.getByTestId('email-new'))
    expect(screen.getByLabelText('邮箱验证码')).toBe(screen.getByTestId('email-code'))
    expect(screen.getByLabelText('手机号（当前：未绑定）')).toBe(screen.getByTestId('phone-input'))
  })

  it('手机号：保存调用接口并同步侧栏显示', async () => {
    mocks.me.mockResolvedValue(meFixture())
    mocks.updatePhone.mockResolvedValue(meFixture({ phone: '13900139000' }))
    renderView()

    await screen.findByText('alice')
    const input = screen.getByTestId('phone-input') as HTMLInputElement
    expect(input.value).toBe('13800000000')
    fireEvent.change(input, { target: { value: '13900139000' } })
    fireEvent.click(screen.getByTestId('phone-submit'))

    await waitFor(() => expect(mocks.updatePhone).toHaveBeenCalledWith('13900139000'))
    expect(await screen.findByText('手机号已保存')).toBeInTheDocument()
    expect(screen.getByText('手机号（当前：13900139000）')).toBeInTheDocument()
  })

  it('头像：有头像时渲染图片，移除调用 removeAvatar 并回退首字母', async () => {
    mocks.me.mockResolvedValue(meFixture({ avatar_url: '/api/avatars/abc123.png' }))
    mocks.removeAvatar.mockResolvedValue(meFixture({ avatar_url: null }))
    renderView()

    await screen.findByText('alice')
    const img = screen.getByAltText('头像') as HTMLImageElement
    expect(img.src).toContain('/api/avatars/abc123.png')

    fireEvent.click(screen.getByText('移除'))
    await waitFor(() => expect(mocks.removeAvatar).toHaveBeenCalled())
    expect(await screen.findByText('已恢复默认头像')).toBeInTheDocument()
    expect(screen.queryByAltText('头像')).not.toBeInTheDocument()
  })

  it('头像：选择文件后调用 uploadAvatar 并显示新头像', async () => {
    mocks.me.mockResolvedValue(meFixture())
    mocks.uploadAvatar.mockResolvedValue(meFixture({ avatar_url: '/api/avatars/newkey.png' }))
    renderView()

    await screen.findByText('alice')
    expect(screen.queryByAltText('头像')).not.toBeInTheDocument()

    const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'a.png', {
      type: 'image/png',
    })
    fireEvent.change(screen.getByTestId('avatar-file'), { target: { files: [file] } })

    await waitFor(() => expect(mocks.uploadAvatar).toHaveBeenCalledWith(file))
    expect(await screen.findByText('头像已更新')).toBeInTheDocument()
    expect(screen.getByAltText('头像')).toHaveAttribute(
      'src',
      expect.stringContaining('/api/avatars/newkey.png'),
    )
  })

  it('头像：非图片类型直接拒绝，不上传', async () => {
    mocks.me.mockResolvedValue(meFixture())
    renderView()

    await screen.findByText('alice')
    const file = new File(['hello'], 'a.txt', { type: 'text/plain' })
    fireEvent.change(screen.getByTestId('avatar-file'), { target: { files: [file] } })

    expect(await screen.findByText(/仅支持 PNG \/ JPEG \/ WebP/)).toBeInTheDocument()
    expect(mocks.uploadAvatar).not.toHaveBeenCalled()
  })
})

describe('个人中心 · 论坛增强（R80）', () => {
  function meFixture(over: Record<string, unknown> = {}) {
    return {
      id: 'u1',
      account: 'alice',
      role: 'user',
      credits: 0,
      free_credits: 0,
      free_wallet: null,
      email: null,
      phone: null,
      ...over,
    }
  }

  function categoryFixture() {
    return {
      id: 'c1',
      name: '使用交流',
      description: '',
      sort_order: 0,
      topic_count: 1,
      created_at: '2026-11-04T00:00:00Z',
    }
  }

  function topicRowFixture(over: Record<string, unknown> = {}) {
    return {
      id: 't1',
      category_id: 'c1',
      title: '第一帖',
      content: '大家好',
      view_count: 0,
      reply_count: 0,
      like_count: 0,
      author: 'alice',
      created_at: '2026-11-04T00:00:00Z',
      updated_at: '2026-11-04T00:00:00Z',
      ...over,
    }
  }

  function topicDetailFixture(over: Record<string, unknown> = {}) {
    return {
      ...topicRowFixture(),
      liked: false,
      favorited: false,
      posts: [],
      ...over,
    }
  }

  beforeEach(() => {
    mocks.me.mockReset()
    mocks.listForumCategories.mockReset()
    mocks.listForumTopics.mockReset()
    mocks.getForumTopic.mockReset()
    mocks.createForumTopic.mockReset()
    mocks.createForumPost.mockReset()
    mocks.toggleForumLike.mockReset()
    mocks.toggleForumFavorite.mockReset()
    mocks.listForumFavorites.mockReset()
    mocks.uploadForumImage.mockReset()
  })

  async function openDetail() {
    await screen.findByText('alice')
    fireEvent.click(screen.getByText('论坛'))
    fireEvent.click(await screen.findByText('使用交流'))
    fireEvent.click(await screen.findByText('第一帖'))
  }

  it('帖子正文按 Markdown 渲染（粗体/行内代码）', async () => {
    mocks.me.mockResolvedValue(meFixture())
    mocks.listForumCategories.mockResolvedValue({ items: [categoryFixture()], total: 1 })
    mocks.listForumTopics.mockResolvedValue({
      items: [topicRowFixture()],
      total: 1,
      page: 1,
      page_size: 20,
    })
    mocks.getForumTopic.mockResolvedValue(
      topicDetailFixture({ content: '这是 **加粗** 和 `code` 文本' }),
    )
    renderView()
    await openDetail()

    const strong = await screen.findByText('加粗')
    expect(strong.tagName).toBe('STRONG')
    expect(screen.getByText('code').tagName).toBe('CODE')
  })

  it('点赞：点击后调用接口并更新标签与计数', async () => {
    mocks.me.mockResolvedValue(meFixture())
    mocks.listForumCategories.mockResolvedValue({ items: [categoryFixture()], total: 1 })
    mocks.listForumTopics.mockResolvedValue({
      items: [topicRowFixture()],
      total: 1,
      page: 1,
      page_size: 20,
    })
    mocks.getForumTopic.mockResolvedValue(topicDetailFixture())
    mocks.toggleForumLike.mockResolvedValue({ liked: true, like_count: 1 })
    renderView()
    await openDetail()

    fireEvent.click(await screen.findByTestId('forum-like'))
    await waitFor(() =>
      expect(screen.getByTestId('forum-like')).toHaveTextContent('已赞 · 1'),
    )
    expect(mocks.toggleForumLike).toHaveBeenCalledWith('t1')
  })

  it('收藏：点击后调用接口并标记已收藏', async () => {
    mocks.me.mockResolvedValue(meFixture())
    mocks.listForumCategories.mockResolvedValue({ items: [categoryFixture()], total: 1 })
    mocks.listForumTopics.mockResolvedValue({
      items: [topicRowFixture()],
      total: 1,
      page: 1,
      page_size: 20,
    })
    mocks.getForumTopic.mockResolvedValue(topicDetailFixture())
    mocks.toggleForumFavorite.mockResolvedValue({ favorited: true })
    renderView()
    await openDetail()

    fireEvent.click(await screen.findByTestId('forum-favorite'))
    await waitFor(() =>
      expect(screen.getByTestId('forum-favorite')).toHaveTextContent('已收藏'),
    )
    expect(mocks.toggleForumFavorite).toHaveBeenCalledWith('t1')
  })

  it('我的收藏：打开后列出收藏的帖子', async () => {
    mocks.me.mockResolvedValue(meFixture())
    mocks.listForumCategories.mockResolvedValue({ items: [categoryFixture()], total: 1 })
    mocks.listForumFavorites.mockResolvedValue({
      items: [topicRowFixture()],
      total: 1,
      page: 1,
      page_size: 20,
    })
    renderView()

    await screen.findByText('alice')
    fireEvent.click(screen.getByText('论坛'))
    fireEvent.click(await screen.findByTestId('forum-my-favorites'))

    expect(await screen.findByText('第一帖')).toBeInTheDocument()
    expect(mocks.listForumFavorites).toHaveBeenCalled()
  })

  it('插图：上传后把 Markdown 图片插入正文', async () => {
    mocks.me.mockResolvedValue(meFixture())
    mocks.listForumCategories.mockResolvedValue({ items: [categoryFixture()], total: 1 })
    mocks.listForumTopics.mockResolvedValue({
      items: [],
      total: 0,
      page: 1,
      page_size: 20,
    })
    mocks.uploadForumImage.mockResolvedValue({ url: '/api/forum-images/abc123.png' })
    renderView()

    await screen.findByText('alice')
    fireEvent.click(screen.getByText('论坛'))
    fireEvent.click(await screen.findByText('使用交流'))
    fireEvent.click(await screen.findByTestId('forum-new-topic'))

    const file = new File(['\u0089PNG\r\n\u001a\n'], 'a.png', { type: 'image/png' })
    fireEvent.change(screen.getByTestId('forum-compose-image-input'), {
      target: { files: [file] },
    })

    await waitFor(() => expect(mocks.uploadForumImage).toHaveBeenCalledWith(file))
    expect(await screen.findByText(/图片已插入正文/)).toBeInTheDocument()
    const ta = screen.getByPlaceholderText('正文内容…') as HTMLTextAreaElement
    expect(ta.value).toContain('![](/api/forum-images/abc123.png)')
  })
})

describe('个人中心 · 站内私信（R81）', () => {
  function meFixture() {
    return {
      id: 'u1',
      account: 'alice',
      role: 'user',
      credits: 0,
      free_credits: 0,
      free_wallet: null,
      email: null,
      phone: null,
    }
  }

  beforeEach(() => {
    mocks.me.mockReset()
    mocks.listAnnouncements.mockReset()
    mocks.listMyMessages.mockReset()
    mocks.markMessageRead.mockReset()
    mocks.listAnnouncements.mockResolvedValue({ items: [], total: 0, unread: 0 })
  })

  it('切到「私信」子视图并列出私信', async () => {
    mocks.me.mockResolvedValue(meFixture())
    mocks.listMyMessages.mockResolvedValue({
      items: [
        {
          id: 'm1',
          title: '欢迎使用',
          content: '感谢注册',
          read: false,
          created_at: '2026-11-05T00:00:00Z',
        },
      ],
      total: 1,
      unread: 1,
    })
    renderView()

    await screen.findByText('alice')
    fireEvent.click(screen.getByText('站内信'))
    fireEvent.click(await screen.findByTestId('inbox-tab-messages'))

    expect(await screen.findByText('欢迎使用')).toBeInTheDocument()
    expect(mocks.listMyMessages).toHaveBeenCalled()
  })

  it('点开未读私信标记已读并去掉未读点', async () => {
    mocks.me.mockResolvedValue(meFixture())
    mocks.listMyMessages.mockResolvedValue({
      items: [
        {
          id: 'm1',
          title: '欢迎使用',
          content: '感谢注册',
          read: false,
          created_at: '2026-11-05T00:00:00Z',
        },
      ],
      total: 1,
      unread: 1,
    })
    mocks.markMessageRead.mockResolvedValue({ ok: true })
    renderView()

    await screen.findByText('alice')
    fireEvent.click(screen.getByText('站内信'))
    fireEvent.click(await screen.findByTestId('inbox-tab-messages'))
    fireEvent.click(await screen.findByText('欢迎使用'))

    await waitFor(() => expect(mocks.markMessageRead).toHaveBeenCalledWith('m1'))
    expect(screen.queryByLabelText('未读')).not.toBeInTheDocument()
  })
})

describe('个人中心 · 真标签页签与四组归类（§5.3 第 4 条）', () => {
  const meFixture = () => ({
    id: 'u1',
    account: 'alice',
    role: 'user',
    credits: 1200,
    free_credits: 40,
    free_wallet: null,
    email: 'alice@example.com',
    phone: '13800000000',
  })

  beforeEach(() => {
    mocks.me.mockResolvedValue(meFixture())
    mocks.listAnnouncements.mockResolvedValue({ items: [], total: 0, unread: 0 })
    mocks.listMyMessages.mockResolvedValue({ items: [], total: 0, unread: 0 })
    mocks.listForumCategories.mockResolvedValue({ items: [], total: 0 })
    mocks.listForumFavorites.mockResolvedValue({ items: [], total: 0, page: 1, page_size: 20 })
  })

  it('页签是语义化 tablist，面板带 tabpanel 与 aria-labelledby', async () => {
    renderView()
    await screen.findByText('alice')

    const tablist = screen.getByRole('tablist', { name: '个人中心分区' })
    expect(tablist).toBeInTheDocument()

    const tabs = screen.getAllByRole('tab')
    expect(tabs.map((t) => t.textContent)).toEqual(['概览', '意见反馈', '站内信', '论坛'])
    expect(screen.getByRole('tab', { name: '概览' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: '论坛' })).toHaveAttribute('aria-selected', 'false')
    // 非当前页签不进 Tab 顺序
    expect(screen.getByRole('tab', { name: '论坛' })).toHaveAttribute('tabindex', '-1')

    const panel = screen.getByRole('tabpanel')
    expect(panel).toHaveAttribute('id', 'pv-panel-overview')
    expect(panel).toHaveAttribute('aria-labelledby', 'pv-tab-overview')
  })

  it('左右方向键切换页签并带动焦点，Home/End 跳首尾', async () => {
    renderView()
    await screen.findByText('alice')

    const overview = screen.getByRole('tab', { name: '概览' })
    overview.focus()
    fireEvent.keyDown(overview, { key: 'ArrowRight' })

    const feedback = screen.getByRole('tab', { name: '意见反馈' })
    expect(feedback).toHaveAttribute('aria-selected', 'true')
    expect(feedback).toHaveFocus()
    expect(screen.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', 'pv-tab-feedback')

    fireEvent.keyDown(feedback, { key: 'End' })
    const forum = screen.getByRole('tab', { name: '论坛' })
    expect(forum).toHaveAttribute('aria-selected', 'true')
    expect(forum).toHaveFocus()

    fireEvent.keyDown(forum, { key: 'ArrowRight' })
    // 循环回到第一个
    expect(screen.getByRole('tab', { name: '概览' })).toHaveAttribute('aria-selected', 'true')

    fireEvent.keyDown(screen.getByRole('tab', { name: '概览' }), { key: 'ArrowLeft' })
    expect(screen.getByRole('tab', { name: '论坛' })).toHaveAttribute('aria-selected', 'true')
  })

  it('概览按五组归类，组标题是 h2', async () => {
    renderView()
    await screen.findByText('alice')

    const headings = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)
    expect(headings).toEqual(['账户信息', '积分与钱包', '我的内容', 'Agent 接入', '偏好设置'])
    // 账号安全降级为子分组 h3，不再和组标题平级
    expect(screen.getByRole('heading', { level: 3, name: '账号安全' })).toBeInTheDocument()
  })

  it('积分与钱包组把付费积分与免费积分分开展示', async () => {
    renderView()
    await screen.findByText('alice')

    expect(screen.getByTestId('wallet-paid')).toHaveTextContent('1200')
    expect(screen.getByTestId('wallet-free')).toHaveTextContent('40')
    expect(screen.getByText('付费积分')).toBeInTheDocument()
    expect(screen.getByText('免费积分')).toBeInTheDocument()
  })

  it('「我的收藏」直接落到论坛收藏视图', async () => {
    renderView()
    await screen.findByText('alice')

    fireEvent.click(screen.getByTestId('profile-my-favorites'))

    expect(await screen.findByText('我的收藏')).toBeInTheDocument()
    await waitFor(() => expect(mocks.listForumFavorites).toHaveBeenCalled())
  })

  it('充值入口打开充值弹窗并显示当前双钱包余额', async () => {
    renderView()
    await screen.findByText('alice')

    fireEvent.click(screen.getByTestId('profile-recharge'))

    const dialog = await screen.findByRole('dialog', { name: '充值付费积分' })
    expect(dialog).toBeInTheDocument()
    expect(await screen.findByTestId('recharge-paid')).toHaveTextContent('1200')
    expect(screen.getByTestId('recharge-free')).toHaveTextContent('40')
  })

  it('Electron 桌面端挂载「桌面客户端更新」分区，普通浏览器不渲染', async () => {
    const { useAppConfig } = await import('@/store/appConfig')
    useAppConfig.setState({ loaded: true, desktop_update_url: '' })
    const initialState = {
      status: 'idle',
      currentVersion: '0.3.0',
      platform: 'linux',
      isPackaged: true,
      incrementalSupported: true,
      sourceKind: 'github',
      sourceLabel: 'GitHub Releases',
      sourceUrl: 'https://github.com/SilverKurali/huabu/releases',
      serverFeedUrl: '',
      config: {
        mode: 'auto',
        enterpriseUrl: '',
        githubOwner: 'SilverKurali',
        githubRepo: 'huabu',
        hasGithubToken: false,
      },
      version: null,
      releaseDate: null,
      releaseNotes: null,
      downloadUrl: null,
      percent: null,
      transferred: null,
      total: null,
      bytesPerSecond: null,
      reason: null,
      message: null,
      checkedAt: null,
    }
    Object.defineProperty(window, 'huabuDesktop', {
      value: {
        version: '0.3.0',
        platform: 'linux',
        updater: {
          getState: vi.fn(async () => initialState),
          check: vi.fn(async () => initialState),
          download: vi.fn(async () => initialState),
          install: vi.fn(async () => ({ ok: true, state: initialState })),
          setConfig: vi.fn(async () => initialState),
          syncServerFeed: vi.fn(async () => ({ ok: true, state: initialState })),
          openManualDownload: vi.fn(async () => ({ ok: true, url: initialState.sourceUrl })),
          onStateChange: () => () => {},
        },
      },
      configurable: true,
      writable: true,
    })

    try {
      renderView()
      await screen.findByText('alice')
      expect(await screen.findByTestId('desktop-update-section')).toBeInTheDocument()
      expect(screen.getByRole('heading', { level: 2, name: '桌面客户端更新' })).toBeInTheDocument()
    } finally {
      delete (window as unknown as { huabuDesktop?: unknown }).huabuDesktop
    }
  })
})
