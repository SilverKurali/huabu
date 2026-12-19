import { Alert, Button, Card, Input, Select, Space, Tag, Tooltip, Typography } from 'antd'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import {
  ApiError,
  agentChat,
  deleteAgentSession,
  getAgentSessionMessages,
  listAgentSessions,
  streamAgentChat,
  StreamUnavailable,
  type AgentChatBody,
  type AgentSessionSummary,
  type AgentChatResult,
  type AgentStreamError,
  confirmProposal,
  getModels,
  getProposal,
  type AgentChange,
  type AgentHistoryItem,
  type AgentProposal,
  type ModelRow,
} from '../api'
import { currentAccount } from '../auth'
import { CodeText, ErrorState, KeyValue, PageHeader } from '../components/ui'
import { fmtTime } from '../format'
import { agentFieldLabel } from '../modelBilling'

/**
 * 确认凭据（confirm_token）只存在本标签页的 sessionStorage 里：
 * 后端 GET /proposals/{id} 故意不返回它，就是不让"刷新页面"变成"拿到执行凭据"。
 * 按 proposal:{id} 存，另存一个最近一单的指针，刷新后先按 id 取回视图，再拼上 token。
 */
/**
 * 工具轮的乐观抑制：模型内部调用是一条 JSON（{"tool": "query.users"}），而 round_end 要等
 * 这一轮吐完才告诉我们 kind=tool —— 真实后端那一轮约 2 秒，先上屏再清会造成"闪一下 JSON"。
 * 所以：以 `{` / `[` 开头、且还没出现中文（显然是给人看的话）的轮，先只显示「正在查询数据…」；
 * round_end 定性为 answer 时在收尾把那轮全量贴上屏（不丢内容），kind=tool 则彻底丢弃。
 */
/** 找到包着某个元素的"会滚动的那一层"：后台布局的滚动发生在外层 overflow:auto，不是 window */
function nearestScroller(el: HTMLElement | null): HTMLElement | null {
  let p = el?.parentElement ?? null
  while (p) {
    const oy = getComputedStyle(p).overflowY
    if ((oy === 'auto' || oy === 'scroll') && p.scrollHeight > p.clientHeight) return p
    p = p.parentElement
  }
  return null
}

function looksLikeToolJson(text: string): 'tool' | 'text' {
  const t = text.replace(/^\s+/, '')
  if (!t || (t[0] !== '{' && t[0] !== '[')) return 'text'
  return /[\u4e00-\u9fff]/.test(t) ? 'text' : 'tool'
}

const LAST_KEY = 'huabu_admin_agent_last'
/** 凭据按「账号 + 提案」存：同一浏览器换账号后不该还能确认上一个账号的提案 */
const tokenKey = (id: string) => `proposal:${currentAccount()}:${id}`

type ProposalPhase =
  | { phase: 'pending'; proposal: AgentProposal; token: string | null }
  | { phase: 'executing'; proposal: AgentProposal; token: string }
  | {
      phase: 'executed'
      proposalId: string
      executedAt: string
      changes: AgentChange[]
      replayed: boolean
    }
  | { phase: 'failed'; proposal: AgentProposal; text: string; token: string | null }

function rememberToken(id: string, token: string) {
  sessionStorage.setItem(tokenKey(id), token)
  sessionStorage.setItem(LAST_KEY, id)
}

function readToken(id: string): string | null {
  const t = sessionStorage.getItem(tokenKey(id))
  return t && t.length > 0 ? t : null
}

function lastProposalId(): string | null {
  return sessionStorage.getItem(LAST_KEY)
}

function forgetProposal(id: string) {
  sessionStorage.removeItem(tokenKey(id))
  if (lastProposalId() === id) sessionStorage.removeItem(LAST_KEY)
}

/** 服务端四种拒绝各有不同处置：冲突要重发、过期要重发、无权找管理员、不存在换一单 */
function confirmFailureText(e: unknown): string {
  if (e instanceof ApiError) {
    // 403 有两种：凭据不对（invalid_token）与不是你的提案（forbidden），别混成一句话
    if (e.status === 403 && e.code === 'invalid_token') {
      return '确认凭据无效或已失效（换了标签页/清过存储/提案已重新发起），请重新发起。'
    }
    if (e.status === 409) return '有人在此期间改了同一项，本次未执行，请重新发起。'
    if (e.status === 410) return '提案已过期，请重新发起。'
    if (e.status === 403) return '当前账号无权执行该提案（提案只对发起它的管理员有效）。'
    if (e.status === 404) return '提案不存在，可能已被处理或已超出保留期。'
    return e.message
  }
  return (e as Error).message
}

