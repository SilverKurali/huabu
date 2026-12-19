/**
 * 开发时管理后台跑在 5174，后端在 8000，跨端口需要绝对地址；
 * 生产环境由后端在 /admin 托管，同源即可，用相对路径最稳（换域名/端口都不用改）。
 */
const BASE =
  (import.meta.env.VITE_API_BASE as string | undefined) ??
  (import.meta.env.DEV ? 'http://localhost:8000' : '')

export const PUBLIC_THEME_URL = `${BASE}/api/public/theme`

export class ApiError extends Error {
  code: string
  status: number
  constructor(code: string, message: string, status: number) {
    super(message)
    this.code = code
    this.status = status
  }
}

function token(): string | null {
  return localStorage.getItem('huabu_admin_token')
}

export function setToken(t: string | null) {
  if (t) localStorage.setItem('huabu_admin_token', t)
  else localStorage.removeItem('huabu_admin_token')
}

export function hasToken() {
  return Boolean(token())
}

/**
 * FastAPI 的错误体有两种形状：路由自己抛的 {code,message}，
 * 和 HTTPException(detail={...}) 包起来的 {"detail":{code,message}}。
 * 这里都归一成 ApiError，否则后台只能拿到"请求失败（409）"，分不清冲突还是过期。
 */
function toApiError(status: number, text: string): ApiError {
  let code = 'error'
  let message = `请求失败（${status}）`
  try {
    const body = JSON.parse(text) as Record<string, unknown>
    const detail = body?.detail
    const inner = detail && typeof detail === 'object' ? (detail as Record<string, unknown>) : body
    if (typeof inner?.code === 'string') code = inner.code
    if (typeof inner?.message === 'string') message = inner.message
    else if (typeof detail === 'string') message = detail
  } catch {
    /* 非 JSON（网关 HTML、空体）：保留按状态码的兜底文案 */
  }
  return new ApiError(code, message, status)
}

