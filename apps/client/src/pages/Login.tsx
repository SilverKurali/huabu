import { useEffect, useRef, useState } from 'react'

import {
  ApiError,
  NetworkError,
  getCaptcha,
  login,
  registerAccount,
  sendEmailCode,
} from '@/api/client'
import { useTheme } from '@/theme/ThemeProvider'

import './Login.css'

type Mode = 'login' | 'register'

/** 字段名 → 中文错误文案。文案一律说明「怎么改」。 */
type FieldErrors = Partial<Record<string, string>>

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/
const PHONE_RE = /^[\d+\-\s]{5,20}$/
/** 服务端 bcrypt 上限按字节算（72 字节），汉字 3 字节，所以不能只数字符。 */
const PASSWORD_MAX_BYTES = 72

function utf8Bytes(text: string): number {
  let bytes = 0
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4
  }
  return bytes
}

function validateEmailField(value: string): string | undefined {
  const email = value.trim()
  if (!email) return '请填写邮箱，验证码会发到那里'
  if (!EMAIL_RE.test(email)) return '邮箱格式不对，应形如 name@example.com'
  return undefined
}

function validateLogin(values: { account: string; password: string }): FieldErrors {
  const errors: FieldErrors = {}
  if (!values.account.trim()) errors.account = '请填写账号'
  if (!values.password) errors.password = '请填写密码'
  return errors
}

function validateRegister(values: {
  account: string
  email: string
  emailCode: string
  phone: string
  password: string
  captcha: string
}): FieldErrors {
  const errors: FieldErrors = {}

  const account = values.account.trim()
  if (!account) errors.account = '请填写用户名，登录时用它'
  else if (account.length < 3) errors.account = '用户名至少 3 个字符'
  else if (account.length > 64) errors.account = '用户名最多 64 个字符，请删掉多余的'

  const emailError = validateEmailField(values.email)
  if (emailError) errors.email = emailError

  const code = values.emailCode.trim()
  if (!code) errors.emailCode = '请填写邮件里的 6 位验证码'
  else if (!/^\d{6}$/.test(code)) errors.emailCode = '验证码是 6 位数字，请对照邮件重填'

  const phone = values.phone.trim()
  if (phone && !PHONE_RE.test(phone)) errors.phone = '手机号只填数字（可带空格或 +），也可以留空'

  if (!values.password) errors.password = '请填写密码'
  else if (values.password.length < 6) errors.password = '密码至少 6 位'
  else if (utf8Bytes(values.password) > PASSWORD_MAX_BYTES) {
    errors.password = '密码太长：超过 72 字节（约 24 个汉字），请缩短'
  }

  if (!values.captcha.trim()) errors.captcha = '请填写左侧图片里的字符'

  return errors
}

/**
 * 字段级校验状态：失焦即校验单个字段（`touch`），提交时全量校验（`checkAll`）。
 * 错误文案始终从当前值实时重算，所以用户改对了就立刻消失。
 */
function useFieldValidation<V extends Record<string, string>>(
  values: V,
  validate: (values: V) => FieldErrors,
) {
  const [touched, setTouched] = useState<Record<string, boolean>>({})
  const [submitted, setSubmitted] = useState(false)
  const [attempt, setAttempt] = useState(0)

  const errors = validate(values)
  const errorFor = (name: string) => (submitted || touched[name] ? errors[name] : undefined)
  const touch = (name: string) => setTouched((prev) => (prev[name] ? prev : { ...prev, [name]: true }))

  /** 提交时跑全量校验：有错就打开所有字段提示并让调用方聚焦第一个出错的控件。 */
  function checkAll(): FieldErrors {
    const found = validate(values)
    setSubmitted(true)
    if (Object.keys(found).length > 0) setAttempt((n) => n + 1)
    return found
  }

  return { errorFor, touch, checkAll, attempt }
}

function useFocusFirstInvalid(attempt: number) {
  const formRef = useRef<HTMLFormElement>(null)
  useEffect(() => {
    if (!attempt) return
    formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus()
  }, [attempt])
  return formRef
}

