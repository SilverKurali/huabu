/**
 * 会话：token 与角色一起存。
 *
 * 后端 `require_admin` 只放行 role==='admin'，而旧版前端只判 `hasToken()`，
 * operator 登录后整站 403 却看不出原因（附录 A9/A18）。这里把角色持久化，
 * 进站前就能给出"没有管理权限"的明确结论，而不是等接口 403 兜底。
 */
const TOKEN_KEY = 'huabu_admin_token'
const ROLE_KEY = 'huabu_admin_role'
const ACCOUNT_KEY = 'huabu_admin_account'
/** 与 Agent 页共用：最近一单提案的指针 key */
const LAST_PROPOSAL_KEY = 'huabu_admin_agent_last'

export interface Session {
  token: string
  role: string
  account: string
}

export function saveSession(token: string, role: string, account: string): void {
  localStorage.setItem(TOKEN_KEY, token)
  localStorage.setItem(ROLE_KEY, role)
  localStorage.setItem(ACCOUNT_KEY, account)
}

/** 旧会话只有 token（本次改版前登录的），role 为空字符串，由调用方决定是否放行 */
export function loadSession(): Session | null {
  const token = localStorage.getItem(TOKEN_KEY)
  if (!token) return null
  return {
    token,
    role: localStorage.getItem(ROLE_KEY) ?? '',
    account: localStorage.getItem(ACCOUNT_KEY) ?? '',
  }
}

/** 当前登录账号（提案凭据按账号隔离，登出后由 clearProposalCache 一并清掉） */
export function currentAccount(): string {
  return localStorage.getItem(ACCOUNT_KEY) ?? ''
}

/** 老会话（只有 token、没有 role）探测成功后回填角色，避免每次启动都再探一次 */
export function saveRole(role: string): void {
  localStorage.setItem(ROLE_KEY, role)
}

/** 登出时把本标签页的提案确认凭据一起清掉：换账号后不该还能确认别人的提案 */
export function clearProposalCache(): void {
  const keys: string[] = []
  for (let i = 0; i < sessionStorage.length; i += 1) {
    const k = sessionStorage.key(i)
    if (k && (k.startsWith('proposal:') || k === LAST_PROPOSAL_KEY)) keys.push(k)
  }
  for (const k of keys) sessionStorage.removeItem(k)
}

export function clearSession(): void {
  for (const k of [TOKEN_KEY, ROLE_KEY, ACCOUNT_KEY]) localStorage.removeItem(k)
  clearProposalCache()
}