async function request<T>(path: string, init: RequestInit = {}, timeoutMs = 20000): Promise<T> {
  let res: Response
  try {
    res = await fetch(`${BASE}${path}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        ...(token() ? { Authorization: `Bearer ${token()}` } : {}),
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch {
    throw new ApiError('network', '无法连接服务器', 0)
  }
  if (res.status === 204) return undefined as T
  const text = await res.text()
  if (!res.ok) throw toApiError(res.status, text)
  return text ? (JSON.parse(text) as T) : (undefined as T)
}

type QueryValue = string | number | boolean | undefined | null

/** 从服务端下载 CSV：带 token fetch blob，触发浏览器下载（后端全量导出按钮用） */
export async function downloadServerCsv(path: string, filename: string): Promise<void> {
  let res: Response
  try {
    res = await fetch(`${BASE}${path}`, {
      headers: { ...(token() ? { Authorization: `Bearer ${token()}` } : {}) },
      signal: AbortSignal.timeout(30000),
    })
  } catch {
    throw new ApiError('network', '无法连接服务器', 0)
  }
  if (!res.ok) {
    const text = await res.text()
    throw toApiError(res.status, text)
  }
  const blob = await res.blob()
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
}

/** 只把有值的参数拼进查询串：空字符串代表"不筛"，不该变成 q= 占位 */
function qs(params: Record<string, QueryValue>): string {
  const sp = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue
    sp.set(k, String(v))
  }
  const s = sp.toString()
  return s ? `?${s}` : ''
}

// ---------- 类型 ----------

export type Wallet = 'paid' | 'free'

export interface UserRow {
  id: string
  account: string
  role: string
  /** 付费钱包（users.credits），允许为负 = 欠款 */
  credits: number
  /** 免费额度剩余；双钱包会话落地前可能缺失，展示层必须兜底 */
  free_credits?: number
  free_wallet?: {
    balance: number
    daily_grant: number
    day: string
    timezone: string
    window_open: boolean
    grant_at: string
    expires_at: string
  }
  status: string
  created_at: string
  task_count: number
  credits_spent: number
}

export interface RechargeRow {
  id: string
  user_id: string
  account: string
  amount_cny: number
  credits: number
  screenshot_key: string | null
  note: string | null
  status: string
  reject_reason: string | null
  created_at: string
  handled_at: string | null
}

export interface ModelRow {
  uid: string
  id: string
  provider_name?: string
  cost_input?: number
  cost_output?: number
  cost_unit?: string
  margin?: number
  /** 免费通道开关：按次扣免费积分，不是"不限量免费" */
  is_free?: boolean
  /** 免费通道每次扣多少免费积分（后端默认 1） */
  free_credit_rate?: number
  provider: string
  display_name: string
  kind: string
  credit_rate: number
  supports_reference: boolean
  enabled: boolean
  /** 媒体编辑能力（R86）：非空 = 媒体编辑能力行而非生成模型 */
  media_operation?: string | null
  /** R90：模型支持的生成参数（比例/分辨率/秒数），后台创建时自动匹配 */
  supported_params?: { ratios?: string[]; resolutions?: number[]; durations?: number[] } | null
}

/** 管理台分页信封：tasks / ledger / audit 三个查询共用一个形状 */
export interface Page<T> {
  items: T[]
  total: number
  page: number
  size: number
}

export interface ConsoleTaskRow {
  id: string
  user_id: string
  account: string
  model_id: string
  model_uid: string | null
  /** Task.provider（laozhang / agnes …）。旧端点还没吐这个字段，所以是可选的 */
  provider?: string | null
  /** 队列阶段 queued/claimed/submitting/submitted/finalizing；同上，可能缺 */
  phase?: string | null
  wallet: Wallet
  status: string
  credit_cost: number
  error_code: string | null
  error_message: string | null
  created_at: string
  finished_at: string | null
  latency_ms: number
  asset_id: string | null
}

export interface ConsoleLedgerRow {
  id: string
  user_id: string
  account: string
  wallet: Wallet
  /** 免费额度的日期桶（Asia/Shanghai）；付费行为 null */
  bucket: string | null
  kind: string
  amount: number
  balance_after: number
  ref_type: string
  ref_id: string
  operator_id: string | null
  note: string | null
  created_at: string
}

export interface ConsoleAuditRow {
  id: string
  actor_id: string
  actor_account: string
  source: string
  action: string
  summary: string
  changes: unknown
  status: string
  created_at: string
  proposal_id: string | null
}

export interface AgentChange {
  target_id: string
  target_label: string
  field: string
  before: unknown
  after: unknown
}

export interface AgentProposal {
  id: string
  /** 只出现在 chat / 用户自己的会话里；GET proposal 视图不返回它 */
  confirm_token?: string
  expires_at: string
  summary: string
  changes: AgentChange[]
  status?: string
}

export interface AgentChatResult {
  /** R92：本条对话所属会话；前端据此续聊/刷新会话列表 */
  session_id?: string
  reply: string
  proposal: AgentProposal | null
  /** R91：查询工具带回的表格（运营问"现在怎么样"时直接看原文数据） */
  data?: { name: string; columns: string[]; rows: (string | number)[][]; note?: string } | null
  /**
   * 模型提出来的提案被服务端拒了（不支持的操作 / 数值越界 / 目标有歧义 / 不是 JSON）。
   * 这时 proposal 为 null 但 rejected 有值——必须把 message 给人看，不能当成"没什么要改"。
   * 字段缺失表示这句话本来就不需要改东西。
   */
  rejected?: { code: string; message: string } | null
}

export interface AgentHistoryItem {
  role: 'user' | 'assistant'
  content: string
}

// ---------- 认证 ----------

export function login(account: string, password: string) {
  return request<{ token: string; user: { account: string; role: string } }>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ account, password }),
  })
}

// ---------- 工作台 ----------

export interface OverviewData {
  todo: {
    pending_recharges: number
    low_balance_users: number
    disabled_models: number
    disabled_providers: number
  }
  health: {
    today_tasks: number
    tasks_delta: number | null
    today_failed: number
    fail_rate: number
    top_failures: { model_id: string; count: number }[]
    last_error: { model_id: string; code: string; message: string; at: string } | null
  }
  money: {
    today_credits: number
    today_cny: number
    credits_delta: number | null
    week_recharged_cny: number
  }
  users: { total: number; active_7d: number }
  issues: {
    keys_all_cooling: {
      provider_id: string
      provider_name: string
      key_count: number
      max_fail_count: number
      cooldown_until: string | null
    }[]
    failing_models: {
      model_id: string
      /** 指向 models.uid；用它停用才不会停错同名模型的记录（附录 A19） */
      model_uid: string | null
      display_name: string
      enabled: boolean
      total: number
      failed: number
      fail_rate: number
      last_error_code: string | null
      last_error_message: string | null
      advice: string
    }[]
    stale_recharges: {
      id: string
      amount_cny: number
      created_at: string
      hours_waiting: number
    }[]
    providers_without_models: { provider_id: string; provider_name: string }[]
    providers_without_keys: { provider_id: string; provider_name: string }[]
    cooldown_seconds: number
  }
}

export const getOverviewData = () => request<OverviewData>('/api/admin/overview')

export interface TrendPoint {
  ts: string
  tasks: number
  failed: number
}

export interface TrendsData {
  points: TrendPoint[]
  hours: number
}

export const getTrends = (hours = 24) =>
  request<TrendsData>(`/api/admin/trends?hours=${hours}`)

/* ---------------------------------------------------------------------------
 * 工作台汇总接口（L1–L4）
 *
 * 约定（2026-11-29 与后端对齐）：所有键 snake_case、时间为带偏移的 ISO；
 * `delta_pct` 是**百分比数值**（12.5 = +12.5%），上一期基数为 0 时给 null（不编 100%）；
 * `success_rate` 是 0–1 小数；耗时字段是**毫秒**；`series.points` 定长（hour→24，
 * day→7/30），空桶不删点（success_rate 的 series 里空桶是 null）。
 * 后端没上线时这个路由是 404，页面必须退回 getOverviewData()。
 * ------------------------------------------------------------------------- */

export type DashboardWindow = '1d' | '7d' | '30d'

export interface DashboardSummaryWindow {
  /** 请求的窗口 */
  kind: DashboardWindow | string
  date_from: string | null
  date_to: string | null
  timezone: string | null
  updated_at: string | null
  /** 窗口内 0 任务时自动回落，这里是原来请求的那一档；没回落为 null */
  fallback_from: string | null
  granularity: 'hour' | 'day'
  buckets: number | null
}

export interface DashboardKpiTasks {
  value: number | null
  prev: number | null
  delta_pct: number | null
  series: (number | null)[]
}

export interface DashboardKpiSuccessRate {
  value: number | null
  prev: number | null
  delta_pct: number | null
  p50_ms: number | null
  p95_ms: number | null
  /** 定长；该桶无 succeeded/failed 样本时为 null（0 会被误读成"0% 成功率"） */
  series: (number | null)[]
}

export interface DashboardKpiSpend {
  value_credits: number | null
  value_cny: number | null
  prev: number | null
  delta_pct: number | null
  /** 定长，单位=积分 */
  series: (number | null)[]
  /** 库里有每任务成本之前恒为 null + cost_configured=false，不许前端折算毛利 */
  cost_cny: number | null
  cost_configured: boolean
  truncated?: boolean
  cny_rate: number | null
}

export interface DashboardKpiRecharge {
  truncated?: boolean
  value_cny: number | null
  value_credits: number | null
  prev: number | null
  delta_pct: number | null
  /** 定长，单位=人民币元 */
  series: (number | null)[]
}

export interface DashboardSeriesPoint {
  ts: string
  success: number
  failed: number
  cancelled: number
}

export interface DashboardTrendSeries {
  granularity: 'hour' | 'day'
  /** 本窗口 */
  points: DashboardSeriesPoint[]
  /** 上期（1d = 昨日同期逐小时；7d/30d = 上一窗口逐日） */
  previous: DashboardSeriesPoint[]
  hourly: DashboardSeriesPoint[] | null
  yesterday_hourly: DashboardSeriesPoint[] | null
  daily: DashboardSeriesPoint[] | null
  previous_daily: DashboardSeriesPoint[] | null
  /** 窗口内明细超过 20 万行上限时为 true，只聚合了前 20 万条 */
  truncated?: boolean
}

export interface DashboardFunnelStage {
  stage: string
  label: string
  count: number
}

export interface DashboardTodoAction {
  label: string
  href: string
}

export interface DashboardTodo {
  /** 类别级固定 key（low_balance / disabled_provider / disabled_model /
   *  pending_recharge / provider_errors / stuck_tasks），忽略按类别生效 */
  key: string
  kind: string
  severity: 'high' | 'medium' | 'low'
  title: string
  impact: string | null
  /** 底层表没有状态变更时刻的三类给 null：不要用它画"发生时间" */
  since: string | null
  action: DashboardTodoAction | null
}

export interface DashboardRankModel {
  model_id: string
  /** 供应商裸值（可能是 UUID，也可能是历史 adapter 名）；**不要拿来当文案** */
  provider: string
  /** 供应商主键；null = 该裸值不是 UUID 或为空，没有可跳转的供应商详情 */
  provider_id?: string | null
  /** 供应商显示名（后端保证非空，含「未命名供应商(xxxxxxxx)」「未知供应商」等兜底文案）；优先用它 */
  provider_name?: string | null
  tasks: number
  succeeded: number | null
  failed: number | null
  fail_rate: number | null
  p95_ms: number | null
  spend_credits: number | null
}

export interface DashboardRankProvider {
  /** 供应商裸值（可能是 UUID，也可能是历史 adapter 名）；**不要拿来当文案** */
  provider: string
  /** 供应商主键；null = 没有可跳转的供应商详情（enabled/adapter 同时为 null） */
  provider_id?: string | null
  /** 供应商显示名（后端保证非空，含「未命名供应商(xxxxxxxx)」「dashscope」「未知供应商」等兜底文案） */
  provider_name?: string | null
  /** 适配器名；null = 未知 */
  adapter?: string | null
  /** 是否启用；null = 未知（不要渲染「已停用」），只有 false 才是真停用 */
  enabled?: boolean | null
  tasks: number
  succeeded: number | null
  failed: number | null
  fail_rate: number | null
  p95_ms: number | null
  spend_credits: number | null
}

export interface DashboardSummary {
  window: DashboardSummaryWindow
  updated_at: string | null
  kpis: {
    tasks: DashboardKpiTasks
    success_rate: DashboardKpiSuccessRate
    spend: DashboardKpiSpend
    recharge: DashboardKpiRecharge
  }
  series: DashboardTrendSeries | null
  funnel: DashboardFunnelStage[] | null
  todo: DashboardTodo[] | null
  top_models: DashboardRankModel[] | null
  top_providers: DashboardRankProvider[] | null
}

export const getDashboardSummary = (window: DashboardWindow = '1d') =>
  request<DashboardSummary>(`/api/admin/dashboard/summary?window=${window}`)

/** 忽略一条待办：按类别 key 生效，默认 7 天后自动失效 */
export const dismissDashboardTodo = (key: string) =>
  request<{ ok: boolean; key: string; until: string | null; ttl_days: number }>(
    '/api/admin/dashboard/todos/dismiss',
    { method: 'POST', body: JSON.stringify({ key }) },
  )

/** 已忽略的待办清单（「已忽略」面板用；过期条目也会列出来，expired=true） */
export interface DismissedTodo {
  key: string
  until: string | null
  by?: string | null
  expired: boolean
}

export const fetchDismissedTodos = () =>
  request<{ ttl_days: number; dismissed: DismissedTodo[] }>(
    '/api/admin/dashboard/todos/dismissed',
  )

/** 恢复（撤销忽略）一条待办 */
export const restoreDashboardTodo = (key: string) =>
  request<{ ok: boolean; key: string; restored: boolean }>('/api/admin/dashboard/todos/restore', {
    method: 'POST',
    body: JSON.stringify({ key }),
  })

export interface ReportRow {
  id: string
  target_type: string
  target_id: string
  project_name: string
  reporter: string
  reason: string
  status: string
  created_at: string
  share_token: string | null
}

export interface ReportContentItem {
  node_id: string
  kind: string
  title: string
  asset_id: string
}

export interface ReportContentCanvas {
  canvas_id: string
  name: string
  items: ReportContentItem[]
}

export interface ReportContent {
  project_id: string
  project_name: string
  canvases: ReportContentCanvas[]
}

export const listReports = () =>
  request<{ items: ReportRow[]; total: number }>('/api/admin/reports')

export const getReportContent = (token: string) =>
  request<ReportContent>(`/api/share/${encodeURIComponent(token)}`)

export const reportAssetUrl = (token: string, assetId: string) =>
  `${BASE}/api/share/${encodeURIComponent(token)}/assets/${encodeURIComponent(assetId)}`

export const resolveReport = (id: string) =>
  request<{ id: string; status: string }>(`/api/admin/reports/${encodeURIComponent(id)}/resolve`, {
    method: 'POST',
  })

// ---------- 用户 / 钱包 ----------

export const getUsers = (q: string, page: number, size = 20) =>
  request<{ total: number; page: number; size: number; items: UserRow[] }>(
    `/api/admin/users${qs({ q, page, size })}`,
  )
/**
 * 管理员开号（公开注册默认关闭后的日常入口；角色固定普通用户）。
 * 刻意不带初始积分：付费余额必须通过 grantCredits 记账发放，直接写库会造出无来源余额。
 */
export const createUser = (body: { account: string; password: string }) =>
  request<UserRow>('/api/admin/users', { method: 'POST', body: JSON.stringify(body) })
export const patchUser = (id: string, body: { status?: string; role?: string }) =>
  request<UserRow>(`/api/admin/users/${id}`, { method: 'PATCH', body: JSON.stringify(body) })
/** 后台加/扣的是付费钱包；免费额度按日发放，不接受人工充值 */
export const grantCredits = (id: string, amount: number, reason: string) =>
  request<{ credits: number; free_credits?: number }>(`/api/admin/users/${id}/credits`, {
    method: 'POST',
    body: JSON.stringify({ amount, reason }),
  })

// ---------- 人工充值 ----------

export const getRecharges = (status: string) =>
  request<RechargeRow[]>(`/api/admin/recharge-requests${qs({ status })}`)
export const approveRecharge = (id: string) =>
  request<{ credits: number; credits_added: number }>(`/api/admin/recharge-requests/${id}/approve`, {
    method: 'POST',
  })
export const rejectRecharge = (id: string, reason: string) =>
  request<{ status: string }>(`/api/admin/recharge-requests/${id}/reject`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  })

// ---------- 模型 / 定价 ----------

export const getModels = () => request<ModelRow[]>('/api/admin/models')

/** 后台改模型必须整批字段一次提交，禁止逐键 PUT（附录 A15） */
export interface ModelPatchBody {
  credit_rate?: number
  enabled?: boolean
  cost_input?: number
  cost_output?: number
  cost_unit?: string
  margin?: number
  is_free?: boolean
  free_credit_rate?: number
  /** R90：生成参数能力；undefined = 不动，对象 = 覆盖（{} = 清空） */
  supported_params?: { ratios?: string[]; resolutions?: number[]; durations?: number[] }
}

export const patchModel = (uid: string, body: ModelPatchBody) =>
  request<ModelRow>(`/api/admin/models/${uid}`, { method: 'PUT', body: JSON.stringify(body) })

export const createModel = (body: Record<string, unknown>) =>
  request<{ id: string }>('/api/admin/models', { method: 'POST', body: JSON.stringify(body) })
export const deleteModel = (uid: string) =>
  request<void>(`/api/admin/models/${uid}`, { method: 'DELETE' })

// ---------- 通道 / 供应商 / 密钥 ----------

export interface ProviderRow {
  id: string
  name: string
  adapter: string
  base_url: string
  api_key_masked: string
  has_key: boolean
  enabled: boolean
  rpm_limit: number
  bridge_url?: string | null
  notes: string | null
}

export const getProviders = () => request<ProviderRow[]>('/api/admin/providers')
export const createProvider = (body: Partial<ProviderRow> & { api_key?: string }) =>
  request<ProviderRow>('/api/admin/providers', { method: 'POST', body: JSON.stringify(body) })
export const patchProvider = (id: string, body: Record<string, unknown>) =>
  request<ProviderRow>(`/api/admin/providers/${id}`, { method: 'PATCH', body: JSON.stringify(body) })
export const deleteProvider = (id: string) =>
  request<void>(`/api/admin/providers/${id}`, { method: 'DELETE' })
export const probeProvider = (id: string) =>
  request<{ ok: boolean; message: string; models: string[] }>(`/api/admin/providers/${id}/probe`, {
    method: 'POST',
  })

export interface ProviderKeyRow {
  id: string
  name: string
  api_key_masked: string
  enabled: boolean
  fail_count: number
  in_cooldown: boolean
  last_used_at: string | null
}

export const getProviderKeys = (providerId: string) =>
  request<ProviderKeyRow[]>(`/api/admin/providers/${providerId}/keys`)
export const addProviderKey = (providerId: string, body: { name: string; api_key: string }) =>
  request<ProviderKeyRow>(`/api/admin/providers/${providerId}/keys`, {
    method: 'POST',
    body: JSON.stringify(body),
  })
export const patchProviderKey = (providerId: string, keyId: string, body: Record<string, unknown>) =>
  request<ProviderKeyRow>(`/api/admin/providers/${providerId}/keys/${keyId}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  })
export const deleteProviderKey = (providerId: string, keyId: string) =>
  request<void>(`/api/admin/providers/${providerId}/keys/${keyId}`, { method: 'DELETE' })

export interface AvailableModel {
  id: string
  display_name: string
  kind: string
  credit_rate: number
  supports_reference: boolean
  registered: boolean
  /** R90：按模型名自动匹配的生成参数能力（上架时会自动写进模型行） */
  supported_params?: { ratios?: string[]; resolutions?: number[]; durations?: number[] } | null
}

export const getAvailableModels = (providerId: string) =>
  request<AvailableModel[]>(`/api/admin/providers/${providerId}/available-models`)
export const bulkCreateModels = (providerId: string, models: Record<string, unknown>[]) =>
  request<{ created: number; skipped: number }>('/api/admin/models/bulk', {
    method: 'POST',
    body: JSON.stringify({ provider_id: providerId, models }),
  })

/** R90 补漏：一键回填存量模型的 supported_params（只补仍为 NULL 的生成模型） */
export const backfillModelParams = () =>
  request<{ updated: number }>('/api/admin/models/backfill-params', { method: 'POST' })

export type ModelCatalogProvider = {
  provider_id: string
  provider_name: string
  adapter: string
  base_url: string
  enabled: boolean
  registered: string[]
}

export type ModelCatalogResponse = {
  providers: ModelCatalogProvider[]
  registered_models: string[]
}

export async function getModelCatalog(): Promise<ModelCatalogResponse> {
  return request<ModelCatalogResponse>('/api/admin/model-catalog')
}

export interface PlatformTemplate {
  id: string
  name: string
  base_url: string
  adapter: string
  docs: string
  notes: string
}

export const getPlatformTemplates = () => request<PlatformTemplate[]>('/api/admin/platform-templates')

// ---------- 转账截图 ----------

/** 取截图 blob（<img src> 带不上 Authorization 头，先 fetch 再转 blob URL） */
export async function getReceiptBlob(key: string): Promise<string> {
  const t = localStorage.getItem('huabu_admin_token')
  const res = await fetch(`${BASE}/api/billing/receipt/${key}`, {
    headers: t ? { Authorization: `Bearer ${t}` } : {},
  })
  if (!res.ok) throw new Error('截图加载失败')
  const blob = await res.blob()
  return URL.createObjectURL(blob)
}

// ---------- 公告与开关 ----------

export interface AppSettings {
  feature_video: boolean
  feature_recharge: boolean
  client_notice: string
  desktop_update_url: string
}

export const getSettings = () => request<AppSettings>('/api/admin/settings')
export const saveSettings = (body: Record<string, unknown>) =>
  request<AppSettings>('/api/admin/settings', { method: 'PUT', body: JSON.stringify(body) })

// ---------- 运营查询（任务 / 账本 / 审计） ----------

export interface ConsoleTaskQuery {
  q?: string
  status?: string
  wallet?: string
  /** 用户详情抽屉按人筛；后端要求完整 UUID，否则 400 invalid_filter */
  user_id?: string
  /** ---- 以下为任务页分类/快捷筛选（契约见 /api/admin/tasks） ---- */
  model_id?: string
  provider?: string
  phase?: string
  /** 1 = 只看有问题的（失败或带错误码） */
  only_problem?: 0 | 1
  /** 1 = 只看已结束的；0 = 只看未结束的 */
  finished?: 0 | 1
  /** 本地日期 YYYY-MM-DD，闭区间（自定义时间窗用） */
  date_from?: string
  date_to?: string
  /**
   * 预设时间窗关键字：today / 7d / 30d / all。
   * 由服务端按上海日历日算边界——列表与汇总传同一个值，两边不会各算一套；
   * 客户端只负责"今天/近 7 天"这种选择，不自己拼日期（跨时区、跨零点都不会漂）。
   */
  window?: string
  /**
   * 错误码筛选：契约参数表里没有单列这一项，这里按最直白的方式带上；
   * 后端没实现时它会被忽略（页面另有降级说明），不会把列表打空。
   */
  error_code?: string
  /** 游标分页（新代码用这个）；page 仅为兼容旧端点保留 */
  cursor?: string
  page?: number
  size?: number
}

/** 游标分页信封：page/size 可能缺，next_cursor 为 null 表示没有更多 */
export interface CursorPage<T> {
  items: T[]
  total: number
  next_cursor?: string | null
  /** true = total 只是上界（大表不做精确 COUNT），界面要显示 ≥N */
  total_capped?: boolean
  page?: number
  size?: number
}

/** 旧端点：page 分页，只认 q/status/wallet/user_id（降级路径，用户抽屉也在用） */
export const consoleTasks = (params: ConsoleTaskQuery = {}) =>
  request<Page<ConsoleTaskRow>>(
    `/api/admin/console/tasks${qs(params as Record<string, QueryValue>)}`,
  )

/** 新端点：cursor 分页 + 完整筛选参数 */
export const adminTasks = (params: ConsoleTaskQuery = {}) =>
  request<CursorPage<ConsoleTaskRow>>(
    `/api/admin/tasks${qs(params as Record<string, QueryValue>)}`,
  )

/** 任务窗口汇总：状态分布 / 模型分布 / 失败 Top / 延迟分位 */
export interface TaskSummary {
  status_counts: Record<string, number>
  model_counts: { model_id: string; count: number }[]
  error_top: { error_code: string; count: number }[]
  latency: { p50_ms: number | null; p95_ms: number | null; sample: number }
}

export const adminTaskSummary = (
  params: { window?: string; date_from?: string; date_to?: string } = {},
) => request<TaskSummary>(`/api/admin/tasks/summary${qs(params)}`)

/** 运营替用户取消一条还没交给上游的任务（POST /api/admin/tasks/{id}/cancel）。
 *
 * 与用户自助取消是**同一份后端逻辑**：退回原钱包、账本只留 consume + refund。
 * 已交给上游的会 409 task_already_submitted（钱不退），已结束的 409 task_not_cancellable。
 */
export interface AdminCancelTaskResult {
  ok: boolean
  task_id: string
  user_id: string
  account: string | null
  status: string
  error_code: string
  refunded: number
}

export const adminCancelTask = (taskId: string) =>
  request<AdminCancelTaskResult>(`/api/admin/tasks/${encodeURIComponent(taskId)}/cancel`, {
    method: 'POST',
  })

/** 时间窗关键字，与 app/admin_listing.py 的 WINDOWS 一一对应 */
export type LedgerWindowKey = 'today' | '7d' | '30d' | 'custom' | 'all'

/** 服务端解析后的"实际生效窗口"回显（日期是上海日历日，*_utc 是边界时间戳） */
export interface WindowEcho {
  /** today / 7d / 30d / custom / all —— 回显的是真正生效的那个，不是你请求的那个 */
  window: string
  date_from: string | null
  date_to: string | null
  date_from_utc?: string | null
  date_to_utc?: string | null
  timezone?: string
}

export interface ConsoleLedgerQuery extends WindowEchoQuery {
  q?: string
  wallet?: string
  kind?: string
  user_id?: string
  /** 游标分页（新代码用这个） */
  cursor?: string
  /** 旧分页参数，服务端仍认（向后兼容） */
  page?: number
  size?: number
}

/** 只要窗口相关的入参就够了的调用方（体检页、汇总）用它 */
export interface WindowEchoQuery {
  /** 预设窗口；自定义时间窗不要传它，直接给 date_from/date_to */
  window?: LedgerWindowKey
  /** 本地日历日 YYYY-MM-DD，闭区间 */
  date_from?: string
  date_to?: string
}

export type ConsoleLedgerPage = CursorPage<ConsoleLedgerRow> & WindowEcho

/** 账本流水：游标分页 + 时间窗 + 有上限的 total（total_capped=true 时显示 ≥N） */
export const consoleLedger = (params: ConsoleLedgerQuery = {}) =>
  request<ConsoleLedgerPage>(
    `/api/admin/console/ledger${qs(params as unknown as Record<string, QueryValue>)}`,
  )

// ---------- 账本体检（异常巡检） ----------

export type LedgerHealthSeverity = 'high' | 'medium' | 'low'

export interface LedgerHealthRuleResult {
  rule: string
  title: string
  severity: LedgerHealthSeverity
  /** 规则口径的人话说明，鼠标悬停看 */
  hint: string
  count: number
  /** true = count 只是上界（扫描量到顶了），界面要显示 ≥N */
  count_capped: boolean
  sample_ids: string[]
}

export interface LedgerHealthReport extends WindowEcho {
  rules: LedgerHealthRuleResult[]
  total_hits: number
  clean: boolean
  /** 窗口内一共扫了多少条流水（有上限估算，>10 万时 capped） */
  window_total?: number
  window_total_capped?: boolean
}

export interface LedgerHealthDetail extends WindowEcho {
  rule: string
  title: string
  severity: LedgerHealthSeverity
  hint: string
  items: ConsoleLedgerRow[]
  total: number
  total_capped: boolean
  next_cursor: string | null
  sample_ids: string[]
  size: number
}

export const adminLedgerHealth = (params: WindowEchoQuery = {}) =>
  request<LedgerHealthReport>(
    `/api/admin/ledger/health${qs(params as unknown as Record<string, QueryValue>)}`,
  )

export const adminLedgerHealthDetail = (
  rule: string,
  params: WindowEchoQuery & { cursor?: string; size?: number } = {},
) =>
  request<LedgerHealthDetail>(
    `/api/admin/ledger/health/${encodeURIComponent(rule)}${qs(
      params as unknown as Record<string, QueryValue>,
    )}`,
  )

export const consoleAudit = (params: { page?: number; size?: number } = {}) =>
  request<Page<ConsoleAuditRow>>(`/api/admin/console/audit${qs(params)}`)

// ---------- 管理 Agent ----------

export interface AgentChatBody {
  message: string
  model_id: string
  history?: AgentHistoryItem[]
  /** R92：续聊的会话 id；省略 = 开新会话 */
  session_id?: string
}

export const agentChat = (body: AgentChatBody) =>
  request<AgentChatResult>(
    '/api/admin/agent/chat',
    {
      method: 'POST',
      body: JSON.stringify(body),
    },
    // R91 查询重入：一次 chat 最多 3 次上游调用（2 查询 + 终答），
    // 真实文本模型一轮 10~30s，默认 20s 必超时（实测抓到「无法连接服务器」）。
    120000,
  )

// ---------- 管理 Agent 流式对话（SSE） ----------

/**
 * 流式通道本身不可用（接口 404/5xx、fetch 抛错、浏览器没有 ReadableStream）。
 * 调用方据此静默回落到一次性 agentChat：对运营来说只是"老样子慢一点"，
 * 而不是"功能坏了"。流已经吐出内容之后再失败不算这一类（见 Agent.tsx）。
 */
export class StreamUnavailable extends Error {
  status: number
  /** false = 别再回落重试了（例如整条流超时：再等一次非流式只是让用户多等两分钟） */
  fallback: boolean
  constructor(message: string, status = 0, fallback = true) {
    super(message)
    this.name = 'StreamUnavailable'
    this.status = status
    this.fallback = fallback
  }
}

/** 会话一建好就发（在 round_start 之前）：前端可立刻把历史挂上，不必等 done */
export interface AgentSessionEvent {
  session_id: string
  /** false = 上游不支持流式，本轮是整段一帧回来的（不是逐字） */
  streamed: boolean
}

export interface AgentRoundStart {
  round: number
}

export interface AgentDelta {
  text: string
}

export interface AgentToolEvent {
  tool: string
  ok: boolean
}

export interface AgentRoundEnd {
  round: number
  /** tool = 这一轮的文本是模型内部的工具调用 JSON，不是给人看的，UI 必须丢弃 */
  kind: 'answer' | 'tool'
}

export interface AgentStreamError {
  code: string
  message: string
}

export interface AgentStreamHandlers {
  onSession?: (e: AgentSessionEvent) => void
  onRoundStart?: (e: AgentRoundStart) => void
  onDelta?: (e: AgentDelta) => void
  onTool?: (e: AgentToolEvent) => void
  onRoundEnd?: (e: AgentRoundEnd) => void
  /** done 与非流式 /chat 的 200 响应完全同形；服务端是真相，前端不要自己拼 */
  onDone?: (r: AgentChatResult) => void
  /** 流内的 error 事件（HTTP 仍是 200）；流到此结束 */
  onError?: (e: AgentStreamError) => void
}

export interface StreamAgentChatOptions {
  /** 外部取消（组件卸载 / 用户放弃）：中止后 streamAgentChat 抛 AbortError */
  signal?: AbortSignal
  /** 整条流的总时长兜底，默认 3 分钟（没有"单次响应"边界，只能卡总时长） */
  timeoutMs?: number
}

/**
 * SSE 行解析器。
 *
 * 一个 chunk 不等于一帧：帧会在任意字节处被切断。所以这里按**行**增量消费，
 * 攒够 `event:` / `data:` 字段后遇到空行才 dispatch 一帧。
 * - 行结束符三种都认：`\r\n` / `\n` / `\r`（SSE 规范允许，代理改写也常见）
 * - 末尾孤零零的 `\r` 可能是被切开的 `\r\n`：先留着，等下一个 chunk 再判
 * - 多行 `data:` 按规范用 `\n` 拼回去（同一个 JSON 被拆成多行 data 时也能还原）
 * - 以 `:` 开头的是注释/心跳，直接丢
 */
class SseParser {
  private buf = ''
  private event = ''
  private data: string[] = []
  private readonly emit: (event: string, payload: string) => void

  constructor(emit: (event: string, payload: string) => void) {
    this.emit = emit
  }

  push(chunk: string) {
    this.buf += chunk
    let i = 0
    for (;;) {
      const m = /[\r\n]/.exec(this.buf.slice(i))
      if (!m) break
      const at = i + m.index
      const ch = this.buf[at]
      // 末尾的 \r 可能是 \r\n 的前半截：这一轮不动它，否则会把一帧拆成两帧
      if (ch === '\r' && at === this.buf.length - 1) break
      const line = this.buf.slice(i, at)
      i = ch === '\r' && this.buf[at + 1] === '\n' ? at + 2 : at + 1
      this.line(line)
    }
    this.buf = this.buf.slice(i)
  }

  /** 流结束：把没有分隔符收尾的尾帧也交出去（服务端最后一帧常常不带空行） */
  flush() {
    if (this.buf.length > 0) {
      const rest = this.buf
      this.buf = ''
      for (const line of rest.split(/\r\n|\r|\n/)) this.line(line)
    }
    // 补一个空行，强制 dispatch 尚未收尾的帧
    this.line('')
  }

  private line(raw: string) {
    if (raw === '') {
      this.dispatch()
      return
    }
    if (raw.startsWith(':')) return
    const colon = raw.indexOf(':')
    const field = colon === -1 ? raw : raw.slice(0, colon)
    let value = colon === -1 ? '' : raw.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'event') this.event = value
    else if (field === 'data') this.data.push(value)
    // id / retry 用不上，忽略
  }

  private dispatch() {
    const name = this.event || 'message'
    const payload = this.data.join('\n')
    this.event = ''
    this.data = []
    if (payload) this.emit(name, payload)
  }
}

