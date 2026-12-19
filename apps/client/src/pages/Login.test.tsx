import { DEFAULT_THEME } from '@huabu/shared'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  ApiError,
  fetchTheme,
  getCaptcha,
  login,
  registerAccount,
  sendEmailCode,
} from '@/api/client'
import { ThemeProvider } from '@/theme/ThemeProvider'

import Login from './Login'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  fetchTheme: vi.fn(),
  getCaptcha: vi.fn(),
  login: vi.fn(),
  registerAccount: vi.fn(),
  sendEmailCode: vi.fn(),
}))

function renderLogin(onSuccess = vi.fn()) {
  render(
    <ThemeProvider>
      <Login onSuccess={onSuccess} />
    </ThemeProvider>,
  )
  return onSuccess
}

function fill(id: string, value: string) {
  fireEvent.change(screen.getByLabelText(id), { target: { value } })
}

beforeEach(() => {
  vi.mocked(fetchTheme).mockReset().mockResolvedValue(DEFAULT_THEME)
  vi.mocked(getCaptcha)
    .mockReset()
    .mockResolvedValue({ captcha_id: 'cap-1', svg: '<svg xmlns="http://www.w3.org/2000/svg"></svg>', expires_in: 300 })
  vi.mocked(login).mockReset()
  vi.mocked(registerAccount).mockReset()
  vi.mocked(sendEmailCode).mockReset()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('品牌位', () => {
  it('主题给了 logoUrl 就渲染图片，alt 用主题品牌名', async () => {
    vi.mocked(fetchTheme).mockResolvedValue({
      brand: { name: '画布演示', logoUrl: 'https://cdn.example.com/brand/logo.png', faviconUrl: '' },
    })
    renderLogin()
    const logo = await screen.findByRole('img', { name: '画布演示' })
    expect(logo.getAttribute('src')).toBe('https://cdn.example.com/brand/logo.png')
    expect(logo.classList.contains('login-brand-logo')).toBe(true)
  })

  it('主题没有 logoUrl 时回退渲染品牌名文本', async () => {
    vi.mocked(fetchTheme).mockResolvedValue({ brand: { name: '某某影视', logoUrl: '', faviconUrl: '' } })
    renderLogin()
    expect(await screen.findByText('某某影视')).toBeTruthy()
    expect(screen.queryByRole('img')).toBeNull()
  })
})

describe('页签', () => {
  it('默认登录页签选中，切到注册后表单换成注册字段', () => {
    renderLogin()
    const loginTab = screen.getByRole('tab', { name: '登录' })
    const registerTab = screen.getByRole('tab', { name: '注册' })
    expect(loginTab.getAttribute('aria-selected')).toBe('true')
    expect(registerTab.getAttribute('aria-selected')).toBe('false')
    expect(screen.getByLabelText('账号')).toBeTruthy()

    fireEvent.click(registerTab)

    expect(registerTab.getAttribute('aria-selected')).toBe('true')
    expect(loginTab.getAttribute('aria-selected')).toBe('false')
    expect(screen.getByLabelText('用户名')).toBeTruthy()
    expect(screen.queryByLabelText('账号')).toBeNull()
    expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe('login-tab-register')
  })
})

describe('密码显隐', () => {
  it('眼睛按钮切换 type，并同步 aria-label 与 aria-pressed', () => {
    renderLogin()
    const input = screen.getByLabelText('密码') as HTMLInputElement
    const button = screen.getByRole('button', { name: '显示密码' })
    expect(input.type).toBe('password')
    expect(button.getAttribute('aria-pressed')).toBe('false')

    fireEvent.click(button)

    const hideButton = screen.getByRole('button', { name: '隐藏密码' })
    expect(input.type).toBe('text')
    expect(hideButton.getAttribute('aria-pressed')).toBe('true')

    fireEvent.click(hideButton)
    expect(input.type).toBe('password')
    expect(screen.getByRole('button', { name: '显示密码' }).getAttribute('aria-pressed')).toBe('false')
  })
})

describe('字段级校验', () => {
  it('登录空提交：错误贴在各自字段下方，并聚焦第一个出错字段', async () => {
    renderLogin()
    fireEvent.click(screen.getByRole('button', { name: '登录' }))

    const accountError = await screen.findByText('请填写账号')
    expect(screen.getByText('请填写密码')).toBeTruthy()

    const accountInput = screen.getByLabelText('账号')
    expect(accountInput.getAttribute('aria-invalid')).toBe('true')
    expect(accountInput.getAttribute('aria-describedby')).toBe('login-account-error')
    expect(accountError.id).toBe('login-account-error')
    // 错误是字段自己的子节点，不是表单顶部的一条总错误
    expect(accountError.parentElement?.contains(accountInput)).toBe(true)
    expect(document.activeElement).toBe(accountInput)
    expect(vi.mocked(login)).not.toHaveBeenCalled()
  })

  it('失焦即校验：注册用户名不足 3 个字符，不用提交就报错，改对后立刻消失', async () => {
    renderLogin()
    fireEvent.click(screen.getByRole('tab', { name: '注册' }))

    const accountInput = screen.getByLabelText('用户名')
    fireEvent.change(accountInput, { target: { value: 'ab' } })
    expect(screen.queryByText('用户名至少 3 个字符')).toBeNull()

    fireEvent.blur(accountInput)
    expect(await screen.findByText('用户名至少 3 个字符')).toBeTruthy()

    fireEvent.change(accountInput, { target: { value: 'abc' } })
    await waitFor(() => {
      expect(screen.queryByText('用户名至少 3 个字符')).toBeNull()
    })
  })

  it('注册提交做全量校验：邮箱格式与验证码位数都给出怎么改', async () => {
    renderLogin()
    fireEvent.click(screen.getByRole('tab', { name: '注册' }))
    fill('邮箱', 'not-an-email')
    fill('邮箱验证码', '12')

    fireEvent.click(screen.getByRole('button', { name: '注册并登录' }))

    expect(await screen.findByText('邮箱格式不对，应形如 name@example.com')).toBeTruthy()
    expect(screen.getByText('验证码是 6 位数字，请对照邮件重填')).toBeTruthy()
    expect(screen.getByText('请填写密码')).toBeTruthy()
    expect(screen.getByText('请填写左侧图片里的字符')).toBeTruthy()
    expect(screen.getByText('请填写用户名，登录时用它')).toBeTruthy()
    expect(vi.mocked(registerAccount)).not.toHaveBeenCalled()
  })

  it('发送验证码前先校验邮箱，不合法就不发请求', async () => {
    renderLogin()
    fireEvent.click(screen.getByRole('tab', { name: '注册' }))
    fill('邮箱', 'bad@')
    fireEvent.click(screen.getByRole('button', { name: '发送验证码' }))

    expect(await screen.findByText('邮箱格式不对，应形如 name@example.com')).toBeTruthy()
    expect(vi.mocked(sendEmailCode)).not.toHaveBeenCalled()
  })
})

describe('服务端失败提示', () => {
  it('账号或密码错误显示在提交按钮上方，不冒充字段错误', async () => {
    vi.mocked(login).mockRejectedValue(new ApiError('invalid_credentials', '账号或密码不正确', 401))
    renderLogin()
    fill('账号', 'admin')
    fill('密码', 'wrong-password')

    fireEvent.click(screen.getByRole('button', { name: '登录' }))

    expect(await screen.findByText('账号或密码不正确')).toBeTruthy()
    expect(vi.mocked(login)).toHaveBeenCalledWith('admin', 'wrong-password')
    expect(screen.getByLabelText('账号').getAttribute('aria-invalid')).toBeNull()
  })

  it('网络失败给出可读中文提示', async () => {
    vi.mocked(login).mockRejectedValue(new Error('boom'))
    renderLogin()
    fill('账号', 'admin')
    fill('密码', 'TestPass123!')

    fireEvent.click(screen.getByRole('button', { name: '登录' }))

    expect(await screen.findByText('登录失败，请稍后重试')).toBeTruthy()
  })
})
