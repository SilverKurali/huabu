import type { CanvasNodeData, NodeResultVersion, ThemeConfig } from '@huabu/shared'

const DEFAULT_BASE =
  (import.meta.env.VITE_API_BASE as string | undefined) ?? 'http://localhost:8000'

/** 服务器地址存在 localStorage，打包后由用户在登录页配置 */
export function getServerBase(): string {
  const saved = localStorage.getItem('huabu_server')
  return (saved && saved.trim()) || DEFAULT_BASE
}

export function setServerBase(url: string): void {
  const clean = url.trim().replace(/\/+$/, '')
  if (clean) localStorage.setItem('huabu_server', clean)
  else localStorage.removeItem('huabu_server')
}

export function getDefaultServerBase(): string {
  return DEFAULT_BASE
}

export class ApiError extends Error {
  code: string
  status: number
  constructor(code: string, message: string, status: number) {
    super(message)
    this.code = code
    this.status = status
  }
}

export class NetworkError extends Error {
  constructor(message = '无法连接服务器，请检查网络或联系管理员') {
    super(message)
  }
}

/**
 * 请求超时的默认上限。取 15s：这些接口在服务端只是一次 SQLite 读/写或一次
 * 文件读取，正常 100ms 内就回来；15s 还没响应基本就是网络断了或服务端卡住。
 *
 * 这是全站**唯一**一套超时口径（素材二进制下载、Agent 的素材删除/恢复都复用它）：
 * 各处自己拍一个数字，用户看到的等待体验就会不一致。
 */
export const REQUEST_TIMEOUT_MS = 15_000

/**
 * 超时文案的唯一来源。**超时不等于失败** —— 请求很可能已经到了服务端并执行了，
 * 只是回执没回来。所以不许说"操作失败"（那会诱导用户重试，而重试可能撞上
 * "已经删掉了"），必须如实说"结果未知，请刷新确认，不要直接重复点击"。
 */
export function requestTimeoutMessage(timeoutMs: number, action: string): string {
  return (
    `${action}请求已发出，但 ${Math.round(timeoutMs / 1000)} 秒内没有收到回应：` +
    `**操作结果未知**（可能已经生效，也可能没到服务端）。请刷新页面确认，` +
    `不要直接重复点击。`
  )
}

/**
 * 请求超时（**不等于失败**，语义见 `requestTimeoutMessage`）。
 *
 * `action` 是给用户看的中文动词短语（"素材下载" / "删除" / "恢复"），会拼进文案。
 */
export class RequestTimeoutError extends Error {
  readonly timeoutMs: number
  readonly action: string

  constructor(timeoutMs: number, action: string) {
    super(requestTimeoutMessage(timeoutMs, action))
    this.name = 'RequestTimeoutError'
    this.timeoutMs = timeoutMs
    this.action = action
  }
}

/**
 * 这个异常是否意味着「请求可能已经生效、只是回执没回来」。
 *
 * 只有服务端**自己明确拒绝**（带业务 code 的应答）才算结果已知。以下都算未知，
 * 此时直接重试会撞出重复数据：
 *  - 没有任何应答：断网、超时、被中止（`NetworkError` / `RequestTimeoutError`）；
 *  - 成功应答却读不出正文（`JSON.parse` 抛错时服务端早已提交）；
 *  - 网关层的 408 / 502 / 504：后端可能已经处理完，只是代理没等到。
 */
export function isUnknownOutcomeError(error: unknown): boolean {
  if (error instanceof ApiError) return error.status === 408 || error.status === 502 || error.status === 504
  return true
}

function authHeaders(): Record<string, string> {
  const token = localStorage.getItem('huabu_token')
  return token ? { Authorization: `Bearer ${token}` } : {}
}

async function parseResponse<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let code = 'error'
    let message = `请求失败（${res.status}）`
    try {
      const body = await res.json()
      code = body.code ?? code
      message = body.message ?? message
    } catch {
      /* 非 JSON 响应，用默认文案 */
    }
    throw new ApiError(code, message, res.status)
  }
  // 204 No Content（删除类接口）没有 Body，直接 json() 会抛 SyntaxError
  if (res.status === 204) return undefined as T
  const text = await res.text()
  if (!text) return undefined as T
  return JSON.parse(text) as T
}