function isAbortError(e: unknown): boolean {
  return Boolean(e) && (e as Error).name === 'AbortError'
}

/**
 * POST /api/admin/agent/chat/stream，按 SSE 帧回调。
 *
 * 帧顺序：session（会话一建好就发）→ round_start → delta* → round_end →（tool? 再来一轮）
 *        → … → done，出错则以 error 收尾（HTTP 仍是 200）。
 *
 * 用 fetch + ReadableStream 而不是 EventSource：EventSource 发不了
 * Authorization 头和 POST body。
 *
 * 语义：正常跑完 resolve；流前失败抛 StreamUnavailable（调用方回落 agentChat）；
 * 被取消抛 AbortError。流内的 `error` 事件不抛，走 onError —— 那时 HTTP 已经是 200。
 */
export async function streamAgentChat(
  body: AgentChatBody,
  handlers: AgentStreamHandlers,
  opts: StreamAgentChatOptions = {},
): Promise<void> {
  if (typeof fetch !== 'function') throw new StreamUnavailable('当前环境不支持 fetch')

  const { signal, timeoutMs = 180000 } = opts
  const controller = new AbortController()
  const forwardAbort = () => controller.abort()
  if (signal) {
    if (signal.aborted) controller.abort()
    else signal.addEventListener('abort', forwardAbort)
  }
  let timedOut = false
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true
          controller.abort()
        }, timeoutMs)
      : null

  try {
    let res: Response
    try {
      res = await fetch(`${BASE}/api/admin/agent/chat/stream`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          ...(token() ? { Authorization: `Bearer ${token()}` } : {}),
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
    } catch (e) {
      if (isAbortError(e)) throw e
      throw new StreamUnavailable('无法连接流式接口')
    }

    if (!res.ok) {
      // 鉴权失败等仍是普通 JSON：读一下拿 code/message，再交给调用方决定回落
      const text = await res.text().catch(() => '')
      const err = toApiError(res.status, text)
      throw new StreamUnavailable(err.message, res.status)
    }

    // 后端若是老版本/被网关降级成普通 JSON，别硬当 SSE 解析：直接当一次性结果用
    const ctype = res.headers?.get?.('content-type') ?? ''
    if (ctype.includes('application/json')) {
      const text = await res.text().catch(() => '')
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        throw new StreamUnavailable('流式接口返回了无法解析的响应', res.status)
      }
      const candidate = parsed as Partial<AgentChatResult> | null
      if (candidate && typeof candidate.reply === 'string') {
        handlers.onDone?.(candidate as AgentChatResult)
        return
      }
      throw new StreamUnavailable('流式接口返回的不是对话结果', res.status)
    }

    const stream = res.body
    if (!stream || typeof stream.getReader !== 'function') {
      throw new StreamUnavailable('当前浏览器不支持流式读取（ReadableStream）')
    }

    const reader = stream.getReader()
    const decoder = new TextDecoder()
    const parser = new SseParser((name, payload) => {
      let data: Record<string, unknown>
      try {
        data = JSON.parse(payload) as Record<string, unknown>
      } catch {
        return // 坏帧丢一帧，不炸整条流
      }
      switch (name) {
        case 'session':
          if (typeof data.session_id === 'string' && data.session_id) {
            handlers.onSession?.({ session_id: data.session_id, streamed: data.streamed !== false })
          }
          break
        case 'round_start':
          handlers.onRoundStart?.({ round: Number(data.round ?? 0) })
          break
        case 'delta': {
          const text = typeof data.text === 'string' ? data.text : ''
          if (text) handlers.onDelta?.({ text })
          break
        }
        case 'tool':
          handlers.onTool?.({ tool: String(data.tool ?? ''), ok: Boolean(data.ok) })
          break
        case 'round_end':
          handlers.onRoundEnd?.({
            round: Number(data.round ?? 0),
            kind: data.kind === 'tool' ? 'tool' : 'answer',
          })
          break
        case 'done':
          handlers.onDone?.(data as unknown as AgentChatResult)
          break
        case 'error':
          handlers.onError?.({
            code: String(data.code ?? 'error'),
            message: String(data.message ?? '流式对话失败'),
          })
          break
        default:
          break // 未知事件忽略，向前兼容后端加字段
      }
    })

    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) {
          parser.push(typeof value === 'string' ? value : decoder.decode(value, { stream: true }))
        }
      }
      // 收尾：先倒出 decoder 里残留的半个多字节字符，再处理未闭合的尾帧
      const tail = decoder.decode()
      if (tail) parser.push(tail)
      parser.flush()
    } finally {
      try {
        await reader.cancel()
      } catch {
        /* 已经结束/已中止：取消失败不影响结果 */
      }
    }
  } catch (e) {
    if (isAbortError(e) && timedOut) {
      throw new StreamUnavailable(`流式对话超时（${Math.round(timeoutMs / 1000)}s）`, 0, false)
    }
    throw e
  } finally {
    if (timer) clearTimeout(timer)
    if (signal) signal.removeEventListener('abort', forwardAbort)
  }
}