function fmtValue(v: unknown): string {
  // 公告允许清空：after === '' 是一次有意的删除，留白会让运营以为"没改"
  if (v === '') return '（清空）'
  if (v === null || v === undefined) return '—'
  if (typeof v === 'boolean') return v ? '是' : '否'
  if (typeof v === 'object') return JSON.stringify(v)
  return String(v)
}

/**
 * 管理 Agent。
 *
 * 关键取舍：聊天与提案分两块显示。Agent 的回复只是"它建议什么"，
 * 提案卡才是"要动什么"，且明确标注尚未修改。确认按钮永远是主动点击，
 * 不做自动确认、不做"一键全部执行"——这类写操作错一次就是计费事故。
 */
export default function Agent({ onNavigate }: { onNavigate?: (page: string) => void }) {
  const [models, setModels] = useState<ModelRow[]>([])
  const [modelId, setModelId] = useState('')
  const [modelsError, setModelsError] = useState('')
  const [loadingModels, setLoadingModels] = useState(true)

  // 展示用消息：在对话历史之外还带查询表格（发给后端的 history 只取 role/content）
  type ChatMessage = { role: 'user' | 'assistant'; content: string; data?: AgentChatResult['data'] }
  const [messages, setMessages] = useState<ChatMessage[]>([])
  // R92 会话：服务端持久化，刷新/换机器可回看；'' = 新对话（未落库）
  const [sessions, setSessions] = useState<AgentSessionSummary[]>([])
  const [sessionId, setSessionId] = useState('')
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  // 并发守卫：一次只允许在飞一个请求，否则两个提案会互相覆盖
  const inflightRef = useRef(false)
  // 请求序号：响应回来时若已不是当前这一次，直接丢弃（防御性，配合上面的锁）
  const seqRef = useRef(0)
  const [chatError, setChatError] = useState('')

  const [proposalState, setProposalState] = useState<ProposalPhase | null>(null)
  const [rejected, setRejected] = useState<{ code: string; message: string } | null>(null)
  const [notice, setNotice] = useState('')

  // 流式生成中的"临时气泡"：delta 逐字追加，done 到达后整条消息由服务端结果替换。
  // 单独存状态而不是直接往 messages 里塞一条，是为了工具轮能整轮丢掉（见 onRoundEnd）
  const [streamActive, setStreamActive] = useState(false)
  const [streamText, setStreamText] = useState('')
  const [streamQuerying, setStreamQuerying] = useState(false)
  // 输入框是否聚焦：聚焦时原生插入光标本身就在闪，气泡里再画一个就是用户说的"两个光标"
  const [composerFocused, setComposerFocused] = useState(false)
  const roundTextRef = useRef('')
  // 卸载时中止在飞的流：既不让 React 对已卸载组件 setState，也不让后端白跑一路生成
  const abortRef = useRef<AbortController | null>(null)
  // 上屏按帧合并：上游一秒能吐几十个 delta，每个都 setState 会把整棵消息树（含表格）重渲染
  // 几十次，肉眼看到的是"跳字"而不是"写字"。这里攒到下一帧只渲染一次。
  const paintRafRef = useRef<number | null>(null)
  const paintPendingRef = useRef('')
  // 流式期间跟着往下滚；用户自己往上翻就不再抢滚动条，翻回底部自动恢复跟随
  const autoScrollRef = useRef(true)
  const streamBubbleRef = useRef<HTMLDivElement | null>(null)
  /**
   * 流式气泡的显示文本：裁掉尾随空白/换行。
   * 模型经常以 "\n" 收尾（多段落、工具轮前后），而光标紧跟文本之后——留着换行光标就被挤到
   * 下一行，看起来是"两行、两个光标"。只裁显示层：最终消息一律用 done.reply 原文，不改内容。
   */
  const trimmedStreamText = streamText.replace(/[\s\u00a0]+$/u, '')

  const paint = useCallback((text: string, immediate = false) => {
    paintPendingRef.current = text
    if (immediate) {
      if (paintRafRef.current !== null) {
        cancelAnimationFrame(paintRafRef.current)
        paintRafRef.current = null
      }
      setStreamText(text)
      return
    }
    if (paintRafRef.current !== null) return
    paintRafRef.current = requestAnimationFrame(() => {
      paintRafRef.current = null
      setStreamText(paintPendingRef.current)
    })
  }, [])

  useEffect(() => {
    return () => {
      abortRef.current?.abort()
      if (paintRafRef.current !== null) cancelAnimationFrame(paintRafRef.current)
    }
  }, [])

  useEffect(() => {
    if (!streamActive) {
      autoScrollRef.current = true
      return
    }
    const reading = () => {
      const el = streamBubbleRef.current
      if (!el) return
      // 离"能看见的下边缘"还差多少：小于一屏的余量就继续跟随，用户往上翻开了就不再抢
      const edge = nearestScroller(el)?.getBoundingClientRect().bottom ?? window.innerHeight
      autoScrollRef.current = edge - el.getBoundingClientRect().bottom < 120
    }
    const opts = { capture: true, passive: true } as AddEventListenerOptions
    document.addEventListener('scroll', reading, opts)
    return () => document.removeEventListener('scroll', reading, opts)
  }, [streamActive])

  // 气泡长出新字就把它拉回视野：否则文字一直在折叠线以下生长，用户只会觉得"卡住了不动"
  useEffect(() => {
    if (!streamActive || !autoScrollRef.current) return
    const el = streamBubbleRef.current
    // jsdom 没实现 scrollIntoView：测试跑不了滚动，但不能因此把整个组件炸掉
    if (typeof el?.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' })
  }, [streamText, streamActive, streamQuerying])

  const textModels = useMemo(() => {
    const list = models.filter((m) => m.kind === 'text' && m.enabled)
    // 默认模型：优先用运营指定的这一条（JSON 输出稳、响应快）；它被下架后
    // 自然回落到列表第一个，不需要后台配置项
    const PREFERRED = 'deepseek-v4.1-flash-1017'
    return [...list].sort(
      (a, b) =>
        Number(b.id === PREFERRED) - Number(a.id === PREFERRED) ||
        a.id.localeCompare(b.id),
    )
  }, [models])

  /** 提案里的 credit_rate 要按目标模型判断叫"预扣"还是"每次扣"，所以按 uid 建索引 */
  const modelByUid = useMemo(() => new Map(models.map((m) => [m.uid, m])), [models])

  const loadModels = useCallback(async () => {
    setLoadingModels(true)
    try {
      const rows = await getModels()
      setModels(rows ?? [])
      setModelsError('')
    } catch (e) {
      setModelsError((e as Error).message)
    } finally {
      setLoadingModels(false)
    }
  }, [])

  useEffect(() => {
    void loadModels()
  }, [loadModels])

  const refreshSessions = useCallback(async () => {
    try {
      setSessions(await listAgentSessions())
    } catch {
      /* 会话列表面板失败不阻塞对话本身 */
    }
  }, [])

  useEffect(() => {
    void refreshSessions()
  }, [refreshSessions])

  /** 打开一个历史会话：拉全部消息（含查询表格），提案卡片不回放（口令已过期） */
  async function openSession(id: string) {
    if (busy) return
    try {
      const detail = await getAgentSessionMessages(id)
      setSessionId(id)
      setMessages(detail.messages.map((m) => ({ role: m.role, content: m.content, data: m.data ?? undefined })))
      setProposalState(null)
      setRejected(null)
      setNotice('')
      setChatError('')
    } catch (e) {
      setChatError((e as Error).message)
    }
  }

  function newSession() {
    setSessionId('')
    setMessages([])
    setProposalState(null)
    setRejected(null)
    setNotice('')
  }

  async function removeSession(id: string) {
    try {
      await deleteAgentSession(id)
      if (id === sessionId) newSession()
      await refreshSessions()
    } catch (e) {
      setChatError((e as Error).message)
    }
  }

  useEffect(() => {
    if (textModels.length > 0 && !modelId) setModelId(textModels[0].uid)
  }, [textModels, modelId])

  /** 刷新恢复：先按 id 取回提案视图（不含 token），token 从 sessionStorage 里拼回来 */
  useEffect(() => {
    const id = lastProposalId()
    if (!id) return
    let cancelled = false
    void getProposal(id)
      .then((view) => {
        if (cancelled) return
        if (view.status && view.status !== 'pending') {
          setNotice(`上次的提案已${view.status === 'executed' ? '执行' : `结束（${view.status}）`}，无需再确认。`)
          forgetProposal(id)
          return
        }
        setProposalState({ phase: 'pending', proposal: view, token: readToken(id) })
      })
      .catch((e) => {
        if (cancelled) return
        forgetProposal(id)
        setNotice(`未能恢复上次的提案：${(e as Error).message}`)
      })
    return () => {
      cancelled = true
    }
  }, [])

  /**
   * done 里的东西就是最终真相：会话 id / 回复 / 提案 / 查询表格一律按服务端来，
   * 前端不拿流里的增量拼接当结果（工具轮的文本已经被丢掉，拼出来是残的）。
   */
  function applyReply(res: AgentChatResult) {
    if (res.session_id && res.session_id !== sessionId) setSessionId(res.session_id)
    void refreshSessions()
    setMessages((m) => [...m, { role: 'assistant', content: res.reply, data: res.data ?? undefined }])
    if (res.proposal) {
      const token = res.proposal.confirm_token ?? null
      if (token) rememberToken(res.proposal.id, token)
      setProposalState({ phase: 'pending', proposal: res.proposal, token })
      setNotice('')
    } else if (res.rejected) {
      // 模型说要改、服务端没让改：这是必须让运营看见的信息，不能吞
      setProposalState(null)
      setRejected(res.rejected)
    } else {
      setRejected(null)
    }
  }

  /**
   * 走流式接口；流一个字都没吐出来就断了（404 / 网络错 / 浏览器没有 ReadableStream）时，
   * 静默回落到原来的一次性 agentChat —— 对运营来说只是"老样子慢一点"，不是"功能坏了"。
   */
  async function runChat(body: AgentChatBody, seq: number): Promise<AgentChatResult | null> {
    // 用对象而不是闭包变量装结果：回调里赋值、外面读取，避免 TS 把变量窄化成 null
    const acc: { received: boolean; done: AgentChatResult | null; failure: AgentStreamError | null } = {
      received: false,
      done: null,
      failure: null,
    }
    roundTextRef.current = ''
    setStreamActive(true)
    paint('', true)
    setStreamQuerying(false)
    const controller = new AbortController()
    abortRef.current = controller

    const fallback = () => {
      // 流没吐出任何东西：把临时气泡撤掉，退回老路径等整段 JSON
      setStreamActive(false)
      paint('', true)
      setStreamQuerying(false)
      return agentChat(body)
    }

    try {
      await streamAgentChat(
        body,
        {
          onSession: ({ session_id }) => {
            acc.received = true
            // 会话一建好就挂上：流还没出完，左侧历史列表已经能出现这一条
            if (session_id !== sessionId) {
              setSessionId(session_id)
              void refreshSessions()
            }
          },
          onRoundStart: () => {
            acc.received = true
            // 新的一轮模型调用：文本从头算（上一轮若是工具轮，已经在 round_end 里清掉了）
            roundTextRef.current = ''
          },
          onDelta: ({ text }) => {
            acc.received = true
            // 契约说 delta 是"本轮已产出文本的增量"，同时容忍整段重发式（新文本以已累积内容开头）
            const prev = roundTextRef.current
            roundTextRef.current = prev && text.startsWith(prev) ? text : prev + text
            if (looksLikeToolJson(roundTextRef.current) === 'tool') {
              // 还认不出是不是给人看的：压住不上屏，只留一个"正在查询数据…"
              setStreamQuerying(true)
              paint('', true)
              return
            }
            setStreamQuerying(false)
            paint(roundTextRef.current)
          },
          onTool: () => {
            acc.received = true
            setStreamQuerying(true)
          },
          onRoundEnd: ({ kind }) => {
            acc.received = true
            if (kind === 'tool') {
              // 这一轮的文本是模型内部的工具调用 JSON，不是给人看的：整轮丢弃
              roundTextRef.current = ''
              paint('', true)
              setStreamQuerying(true)
              return
            }
            // answer：解除抑制，把这一轮全量贴上屏（即使它长得像 JSON，也是给人看的答案）
            setStreamQuerying(false)
            paint(roundTextRef.current, true)
          },
          onDone: (r) => {
            acc.received = true
            acc.done = r
          },
          onError: (e) => {
            acc.received = true
            acc.failure = e
          },
        },
        { signal: controller.signal },
      )
    } catch (e) {
      // 主动取消（卸载/放弃）：安静收场，不弹错
      if ((e as Error)?.name === 'AbortError') return null
      if (seq !== seqRef.current) return null
      const canFallback = e instanceof StreamUnavailable ? e.fallback : true
      if (!acc.received && canFallback) return fallback()
      throw e
    } finally {
      abortRef.current = null
    }

    // 过期响应：请求期间又发了一次（理论上被锁挡住，这里兜底）
    if (seq !== seqRef.current) return null
    if (acc.done) return acc.done
    if (acc.failure) throw new Error(acc.failure.message)
    // 一个字都没收到、也没 done：八成是网关把 SSE 吃了，当作接口不可用
    if (!acc.received) return fallback()
    throw new Error('流式回复意外中断（没有收到完整结果），请重试')
  }

  async function send() {
    if (inflightRef.current) return
    const text = input.trim()
    if (!text || !modelId) {
      // 只有空白/换行时也把框清干净，别留空行让光标停在第二行
      if (!text) setInput('')
      return
    }
    inflightRef.current = true
    const seq = seqRef.current + 1
    seqRef.current = seq
    const history: AgentHistoryItem[] | undefined = messages.length
      ? messages.map((m) => ({ role: m.role, content: m.content }))
      : undefined
    const body: AgentChatBody = {
      message: text,
      model_id: modelId,
      history,
      session_id: sessionId || undefined,
    }
    setInput('')
    setChatError('')
    setMessages((m) => [...m, { role: 'user', content: text }])
    setBusy(true)
    try {
      const res = await runChat(body, seq)
      if (!res || seq !== seqRef.current) return
      applyReply(res)
    } catch (e) {
      if (seq === seqRef.current) setChatError((e as Error).message)
    } finally {
      inflightRef.current = false
      setBusy(false)
      setStreamActive(false)
      paint('', true)
      setStreamQuerying(false)
      roundTextRef.current = ''
    }
  }

  async function doConfirm(proposal: AgentProposal, token: string | null) {
    // 绝不发空 token：后端对空串一律 403，点了也只会得到一个看不懂的拒绝
    if (!token) return
    setProposalState({ phase: 'executing', proposal, token })
    try {
      const res = await confirmProposal(proposal.id, token)
      setProposalState({
        phase: 'executed',
        proposalId: res.proposal_id,
        executedAt: res.executed_at,
        changes: res.changes ?? proposal.changes,
        replayed: Boolean(res.replayed),
      })
      forgetProposal(proposal.id)
    } catch (e) {
      setProposalState({ phase: 'failed', proposal, text: confirmFailureText(e), token })
    }
  }

  function discard() {
    if (proposalState && 'proposal' in proposalState && proposalState.proposal) {
      forgetProposal(proposalState.proposal.id)
    }
    setProposalState(null)
    setRejected(null)
  }

  const noModels = !loadingModels && !modelsError && textModels.length === 0

  return (
    <div>
      <PageHeader
        title="管理 Agent"
        hint="问答直接查库；改动（定价/上下架/调账/封禁/充值审批/公告）只出结构化提案，你拿确认口令确认后才执行，每次执行都留审计。密钥类操作仍需人工。"
      />
      <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
      <Card size="small" style={{ width: 216, flex: '0 0 auto' }} title="历史对话">
        <Button
          size="small"
          block
          style={{
            marginBottom: 8,
            // 已经处在新对话（未落库、无消息）时把按钮藏起来：只留一个点不动的灰按钮
            // 等于告诉运营"这里坏了"。占位保留，避免侧栏高度跳动。
            visibility: !sessionId && messages.length === 0 ? 'hidden' : 'visible',
          }}
          onClick={newSession}
          disabled={!sessionId && messages.length === 0}
        >
          ＋ 新对话
        </Button>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 420, overflowY: 'auto' }}>
          {sessions.length === 0 && (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              还没有会话；发第一句话就会保存。
            </Typography.Text>
          )}
          {sessions.map((s) => (
            <div
              key={s.id}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 4,
                padding: '4px 6px',
                borderRadius: 6,
                background: s.id === sessionId ? 'rgba(4,202,246,0.12)' : 'transparent',
              }}
            >
              <Button
                size="small"
                type="text"
                style={{ flex: 1, minWidth: 0, textAlign: 'left', padding: 0 }}
                title={s.title}
                onClick={() => void openSession(s.id)}
              >
                <span
                  style={{
                    display: 'inline-block',
                    maxWidth: 128,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    fontSize: 12,
                  }}
                >
                  {s.title || '（未命名）'}
                </span>
              </Button>
              <Button
                size="small"
                type="text"
                danger
                aria-label={`删除会话 ${s.title || s.id.slice(0, 6)}`}
                onClick={() => void removeSession(s.id)}
                style={{ padding: '0 4px' }}
              >
                ×
              </Button>
            </div>
          ))}
        </div>
      </Card>
      <div style={{ flex: 1, minWidth: 0 }}>

      {modelsError && <ErrorState error={modelsError} onRetry={() => void loadModels()} />}

      {noModels && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message="还没有可用的文本模型，管理 Agent 无法工作"
          description="请先在「模型 / 定价」上架一个文本模型（kind=text 且已启用），再回来使用。管理 Agent 不会伪造 AI 回复。"
          action={
            onNavigate ? (
              <Button size="small" onClick={() => onNavigate('models')}>
                去上架
              </Button>
            ) : undefined
          }
        />
      )}

      {rejected && (
        <Alert
          type="error"
          showIcon
          closable
          style={{ marginBottom: 12 }}
          message="Agent 提出的修改被服务端拒绝，未生成提案"
          description={rejected.message}
          onClose={() => setRejected(null)}
        />
      )}

      {notice && (
        <Alert
          type="info"
          showIcon
          closable
          style={{ marginBottom: 12 }}
          message={notice}
          onClose={() => setNotice('')}
        />
      )}

      <Card size="small" style={{ marginBottom: 16 }}>
        <Space style={{ marginBottom: 10 }} wrap>
          <label htmlFor="agent-model" style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
            使用模型
          </label>
          <Select
            id="agent-model"
            aria-label="使用模型"
            style={{ width: 280 }}
            value={modelId || undefined}
            onChange={setModelId}
            loading={loadingModels}
            placeholder={textModels.length ? '选择文本模型' : '没有可用文本模型'}
            options={textModels.map((m) => ({
              value: m.uid,
              label: `${m.display_name}（${m.provider_name ?? m.provider}）`,
            }))}
          />
          <Typography.Text type="secondary" style={{ fontSize: 11 }}>
            只用于生成提案，不参与用户计费。
          </Typography.Text>
        </Space>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {messages.map((m, i) => (
            <div
              key={`${m.role}-${i}`}
              style={{
                fontSize: 13,
                lineHeight: 1.7,
                padding: '8px 12px',
                borderRadius: 8,
                background:
                  m.role === 'user'
                    ? 'color-mix(in srgb, var(--brand, #04caf6) 10%, transparent)'
                    : 'color-mix(in srgb, var(--text-primary, #f5f7fa) 4%, transparent)',
                whiteSpace: 'pre-wrap',
              }}
            >
              <div style={{ fontSize: 11, color: 'var(--text-tertiary)', marginBottom: 2 }}>
                {m.role === 'user' ? '你' : 'Agent'}
              </div>
              {m.content}
              {m.data && m.data.rows.length > 0 && (
                <div
                  style={{ marginTop: 8, overflowX: 'auto', fontSize: 12 }}
                  className="agent-query-table"
                >
                  <table style={{ borderCollapse: 'collapse', width: '100%' }}>
                    <thead>
                      <tr>
                        {m.data.columns.map((c) => (
                          <th
                            key={c}
                            style={{
                              textAlign: 'left', padding: '4px 8px', whiteSpace: 'nowrap',
                              borderBottom: '1px solid var(--border-l2, #ffffff1c)',
                              color: 'var(--text-secondary)', fontWeight: 500,
                            }}
                          >
                            {c}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {m.data.rows.map((row, ri) => (
                        <tr key={ri}>
                          {row.map((cell, ci) => (
                            <td
                              key={ci}
                              style={{
                                padding: '4px 8px', whiteSpace: 'nowrap',
                                borderBottom: '1px solid var(--border-l1, #ffffff12)',
                              }}
                            >
                              {String(cell)}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {m.data.note && (
                    <div style={{ fontSize: 11, color: 'var(--text-tertiary)', marginTop: 4 }}>
                      {m.data.note}
                    </div>
                  )}
                </div>
              )}
            </div>
          ))}
          {streamActive && (
            <div
              data-testid="agent-streaming"
              ref={streamBubbleRef}
              aria-live="polite"
              style={{
                fontSize: 13,
                lineHeight: 1.7,
                padding: '8px 12px',
                borderRadius: 8,
                background: 'color-mix(in srgb, var(--text-primary, #f5f7fa) 4%, transparent)',
                whiteSpace: 'pre-wrap',
              }}
            >
              <div style={{ fontSize: 11, color: 'var(--text-tertiary)', marginBottom: 2 }}>
                Agent
              </div>
              {/* 工具轮结束后这里只剩一句「正在查询数据…」：那一轮的模型 JSON 已经被丢弃 */}
              {trimmedStreamText ? (
                <>
                  {trimmedStreamText}
                  {/* 光标是 inline 元素（不是 inline-block）：只跟着最后一个字走，不另起行盒；
                      输入框聚焦时不画它，避免与原生插入光标同时出现（用户报的"两个光标"） */}
                  {!composerFocused && (
                    <span aria-hidden="true" className="agent-caret">
                      ▍
                    </span>
                  )}
                </>
              ) : (
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  {streamQuerying ? '正在查询数据…' : '正在生成…'}
                </Typography.Text>
              )}
            </div>
          )}
          {messages.length === 0 && !streamActive && (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              例：今天平台整体情况怎么样；给 alice 发 100 积分（活动补偿）；把「Agnes 图片 2.5」
              调到 20 积分；待审的充值有哪些；把 kling 的时长档改成 5s/10s。
            </Typography.Text>
          )}
        </div>

        {chatError && (
          <Alert type="error" showIcon style={{ marginTop: 10, fontSize: 12 }} message={chatError} />
        )}

        {/* 没有可用文本模型时干脆不给输入框：留着禁用按钮等于给一个用不了的入口 */}
        {textModels.length > 0 && (
          <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
            <Input.TextArea
              aria-label="给管理 Agent 的话"
              value={input}
              onFocus={() => setComposerFocused(true)}
              onBlur={() => setComposerFocused(false)}
              // 首部换行一律吃掉：Enter 是发送键，不该在框里留下空行占着光标
              onChange={(e) => setInput(e.target.value.replace(/^\n+/, ''))}
              onKeyDown={(e) => {
                // 中文输入法选词时的 Enter 是确认候选，不能当发送（isComposing）
                if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return
                e.preventDefault()
                // 请求在飞时回车不触发（send 内部也有锁），避免两单并发互相覆盖
                if (!inflightRef.current) void send()
              }}
              autoSize={{ minRows: 1, maxRows: 5 }}
              placeholder="用一句话说清要改什么，Enter 发送，Shift+Enter 换行"
            />
            <Button
              type="primary"
              onClick={() => void send()}
              loading={busy}
              disabled={busy || !input.trim()}
            >
              发送
            </Button>
          </div>
        )}
      </Card>

      {proposalState && (
        <ProposalPanel
          state={proposalState}
          modelByUid={modelByUid}
          onConfirm={() => {
            // failed 也要能重试：冲突/过期之后重新点一次，服务端会再校验一遍
            if (proposalState.phase === 'pending' || proposalState.phase === 'failed') {
              void doConfirm(proposalState.proposal, proposalState.token)
            }
          }}
          onDiscard={discard}
          onNavigate={onNavigate}
        />
      )}
      </div>
      </div>
    </div>
  )
}

function ProposalPanel({
  state,
  modelByUid,
  onConfirm,
  onDiscard,
  onNavigate,
}: {
  state: ProposalPhase
  modelByUid: Map<string, ModelRow>
  onConfirm: () => void
  onDiscard: () => void
  onNavigate?: (page: string) => void
}) {
  if (state.phase === 'executed') {
    return (
      <Card size="small" title="提案执行结果" data-testid="agent-proposal">
        <Space direction="vertical" size={8} style={{ width: '100%' }}>
          <Tag color={state.replayed ? 'blue' : 'green'}>
            {state.replayed ? '此前已执行（重放结果）' : '已执行'}
          </Tag>
          <KeyValue label="提案号">
            <CodeText>{state.proposalId}</CodeText>
          </KeyValue>
          <KeyValue label="执行时间">{fmtTime(state.executedAt)}</KeyValue>
          <ChangeList changes={state.changes} modelByUid={modelByUid} />
          <Alert
            type="success"
            showIcon
            style={{ fontSize: 12 }}
            message={
              state.replayed
                ? '这单此前已经执行过，本次只是回放结果，没有二次写入。去「公告与开关」或「模型 / 定价」复核实际值'
                : '已写入服务器，去「公告与开关」或「模型 / 定价」复核实际值'
            }
            description={
              <Space>
                <Button size="small" onClick={() => onNavigate?.('settings')}>
                  去复核公告
                </Button>
                <Button size="small" onClick={() => onNavigate?.('models')}>
                  去复核定价
                </Button>
              </Space>
            }
          />
        </Space>
      </Card>
    )
  }

  const proposal = state.proposal
  const confirming = state.phase === 'executing'
  const token = state.token

  return (
    <Card size="small" title="提案（尚未执行）" data-testid="agent-proposal">
      <Space direction="vertical" size={10} style={{ width: '100%' }}>
        <Alert
          type="warning"
          showIcon
          message="这是提案，尚未修改"
          description="确认后服务端会重新校验权限、有效期与当前值，全部通过才执行一次；期间数据被改会拒绝执行。"
        />
        <div style={{ fontSize: 13 }}>{proposal.summary}</div>
        <KeyValue label="提案号">
          <CodeText>{proposal.id}</CodeText>
        </KeyValue>
        <KeyValue label="有效期至">{fmtTime(proposal.expires_at)}</KeyValue>

        <ChangeList changes={proposal.changes} modelByUid={modelByUid} />

        {state.phase === 'failed' && (
          <Alert type="error" showIcon style={{ fontSize: 12 }} message={state.text} />
        )}

        {!token && (
          <Alert
            type="warning"
            showIcon
            style={{ fontSize: 12 }}
            message="该提案的确认凭据已不在本标签页（换标签页或登出会导致凭据失效），请重新发起"
            description="普通刷新不会丢凭据；丢的是换标签页、关掉标签页、登出或手动清了浏览器存储。为避免误执行，这里不再提供确认按钮。"
          />
        )}

        <Space>
          <Button
            type="primary"
            danger
            onClick={onConfirm}
            loading={confirming}
            disabled={!token}
            title={token ? undefined : '确认凭据已失效'}
          >
            确认执行
          </Button>
          <Button onClick={onDiscard} disabled={confirming}>
            放弃
          </Button>
        </Space>
      </Space>
    </Card>
  )
}

function ChangeList({
  changes,
  modelByUid,
}: {
  changes: AgentChange[]
  modelByUid: Map<string, ModelRow>
}) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      {changes.map((c) => (
        <div
          key={`${c.target_id}-${c.field}`}
          style={{
            fontSize: 12,
            padding: '8px 10px',
            borderRadius: 6,
            background: 'color-mix(in srgb, var(--text-primary, #f5f7fa) 3%, transparent)',
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
          }}
        >
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'baseline' }}>
            <span style={{ fontWeight: 600 }}>{c.target_label}</span>
            {/* 展示中文，原始字段名放 tooltip 里方便对日志，不拿术语砸运营 */}
            <Tooltip title={`字段：${c.field}`}>
              <span style={{ color: 'var(--text-secondary)' }}>
                {agentFieldLabel(
                  c.field,
                  // 公告提案没有模型可查：交给 agentFieldLabel 走中性兜底
                  c.target_id === 'client_notice' ? null : (modelByUid.get(c.target_id) ?? null),
                )}
              </span>
            </Tooltip>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'baseline' }}>
            <ChangeValue value={c.before} />
            <span style={{ color: 'var(--text-tertiary)' }}>→</span>
            <span style={{ color: 'var(--warning)' }}>
              <ChangeValue value={c.after} />
            </span>
          </div>
        </div>
      ))}
    </div>
  )
}

/** 公告正文可能很长：默认截断，点开看全文；空串代表清空，必须显式说出来 */
function ChangeValue({ value }: { value: unknown }) {
  const [open, setOpen] = useState(false)
  const text = typeof value === 'string' ? value : ''
  if (text.length > 40) {
    return (
      <span style={{ whiteSpace: 'pre-wrap' }}>
        {open ? text : `${text.slice(0, 40)}…`}
        <Button size="small" type="link" onClick={() => setOpen((v) => !v)}>
          {open ? '收起' : '展开'}
        </Button>
      </span>
    )
  }
  return <span style={{ whiteSpace: 'pre-wrap' }}>{fmtValue(value)}</span>
}