async function request<T>(path: string, init: RequestInit = {}, timeoutMs = 15000): Promise<T> {
  let res: Response
  try {
    res = await fetch(`${getServerBase()}${path}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders(),
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch {
    throw new NetworkError()
  }
  return parseResponse<T>(res)
}

export function fetchTheme(): Promise<Partial<ThemeConfig> | null> {
  return fetch(`${getServerBase()}/api/public/theme`)
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null)
}

export interface FreeWalletDto {
  balance: number
  daily_grant: number
  day: string
  timezone: string
  window_open: boolean
  grant_at: string
  expires_at: string
}

export interface UserDto {
  id: string
  account: string
  role: string
  /** 付费钱包（可为负＝欠款） */
  credits: number
  /** 当前可用免费积分（付费欠款不影响它） */
  free_credits?: number
  free_wallet?: FreeWalletDto | null
  /** R73 注册登录：邮箱 / 手机号（老账号可能为空） */
  email?: string | null
  phone?: string | null
  /** R79 账号完善：头像访问路径（"/api/avatars/{key}"），未设置为 null */
  avatar_url?: string | null
}

export interface LoginResult {
  token: string
  user: UserDto
}

export function login(account: string, password: string): Promise<LoginResult> {
  return request<LoginResult>(
    '/api/auth/login',
    { method: 'POST', body: JSON.stringify({ account, password }) },
    3000,
  )
}

export interface CaptchaDto {
  captcha_id: string
  svg: string
  expires_in: number
}

/** 拉取人机验证码（SVG data URI）。 */
export function getCaptcha(): Promise<CaptchaDto> {
  return request<CaptchaDto>('/api/auth/captcha', {}, 5000)
}

/** 给邮箱发注册验证码（SMTP 可能较慢，超时放宽）。 */
export function sendEmailCode(email: string): Promise<{ ok: boolean; expires_in: number }> {
  return request(
    '/api/auth/send-email-code',
    { method: 'POST', body: JSON.stringify({ email }) },
    30000,
  )
}

export interface RegisterBody {
  account: string
  email: string
  phone?: string
  password: string
  email_code: string
  captcha_id: string
  captcha_answer: string
}

/** 注册（邮箱验证码 + 人机验证）。成功返回用户信息（不含 token，随后自动登录）。 */
export function registerAccount(body: RegisterBody): Promise<UserDto> {
  return request<UserDto>(
    '/api/auth/register',
    { method: 'POST', body: JSON.stringify(body) },
    10000,
  )
}

export function me() {
  return request<UserDto>('/api/me')
}

// ---------- 账号管理（R79：改密码 / 换绑邮箱 / 手机号 / 头像） ----------

/** 修改密码（需登录，先验证旧密码；服务端限流 10 次/小时）。 */
export function changePassword(oldPassword: string, newPassword: string): Promise<UserDto> {
  return request<UserDto>(
    '/api/me/password',
    {
      method: 'POST',
      body: JSON.stringify({ old_password: oldPassword, new_password: newPassword }),
    },
    10000,
  )
}

/** 给新邮箱发换绑验证码（SMTP 可能较慢，超时放宽；同邮箱 60s 一次）。 */
export function sendBindEmailCode(email: string): Promise<{ ok: boolean; expires_in: number }> {
  return request(
    '/api/me/email/code',
    { method: 'POST', body: JSON.stringify({ email }) },
    30000,
  )
}

/** 换绑邮箱（携带发给新邮箱的 6 位验证码）。 */
export function bindEmail(email: string, code: string): Promise<UserDto> {
  return request<UserDto>('/api/me/email', {
    method: 'PUT',
    body: JSON.stringify({ email, code }),
  })
}

/** 绑定 / 换绑手机号；传空串解绑（无短信通道，仅格式校验）。 */
export function updatePhone(phone: string): Promise<UserDto> {
  return request<UserDto>('/api/me/phone', {
    method: 'PUT',
    body: JSON.stringify({ phone }),
  })
}

/** 上传头像（PNG/JPEG/WebP，≤5MB）。multipart 由浏览器生成边界，不能手工设 Content-Type。 */
export async function uploadAvatar(file: File): Promise<UserDto> {
  const form = new FormData()
  form.append('file', file)
  let res: Response
  try {
    res = await fetch(`${getServerBase()}/api/me/avatar`, {
      method: 'POST',
      headers: authHeaders(),
      body: form,
      signal: AbortSignal.timeout(30000),
    })
  } catch {
    throw new NetworkError()
  }
  return parseResponse<UserDto>(res)
}

/** 移除头像（回退显示账号首字母）。 */
export function removeAvatar(): Promise<UserDto> {
  return request<UserDto>('/api/me/avatar', { method: 'DELETE' })
}

/** 头像的绝对地址（服务端给的是相对路径，<img> 需要拼上服务器地址）。 */
export function avatarSrc(user: Pick<UserDto, 'avatar_url'>): string | null {
  return user.avatar_url ? `${getServerBase()}${user.avatar_url}` : null
}

export interface FeedbackDto {
  id: string
  content: string
  contact: string | null
  status: string
  created_at: string
}

/** 提交意见反馈（需登录）。contact 缺省回填账号邮箱。 */
export function submitFeedback(content: string, contact?: string): Promise<FeedbackDto> {
  return request<FeedbackDto>(
    '/api/feedback',
    { method: 'POST', body: JSON.stringify({ content, contact }) },
    10000,
  )
}

export interface AnnouncementDto {
  id: string
  title: string
  content: string
  created_at: string
  read: boolean
}

export interface AnnouncementListDto {
  items: AnnouncementDto[]
  total: number
  unread: number
}

/** 站内公告列表（倒序，带已读状态）。 */
export function listAnnouncements(): Promise<AnnouncementListDto> {
  return request<AnnouncementListDto>('/api/announcements')
}

/** 标记公告已读（幂等）。 */
export function markAnnouncementRead(id: string): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>(`/api/announcements/${encodeURIComponent(id)}/read`, {
    method: 'POST',
  })
}

export interface MessageDto {
  id: string
  title: string
  content: string
  read: boolean
  created_at: string
}

export interface MessageListDto {
  items: MessageDto[]
  total: number
  unread: number
}

/** 站内私信列表（倒序，带未读数）。 */
export function listMyMessages(): Promise<MessageListDto> {
  return request<MessageListDto>('/api/me/messages')
}

/** 标记私信已读（幂等）。 */
export function markMessageRead(id: string): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>(`/api/me/messages/${encodeURIComponent(id)}/read`, {
    method: 'POST',
  })
}

export interface ForumCategoryDto {
  id: string
  name: string
  description: string
  sort_order: number
  topic_count: number
  created_at: string
}

export interface ForumTopicDto {
  id: string
  category_id: string
  title: string
  content: string
  view_count: number
  reply_count: number
  /** R80 论坛增强：点赞数 */
  like_count: number
  author: string
  created_at: string
  updated_at: string
}

export interface ForumPostDto {
  id: string
  content: string
  author: string
  created_at: string
}

export interface ForumTopicDetailDto extends ForumTopicDto {
  /** R80：当前用户是否已点赞 / 已收藏 */
  liked: boolean
  favorited: boolean
  posts: ForumPostDto[]
}

/** 论坛版块列表（带帖子数）。 */
export function listForumCategories(): Promise<{ items: ForumCategoryDto[]; total: number }> {
  return request<{ items: ForumCategoryDto[]; total: number }>('/api/forum/categories')
}

/** 论坛帖子列表（可按版块过滤 + 分页）。 */
export function listForumTopics(
  categoryId?: string,
  page = 1,
  pageSize = 20,
): Promise<{ items: ForumTopicDto[]; total: number; page: number; page_size: number }> {
  const qs = new URLSearchParams()
  if (categoryId) qs.set('category_id', categoryId)
  qs.set('page', String(page))
  qs.set('page_size', String(pageSize))
  return request<{ items: ForumTopicDto[]; total: number; page: number; page_size: number }>(
    `/api/forum/topics?${qs.toString()}`,
  )
}

/** 发帖。 */
export function createForumTopic(
  categoryId: string,
  title: string,
  content: string,
): Promise<ForumTopicDto> {
  return request<ForumTopicDto>(
    '/api/forum/topics',
    { method: 'POST', body: JSON.stringify({ category_id: categoryId, title, content }) },
    10000,
  )
}

/** 帖子详情（含回复列表，浏览数 +1）。 */
export function getForumTopic(id: string): Promise<ForumTopicDetailDto> {
  return request<ForumTopicDetailDto>(`/api/forum/topics/${encodeURIComponent(id)}`)
}

/** 回复帖子。 */
export function createForumPost(topicId: string, content: string): Promise<ForumPostDto> {
  return request<ForumPostDto>(
    `/api/forum/topics/${encodeURIComponent(topicId)}/posts`,
    { method: 'POST', body: JSON.stringify({ content }) },
    10000,
  )
}

/** 点赞 / 取消点赞（切换）。 */
export function toggleForumLike(topicId: string): Promise<{ liked: boolean; like_count: number }> {
  return request<{ liked: boolean; like_count: number }>(
    `/api/forum/topics/${encodeURIComponent(topicId)}/like`,
    { method: 'POST' },
  )
}

/** 收藏 / 取消收藏（切换）。 */
export function toggleForumFavorite(topicId: string): Promise<{ favorited: boolean }> {
  return request<{ favorited: boolean }>(
    `/api/forum/topics/${encodeURIComponent(topicId)}/favorite`,
    { method: 'POST' },
  )
}

/** 当前用户收藏的帖子（分页）。 */
export function listForumFavorites(
  page = 1,
  pageSize = 20,
): Promise<{ items: ForumTopicDto[]; total: number; page: number; page_size: number }> {
  const qs = new URLSearchParams()
  qs.set('page', String(page))
  qs.set('page_size', String(pageSize))
  return request<{ items: ForumTopicDto[]; total: number; page: number; page_size: number }>(
    `/api/forum/favorites?${qs.toString()}`,
  )
}

/** 上传帖子内嵌图片（PNG/JPEG/WebP，≤5MB），返回可写进 Markdown 的公开 URL。 */
export async function uploadForumImage(file: File): Promise<{ url: string }> {
  const form = new FormData()
  form.append('file', file)
  let res: Response
  try {
    res = await fetch(`${getServerBase()}/api/forum/images`, {
      method: 'POST',
      headers: authHeaders(),
      body: form,
      signal: AbortSignal.timeout(30000),
    })
  } catch {
    throw new NetworkError()
  }
  return parseResponse<{ url: string }>(res)
}

/** 余额刷新的序号：只接受最新一次请求的结果，避免旧响应把新余额覆盖回去 */
let refreshSequence = 0

/**
 * 任务进入终态后重新拉取余额：退款、补扣、结算都会改余额，
 * 只靠提交时返回的 credits_left 会让顶栏数字停在旧值。
 *
 * 丢弃规则（任何一条命中都返回 null，调用方保持原值）：
 * - 请求失败（掉线、退出登录导致 401）；
 * - 期间切换了账号（token 变了）或切换了服务器地址；
 * - 期间又发起了更新的刷新（本次已是过期结果）。
 */
export interface BalanceSnapshot {
  credits: number
  freeCredits: number
  freeWallet: FreeWalletDto | null
}

export async function refreshBalances(): Promise<BalanceSnapshot | null> {
  const token = localStorage.getItem('huabu_token')
  const server = getServerBase()
  const seq = ++refreshSequence
  try {
    const user = await me()
    if (seq !== refreshSequence) return null
    if (localStorage.getItem('huabu_token') !== token) return null
    if (getServerBase() !== server) return null
    return {
      credits: user.credits,
      freeCredits: user.free_credits ?? 0,
      freeWallet: user.free_wallet ?? null,
    }
  } catch {
    return null
  }
}

export async function refreshCredits(): Promise<number | null> {
  const token = localStorage.getItem('huabu_token')
  const server = getServerBase()
  const seq = ++refreshSequence
  try {
    const user = await me()
    if (seq !== refreshSequence) return null
    if (localStorage.getItem('huabu_token') !== token) return null
    if (getServerBase() !== server) return null
    return user.credits
  } catch {
    return null
  }
}

// ---------- 画布 ----------

export interface Project {
  id: string
  name: string
  folder: string
  coverAssetId?: string | null
}

interface ProjectDto {
  id: string
  name: string
  folder: string
  cover_asset_id?: string | null
}

function toProject(dto: ProjectDto): Project {
  const project: Project = { id: dto.id, name: dto.name, folder: dto.folder }
  if (dto.cover_asset_id !== undefined) project.coverAssetId = dto.cover_asset_id
  return project
}

export interface ResultVersionDto {
  asset_id: string
  task_id?: string | null
  created_at?: number | string | null
}

export interface CanvasNodeDto {
  id: string
  kind: string
  title: string
  x: number
  y: number
  status: string
  params: Record<string, unknown>
  asset_id?: string | null
  result_versions?: ResultVersionDto[] | null
  selected_asset_id?: string | null
  /** 服务端仍在跑的生成任务（pending/running）。刷新后靠它恢复轮询 */
  task_id?: string | null
  /** 该节点最近一次完成任务的结算摘要（服务端只读字段） */
  billing?: TaskBillingDto | null
}

export interface CanvasEdgeDto {
  id: string
  source: string
  target: string
}

export interface CanvasGroupDto {
  id: string
  name: string
  x: number
  y: number
  w: number
  h: number
  member_ids?: string[]
}

export interface CanvasState {
  canvas_id: string
  name: string
  version: number
  viewport: Record<string, unknown>
  nodes: CanvasNodeDto[]
  edges: CanvasEdgeDto[]
  groups?: CanvasGroupDto[]
}

export async function listProjects(): Promise<Project[]> {
  const projects = await request<ProjectDto[]>('/api/projects')
  return projects.map(toProject)
}

export async function createProject(name: string): Promise<Project> {
  const project = await request<ProjectDto>('/api/projects', {
    method: 'POST',
    body: JSON.stringify({ name }),
  })
  return toProject(project)
}

export async function setProjectFolder(projectId: string, folder: string): Promise<Project> {
  const project = await request<ProjectDto>(`/api/projects/${encodeURIComponent(projectId)}/folder`, {
    method: 'PUT',
    body: JSON.stringify({ folder }),
  })
  return toProject(project)
}

export async function copyProject(projectId: string): Promise<Project> {
  const project = await request<ProjectDto>(`/api/projects/${encodeURIComponent(projectId)}/copy`, {
    method: 'POST',
  })
  return toProject(project)
}

export interface CanvasSummary {
  id: string
  name: string
}

export function listCanvases(projectId: string) {
  return request<CanvasSummary[]>(`/api/projects/${projectId}/canvases`)
}

export function makeCanvas(projectId: string, name: string) {
  return request<CanvasSummary>(`/api/projects/${projectId}/canvases`, {
    method: 'POST',
    body: JSON.stringify({ name }),
  })
}

export function deleteProject(projectId: string) {
  return request<void>(`/api/projects/${projectId}`, { method: 'DELETE' })
}

export function getProjectCanvas(projectId: string) {
  return request<CanvasState>(`/api/projects/${projectId}/canvas`)
}

export function renameCanvas(canvasId: string, name: string) {
  return request<CanvasSummary>(`/api/canvases/${canvasId}`, {
    method: 'PATCH',
    body: JSON.stringify({ name }),
  })
}

export function deleteCanvas(canvasId: string) {
  return request<void>(`/api/canvases/${canvasId}`, { method: 'DELETE' })
}

export function getCanvas(canvasId: string) {
  return request<CanvasState>(`/api/canvases/${canvasId}`)
}

export function saveCanvas(
  canvasId: string,
  body: {
    viewport: unknown
    nodes: unknown[]
    edges: unknown[]
    groups?: unknown[]
    version?: number
  },
) {
  return request<CanvasState>(`/api/canvases/${canvasId}`, {
    method: 'PUT',
    body: JSON.stringify(body),
  })
}

// ---------- 生成 ----------

export interface ModelDto {
  /** 上架记录唯一标识：同一模型 ID 可在多个供应商下各有一条 */
  uid?: string
  id: string
  provider: string
  provider_name?: string | null
  display_name: string
  kind: string
  credit_rate: number
  supports_reference: boolean
  /** 多模态读图：文本节点连了图片后，只有这类模型能选 */
  supports_image_input?: boolean
  /** TTS 可用音色；非音频模型为空 */
  voices?: { id: string; label: string }[]
  /** 免费通道：按次扣免费积分，不扣付费钱包 */
  is_free?: boolean
  free_credit_rate?: number
  /**
   * 服务端计价单位：per_image / per_second / per_1m_token / per_1k_char / per_call。
   * 缺失时不得假定为固定价（按量文本要靠它识别）。
   */
  cost_unit?: string
  /** R90：模型支持的生成参数；缺省时客户端用通用默认档 */
  supported_params?: {
    ratios?: string[]
    resolutions?: number[]
    durations?: number[]
  } | null
}

export function listModels() {
  return request<ModelDto[]>('/api/models')
}

export interface GenerateResult {
  task_id: string
  /** 本次走的钱包 */
  wallet?: 'paid' | 'free'
  credit_cost: number
  credits_left: number
  free_credits_left?: number
}

export function generate(
  nodeId: string,
  modelId: string,
  prompt: string,
  referenceAssetIds: string[] = [],
  size = '1024x1024',
  voice?: string,
  duration = 0,
) {
  return request<GenerateResult>(
    `/api/nodes/${nodeId}/generate`,
    {
      method: 'POST',
      body: JSON.stringify({
        model_id: modelId,
        prompt,
        size,
        reference_asset_ids: referenceAssetIds,
        duration,
        ...(voice ? { voice } : {}),
      }),
    },
    30000,
  )
}

export type OperatorSpec = {
  key: string
  label: string
  credit_rate: number
}

export async function listOperators(): Promise<OperatorSpec[]> {
  return request<OperatorSpec[]>('/api/operators')
}

export function operate(nodeId: string, operation: string, sourceNodeId: string) {
  return request<GenerateResult>(
    `/api/nodes/${nodeId}/operate`,
    { method: 'POST', body: JSON.stringify({ operation, source_node_id: sourceNodeId }) },
    30000,
  )
}

/** 文本任务的结算摘要。金额都是积分，服务端计算，客户端只读。 */
export interface TaskBillingDto {
  version: number
  /** metered=按 token，fixed=固定价，free=免费，legacy=无快照 */
  mode: string
  /** settled/refunded/charged_extra/uncollected/usage_unavailable/fixed/free/legacy/failed_refunded */
  settlement: string
  prepaid: number
  /** 按用量算出的实价；用量不可用时为 null */
  actual: number | null
  /** 实际净扣（与账本一致） */
  charged: number
  /** 历史字段：旧策略的"未收差额"；新结算恒为 0（欠款看 charged 与账户余额） */
  uncollected: number
  refunded: number
  extra_charged: number
  input_tokens: number | null
  output_tokens: number | null
  warning: string | null
}

export interface TaskDto {
  id: string
  status: string
  error_code: string | null
  error_message: string | null
  asset_id: string | null
  credit_cost: number
  billing?: TaskBillingDto | null
}

export function getTask(taskId: string) {
  return request<TaskDto>(`/api/tasks/${taskId}`)
}

export interface CancelTaskResult {
  ok: boolean
  task_id: string
  /** 取消后落到的终态（服务端按 failed + error_code=cancelled_by_user 记账） */
  status: string
  error_code: string
  /** 本次退回的预扣积分；为 0 或不给时不谈退款 */
  refunded?: number
}

/**
 * 取消一条**还没提交给上游**的任务。
 *
 * 服务端契约（`POST /api/tasks/{id}/cancel`）：
 * - 200 → 已取消，`refunded` 是退回的预扣积分；
 * - 409 `task_already_submitted` → 已经交给上游，取消不了，会正常结算；
 * - 409 `task_not_cancellable` → 任务已结束（含重复取消）；
 * - 404 → 任务不存在或不属于当前用户。
 *
 * 错误码落在 `ApiError.code` 上：`parseResponse` 读的是响应体**顶层**的 `code`，
 * 正好对齐 `main.py` 把 `HTTPException(detail=dict)` 直接展开的惯例
 * （所以不要写 `r.json()["detail"]["code"]`）。
 */
export function cancelTask(taskId: string) {
  return request<CancelTaskResult>(`/api/tasks/${taskId}/cancel`, { method: 'POST' })
}

// ---------- 任务中心：本人历史（只读） ----------

/** 真实存在的四个任务状态；服务端不返回 cancelled（也不虚构） */
export type TaskHistoryStatus = 'pending' | 'running' | 'succeeded' | 'failed'

export interface TaskHistoryTarget {
  /** 项目/画布当前仍属于本人且未软删时才有值 */
  project_id: string | null
  project_name: string | null
  canvas_name: string | null
  canvas_available: boolean
  /** 还要求节点的 canvas_id 与任务记录一致：节点被移走不算可定位 */
  node_available: boolean
}

export interface TaskHistoryResult {
  asset_id: string
  kind: string
  /** 文件仍在磁盘上；false 时不给下载按钮 */
  available: boolean
}

export interface TaskHistoryChargeEntry {
  wallet: string
  /** 免费额度按日期桶分行；付费行为 null */
  bucket: string | null
  debited: number
  refunded: number
  /** debited - refunded，保留真实符号（可能为负） */
  net: number
}

export interface TaskHistoryCharges {
  /** false = 没有账本行（不是"扣了 0"） */
  has_records: boolean
  entries: TaskHistoryChargeEntry[]
}

export interface TaskHistoryItem {
  id: string
  model_id: string
  wallet: string
  status: TaskHistoryStatus | string
  phase: string
  created_at: string
  started_at: string | null
  finished_at: string | null
  canvas_id: string
  node_id: string
  error_code: string | null
  /** 服务端映射过的安全文案（不是供应商原文） */
  error_message: string | null
  target: TaskHistoryTarget
  result: TaskHistoryResult | null
  charges: TaskHistoryCharges
}

export interface TaskHistoryPage {
  items: TaskHistoryItem[]
  next_cursor: string | null
}

export interface TaskHistoryQuery {
  limit?: number
  status?: TaskHistoryStatus
  cursor?: string
}

/**
 * 当前用户自己的任务历史（服务端已强制本人的 user_id，客户端不传用户参数）。
 *
 * 只带真正有值的参数：没有 status 就不带 status，没有 cursor 就不带 cursor
 * （空串会被服务端当成非法值）。
 */
export function listTaskHistory(query: TaskHistoryQuery = {}): Promise<TaskHistoryPage> {
  const params = new URLSearchParams()
  if (typeof query.limit === 'number') params.set('limit', String(query.limit))
  if (query.status) params.set('status', query.status)
  if (query.cursor) params.set('cursor', query.cursor)
  const search = params.toString()
  return request<TaskHistoryPage>(`/api/tasks${search ? `?${search}` : ''}`)
}

/**
 * 取「本地案例」的封面/成片（带鉴权，转 blob URL）。
 *
 * 服务端把本地案例的 cover_url/final_output 写成相对路径 ``/api/cases/local:<id>/cover``：
 * 它由案例库代理、**要求登录**（访问控制按"这条案例是否已通过审核"判，不看素材归属）。
 * 所以 ``<img src>`` 不能直接用——裸 img 请求不带 Authorization，只会拿到 401。
 * 外部构建产物的封面是 https 绝对地址，不走这里（见 ``useCaseMediaUrl``）。
 */
export async function fetchCaseMediaBlob(path: string): Promise<string> {
  const res = await fetch(`${getServerBase()}${path}`, { headers: authHeaders() })
  if (!res.ok) throw new ApiError('case_media_failed', '案例素材加载失败', res.status)
  const blob = await res.blob()
  return URL.createObjectURL(blob)
}

export async function fetchAssetBlob(assetId: string): Promise<string> {
  const res = await fetch(`${getServerBase()}/api/assets/${assetId}`, { headers: authHeaders() })
  if (!res.ok) throw new ApiError('asset_failed', '素材加载失败', res.status)
  const blob = await res.blob()
  return URL.createObjectURL(blob)
}

/**
 * 取素材的原始 Blob（带 auth 的请求在宿主侧完成）。
 *
 * 内置工作台（图像/视频编辑台）只接收页面内 Blob，不接收 URL：
 * iframe 里不许出现带 token 的地址，所以走这个函数而不是 fetchAssetBlob 的 blob URL。
 *
 * **必须带超时**：这是全站唯一"服务端不返回就当机 forever"的读路径 —— 裸 `fetch`
 * 没有 signal 时，视频/大图不回来，调用方会永久停在 loading（拉片弹窗「正在加载
 * 视频画面…」就是这一条，见 `docs/verification/ux-walkthrough-2026-11-15.md` §1.6）。
 * 超时抛 `RequestTimeoutError`，文案与 Agent 的素材删除/恢复同源，**不说"失败"**。
 */
export async function fetchAssetBlobData(
  assetId: string,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<{ blob: Blob; mime: string; name: string }> {
  const timeoutMs = options?.timeoutMs ?? REQUEST_TIMEOUT_MS
  // 自建 controller 而不是 AbortSignal.timeout()：要区分"我们的超时"和"调用方主动取消"，
  // 前者是 `RequestTimeoutError`（结果未知），后者必须原样抛 AbortError，不能混为一谈。
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  const forwardAbort = () => controller.abort()
  options?.signal?.addEventListener('abort', forwardAbort, { once: true })
  try {
    const res = await fetch(`${getServerBase()}/api/assets/${assetId}`, {
      headers: authHeaders(),
      signal: controller.signal,
    })
    if (!res.ok) throw new ApiError('asset_failed', '素材加载失败', res.status)
    const mime = res.headers.get('content-type')?.split(';')[0]?.trim() || 'application/octet-stream'
    const blob = await res.blob()
    return { blob, mime, name: assetId }
  } catch (error) {
    // 超时是"结果未知"，不是"失败"：body 可能已经传完一半，服务端也没记录过这次读
    if (timedOut) throw new RequestTimeoutError(timeoutMs, '素材下载')
    throw error
  } finally {
    clearTimeout(timer)
    options?.signal?.removeEventListener('abort', forwardAbort)
  }
}

const resultText = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0

function resultCreatedAt(value: unknown): number | undefined {
  if (typeof value !== 'number' && !(typeof value === 'string' && value)) return undefined
  const timestamp = typeof value === 'number' ? value : Date.parse(value)
  const time = new Date(timestamp).getTime()
  return Number.isFinite(time) ? time : undefined
}

export function resultVersionsToDto(
  versions: readonly NodeResultVersion[] | undefined,
): ResultVersionDto[] {
  if (!Array.isArray(versions)) return []
  const seen = new Set<string>()
  const result: ResultVersionDto[] = []
  for (const version of versions) {
    if (!version || !resultText(version.assetId) || seen.has(version.assetId)) continue
    seen.add(version.assetId)
    const createdAt = resultCreatedAt(version.createdAt)
    result.push({
      asset_id: version.assetId,
      ...(resultText(version.taskId) ? { task_id: version.taskId } : {}),
      ...(createdAt !== undefined ? { created_at: new Date(createdAt).toISOString() } : {}),
    })
  }
  return result
}

export function resultDataFromDto(
  node: Pick<CanvasNodeDto, 'asset_id'>
    & Partial<Pick<CanvasNodeDto, 'params' | 'result_versions' | 'selected_asset_id'>>,
): Pick<CanvasNodeData, 'assetId' | 'resultVersions'> {
  const params = node.params && typeof node.params === 'object' && !Array.isArray(node.params)
    ? node.params
    : {}
  const versions: NodeResultVersion[] = []
  const seen = new Set<string>()
  const rawVersions = (params.result_versions ?? node.result_versions) as unknown
  if (Array.isArray(rawVersions)) {
    for (const raw of rawVersions) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
      const value = raw as Record<string, unknown>
      const assetId = value.asset_id
      if (!resultText(assetId) || seen.has(assetId)) continue
      seen.add(assetId)
      const createdAt = resultCreatedAt(value.created_at)
      versions.push({
        assetId,
        ...(resultText(value.task_id) ? { taskId: value.task_id } : {}),
        ...(createdAt !== undefined ? { createdAt } : {}),
      })
    }
  }

  const topAssetId = resultText(node.asset_id) ? node.asset_id : undefined
  const topIsNew = Boolean(topAssetId && !seen.has(topAssetId))
  if (topAssetId && topIsNew) {
    versions.push({ assetId: topAssetId })
    seen.add(topAssetId)
  }
  const rawSelected = params.selected_asset_id ?? node.selected_asset_id
  const selected = resultText(rawSelected) ? rawSelected : undefined
  const assetId = !topIsNew && selected && seen.has(selected)
    ? selected
    : topAssetId ?? versions[versions.length - 1]?.assetId
  return {
    assetId,
    resultVersions: versions.length > 0 ? versions : undefined,
  }
}

export function nodeDataToDto(id: string, position: { x: number; y: number }, data: CanvasNodeData) {
  const savedVersions = resultVersionsToDto(data.resultVersions)
  const resultVersions = data.resultVersions === undefined && data.assetId
    && !savedVersions.some((version) => version.asset_id === data.assetId)
    ? [...savedVersions, { asset_id: data.assetId }]
    : savedVersions
  return {
    id,
    kind: data.kind,
    title: data.title,
    x: position.x,
    y: position.y,
    status: data.status,
    params: {
      prompt: data.prompt ?? '',
      model_id: data.modelId,
      voice: data.voice,
      ref_asset_ids: data.refAssetIds,
      // R90：比例/分辨率/时长持久化进节点参数（服务端按需读取，文本/音频忽略）
      ratio: data.ratio,
      resolution: data.resolution,
      duration: data.duration,
      result_versions: resultVersions,
      selected_asset_id: data.assetId ?? null,
    },
    asset_id: data.assetId ?? null,
  }
}

// ---------- 计费：套餐 / 上传截图 / 充值工单 ----------

export interface RechargePlan {
  credits: number
  cny: number
  label: string
  bonus: number
}

export interface PaymentMethod {
  type: string
  label: string
  account: string
}

export interface BillingInfo {
  plans: RechargePlan[]
  payment: { methods: PaymentMethod[]; note: string }
}

export interface RechargeRecord {
  id: string
  amount_cny: number
  credits: number
  status: string
  reject_reason: string | null
  created_at: string
  handled_at: string | null
}

export const getBillingInfo = () => request<BillingInfo>('/api/billing/plans')

export async function uploadReceipt(file: File): Promise<{ screenshot_key: string }> {
  const form = new FormData()
  form.append('file', file)
  const res = await fetch(`${getServerBase()}/api/billing/upload-receipt`, {
    method: 'POST',
    headers: authHeaders(),
    body: form,
  })
  if (!res.ok) {
    let msg = '上传失败'
    try {
      const body = await res.json()
      msg = body.message ?? msg
    } catch {
      /* 忽略解析失败 */
    }
    throw new ApiError('upload_failed', msg, res.status)
  }
  return res.json()
}

export const submitRecharge = (body: {
  amount_cny: number
  credits: number
  screenshot_key?: string
  note?: string
}) => request<{ id: string; status: string }>('/api/billing/recharge', {
  method: 'POST',
  body: JSON.stringify(body),
})

export const getMyRecharges = () => request<RechargeRecord[]>('/api/billing/recharges')

// ---------- 用户上传 ----------

export interface UploadResult {
  asset_id: string
  kind: string
  mime: string
  bytes: number
  filename: string
}

async function uploadFile(path: string, file: File): Promise<UploadResult> {
  const form = new FormData()
  form.append('file', file)
  const res = await fetch(`${getServerBase()}${path}`, {
    method: 'POST',
    headers: authHeaders(),
    body: form,
  })
  if (!res.ok) {
    let msg = '上传失败'
    try {
      const body = await res.json()
      msg = body.message ?? msg
    } catch {
      /* 忽略解析失败 */
    }
    throw new ApiError('upload_failed', msg, res.status)
  }
  return res.json()
}

/** 上传音频用于语音识别（只接受 mp3 / wav） */
export const uploadAudio = (file: File) => uploadFile('/api/upload/audio', file)

/** 上传图片作为图生图参考 */
export const uploadImage = (file: File) => uploadFile('/api/upload/image', file)

/**
 * 上传视频素材 / 回存视频剪辑台的导出产物。
 *
 * 服务端会校验 MIME 白名单、体积上限和文件魔数（mp4/mov/webm 容器），
 * 返回的 asset_id 是**新素材**——回存不许覆盖原素材，由调用方保证。
 */
export const uploadVideo = (file: File) => uploadFile('/api/upload/video', file)

/** 客户端产出的文本素材（浏览器端语音识别的转写结果）。字段名与上传端点一致。 */
export interface TextAssetResult {
  asset_id: string
  kind: 'text'
  mime: string
  bytes: number
}

/**
 * 把一段文本存成服务端素材，返回 `asset_id`——调用方把它写到节点的
 * `data.assetId` 上，下游（`canvas/inputs.ts` → `referenceIds` →
 * `worker._load_references`）就按这个 id 取内容，与付费转写产出的素材完全同路。
 *
 * 为什么必须有它：画布上的"内容"只有 `assetId` 这一个指针，`CanvasNodeData`
 * 没有 `text` 字段，客户端也没有别的手段建素材。浏览器端识别出来的转写
 * 不经过这个端点就无处可去。
 *
 * 服务端上限 256 KiB（按 UTF-8 字节算），空/纯空白直接 400。
 */
export const createTextAsset = (text: string) =>
  request<TextAssetResult>('/api/assets/text', {
    method: 'POST',
    body: JSON.stringify({ text }),
  })

// ---------- 素材库 ----------

export interface LibraryItem {
  id: string
  kind: string
  mime: string
  bytes: number
  created_at: string
  label: string
  tags: string[]
  rating: number
  rating_count: number
}

/** 旧接口：最近 100 条，保持原样给旧选择器用，不要改它的语义 */
export const listLibrary = (kind?: 'image' | 'audio' | 'video') =>
  request<LibraryItem[]>(`/api/library${kind ? `?kind=${kind}` : ''}`)

/**
 * 解析服务端返回的时间戳，统一成 UTC 毫秒；解析不了返回 undefined。
 *
 * 列类型是带时区的 UTC，但 SQLite 读回时会丢掉时区信息：开发库返回的是「裸 UTC」
 * （2026-11-27T21:12:15.842860），PostgreSQL 返回的带时区后缀。裸时间戳直接交给
 * `Date.parse` 会被当成本地时间（东八区差 8 小时），任何"和客户端时钟比较"的逻辑都会错。
 */
export function serverTimestampMs(value: unknown): number | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined
  const text = value.trim()
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)
  // 只有「日期+时间」且没有时区后缀的才补 Z：纯日期（2026-11-28）本来就按 UTC 解析
  const normalized = !hasZone && /T\d{2}:\d{2}/i.test(text) ? `${text}Z` : text
  const ms = Date.parse(normalized)
  return Number.isFinite(ms) ? ms : undefined
}

/** 给素材/产物打分（1–5，幂等更新） */
export const rateAsset = (assetId: string, score: number) =>
  request<{ rating: number; rating_count: number }>(`/api/library/${encodeURIComponent(assetId)}/rate`, {
    method: 'POST',
    body: JSON.stringify({ score }),
  })

// ---------- 插件 API Key（个人中心「Agent 接入」） ----------
// 契约：签发幂等（已有同名 key 时 created:false 且不回明文），明文只在 created:true 那一次返回；
// 之后任何接口（含列表、轮换）都只能拿到 prefix 这类元信息。

export interface PluginKeyMeta {
  /** 吊销要用它；服务端只给 prefix 没给 id 时是空串，界面上会禁用吊销 */
  id: string
  prefix: string
  created_at?: string | null
  last_used_at?: string | null
}

export interface PluginKeyIssueResult {
  /** true = 这次真的新建了 key，此时 key 才有明文（只此一次） */
  created: boolean
  /** 明文；没有就是 null。调用方只许放内存，不许写 localStorage */
  key: string | null
  meta: PluginKeyMeta | null
}

const isPluginKeyMeta = (value: PluginKeyMeta | null): value is PluginKeyMeta => value !== null

function normalizePluginKeyMeta(raw: unknown): PluginKeyMeta | null {
  if (!raw || typeof raw !== 'object') return null
  const row = raw as Record<string, unknown>
  const prefix = typeof row.prefix === 'string' ? row.prefix : ''
  const id =
    typeof row.id === 'string' ? row.id : typeof row.key_id === 'string' ? row.key_id : ''
  if (!id && !prefix) return null
  return {
    id,
    prefix,
    created_at: typeof row.created_at === 'string' ? row.created_at : null,
    last_used_at: typeof row.last_used_at === 'string' ? row.last_used_at : null,
  }
}

/** 列表接口可能回数组、也可能回 {items}/keys/api_keys 包裹，或者干脆回单个元信息 */
function normalizePluginKeyList(raw: unknown): PluginKeyMeta[] {
  if (Array.isArray(raw)) return raw.map(normalizePluginKeyMeta).filter(isPluginKeyMeta)
  if (!raw || typeof raw !== 'object') return []
  const row = raw as Record<string, unknown>
  const bucket = row.items ?? row.keys ?? row.api_keys ?? null
  if (Array.isArray(bucket)) return bucket.map(normalizePluginKeyMeta).filter(isPluginKeyMeta)
  const single = normalizePluginKeyMeta(row)
  return single ? [single] : []
}

function normalizePluginKeyIssue(raw: unknown): PluginKeyIssueResult {
  const row = (raw ?? {}) as Record<string, unknown>
  return {
    created: row.created === true,
    key: typeof row.key === 'string' && row.key ? row.key : null,
    meta: normalizePluginKeyMeta(row),
  }
}

/** 当前账号的 key 元信息（永远没有明文） */
export const listPluginKeys = async (): Promise<PluginKeyMeta[]> =>
  normalizePluginKeyList(await request<unknown>('/api/me/api-key'))

/** 幂等签发：已有同名 key 时 created:false，不返回明文 */
export const issuePluginKey = async (): Promise<PluginKeyIssueResult> =>
  normalizePluginKeyIssue(await request<unknown>('/api/me/api-key', { method: 'POST' }))

/** 轮换：旧 key 立即失效，明文只回这一次 */
export const rotatePluginKey = async (): Promise<PluginKeyIssueResult> =>
  normalizePluginKeyIssue(await request<unknown>('/api/me/api-key/rotate', { method: 'POST' }))

/** 吊销：删掉这把 key，用它的 AI 助手全部失效 */
export const revokePluginKey = async (id: string): Promise<void> => {
  await request<unknown>(`/api/me/api-key/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

// ---------- 项目协作者 ----------

export interface Collaborator {
  user_id: string
  account: string
}

export const listCollaborators = (projectId: string) =>
  request<Collaborator[]>(`/api/projects/${encodeURIComponent(projectId)}/collaborators`)

export const addCollaborator = (projectId: string, account: string) =>
  request<Collaborator>(`/api/projects/${encodeURIComponent(projectId)}/collaborators`, {
    method: 'POST',
    body: JSON.stringify({ account }),
  })

export const removeCollaborator = (projectId: string, userId: string) =>
  request<void>(
    `/api/projects/${encodeURIComponent(projectId)}/collaborators/${encodeURIComponent(userId)}`,
    { method: 'DELETE' },
  )

// ---------- 视频剪辑（FilmCraft 快捷剪辑）----------

export interface ClipResult {
  asset_id: string
  kind: string
  mime: string
  bytes: number
  filename: string
}

export const clipVideoAsset = (assetId: string, start: number, end: number) =>
  request<ClipResult>(`/api/upload/assets/${encodeURIComponent(assetId)}/clip`, {
    method: 'POST',
    body: JSON.stringify({ start, end }),
  })

export type LibraryKind = 'image' | 'audio' | 'video'

/** 素材中心的分页响应：items 与旧接口同构，另带 total/page/page_size */
export interface LibraryCatalogPage {
  items: LibraryItem[]
  total: number
  page: number
  page_size: number
}

export interface LibraryCatalogQuery {
  kind?: LibraryKind
  /** 按文件名搜索（字面子串，服务端把 % / _ 当普通字符） */
  q?: string
  /** 按素材标签字面子串筛选 */
  tag?: string
  page?: number
  page_size?: number
}

/** 素材中心一页的数量（与服务端默认值一致） */
export const LIBRARY_PAGE_SIZE = 24

/**
 * 素材中心目录：当前账号自己的图片/音频/视频，分页 + 文件名搜索。
 *
 * 搜索串按原样交给服务端（`URLSearchParams` 只做 URL 编码），**不**做 LIKE 通配，
 * 用户在输入框里打 `%` 就该只匹配真的含 `%` 的文件名。
 * 服务器返回的 page/page_size 可能与请求不同（例如服务端夹紧），调用方应以响应为准。
 */
export const fetchLibraryCatalog = (query: LibraryCatalogQuery = {}) => {
  const params = new URLSearchParams()
  if (query.kind) params.set('kind', query.kind)
  const keyword = (query.q ?? '').trim()
  if (keyword) params.set('q', keyword)
  const tag = (query.tag ?? '').trim()
  if (tag) params.set('tag', tag)
  params.set('page', String(query.page ?? 1))
  params.set('page_size', String(query.page_size ?? LIBRARY_PAGE_SIZE))
  return request<LibraryCatalogPage>(`/api/library/catalog?${params.toString()}`)
}

export const listAssetTags = () => request<string[]>('/api/library/tags')

export const updateAssetTags = (assetId: string, tags: string[]) =>
  request<{ tags: string[] }>(`/api/library/${encodeURIComponent(assetId)}/tags`, {
    method: 'PUT',
    body: JSON.stringify({ tags }),
  })

/** 重命名素材：只改显示名（filename），storage_key 与文件不动 */
export const renameAsset = (assetId: string, filename: string) =>
  request<{ id: string; label: string }>(`/api/library/${encodeURIComponent(assetId)}/rename`, {
    method: 'PATCH',
    body: JSON.stringify({ filename }),
  })

/** 批量删除中被挡下的素材（被画布/运行中任务引用） */
export interface BatchDeleteBlocked {
  asset_id: string
  label: string
  code: string
  message: string
}

export interface BatchDeleteResult {
  deleted: number
  skipped: number
  blocked: BatchDeleteBlocked[]
}

/** 批量删除素材：逐条走属主 + 引用检查，被占用的单独报 blocked */
export const batchDeleteAssets = (assetIds: string[]) =>
  request<BatchDeleteResult>('/api/library/batch-delete', {
    method: 'POST',
    body: JSON.stringify({ asset_ids: assetIds }),
  })

/** 批量打标签（整体替换，与单条 tags 语义一致；空数组 = 清空） */
export const batchTagAssets = (assetIds: string[], tags: string[]) =>
  request<{ updated: number; skipped: number }>('/api/library/batch-tags', {
    method: 'POST',
    body: JSON.stringify({ asset_ids: assetIds, tags }),
  })

/** 项目级批量导出：返回 ZIP blob（调用方负责触发下载） */
export async function exportProject(projectId: string): Promise<Blob> {
  const res = await fetch(
    `${getServerBase()}/api/export/projects/${encodeURIComponent(projectId)}/export`,
    { method: 'POST', headers: authHeaders() },
  )
  if (!res.ok) {
    let message = '导出失败，请稍后重试'
    try {
      const body = (await res.json()) as { message?: unknown }
      if (typeof body?.message === 'string' && body.message.trim()) message = body.message
    } catch {
      /* 网关错误页是 HTML */
    }
    throw new Error(message)
  }
  return res.blob()
}

// ---------- 批量生产（待生成节点）----------

export interface PendingNode {
  node_id: string
  canvas_id: string
  kind: string
  title: string
  model_id: string
  prompt: string
  voice?: string | null
  ref_asset_ids: string[]
}

export const fetchPendingNodes = (projectId: string) =>
  request<{ items: PendingNode[]; total: number }>(
    `/api/projects/${encodeURIComponent(projectId)}/pending-nodes`,
  )

// ---------- 活动 / 比赛 ----------

export interface EventItem {
  id: string
  name: string
  description: string
  cover_asset_id: string | null
  start_at: string
  end_at: string
  status: string
  entry_count: number
}

export interface EventEntry {
  id: string
  project_id: string
  project_name: string
  author: string
  created_at: string
}

export const fetchEvents = () => request<EventItem[]>('/api/events')

export const fetchEvent = (id: string) =>
  request<EventItem>(`/api/events/${encodeURIComponent(id)}`)

export const enterEvent = (eventId: string, projectId: string) =>
  request<EventEntry>(`/api/events/${encodeURIComponent(eventId)}/enter`, {
    method: 'POST',
    body: JSON.stringify({ project_id: projectId }),
  })

export const fetchEventEntries = (eventId: string) =>
  request<EventEntry[]>(`/api/events/${encodeURIComponent(eventId)}/entries`)

// ---------- 课程 / 学院 ----------

export interface CourseItem {
  id: string
  category: string
  title: string
  description: string
  cover_asset_id: string | null
}

export interface CourseDetail extends CourseItem {
  body: string
}

export const fetchCourses = (category?: string) =>
  request<CourseItem[]>(`/api/courses${category ? `?category=${encodeURIComponent(category)}` : ''}`)

export const fetchCourse = (id: string) =>
  request<CourseDetail>(`/api/courses/${encodeURIComponent(id)}`)

// ---------- 举报 ----------

export const reportProject = (targetId: string, reason: string) =>
  request<{ id: string; status: string }>('/api/reports', {
    method: 'POST',
    body: JSON.stringify({ target_type: 'project', target_id: targetId, reason }),
  })

// ---------- 音色收藏 ----------

export interface VoiceFavoriteItem {
  voice_id: string
  voice_label: string
  created_at: string
}

export const favoriteVoice = (voiceId: string, voiceLabel: string) =>
  request<{ voice_id: string }>('/api/voices/favorites', {
    method: 'POST',
    body: JSON.stringify({ voice_id: voiceId, voice_label: voiceLabel }),
  })

export const unfavoriteVoice = (voiceId: string) =>
  request<void>(`/api/voices/favorites/${encodeURIComponent(voiceId)}`, { method: 'DELETE' })

export const fetchVoiceFavorites = () =>
  request<VoiceFavoriteItem[]>('/api/voices/favorites')

export interface OwnedAssetMeta {
  id: string
  kind: string
}

/**
 * 批量确认素材归属：只返回当前用户自己拥有且文件仍存在的 id（含 text 产物）。
 *
 * 后端单批上限 500；调用方负责分批（见 `store/assetOwnership.ts`）。
 * 响应里省略的 id 表示"不归你 / 文件已丢"，调用方必须按不可信处理。
 */
export const validateAssets = (assetIds: string[]) =>
  request<{ assets: OwnedAssetMeta[] }>('/api/library/validate-assets', {
    method: 'POST',
    body: JSON.stringify({ asset_ids: assetIds }),
  }).then((body) => body?.assets ?? [])

export const deleteLibraryItem = (id: string) =>
  request<void>(`/api/library/${id}`, { method: 'DELETE' })

// ---------- 画布 Agent ----------

export interface AgentOperation {
  op: string
  [key: string]: unknown
}

export interface AgentReply {
  reply: string
  operations: AgentOperation[]
  raw: string | null
  /** 本次对话走的钱包（paid/free） */
  wallet?: 'paid' | 'free'
  /** 结算后的付费余额（可为负＝欠款） */
  paid_credits_left?: number
  /** 结算后的免费余额 */
  free_credits_left?: number
  /** 本次实扣积分 */
  credit_cost?: number
  billing?: TaskBillingDto | null
}

/** AI 自动拆剧本的原始回执：字段一律当 `unknown` 处理，交给 aiSplit 做运行时校验 */
export interface StoryboardSplitDto {
  shots?: unknown
  wallet?: unknown
  paid_credits_left?: unknown
  free_credits_left?: unknown
  credit_cost?: unknown
  billing?: unknown
}

/**
 * AI 自动拆剧本：把脚本+统一设定交给**显式选择的文本模型**，返回 1-12 个镜头。
 *
 * 与旧 `agentChat` 分开是刻意的：它请求/响应都不同（强类型镜头，不是 operations），
 * 服务端也只看 models.uid。这里不做任何校验，调用方（AiStoryboardSplitter）
 * 必须用 `parseAiSplitResponse` 过一遍运行时校验。
 */
export function splitStoryboard(body: {
  script: string
  context?: string
  /** 必须是模型目录里的 uid；服务端不接受非 UUID 或同 id 的其它通道 */
  model_id: string
}) {
  return request<StoryboardSplitDto>(
    '/api/agent/storyboard',
    { method: 'POST', body: JSON.stringify(body) },
    120000, // 拆镜是一次完整文本生成，给足时间
  )
}

export function agentChat(body: {
  message: string
  model_id: string
  history: { role: string; content: string }[]
  nodes: { id: string; kind: string; title: string; prompt?: string }[]
  /** 用户用 @ 明确指定的节点，Agent 会重点参考 */
  referenced_ids?: string[]
  /** 附上的图片 asset id，让多模态模型真的能看到图 */
  image_asset_ids?: string[]
  /**
   * 上一轮 op 的执行结果（画布/素材 op 由前端执行，web_fetch 由服务端执行）。
   * 服务端拼成提示词的一部分回灌给模型，每轮最多 8 条、每条摘要截 2000 字符。
   *
   * 这三个字段必须写进签名：实现是 `JSON.stringify(body)`，多带的字段运行时
   * 其实一直在发，只是签名里看不见，导致调用方要靠断言绕过类型检查。
   */
  tool_results?: { tool: string; op_id?: string; ok: boolean; summary: string }[]
  /** 已经用掉几轮工具（从 0 开始）；服务端 `tool_round >= 2` 后不再给工具 op */
  tool_round?: number
  /** 已经连续追问几轮（从 0 开始）；服务端在第 4 次 ask_user 时丢弃 */
  ask_round?: number
}) {
  return request<AgentReply>(
    '/api/agent/chat',
    { method: 'POST', body: JSON.stringify(body) },
    120000, // 模型要生成完整 JSON，给足时间
  )
}

// ---------- 技能库（来源：用户提供的 LibTV 参考包 templates/skill-templates.json）----------

/**
 * 技能目录一页的默认条数。服务端另有 1..48 的夹紧范围，调用方以响应回显为准。
 */
export const SKILL_PAGE_SIZE = 24

/** 技能落到画布时该建哪种节点：服务端按 resultType 归一，客户端不再二次推断 */
export type SkillNodeKind = 'text' | 'image' | 'video' | 'audio'

/** 列表项：够渲染卡片就好，正文（SKILL.md）不进列表，避免一页拖几兆 */
export interface SkillSummary {
  id: string
  name: string
  description: string
  category: string
  category_label: string
  node_kind: SkillNodeKind
  scenario: string
  cover_url: string
  author: string
  like_count: number
  use_pv: number
  /** 有没有主 SKILL.md 正文；没有时详情只有元数据，界面要如实说明 */
  has_doc: boolean
  /**
   * 分条关系：入口条目这两项是空串，长文档被拆出来的小节才有值。
   *
   * 可选是因为早期响应没有这两个字段——缺省按「不是分条」处理，
   * 界面不必为老数据写分支。
   */
  parent?: string
  /** 分条 token（`A5` / `p1` / `1`），同一入口条目内唯一 */
  part?: string
  /** 搜索命中的小节 token：卡片点进去要落到入口条目并高亮这些小节 */
  matched_parts?: string[]
}

/** 入口条目下的一条分条（详情页里的小节导航项） */
export interface SkillPart {
  id: string
  part: string
  /** 小节标题，已剥掉 `父条目名 · 分条 · ` 前缀 */
  title: string
}

export interface SkillCategory {
  key: string
  label: string
  total: number
}

/** 技能目录的一页：items + 真实 total + 分页回显 + 全量分类计数 */
export interface SkillCatalogPage {
  items: SkillSummary[]
  total: number
  page: number
  page_size: number
  categories: SkillCategory[]
}

/** 详情：列表字段 + 正文 + 输入/输出规格 */
export interface SkillDetail extends SkillSummary {
  version: string
  result_type: number
  input_spec: string
  output_spec: string
  eval_result: string
  /** 主 SKILL.md 正文（Markdown 原文，服务端超长会截断） */
  doc: string
  doc_truncated: boolean
  /** 本条目拆出来的分条（长文档的小节导航）；空表示它不分条 */
  parts?: SkillPart[]
}

/** 技能来源：`liblib` = LibTV 模板，`toonflow` = Toonflow 方法论 */
export type SkillSource = 'liblib' | 'toonflow'

export interface SkillCatalogQuery {
  /** 名称/描述/场景/检索词的字面子串（服务端把 % / _ 当普通字符） */
  q?: string
  /** 来源分段；不传 = 全部（排序仍是全局热度，方法论默认沉在后面） */
  source?: SkillSource
  /** 分类 key；空表示全部 */
  category?: string
  page?: number
  page_size?: number
}

export const fetchSkillCatalog = (query: SkillCatalogQuery = {}) => {
  const params = new URLSearchParams()
  const keyword = (query.q ?? '').trim()
  if (keyword) params.set('q', keyword)
  if (query.category) params.set('category', query.category)
  if (query.source) params.set('source', query.source)
  params.set('page', String(query.page ?? 1))
  params.set('page_size', String(query.page_size ?? SKILL_PAGE_SIZE))
  return request<SkillCatalogPage>(`/api/skills?${params.toString()}`)
}

export const fetchSkillDetail = (id: string) =>
  request<SkillDetail>(`/api/skills/${encodeURIComponent(id)}`)

// ---------- 案例库（来源：参考包 templates/project-templates.json）----------

/** 案例目录一页的默认条数 */
export const CASE_PAGE_SIZE = 24

/** 工作流里的一个节点：画布品类 + 标题 + 预填提示词（不含具体模型） */
export interface CaseWorkflowNode {
  kind: string
  title: string
  prompt: string
}

/** 一条案例的工作流：`edges` 里的数字是 `nodes` 的下标 */
export interface CaseWorkflow {
  note: string
  nodes: CaseWorkflowNode[]
  edges: [number, number][]
}

/** 一条案例（作品参考）：只保留可展示的公开字段，不带原站的推荐埋点 */
export interface CaseSummary {
  id: string
  name: string
  description: string
  cover_url: string
  final_output: string
  author: string
  like_count: number
  tags: string[]
  published_at: string
  /** 有工作流才能「把这条流程放到画布」；没有流程是显式 null */
  workflow?: CaseWorkflow | null
}

export interface CaseTag {
  key: string
  label: string
  total: number
}

export interface CaseCatalogPage {
  items: CaseSummary[]
  total: number
  page: number
  page_size: number
  tags: CaseTag[]
}

export interface CaseCatalogQuery {
  q?: string
  /** 标签 label；空表示全部 */
  tag?: string
  page?: number
  page_size?: number
}

export const fetchCaseCatalog = (query: CaseCatalogQuery = {}) => {
  const params = new URLSearchParams()
  const keyword = (query.q ?? '').trim()
  if (keyword) params.set('q', keyword)
  if (query.tag) params.set('tag', query.tag)
  params.set('page', String(query.page ?? 1))
  params.set('page_size', String(query.page_size ?? CASE_PAGE_SIZE))
  return request<CaseCatalogPage>(`/api/cases?${params.toString()}`)
}

// ---------- 案例发布（把自己画布上跑通的流程发布为案例）----------

/*
 * 契约：`docs/specs/2026-12-02-case-publish.md` §3.1（用户侧三个接口）。
 *
 * 服务端实现与客户端并行开发，**路径与字段按冻结契约写死**：客户端不探测、不降级，
 * 服务端没落地时请求会 404/405，界面上如实报错，不假装成功。
 *
 * 三个接口都要求登录（`request()` 会自动带 `Authorization: Bearer <JWT>`）。
 */

/** 提交状态：审核中 / 已上架 / 未通过 */
export type CaseSubmissionStatus = 'pending' | 'approved' | 'rejected'

/** 发布 / 覆盖请求体（同一画布再次发布即回到 pending） */
export interface CaseSubmissionBody {
  project_id: string
  /** 画布 id（画布表主键的字符串形态） */
  canvas_id: string
  /** 2–64 字 */
  title: string
  /** ≤200 字；空串表示不写简介 */
  description: string
  /** 1–5 个，取值必须来自 `GET /api/cases` 的 `tags[].label` */
  tags: string[]
  /** 封面素材；`null` 时由服务端取画布上第一张图片节点的产物 */
  cover_asset_id: string | null
}

/** 一次发布（`GET /api/cases/submissions/mine` 的一行） */
export interface CaseSubmission {
  id: string
  title: string
  description: string
  tags: string[]
  status: CaseSubmissionStatus
  /** 工作流快照；服务端没给就按"没有流程"处理，不当成空对象 */
  workflow: CaseWorkflow | null
  node_count: number
  created_at: string
  /** 驳回理由；非 rejected 时是空串 */
  reject_reason: string
}

const isCaseSubmissionStatus = (value: unknown): value is CaseSubmissionStatus =>
  value === 'pending' || value === 'approved' || value === 'rejected'

/**
 * 把服务端一行提交收敛成 `CaseSubmission`。
 *
 * 未知状态（服务端以后加新状态）不猜成 pending：直接当解析失败丢掉，
 * 免得把「已下架」之类的新状态渲染成「审核中」误导作者。
 */
function normalizeCaseSubmission(raw: unknown): CaseSubmission | null {
  if (!raw || typeof raw !== 'object') return null
  const row = raw as Record<string, unknown>
  const id = typeof row.id === 'string' ? row.id : ''
  if (!id) return null
  if (!isCaseSubmissionStatus(row.status)) return null
  const tags = Array.isArray(row.tags) ? row.tags.filter((tag): tag is string => typeof tag === 'string') : []
  const workflow = row.workflow && typeof row.workflow === 'object' ? (row.workflow as CaseWorkflow) : null
  const nodes = workflow?.nodes
  return {
    id,
    title: typeof row.title === 'string' ? row.title : '',
    description: typeof row.description === 'string' ? row.description : '',
    tags,
    status: row.status,
    workflow,
    node_count:
      typeof row.node_count === 'number' && Number.isFinite(row.node_count)
        ? row.node_count
        : Array.isArray(nodes)
          ? nodes.length
          : 0,
    created_at: typeof row.created_at === 'string' ? row.created_at : '',
    reject_reason: typeof row.reject_reason === 'string' ? row.reject_reason : '',
  }
}

/** 列表接口可能回裸数组，也可能回 `{items}` 包裹 */
function normalizeCaseSubmissionList(raw: unknown): CaseSubmission[] {
  const bucket = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as Record<string, unknown>).items)
      ? ((raw as Record<string, unknown>).items as unknown[])
      : []
  return bucket
    .map(normalizeCaseSubmission)
    .filter((item): item is CaseSubmission => item !== null)
}

/** 发布 / 覆盖：同一画布再次发布即回到 pending（服务端按 owner+project+canvas 唯一） */
export const publishCaseSubmission = (body: CaseSubmissionBody) =>
  request<CaseSubmission>('/api/cases/submissions', {
    method: 'POST',
    body: JSON.stringify(body),
  })

/** 我的发布（含状态与驳回理由） */
export const listMyCaseSubmissions = async (): Promise<CaseSubmission[]> =>
  normalizeCaseSubmissionList(await request<unknown>('/api/cases/submissions/mine'))

/** 撤回（仅本人；已上架的也能撤回，撤回后不再展示） */
export const deleteCaseSubmission = (id: string) =>
  request<void>(`/api/cases/submissions/${encodeURIComponent(id)}`, { method: 'DELETE' })

// ---------- 项目总览（多集进度看板）----------

/** 一张画布（= 一集）的只读统计 */
export interface CanvasOverview {
  id: string
  name: string
  created_at: string
  /** 保存次数（乐观锁版本号）；用处是"这张图最近还在动" */
  version: number
  nodes: number
  images: number
  videos: number
  audios: number
  /** 有产物的节点数 */
  done: number
  groups: number
}

export interface ProjectOverview {
  project_id: string
  name: string
  canvases: CanvasOverview[]
  totals: { canvases: number; nodes: number; done: number }
}

/**
 * 一个项目下每张画布的统计。
 *
 * 为什么放在服务端聚合：客户端逐张拉 `GET /api/canvases/{id}` 会把整张图的 JSON 全搬过来
 * （12 集就是十几兆），而这里只要几条 `GROUP BY`。
 */
export const fetchProjectOverview = (projectId: string) =>
  request<ProjectOverview>(`/api/projects/${encodeURIComponent(projectId)}/overview`)

// ---------- 模板市场（用户发布的画布项目模板）----------

/** 模板市场一页的默认条数 */
export const TEMPLATE_PAGE_SIZE = 24

/** 列表项：够渲染卡片；快照不进列表（复制时服务端才用） */
export interface TemplateSummary {
  id: string
  name: string
  description: string
  cover_asset_id: string | null
  author: string
  like_count: number
  copy_count: number
  published_at: string
  canvas_count: number
}

export interface TemplateDetail extends TemplateSummary {
  owner_id: string
  liked: boolean
}

export interface TemplatePage {
  items: TemplateSummary[]
  total: number
  page: number
  page_size: number
}

export interface TemplateCopyResult {
  project_id: string
  canvas_id: string
}

export interface TemplateLikeResult {
  liked: boolean
  like_count: number
}

export interface PublishTemplateBody {
  project_id: string
  name: string
  description?: string
  cover_asset_id?: string | null
}

/** 发布（或再次发布＝更新）当前项目为模板 */
export const publishTemplate = (body: PublishTemplateBody) =>
  request<TemplateDetail>('/api/templates', { method: 'POST', body: JSON.stringify(body) })

export interface TemplateCatalogQuery {
  q?: string
  page?: number
  page_size?: number
}

export const fetchTemplateCatalog = (query: TemplateCatalogQuery = {}) => {
  const params = new URLSearchParams()
  const keyword = (query.q ?? '').trim()
  if (keyword) params.set('q', keyword)
  params.set('page', String(query.page ?? 1))
  params.set('page_size', String(query.page_size ?? TEMPLATE_PAGE_SIZE))
  return request<TemplatePage>(`/api/templates?${params.toString()}`)
}

export const fetchTemplateDetail = (id: string) =>
  request<TemplateDetail>(`/api/templates/${encodeURIComponent(id)}`)

export const copyTemplate = (id: string) =>
  request<TemplateCopyResult>(`/api/templates/${encodeURIComponent(id)}/copy`, { method: 'POST' })

export const likeTemplate = (id: string) =>
  request<TemplateLikeResult>(`/api/templates/${encodeURIComponent(id)}/like`, { method: 'POST' })

export const unpublishTemplate = (id: string) =>
  request<void>(`/api/templates/${encodeURIComponent(id)}`, { method: 'DELETE' })

// ---------- 社区角色库（分享 + 定价兑换 + 积分分配）----------

export const CHARACTER_PAGE_SIZE = 24

export interface CharacterAssetSummary {
  id: string
  name: string
  description: string
  owner_id: string
  author: string
  price: number
  currency: 'free' | 'paid'
  donation_percent: number
  status: 'available' | 'sold_out' | 'expired'
  copy_count: number
  published_at: string
}

export interface CharacterAssetDetail extends CharacterAssetSummary {
  setting: string
  ref_asset_ids: string[]
  voice: string
  remaining: number | null
  total_quantity: number | null
  expires_at: string | null
  owned: boolean
}

export interface CharacterAssetPage {
  items: CharacterAssetSummary[]
  total: number
  page: number
  page_size: number
}

export interface CharacterRedeemOut {
  redemption_id: string
  name: string
  setting: string
  ref_asset_ids: string[]
  voice: string
}

export interface CharacterShareBody {
  name: string
  description?: string
  setting?: string
  ref_asset_ids?: string[]
  voice?: string
  price?: number
  currency?: 'free' | 'paid'
  expires_at?: string | null
  total_quantity?: number | null
  donation_percent?: number
}

/** 收回自己分享的角色（服务端 DELETE /api/community/characters/{id}）。
 *
 * 只对本人有效：别人的角色返回 404（不做存在性探针）。
 * 已经被人兑换走的副本不受影响——那是别人付过积分拿到的。
 */
export const deleteCharacterAsset = (assetId: string) =>
  request<void>(`/api/community/characters/${encodeURIComponent(assetId)}`, { method: 'DELETE' })

export const shareCharacter = (body: CharacterShareBody) =>
  request<CharacterAssetDetail>('/api/community/characters', {
    method: 'POST',
    body: JSON.stringify(body),
  })

export interface CharacterCatalogQuery {
  q?: string
  page?: number
  page_size?: number
}

export const fetchCharacterCatalog = (query: CharacterCatalogQuery = {}) => {
  const params = new URLSearchParams()
  const keyword = (query.q ?? '').trim()
  if (keyword) params.set('q', keyword)
  params.set('page', String(query.page ?? 1))
  params.set('page_size', String(query.page_size ?? CHARACTER_PAGE_SIZE))
  return request<CharacterAssetPage>(`/api/community/characters?${params.toString()}`)
}

export const fetchCharacterDetail = (id: string) =>
  request<CharacterAssetDetail>(`/api/community/characters/${encodeURIComponent(id)}`)

export const redeemCharacter = (id: string) =>
  request<CharacterRedeemOut>(`/api/community/characters/${encodeURIComponent(id)}/redeem`, {
    method: 'POST',
  })

export const unshareCharacter = (id: string) =>
  request<void>(`/api/community/characters/${encodeURIComponent(id)}`, { method: 'DELETE' })

// ---------- 项目分享（只读分享链接）----------

export interface ShareInfo {
  share_token: string
  share_url: string
}

export interface ShareItem {
  node_id: string
  kind: string
  title: string
  asset_id: string
}

export interface ShareCanvas {
  canvas_id: string
  name: string
  items: ShareItem[]
}

export interface ShareProject {
  project_id: string
  project_name: string
  canvases: ShareCanvas[]
  like_count: number
  favorite_count: number
  comment_count: number
}

/** 开启分享（幂等：已有 token 返回已有） */
export const openProjectShare = (projectId: string) =>
  request<ShareInfo>(`/api/projects/${encodeURIComponent(projectId)}/share`, { method: 'POST' })

export const closeProjectShare = (projectId: string) =>
  request<void>(`/api/projects/${encodeURIComponent(projectId)}/share`, { method: 'DELETE' })

/** 公开只读（不带鉴权；未登录时 authHeaders 为空，正好满足公开访问） */
export const fetchShareProject = (token: string) =>
  request<ShareProject>(`/api/share/${encodeURIComponent(token)}`)

/** 公开素材 URL：<img>/<video> 无法带 auth 头，直接用公开端点 */
export const shareAssetUrl = (token: string, assetId: string) =>
  `${getServerBase()}/api/share/${encodeURIComponent(token)}/assets/${encodeURIComponent(assetId)}`

// ---------- 分享页互动（评论 / 点赞 / 收藏）----------

export interface ShareComment {
  id: string
  author: string
  content: string
  parent_id: string | null
  created_at: string
}

export interface ShareMe {
  liked: boolean
  favorited: boolean
}

export interface ShareLikeResult {
  liked: boolean
  like_count: number
}

export interface ShareFavoriteResult {
  favorited: boolean
  favorite_count: number
}

export const fetchShareComments = (token: string) =>
  request<ShareComment[]>(`/api/share/${encodeURIComponent(token)}/comments`)

export const postShareComment = (token: string, content: string, parentId?: string) =>
  request<ShareComment>(`/api/share/${encodeURIComponent(token)}/comments`, {
    method: 'POST',
    body: JSON.stringify({ content, parent_id: parentId ?? null }),
  })

export const likeSharedProject = (token: string) =>
  request<ShareLikeResult>(`/api/share/${encodeURIComponent(token)}/like`, { method: 'POST' })

export const favoriteSharedProject = (token: string) =>
  request<ShareFavoriteResult>(`/api/share/${encodeURIComponent(token)}/favorite`, { method: 'POST' })

export const fetchShareMe = (token: string) =>
  request<ShareMe>(`/api/share/${encodeURIComponent(token)}/me`)

// ---------- 作品广场（已分享项目聚合）----------

/** 作品广场一页的默认条数 */
export const EXPLORE_PAGE_SIZE = 24

/** 列表项：只保留可公开展示的字段，不含项目内部结构 */
export interface ExploreItem {
  share_token: string
  project_name: string
  author: string
  /** 首个有产物 image 节点的 asset_id；没有则 null（前端占位） */
  cover_asset_id: string | null
  like_count: number
  favorite_count: number
  comment_count: number
  created_at: string
}

export interface ExplorePage {
  items: ExploreItem[]
  total: number
  page: number
  page_size: number
}

export interface ExploreQuery {
  /** 项目名字面子串（≤60 字） */
  q?: string
  /** latest=创建倒序，hot=点赞+收藏倒序 */
  sort?: 'latest' | 'hot'
  page?: number
  page_size?: number
}

export const fetchExplore = (query: ExploreQuery = {}) => {
  const params = new URLSearchParams()
  const keyword = (query.q ?? '').trim()
  if (keyword) params.set('q', keyword)
  params.set('sort', query.sort ?? 'hot')
  params.set('page', String(query.page ?? 1))
  params.set('page_size', String(query.page_size ?? EXPLORE_PAGE_SIZE))
  return request<ExplorePage>(`/api/explore?${params.toString()}`)
}

// ---------- 回收站（软删项目/画布恢复）----------

export interface RecycleProject {
  id: string
  name: string
  deleted_at: string
}

export interface RecycleCanvas {
  id: string
  name: string
  project_id: string
  deleted_at: string
}

export interface RecycleList {
  projects: RecycleProject[]
  canvases: RecycleCanvas[]
}

export const fetchRecycle = () => request<RecycleList>('/api/recycle')

export const restoreProject = (id: string) =>
  request<void>(`/api/recycle/projects/${encodeURIComponent(id)}/restore`, { method: 'POST' })

export const restoreCanvas = (id: string) =>
  request<void>(`/api/recycle/canvases/${encodeURIComponent(id)}/restore`, { method: 'POST' })

// ---------- 画布快照（版本）----------

export interface SnapshotOut {
  id: string
  name: string
  created_at: string
}

export const saveSnapshot = (canvasId: string, name: string) =>
  request<SnapshotOut>(`/api/canvases/${encodeURIComponent(canvasId)}/snapshots`, {
    method: 'POST',
    body: JSON.stringify({ name }),
  })

export const listSnapshots = (canvasId: string) =>
  request<SnapshotOut[]>(`/api/canvases/${encodeURIComponent(canvasId)}/snapshots`)

export const restoreSnapshot = (canvasId: string, snapshotId: string) =>
  request<CanvasState>(`/api/canvases/${encodeURIComponent(canvasId)}/snapshots/${encodeURIComponent(snapshotId)}/restore`, {
    method: 'POST',
  })

// ---------- 提示词优化 ----------

export const optimizePrompt = (prompt: string, modelId?: string) =>
  request<{ optimized: string }>(
    '/api/prompt/optimize',
    {
      method: 'POST',
      body: JSON.stringify({ prompt, ...(modelId ? { model_id: modelId } : {}) }),
    },
    60000,
  )

// ---------- 智能剪辑方案 ----------

export interface ClipCue {
  cueId: string
  startMs: number
  endMs: number
  text: string
}

export interface ClipSegment {
  start: number
  end: number
  note: string
  start_ms?: number
  end_ms?: number
  reason?: string
  cues?: ClipCue[]
}

export const planClip = (prompt: string, duration: number, srt?: string) =>
  request<{ segments: ClipSegment[] }>(
    '/api/prompt/clip-plan',
    {
      method: 'POST',
      body: JSON.stringify({ prompt, duration, ...(srt === undefined ? {} : { srt }) }),
    },
    60000,
  )

// ---------- 剧本续写 ----------

export const continueScript = (content: string) =>
  request<{ continuation: string }>(
    '/api/prompt/expand-script',
    { method: 'POST', body: JSON.stringify({ content }) },
    120000,
  )

// ---------- 图片 AI 描述 ----------

export const describeImage = (assetId: string) =>
  request<{ description: string }>(
    '/api/prompt/describe-image',
    { method: 'POST', body: JSON.stringify({ asset_id: assetId }) },
    120000,
  )

export interface MediaEditResult {
  asset_id: string
  mime: string
  bytes: number
  filename: string
}

export interface MediaEditParams {
  scale?: number
  width?: number
  height?: number
  prompt?: string
}

/** 图片编辑能力（R82）：去背景/抠图/擦除/重绘/扩图/补光/高清放大，同步返回新素材。 */
export const mediaEditImage = (
  assetId: string,
  operation: string,
  params: MediaEditParams = {},
) =>
  request<MediaEditResult>(
    `/api/media/image/${encodeURIComponent(assetId)}/edit`,
    { method: 'POST', body: JSON.stringify({ operation, ...params }) },
    360000,
  )

/** 视频编辑能力（R83）：增强/去字幕/抠图，同步返回新视频素材。 */
export const mediaEditVideo = (
  assetId: string,
  operation: string,
  params: MediaEditParams = {},
) =>
  request<MediaEditResult>(
    `/api/media/video/${encodeURIComponent(assetId)}/edit`,
    { method: 'POST', body: JSON.stringify({ operation, ...params }) },
    600000,
  )

export interface MediaStem {
  name: string
  asset_id: string
  mime: string
  bytes: number
}

/** 人声分离（R83）：返回人声/伴奏等轨的新素材。 */
export const mediaSeparateAudio = (assetId: string) =>
  request<{ stems: MediaStem[] }>(
    `/api/media/audio/${encodeURIComponent(assetId)}/separate`,
    { method: 'POST' },
    600000,
  )

// ---------- 视频拉片：多图 + 自定义提示词 ----------

/**
 * 一次「多图 + 提示词」的视觉模型调用（服务端 `/api/prompt/analyze-shot`）。
 *
 * 只做搬运：提示词与返回 JSON 的结构校验都在 `canvas/film-analysis/filmPrompts.ts`，
 * 这样"字段必须是什么、多长"只有一处定义。服务端会校验图片数量（≤3）、
 * 单张/合计体积、JPEG/PNG 类型与提示词总长（16000 字符），并做按用户+IP 的限流。
 *
 * 超时给到 180 秒：多图 + 长提示词的首字延迟明显高于纯文本。
 */
export const analyzeFilmPrompt = (input: {
  /** 系统提示词（角色与约束）；空字符串表示不加 */
  system: string
  /** 用户提示词（本镜头的问题与输出格式） */
  prompt: string
  /** 参考画面：裸 base64 或 `data:image/...;base64,`，最多 3 张 */
  images?: string[]
}) =>
  request<{ text: string }>(
    '/api/prompt/analyze-shot',
    {
      method: 'POST',
      body: JSON.stringify({
        system: input.system,
        prompt: input.prompt,
        images: input.images ?? [],
      }),
    },
    180000,
  )