export const confirmProposal = (id: string, confirmToken: string) =>
  request<{
    status: 'executed'
    proposal_id: string
    changes: AgentChange[]
    executed_at: string
    /** 重复确认只回放上次结果，不会二次写入；executed_at 仍是第一次的时间 */
    replayed?: boolean
  }>(`/api/admin/agent/proposals/${id}/confirm`, {
    method: 'POST',
    body: JSON.stringify({ confirm_token: confirmToken }),
  })

/** 刷新恢复用：不返回 confirm_token，拿到的只是提案当前视图 */
export const getProposal = (id: string) =>
  request<AgentProposal>(`/api/admin/agent/proposals/${id}`)

// ---------- R92 管理 Agent 会话 ----------

export interface AgentSessionSummary {
  id: string
  title: string
  created_at: string
  updated_at: string
}

export interface AgentSessionMessage {
  role: 'user' | 'assistant'
  content: string
  data?: AgentChatResult['data'] | null
  created_at: string
}

export const listAgentSessions = () =>
  request<AgentSessionSummary[]>('/api/admin/agent/sessions')

export const getAgentSessionMessages = (id: string) =>
  request<{ id: string; title: string; messages: AgentSessionMessage[] }>(
    `/api/admin/agent/sessions/${id}/messages`,
  )

