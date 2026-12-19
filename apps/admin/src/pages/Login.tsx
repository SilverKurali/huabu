import { Alert, Button, Input, Typography } from 'antd'
import { useState } from 'react'

import { ApiError, login } from '../api'
import { saveSession, type Session } from '../auth'
import { useAdminTheme } from '../theme'

/**
 * 登录。
 *
 * 只放行 admin：后端 require_admin 就是这么判的，前端若放 operator 进来，
 * 结果是登录成功、之后每个接口 403，页面一片空白（附录 A18）。
 * 这里直接告诉对方"没有管理权限"，比让他自己猜 403 好。
 */
export default function Login({ onDone }: { onDone: (session: Session) => void }) {
  const { brand } = useAdminTheme()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function submit(values: { account: string; password: string }) {
    const account = values.account.trim()
    const password = values.password
    if (!account || !password) {
      setError('请输入管理员账号和密码')
      return
    }
    setBusy(true)
    setError('')
    try {
      const res = await login(account, password)
      if (res.user.role !== 'admin') {
        setError('当前账号没有管理权限。请使用管理员账号登录，或联系站点负责人开通。')
        return
      }
      saveSession(res.token, res.user.role, res.user.account)
      onDone({ token: res.token, role: res.user.role, account: res.user.account })
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '登录失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="admin-login-page">
      <div className="admin-login-card">
        <div className="admin-login-header">
          <div className="admin-login-logo">
            {brand.logoUrl ? (
              <img src={brand.logoUrl} alt={`${brand.name} Logo`} />
            ) : (
              <svg
                aria-hidden="true"
                width="22"
                height="22"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <rect x="3" y="3" width="18" height="18" rx="4" />
                <path d="M3 9h18M9 3v18" />
              </svg>
            )}
          </div>
          <div className="admin-login-heading">
            <Typography.Title level={1} className="admin-login-title">
              {brand.name} 管理后台
            </Typography.Title>
            <p className="admin-login-subtitle">运营控制台 · 通道、账务与内容管理</p>
          </div>
        </div>
        <p className="admin-login-notice">
          请使用管理员账号登录。普通运营账号暂时没有后台权限。
        </p>
        <form
          className="admin-login-form"
          onSubmit={(e) => {
            e.preventDefault()
            const data = new FormData(e.currentTarget)
            void submit({
              account: String(data.get('account') ?? ''),
              password: String(data.get('password') ?? ''),
            })
          }}
        >
          <label className="admin-login-field">
            <span>账号</span>
            <Input
              name="account"
              aria-label="账号"
              autoComplete="username"
              autoFocus
              placeholder="输入管理员账号"
              className="admin-login-input"
            />
          </label>
          <label className="admin-login-field">
            <span>密码</span>
            <Input.Password
              name="password"
              aria-label="密码"
              autoComplete="current-password"
              placeholder="输入登录密码"
              className="admin-login-input"
            />
          </label>
          {error && <Alert type="error" showIcon message={error} />}
          <Button type="primary" htmlType="submit" block loading={busy} className="admin-login-submit">
            登录
          </Button>
        </form>
      </div>
    </div>
  )
}