export default function Login({ onSuccess }: { onSuccess: (token: string) => void }) {
  const theme = useTheme()
  const [mode, setMode] = useState<Mode>('login')

  // 登录字段
  const [account, setAccount] = useState('')
  const [password, setPassword] = useState('')
  /** 服务端 / 网络失败的错误（字段校验错误贴在各自字段下方，不走这里）。 */
  const [submitError, setSubmitError] = useState('')
  const [busy, setBusy] = useState(false)

  async function submitLogin() {
    if (busy) return
    setBusy(true)
    setSubmitError('')
    try {
      const res = await login(account.trim(), password)
      onSuccess(res.token)
    } catch (err) {
      // 密码错误 / 账号不存在 / 账号禁用 → 统一文案，不泄露账号是否存在
      if (err instanceof NetworkError) setSubmitError(err.message)
      else if (err instanceof ApiError) setSubmitError(err.message)
      else setSubmitError('登录失败，请稍后重试')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="login-screen">
      <div className="login-card">
        <div className="login-brand">
          {theme.brand.logoUrl ? (
            <img className="login-brand-logo" src={theme.brand.logoUrl} alt={theme.brand.name} />
          ) : (
            <span>{theme.brand.name}</span>
          )}
        </div>
        <p className="login-subtitle">节点式 AI 创作工作台</p>

        <div className="login-tabs" role="tablist" aria-label="登录或注册">
          {(['login', 'register'] as Mode[]).map((m) => (
            <button
              key={m}
              type="button"
              role="tab"
              id={`login-tab-${m}`}
              aria-selected={mode === m}
              aria-controls="login-panel"
              onClick={() => {
                setMode(m)
                setSubmitError('')
              }}
              className="login-tab"
            >
              {m === 'login' ? '登录' : '注册'}
            </button>
          ))}
        </div>

        <div role="tabpanel" id="login-panel" aria-labelledby={`login-tab-${mode}`}>
          {mode === 'login' ? (
            <LoginFields
              account={account}
              setAccount={setAccount}
              password={password}
              setPassword={setPassword}
              submitError={submitError}
              busy={busy}
              onSubmit={submitLogin}
            />
          ) : (
            <RegisterFields onSuccess={onSuccess} onError={setSubmitError} submitError={submitError} />
          )}
        </div>

      </div>
    </div>
  )
}

type TextFieldProps = {
  id: string
  label: string
  value: string
  onChange: (value: string) => void
  onBlur?: () => void
  error?: string
  hint?: string
  placeholder?: string
  /** 密码框：右侧眼睛按钮切换明文 / 密文。 */
  secure?: boolean
  type?: 'text' | 'email'
  autoComplete?: string
  inputMode?: 'numeric' | 'tel' | 'text'
  /** 输入框左侧的附加控件（人机验证码图片）。 */
  leading?: React.ReactNode
  /** 输入框右侧的附加控件（发送验证码按钮）。 */
  trailing?: React.ReactNode
}

/** 字段外壳：标签恒在输入框上方，错误与辅助说明贴在字段下方。 */
function TextField({
  id,
  label,
  value,
  onChange,
  onBlur,
  error,
  hint,
  placeholder,
  secure,
  type = 'text',
  autoComplete,
  inputMode,
  leading,
  trailing,
}: TextFieldProps) {
  const [revealed, setRevealed] = useState(false)
  const errorId = `${id}-error`
  const hintId = `${id}-hint`
  const describedBy = [error ? errorId : '', error ? '' : hint ? hintId : ''].filter(Boolean).join(' ')

  return (
    <div className="login-field">
      <label className="login-label" htmlFor={id}>
        {label}
      </label>
      <div className="login-control">
        {leading}
        <input
          id={id}
          className={secure ? 'login-input login-input--trailing' : 'login-input'}
          type={secure ? (revealed ? 'text' : 'password') : type}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onBlur={onBlur}
          placeholder={placeholder}
          autoComplete={autoComplete}
          inputMode={inputMode}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy || undefined}
        />
        {secure && (
          <button
            type="button"
            className="login-eye"
            aria-label={revealed ? '隐藏密码' : '显示密码'}
            aria-pressed={revealed}
            title={revealed ? '隐藏密码' : '显示密码'}
            onClick={() => setRevealed((v) => !v)}
          >
            <EyeIcon open={revealed} />
          </button>
        )}
        {trailing}
      </div>
      {error ? (
        <p className="login-field-error" id={errorId} role="alert">
          {error}
        </p>
      ) : hint ? (
        <p className="login-field-hint" id={hintId}>
          {hint}
        </p>
      ) : null}
    </div>
  )
}

