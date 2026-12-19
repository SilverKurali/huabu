import { getServerBase } from '@/api/client'

/**
 * 本机草稿的隔离身份。
 *
 * 只取「服务地址 + 用户 id」两段非秘密信息，**绝不**把 token 原文写进草稿或隔离键。
 * 用户 id 从 JWT 的 sub 声明里解出来：登录接口返回的 token 就是 `sub = user_id`
 * （见 `apps/server/app/security.py`）。这样断网时也能确定身份，不需要额外请求。
 *
 * 拿不到 token 或解析不出 sub 时返回 null —— 调用方必须当作「本机备份不可用」，
 * 而不是退回一个共享键，否则同一台机器上的两个账号会看到彼此的草稿。
 */
export interface LocalIdentity {
  server: string
  userId: string
}

const TOKEN_KEY = 'huabu_token'

function base64UrlDecode(segment: string): string {
  const normalized = segment.replace(/-/g, '+').replace(/_/g, '/')
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4)
  return atob(padded)
}

/** 解析 JWT 的 sub；只解析不校验签名（服务端仍是唯一权威） */
export function tokenSubject(token: string): string | null {
  const parts = token.split('.')
  if (parts.length < 2) return null
  try {
    const payload = JSON.parse(base64UrlDecode(parts[1])) as { sub?: unknown }
    const sub = payload?.sub
    if (typeof sub === 'string' && sub.trim()) return sub.trim()
    if (typeof sub === 'number' && Number.isFinite(sub)) return String(sub)
    return null
  } catch {
    return null
  }
}

export function currentIdentity(): LocalIdentity | null {
  let token: string | null = null
  try {
    token = localStorage.getItem(TOKEN_KEY)
  } catch {
    // 本机存储被禁用：身份不明就一律降级为"没有可用的本机备份"
    return null
  }
  if (!token) return null
  const userId = tokenSubject(token)
  if (!userId) return null
  let server: string
  try {
    server = getServerBase()
  } catch {
    // getServerBase 也读 localStorage，同样可能抛
    return null
  }
  if (!server) return null
  return { server, userId }
}

/**
 * 会话键：一次登录在一台服务器上的身份。
 *
 * 保存快照、草稿、重试都要绑它 —— 否则排队中的旧快照可能被新账号（或新服务器）
 * 借用当前 token 发出去，等于把上一个人的内容写进别人的画布。
 */
export function sessionKey(identity: LocalIdentity | null): string {
  return identity ? `${identity.server}|${identity.userId}` : 'anon'
}

/** 草稿键：服务地址 + 用户 + 画布三重隔离。服务地址保留原文便于人工排查。 */
export function draftKey(identity: LocalIdentity, canvasId: string): string {
  return `huabu_draft:v1:${identity.server}:${encodeURIComponent(identity.userId)}:${encodeURIComponent(canvasId)}`
}

/**
 * 本机 token 原文。
 *
 * 只用于"这一次提交/轮询还是不是同一个身份"的**比对**：`sessionKey` 只认
 * server + subject，同账号重新登录（换 token）它看不出来。绝不把 token 写进
 * 草稿、日志或任何持久结构。
 */
export function currentToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY)
  } catch {
    return null
  }
}