export const deleteAgentSession = (id: string) =>
  request<void>(`/api/admin/agent/sessions/${id}`, { method: 'DELETE' })

// ---------- 用量统计 ----------

/** 时间窗白名单，与后端 USAGE_WINDOWS 同名；custom 需要同时给 date_from/date_to */
export type UsageWindow = 'today' | '7d' | '30d' | '90d' | 'custom'

/** 各口径共用的指标集合（后端 totals / series / prev 都至少带这些键） */
export interface UsageMetrics {
  tasks: number
  failed: number
  credits: number
  free_tasks: number
  free_credits: number
  prompt_tokens: number
  completion_tokens: number
  total_tokens: number
  tokens: number
  cny: number
}

export interface UsageTotals extends UsageMetrics {
  /** 0 次调用时后端给 null：不许把「没调用」画成 100% */
  fail_rate: number | null
  success_rate: number | null
  has_data: boolean
  /** 上一等长窗口的同口径合计，用于环比 */
  prev: UsageMetrics & { fail_rate: number | null; success_rate: number | null; has_data: boolean }
}

export interface UsageSeriesPoint extends UsageMetrics {
  /** 按天为 "2026-11-06"；window=today 时按小时 "2026-11-06 14:00"（后端只给有数据的小时） */
  date: string
  requests: number
  succeeded: number
}