function EyeIcon({ open }: { open: boolean }) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12Z" />
      <circle cx="12" cy="12" r="2.8" />
      {open ? <path d="M4 20 20 4" /> : null}
    </svg>
  )
}

function LoginFields({
  account,
  setAccount,
  password,
  setPassword,
  submitError,
  busy,
  onSubmit,
}: {
  account: string
  setAccount: (v: string) => void
  password: string
  setPassword: (v: string) => void
  submitError: string
  busy: boolean
  onSubmit: () => void
}) {
  const { errorFor, touch, checkAll, attempt } = useFieldValidation({ account, password }, validateLogin)
  const formRef = useFocusFirstInvalid(attempt)

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (busy) return
    if (Object.keys(checkAll()).length > 0) return
    onSubmit()
  }

  return (
    <form className="login-fields" onSubmit={handleSubmit} ref={formRef} noValidate>
      <div className="login-lead">登录后开始创作</div>
      <TextField
        id="login-account"
        label="账号"
        placeholder="请输入账号或用户名"
        value={account}
        onChange={setAccount}
        onBlur={() => touch('account')}
        autoComplete="username"
        error={errorFor('account')}
      />
      <TextField
        id="login-password"
        label="密码"
        placeholder="请输入密码"
        value={password}
        onChange={setPassword}
        onBlur={() => touch('password')}
        secure
        autoComplete="current-password"
        error={errorFor('password')}
      />
      {submitError && (
        <p className="login-error" role="alert">
          {submitError}
        </p>
      )}
      <button type="submit" className="login-btn-primary" disabled={busy}>
        {busy ? '登录中…' : '登录'}
      </button>
    </form>
  )
}