export interface UsageByModel extends UsageMetrics {
  model: string
  model_uid: string | null
  display_name: string
  kind: string
  provider: string
  /** 0 次调用时 null */
  fail_rate: number | null
  /** 按花费占比；全窗口没有付费花费时退化为按调用占比（见 UsageData.share_basis） */
  share_pct: number
  avg_latency_ms: number
  p95_ms: number
  /** 按花费排序的位次，后端最多给 50 行 */
  rank: number
}

export interface UsageByProvider extends UsageMetrics {
  provider: string
  models: number
  fail_rate: number | null
  share_pct: number
  avg_latency_ms: number
  p95_ms: number
}

export interface UsageTopUser {
  user_id: string
  account: string
  requests: number
  tasks: number
  failed: number
  credits: number
  cny: number
  share_pct: number
}

export interface UsageErrorCode {
  error_code: string
  count: number
  /** 相对失败总数的占比；失败数为 0 时 null */
  share_pct: number | null
}

/** 月度预算：未设置时数值字段全为 null（前端显示「设置月度预算」入口） */
export interface UsageBudget {
  monthly_cny: number | null
  used_cny: number | null
  pct: number | null
  projected_cny: number | null
  month: string | null
  has_data: boolean
}

export interface UsageMeta {
  /** 请求的时间窗 */
  window: UsageWindow
  /** 实际出数的时间窗：为空窗口自动回落时与 window 不同 */
  actual_window: UsageWindow
  grain: 'day' | 'hour'
  date_from: string
  date_to: string
  timezone: string
  updated_at: string
  /** 回落来源窗口；没发生回落时 null */
  fallback_from: UsageWindow | null
  /** 库内最新一条任务的自然日，整页无数据时用来告诉运营「数据最新到哪天」 */
  latest_task_date: string | null
  range_days: number
}

export interface UsageData {
  meta: UsageMeta
  range_days: number
  totals: UsageTotals
  series: UsageSeriesPoint[]
  daily: UsageSeriesPoint[]
  by_model: UsageByModel[]
  by_provider: UsageByProvider[]
  top_users: UsageTopUser[]
  errors: UsageErrorCode[]
  /** share_pct 的分子口径：credits=按付费花费，tasks=全窗口没有付费花费时按调用次数 */
  share_basis: 'credits' | 'tasks'
  budget: UsageBudget
  credits_label: string
  cny_label: string
  credits_include_debt: boolean
}

export interface UsageQuery {
  window?: UsageWindow
  date_from?: string
  date_to?: string
  /** 兼容旧参数：天数（1/7/30/90 映射到同名窗口，其它天数按自定义区间处理） */
  days?: number
}

export const getUsage = (query: UsageQuery | number = {}) => {
  const q: UsageQuery = typeof query === 'number' ? { days: query } : query
  return request<UsageData>(`/api/admin/usage${qs({ window: q.window, date_from: q.date_from, date_to: q.date_to, days: q.days })}`)
}

export const getUsageBudget = () => request<UsageBudget>('/api/admin/usage/budget')

export const setUsageBudget = (monthly_cny: number | null) =>
  request<UsageBudget>('/api/admin/usage/budget', {
    method: 'PUT',
    body: JSON.stringify({ monthly_cny })
  })

// ---------- 模型启停（工作台快速处置） ----------

/** 必须传 uid：同名模型挂多个供应商时，按 model_id 停用会停错记录（附录 A19） */
export const setModelEnabled = (uid: string, enabled: boolean) =>
  request<unknown>(`/api/admin/models/${uid}`, {
    method: 'PUT',
    body: JSON.stringify({ enabled }),
  })

// ---------- R73 发件邮箱（注册验证码用） ----------

export interface MailboxRow {
  id: string
  name: string
  smtp_host: string
  smtp_port: number
  smtp_username: string
  from_email: string
  from_name: string | null
  use_tls: boolean
  enabled: boolean
  last_used_at: string | null
}

/** 创建时 smtp_password 必填；更新时省略 = 保持原密码（不回显密码）。 */
export interface MailboxBody {
  name: string
  smtp_host: string
  smtp_port: number
  smtp_username: string
  smtp_password?: string
  from_email: string
  from_name?: string | null
  use_tls: boolean
  enabled: boolean
}

export const listMailboxes = () =>
  request<{ items: MailboxRow[]; total: number }>('/api/admin/mailboxes')
export const createMailbox = (body: MailboxBody) =>
  request<MailboxRow>('/api/admin/mailboxes', { method: 'POST', body: JSON.stringify(body) })
export const updateMailbox = (id: string, body: MailboxBody) =>
  request<MailboxRow>(`/api/admin/mailboxes/${id}`, {
    method: 'PUT',
    body: JSON.stringify(body),
  })
export const deleteMailbox = (id: string) =>
  request<void>(`/api/admin/mailboxes/${id}`, { method: 'DELETE' })
export const testMailbox = (id: string) =>
  request<{ ok: boolean }>(`/api/admin/mailboxes/${id}/test`, { method: 'POST' })

export interface FeedbackRow {
  id: string
  account: string
  content: string
  contact: string | null
  status: string
  created_at: string
}

export const listFeedback = () =>
  request<{ items: FeedbackRow[]; total: number }>('/api/admin/feedback')
export const updateFeedback = (id: string, status: 'pending' | 'resolved') =>
  request<FeedbackRow>(`/api/admin/feedback/${id}`, {
    method: 'PUT',
    body: JSON.stringify({ status }),
  })

export interface AnnouncementRow {
  id: string
  title: string
  content: string
  created_at: string
}

export const listAnnouncements = () =>
  request<{ items: AnnouncementRow[]; total: number }>('/api/admin/announcements')
export const createAnnouncement = (body: { title: string; content: string }) =>
  request<AnnouncementRow>('/api/admin/announcements', {
    method: 'POST',
    body: JSON.stringify(body),
  })
export const deleteAnnouncement = (id: string) =>
  request<void>(`/api/admin/announcements/${id}`, { method: 'DELETE' })

export interface MessageRow {
  id: string
  title: string
  content: string
  recipient_account: string
  read: boolean
  created_at: string
}

export const listMessages = () =>
  request<{ items: MessageRow[]; total: number }>('/api/admin/messages')
export const createMessage = (body: {
  recipient_account: string
  title: string
  content: string
}) =>
  request<MessageRow>('/api/admin/messages', { method: 'POST', body: JSON.stringify(body) })
export const deleteMessage = (id: string) =>
  request<void>(`/api/admin/messages/${id}`, { method: 'DELETE' })

export interface ForumCategoryRow {
  id: string
  name: string
  description: string
  sort_order: number
  topic_count: number
  created_at: string
}

export interface ForumTopicRow {
  id: string
  category_id: string
  title: string
  content: string
  view_count: number
  reply_count: number
  author: string
  created_at: string
  updated_at: string
}

export interface ForumPostRow {
  id: string
  content: string
  author: string
  created_at: string
}

export const listForumCategories = () =>
  request<{ items: ForumCategoryRow[]; total: number }>('/api/forum/categories')