function RegisterFields({
  onSuccess,
  onError,
  submitError,
}: {
  onSuccess: (token: string) => void
  onError: (msg: string) => void
  submitError: string
}) {
  const [account, setAccount] = useState('')
  const [email, setEmail] = useState('')
  const [emailCode, setEmailCode] = useState('')
  const [phone, setPhone] = useState('')
  const [password, setPassword] = useState('')
  const [captchaId, setCaptchaId] = useState('')
  const [captchaSvg, setCaptchaSvg] = useState('')
  const [captchaAnswer, setCaptchaAnswer] = useState('')
  const [busy, setBusy] = useState(false)
  const [sending, setSending] = useState(false)
  const [countdown, setCountdown] = useState(0)
  const [sentHint, setSentHint] = useState('')

  const { errorFor, touch, checkAll, attempt } = useFieldValidation(
    { account, email, emailCode, phone, password, captcha: captchaAnswer },
    validateRegister,
  )
  const formRef = useFocusFirstInvalid(attempt)

  async function loadCaptcha() {
    try {
      const c = await getCaptcha()
      setCaptchaId(c.captcha_id)
      setCaptchaSvg(c.svg)
      setCaptchaAnswer('')
    } catch {
      /* 网络失败保持空，注册时再兜底 */
    }
  }

  useEffect(() => {
    loadCaptcha()
  }, [])

  useEffect(() => {
    if (countdown <= 0) return
    const t = window.setTimeout(() => setCountdown((v) => v - 1), 1000)
    return () => window.clearTimeout(t)
  }, [countdown])

  async function sendCode() {
    const emailError = validateEmailField(email)
    if (emailError) {
      touch('email')
      onError('')
      return
    }
    if (sending || countdown > 0) return
    setSending(true)
    onError('')
    setSentHint('')
    try {
      await sendEmailCode(email.trim())
      setCountdown(60)
      setSentHint('验证码已发送，请查收邮箱')
    } catch (err) {
      onError(err instanceof ApiError || err instanceof NetworkError ? err.message : '发送失败，请稍后重试')
    } finally {
      setSending(false)
    }
  }

  async function submitRegister(e: React.FormEvent) {
    e.preventDefault()
    if (busy) return
    if (Object.keys(checkAll()).length > 0) return
    setBusy(true)
    onError('')
    try {
      await registerAccount({
        account: account.trim(),
        email: email.trim(),
        phone: phone.trim() || undefined,
        password,
        email_code: emailCode.trim(),
        captcha_id: captchaId,
        captcha_answer: captchaAnswer.trim(),
      })
      // 注册成功 → 自动登录
      const res = await login(account.trim(), password)
      onSuccess(res.token)
    } catch (err) {
      if (err instanceof ApiError || err instanceof NetworkError) onError(err.message)
      else onError('注册失败，请稍后重试')
      loadCaptcha() // 失败后刷新验证码，避免重复提交旧码
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="login-fields" onSubmit={submitRegister} ref={formRef} noValidate>
      <div className="login-lead">注册需要邮箱验证码，验证码会发送到你的邮箱</div>
      <TextField
        id="register-account"
        label="用户名"
        hint="登录时使用，3–64 个字符"
        placeholder="请输入用户名（3–64 个字符）"
        value={account}
        onChange={setAccount}
        onBlur={() => touch('account')}
        autoComplete="username"
        error={errorFor('account')}
      />
      <TextField
        id="register-email"
        label="邮箱"
        hint="验证码会发到这个邮箱"
        placeholder="例如 name@example.com"
        type="email"
        value={email}
        onChange={setEmail}
        onBlur={() => touch('email')}
        autoComplete="email"
        error={errorFor('email')}
        trailing={
          <button
            type="button"
            onClick={sendCode}
            disabled={sending || countdown > 0}
            className="login-btn-ghost login-btn-ghost--brand"
          >
            {countdown > 0 ? `${countdown}s` : sending ? '发送中…' : '发送验证码'}
          </button>
        }
      />
      {sentHint && <div className="login-success">{sentHint}</div>}
      <TextField
        id="register-email-code"
        label="邮箱验证码"
        hint="邮件里的 6 位数字"
        placeholder="请输入 6 位数字验证码"
        value={emailCode}
        onChange={setEmailCode}
        onBlur={() => touch('emailCode')}
        inputMode="numeric"
        autoComplete="one-time-code"
        error={errorFor('emailCode')}
      />
      <TextField
        id="register-phone"
        label="手机号（选填）"
        hint="可以留空，之后在个人中心补填"
        placeholder="选填，可留空"
        value={phone}
        onChange={setPhone}
        onBlur={() => touch('phone')}
        inputMode="tel"
        autoComplete="tel"
        error={errorFor('phone')}
      />
      <TextField
        id="register-password"
        label="密码"
        hint="至少 6 位"
        placeholder="请设置登录密码（至少 6 位）"
        value={password}
        onChange={setPassword}
        onBlur={() => touch('password')}
        secure
        autoComplete="new-password"
        error={errorFor('password')}
      />
      <TextField
        id="register-captcha"
        label="人机验证码"
        hint="看不清可点击左侧图片换一张"
        placeholder="请输入左侧字符"
        value={captchaAnswer}
        onChange={setCaptchaAnswer}
        onBlur={() => touch('captcha')}
        autoComplete="off"
        error={errorFor('captcha')}
        leading={
          <button type="button" className="login-captcha" onClick={loadCaptcha} aria-label="换一张人机验证码">
            {captchaSvg ? (
              <img src={captchaSvg} alt="" />
            ) : (
              <span className="login-captcha-hint">点击加载</span>
            )}
          </button>
        }
      />
      {submitError && (
        <p className="login-error" role="alert">
          {submitError}
        </p>
      )}
      <button type="submit" className="login-btn-primary" disabled={busy}>
        {busy ? '注册中…' : '注册并登录'}
      </button>
    </form>
  )
}