export const createForumCategory = (body: {
  name: string
  description?: string
  sort_order?: number
}) =>
  request<ForumCategoryRow>('/api/admin/forum/categories', {
    method: 'POST',
    body: JSON.stringify(body),
  })
export const deleteForumCategory = (id: string) =>
  request<void>(`/api/admin/forum/categories/${id}`, { method: 'DELETE' })

export const listForumTopics = (categoryId?: string) =>
  request<{ items: ForumTopicRow[]; total: number }>(
    categoryId
      ? `/api/forum/topics?category_id=${encodeURIComponent(categoryId)}&page_size=100`
      : '/api/forum/topics?page_size=100',
  )
export const getForumTopic = (id: string) =>
  request<ForumTopicRow & { posts: ForumPostRow[] }>(`/api/forum/topics/${id}`)
export const deleteForumTopic = (id: string) =>
  request<void>(`/api/admin/forum/topics/${id}`, { method: 'DELETE' })
export const deleteForumPost = (id: string) =>
  request<void>(`/api/admin/forum/posts/${id}`, { method: 'DELETE' })

// ---------- 免费额度（运行时策略 / 人工发放 / 人工调整） ----------

/**
 * 策略来自哪里：`app_settings` 是运营在后台改过的，`config` 是部署时的默认值。
 * 后台表单要把这个区别显示出来，否则运营分不清"我改的值"和"部署的默认值"。
 */
export interface FreeGrantPolicy {
  enabled: boolean
  daily_grant: number
  grant_hour: number
  source: 'app_settings' | 'config' | string
  defaults: { daily_grant: number; grant_hour: number }
}

export const getFreeQuotaPolicy = () => request<FreeGrantPolicy>('/api/admin/free-quota/policy')

/** 三个字段都可选：只提交改过的字段，没传的保持服务端现值。 */
export const saveFreeQuotaPolicy = (
  body: Partial<Pick<FreeGrantPolicy, 'enabled' | 'daily_grant' | 'grant_hour'>>,
) =>
  request<FreeGrantPolicy>('/api/admin/free-quota/policy', {
    method: 'PUT',
    body: JSON.stringify(body),
  })

/** 点"全体发放"之前的预览：影响多少个活跃用户、总共多少分。 */
export interface FreeGrantPreview {
  users: number
  daily_grant: number
  amount_total: number
  day: string
}

export const previewFreeQuotaGrant = () =>
  request<FreeGrantPreview>('/api/admin/free-quota/preview')

/** 发放结果。`skipped` 是"今天已经发过所以跳过"的人数（幂等，不是失败）。 */
export interface FreeGrantResult {
  day: string
  scope: 'user' | 'all'
  requested: number
  granted: number
  skipped: number
  amount_total: number
  daily_grant: number
}

export const grantFreeQuota = (body: { scope: 'user' | 'all'; user_id?: string; day?: string }) =>
  request<FreeGrantResult>('/api/admin/free-quota/grant', {
    method: 'POST',
    body: JSON.stringify(body),
  })

export interface FreeAdjustResult {
  user_id: string
  account: string
  day: string
  amount: number
  balance_before: number
  balance_after: number
  note: string
  ledger_id: string
}

/** 人工加减免费额度。amount 可负；note 必填（写进流水与审计）。 */
export const adjustFreeQuota = (body: { user_id: string; amount: number; note: string }) =>
  request<FreeAdjustResult>('/api/admin/free-quota/adjust', {
    method: 'POST',
    body: JSON.stringify(body),
  })

export interface FreeQuotaUser {
  user_id: string
  account: string
  status: string
  paid_credits: number
  enabled: boolean
  daily_grant: number
  grant_hour: number
  day: string
  window_open: boolean
  granted_today: boolean
  balance: number
  grant_at: string
  expires_at: string
}

export const getFreeQuotaUser = (account: string) =>
  request<FreeQuotaUser>(`/api/admin/free-quota/user?account=${encodeURIComponent(account)}`)

export interface FreeQuotaAuditRow {
  id: string
  action: string
  summary: string
  actor_account: string
  status: string
  changes: Record<string, unknown>[]
  created_at: string | null
}

export const listFreeQuotaAudits = (limit = 20) =>
  request<{ items: FreeQuotaAuditRow[] }>(`/api/admin/free-quota/audits?limit=${limit}`)

// ---------- 案例审核（把画布发布为案例 · 运营侧） ----------
/*
 * 契约：docs/specs/2026-12-02-case-publish.md §3.2（已冻结）。
 * 三个接口在服务端落地前先按契约写死，落地点位/参数/body 都不再商量：
 *   GET  /api/admin/case-submissions?status=&cursor=&size=
 *   POST /api/admin/case-submissions/{id}/approve
 *   POST /api/admin/case-submissions/{id}/reject   body {reason}
 * 错误体统一是 {code,message}（可能裹在 detail 里），调用方按 ApiError.code 分支：
 * already_reviewed（409，重复审核已终态的提交）/ not_found（404，作者已撤回）/
 * invalid_reason（422，原因超长或为空）。命中 409 时界面要刷新列表，而不是干放着旧状态。
 */

export type CaseSubmissionStatus = 'pending' | 'approved' | 'rejected'

/** 工作流节点：与案例库既有 workflow 同构，prompt 是抽出来的摘要（服务端截断 2000 字） */
export interface CaseWorkflowNode {
  kind: string
  title: string
  prompt: string
}

export interface CaseWorkflow {
  note?: string
  nodes: CaseWorkflowNode[]
  /** 两端下标都指向 nodes；只用于画连线，列表页不画图 */
  edges?: number[][]
}

export interface CaseSubmissionRow {
  id: string
  title: string
  /** 发布者账号（契约 §3.3 的 author 来源）；老响应里可能叫 author，页面两个都认 */
  account?: string
  author?: string
  owner_id?: string
  description: string
  tags: string[]
  node_count: number
  status: CaseSubmissionStatus | string
  reject_reason?: string | null
  created_at: string
  reviewed_at?: string | null
  /** 已审核列表里 detail 可能被裁掉；缺了页面只显示"没有工作流快照" */
  workflow?: CaseWorkflow | null
  cover_asset_id?: string | null
}

export interface CaseSubmissionQuery {
  status?: CaseSubmissionStatus
  cursor?: string | null
  size?: number
}

/** 游标分页信封（与任务/账本同形状）：next_cursor 为 null/缺省表示没有更多 */
export type CaseSubmissionPage = CursorPage<CaseSubmissionRow>

export const listCaseSubmissions = (params: CaseSubmissionQuery = {}) =>
  request<CaseSubmissionPage>(
    `/api/admin/case-submissions${qs(params as Record<string, QueryValue>)}`,
  )

export interface CaseReviewResult {
  id: string
  status: string
  reviewed_at?: string | null
  reject_reason?: string | null
}

export const approveCaseSubmission = (id: string) =>
  request<CaseReviewResult>(
    `/api/admin/case-submissions/${encodeURIComponent(id)}/approve`,
    { method: 'POST' },
  )

/** reason 必填、≤200 字；空串/超长服务端回 422 invalid_reason（前端先拦一道） */
export const rejectCaseSubmission = (id: string, reason: string) =>
  request<CaseReviewResult>(
    `/api/admin/case-submissions/${encodeURIComponent(id)}/reject`,
    { method: 'POST', body: JSON.stringify({ reason }) },
  )
