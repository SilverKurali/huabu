import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'

import {
  fetchAssetBlob,
  listLibrary,
  refreshBalances,
  uploadImage,
  type LibraryItem,
} from '@/api/client'
import { useCanvasStore, type AgentOperation } from '@/store/canvas'
import {
  MAX_ASK_ROUNDS,
  MAX_TOOL_ROUNDS,
  AssetOpTimeout,
  answerCostHint,
  beginTurn,
  endTurn,
  isTurnRunning,
  subscribeTurnLock,
  turnKeyOf,
  buildAnswerMessage,
  agentTurn,
  deleteAgentAsset,
  duplicateTitleWarnings,
  executeAgentOps,
  missingRequired,
  nextToolRound,
  restoreAgentAsset,
  serverToolResults,
  shouldContinueWithTools,
  toToolResultsPayload,
  type AskAnswer,
  type AskQuestion,
  type PendingAssetDelete,
  type ToolResultPayload,
} from './agent-tools'
import { createTranscriptStore } from './agentTranscripts'
import { useNodeGuide } from '@/onboarding/nodeGuideStore'
import { Select } from '@/components/Select'
import { Tooltip } from '@/components/Tooltip'
import { modelCreditLabel, walletGate } from './balances'
import { useRunner } from './runnerStore'

import './AgentPanel.css'

interface Msg {
  role: 'user' | 'assistant'
  content: string
  ops?: AgentOperation[]
  /** 实际落到画布上的操作条数（原有 5 个 op + 新画布写 op） */
  applied?: number
  /** 工具回执：这一轮模型真的做了什么（读了几条、删了什么、抓了哪个网页） */
  receipts?: { tool: string; ok: boolean; summary: string }[]
  /** 被拒的操作（越界、不认识、重复 op_id）—— 必须让用户看见 */
  blocked?: string[]
  /** 待回答的结构化追问；有值就渲染提问卡 */
  questions?: AskQuestion[]
  /** 这次追问属于第几轮（回答时作为 ask_round 回传，服务端第 4 次丢弃） */
  askRound?: number
  /** 已经回答过的内容（卡片收起后仍留个痕） */
  answered?: string
  /** 模型想删、等用户确认的素材 */
  deletes?: PendingAssetDelete[]
}

/**
 * 删除确认卡的单条状态。
 *
 * `unknown` 是**超时**专用：请求发出去了但没等到回执，可能已经删了也可能没删 ——
 * 它和 `failed`（服务端明确拒绝/报错）必须分开，否则等于骗用户"没删成"。
 */
type DeleteState = 'pending' | 'working' | 'done' | 'kept' | 'failed' | 'restored' | 'unknown'

/**
 * 对话按画布保存（C2），持久化版本。
 *
 * 原始问题：消息原来是 `useState`，而 (a) `SidePanel` 切到「大纲」页签会**卸载**本组件、
 * (b) 切画布是同一个实例换 `canvasId` —— 前一种切回来是一片空白（模型明明已经回过），
 * 后一种把 A 画布的对话接在 B 画布上（串台）。两种情况用户都会以为回复丢了。
 *
 * 现在消息读写全部走 `./agentTranscripts` 的存储层：内存表保证卸载/重挂不丢、切画布
 * 不串台，同时异步落到浏览器 IndexedDB，刷新或重启后还能读回来（同机同浏览器同 profile；
 * 换设备 / 清浏览器数据 / Electron 换 profile 会丢，不做云同步，详见该文件的说明）。
 *
 * 为什么不是 zustand：`store/canvas.ts` 是画布文档本身（保存、导入导出、dirty 判定都挂在
 * 它上面），对话属于本机 UI 会话，不该被写进画布文件、也不该让「有没有未保存改动」跟着变化。
 *
 * 槽位键复用 `turnKeyOf(canvasId)`：还没落库的新画布统一落在一个默认槽位，和
 * 「一轮对话正在跑」的锁是同一个分区口径 —— 否则会出现「锁按 A 分区、历史按 B 分区」。
 *
 * 泛型参数是 `Msg`（消息结构定义在本文件），存储层只依赖 `{ role, content }` 两个字段。
 */
const transcriptStore = createTranscriptStore<Msg>()

/** 测试用：清空所有画布的对话（内存 + 本地存储）。生产代码没有调用点。 */
export function clearAgentTranscripts(): void {
  transcriptStore.clear()
}

/** 空状态的任务入口：只有用户点击后才进入原有发送流程。 */
const CAPABILITIES = [
  {
    label: '分析画布，建议下一步',
    prompt: '看一下我画布上现有的节点，告诉我下一步该做什么，并直接帮我搭好',
    icon: 'M4 12a8 8 0 0116 0M8 12a4 4 0 018 0M12 12v8',
  },
  {
    label: '搭建 15 秒广告流程',
    prompt: '用这些素材做一个 15 秒商业广告的分镜流程，包含脚本、主视觉、配音',
    icon: 'M3 5h18v14H3zM3 10h18M9 5v14',
  },
  {
    label: '优化画布中的提示词',
    prompt: '把我画布上所有图片节点的提示词改写得更专业、更适合商业出图',
    icon: 'M12 20h9M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4z',
  },
  {
    label: '看图写文案',
    prompt: '帮我搭一条流程：先放一张图片，再让文本模型看图写一段推广文案',
    icon: 'M4 5h16v14H4zM8 11l3 3 3-4 4 5H6z',
  },
]

/**
 * 输入框左侧的创作模式。
 * 说明必须与实际后缀一致：只有「只出方案」明确不改画布，
 * 「全能创作」由模型自己判断要不要动手，不能让人以为它一定不动画布。
 */
const MODES = [
  { key: 'auto', label: '全能创作', hint: '按需要决定是否改画布' },
  { key: 'plan', label: '只出方案', hint: '只给说明，不改画布' },
  { key: 'run', label: '搭好并运行', hint: '搭好节点后直接运行' },
]

/**
 * 结构化追问卡。
 *
 * 关键提示必须写在卡片上：协议是"单发 JSON，没有工具回调"，所以用户的回答
 * 只能作为**一条新消息**重发，等于**再调用一次模型、再计一次费**。
 * 把这句话藏起来等于偷偷扣钱。
 */
function AskCard({
  questions,
  hint,
  disabled,
  onSubmit,
}: {
  questions: AskQuestion[]
  hint: string
  disabled: boolean
  onSubmit: (answers: Record<string, AskAnswer>) => void
}) {
  const [answers, setAnswers] = useState<Record<string, AskAnswer>>({})
  const missing = missingRequired(questions, answers)

  const set = (field: string, value: AskAnswer) => setAnswers((prev) => ({ ...prev, [field]: value }))

  return (
    <div className="ap-ask" role="group" aria-label="助手提问">
      <div className="ap-ask-title">助手需要你确认几件事</div>
      {questions.map((q) => (
        <label key={q.field} className="ap-ask-item">
          <span className="ap-ask-q">
            {q.title}
            {q.required && <span className="ap-ask-req"> *</span>}
          </span>
          {(q.type === 'input' || q.type === 'inputNumber') && (
            <input
              className="ap-ask-input"
              type={q.type === 'inputNumber' ? 'number' : 'text'}
              value={typeof answers[q.field] === 'number' || typeof answers[q.field] === 'string' ? String(answers[q.field]) : ''}
              onChange={(e) =>
                set(q.field, q.type === 'inputNumber' ? Number(e.target.value) : e.target.value)
              }
            />
          )}
          {q.type === 'textarea' && (
            <textarea
              className="ap-ask-input ap-ask-textarea"
              rows={3}
              value={typeof answers[q.field] === 'string' ? (answers[q.field] as string) : ''}
              onChange={(e) => set(q.field, e.target.value)}
            />
          )}
          {q.type === 'switch' && (
            <input
              className="ap-ask-switch"
              type="checkbox"
              checked={answers[q.field] === true}
              onChange={(e) => set(q.field, e.target.checked)}
            />
          )}
          {q.type === 'radio' && (
            <span className="ap-ask-options">
              {(q.options ?? []).map((option) => (
                <label key={option} className="ap-ask-option">
                  <input
                    type="radio"
                    name={`ask-${q.field}`}
                    checked={answers[q.field] === option}
                    onChange={() => set(q.field, option)}
                  />
                  {option}
                </label>
              ))}
            </span>
          )}
          {q.type === 'select' && (
            <Select
              className="ap-ask-select"
              ariaLabel={q.title}
              disabled={disabled}
              value={typeof answers[q.field] === 'string' ? (answers[q.field] as string) : ''}
              onChange={(next) => set(q.field, next)}
              options={[
                { value: '', label: '请选择' },
                ...(q.options ?? []).map((option) => ({ value: option, label: option })),
              ]}
            />
          )}
          {q.type === 'checkbox' && (
            <span className="ap-ask-options">
              {(q.options ?? []).map((option) => {
                const current = Array.isArray(answers[q.field]) ? (answers[q.field] as string[]) : []
                return (
                  <label key={option} className="ap-ask-option">
                    <input
                      type="checkbox"
                      checked={current.includes(option)}
                      onChange={() =>
                        set(
                          q.field,
                          current.includes(option)
                            ? current.filter((item) => item !== option)
                            : [...current, option],
                        )
                      }
                    />
                    {option}
                  </label>
                )
              })}
            </span>
          )}
        </label>
      ))}
      <div className="ap-ask-foot">
        {/* 这句不能省：回答＝再跑一次模型，用户有权在点之前知道 */}
        <span className="ap-ask-hint">{hint}</span>
        <button
          type="button"
          className="ap-ask-submit"
          disabled={disabled || missing.length > 0}
          onClick={() => onSubmit(answers)}
        >
          {missing.length > 0 ? `还有 ${missing.length} 题必填` : '提交回答'}
        </button>
      </div>
    </div>
  )
}

export function AgentPanel() {
  const nodes = useCanvasStore((s) => s.nodes)
  const applyOperations = useCanvasStore((s) => s.applyOperations)
  const allModels = useCanvasStore((s) => s.models)
  const loadModels = useCanvasStore((s) => s.loadModels)
  const credits = useCanvasStore((s) => s.credits)
  const freeCredits = useCanvasStore((s) => s.freeCredits)
  const freeWindowOpen = useCanvasStore((s) => s.freeWallet?.window_open)
  const setBalances = useCanvasStore((s) => s.setBalances)
  const run = useRunner((s) => s.run)

  // 实测这几个模型响应快且能稳定输出 JSON，排前面让用户默认用它们
  const PREFERRED = ['glm-5.3', 'qwen3.8-27b', 'sensenova-6.8-flash-lite']

  const textModels = useMemo(() => {
    const list = allModels.filter((m) => m.kind === 'text')
    const rank = (id: string) => {
      const i = PREFERRED.indexOf(id)
      return i === -1 ? PREFERRED.length : i
    }
    // 推荐的排前面，其余按免费优先、价格从低到高
    return [...list].sort(
      (a, b) =>
        rank(a.id) - rank(b.id) || a.credit_rate - b.credit_rate || a.id.localeCompare(b.id),
    )
  }, [allModels])

  const defaultModel = useMemo(() => String(textModels[0]?.uid ?? ''), [textModels])

  const [modelId, setModelId] = useState('')
  /** 附上的图片：assetId + 预览 url */
  const [attachments, setAttachments] = useState<{ id: string; url: string; label: string }[]>([])
  // 附了图就只列能读图的模型，否则模型会回"我无法查看图片"
  const selectableModels = useMemo(
    () => (attachments.length > 0 ? textModels.filter((m) => m.supports_image_input) : textModels),
    [textModels, attachments.length],
  )
  const [mode, setMode] = useState('auto')
  const [input, setInput] = useState('')
  /**
   * 「一轮对话正在跑」必须活在组件外面：`SidePanel` 切到「大纲」标签会卸载本组件
   * （`SidePanel.tsx:169`），本地 state 一起没了，切回来按钮就又能点 —— 用户能
   * 同时开两轮、双扣积分。锁按画布 id 存在模块级表里，卸载/重挂不受影响；
   * 僵尸锁有 `STALE_TURN_MS` 兜底，崩了也不会永远按不动。见 `agent-tools/turnLock.ts`。
   */
  const canvasId = useCanvasStore((s) => s.canvasId)
  const turnKey = turnKeyOf(canvasId)
  /**
   * 当前画布的对话：内存表 + 订阅，来自 `./agentTranscripts`（见文件顶部说明），
   * 不再随组件卸载/切页签丢失，也不会因为刷新被清空。
   */
  const messages = useSyncExternalStore(
    transcriptStore.subscribe,
    () => transcriptStore.read(turnKey),
    () => transcriptStore.read(turnKey),
  )
  /** 写入**当前画布**的槽位：闭包按发送那一刻的 turnKey 走，回复不会落到别的画布 */
  const setMessages = (next: Msg[] | ((prev: Msg[]) => Msg[])) => transcriptStore.write(turnKey, next)
  /**
   * 挂载 / 换画布后把该画布的历史从 IndexedDB 取回（每个画布只读一次盘）。
   * 读不到、没有 indexedDB、存储抛错都在存储层被吞掉，这里拿不到数据也只是空白对话。
   */
  useEffect(() => {
    void transcriptStore.hydrate(turnKey)
  }, [turnKey])
  const busy = useSyncExternalStore(
    subscribeTurnLock,
    () => isTurnRunning(turnKey),
    () => isTurnRunning(turnKey),
  )
  const [error, setError] = useState('')
  const [modeOpen, setModeOpen] = useState(false)
  /** @ 提及菜单：{ query, start } —— start 是 @ 在文本里的位置 */
  const [mention, setMention] = useState<{ query: string; start: number } | null>(null)
  const [mentionIdx, setMentionIdx] = useState(0)
  /** 素材库里的图片，供 @ 引用 */
  const [library, setLibrary] = useState<LibraryItem[]>([])
  const [libThumbs, setLibThumbs] = useState<Record<string, string>>({})
  const [uploading, setUploading] = useState(false)
  /**
   * 跨轮保留的 `op_id` 集合：写操作去重的唯一依据。
   * 必须跨轮保留 —— 模型在工具轮回灌后很容易把同一个 `op_id` 再发一次，
   * 而 `delete_nodes` 重复执行是实打实的破坏。新对话 / 重开面板时清空。
   */
  const seenOpIds = useRef<Set<string>>(new Set())
  /** 素材删除确认卡的执行状态（按 asset_id 记，卡片本身在消息里） */
  const [deleteState, setDeleteState] = useState<
    Record<string, { status: DeleteState; message?: string }>
  >({})
  const fileRef = useRef<HTMLInputElement>(null)
  const modeBtnRef = useRef<HTMLButtonElement>(null)
  const taRef = useRef<HTMLTextAreaElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  /**
   * 切画布要把「本轮之外的残留」一起换掉：`seenOpIds` 是跨轮去重表，
   * 留在上一个画布的 op_id 会把新画布上同 id 的操作误判成重复直接丢掉；
   * 删除回执（deleteState）同理，是上一个画布素材的卡片状态。
   */
  const lastTurnKey = useRef(turnKey)
  useEffect(() => {
    if (lastTurnKey.current === turnKey) return
    lastTurnKey.current = turnKey
    seenOpIds.current = new Set()
    setDeleteState({})
    setError('')
  }, [turnKey])

  // 画布为空时没有任何节点，PromptPanel 不会挂载，模型列表得自己拉
  useEffect(() => {
    void loadModels()
  }, [loadModels])

  // 素材库图片：@ 可以引用，也是「+」上传后回显的来源
  useEffect(() => {
    listLibrary('image')
      .then(async (items) => {
        setLibrary(items)
        const map: Record<string, string> = {}
        for (const it of items.slice(0, 20)) {
          try {
            map[it.id] = await fetchAssetBlob(it.id)
          } catch {
            /* 单张失败跳过 */
          }
        }
        setLibThumbs(map)
      })
      .catch(() => {})
  }, [])

  async function addImage(file: File) {
    setUploading(true)
    setError('')
    try {
      const r = await uploadImage(file)
      const url = await fetchAssetBlob(r.asset_id)
      setAttachments((a) => [...a, { id: r.asset_id, url, label: r.filename || file.name }])
      setLibrary((l) => [
        { id: r.asset_id, kind: 'image', mime: r.mime, bytes: r.bytes, created_at: '', label: r.filename, tags: [], rating: 0, rating_count: 0 },
        ...l,
      ])
      setLibThumbs((m) => ({ ...m, [r.asset_id]: url }))
    } catch (e) {
      setError(e instanceof Error ? e.message : '上传失败')
    } finally {
      setUploading(false)
    }
  }

  useEffect(() => {
    if (!modelId && defaultModel) setModelId(defaultModel)
  }, [defaultModel, modelId])

  // 附了图但当前模型不能读图，自动换成第一个能读图的，省得用户发送后才发现
  useEffect(() => {
    if (attachments.length === 0) return
    const ok = selectableModels.some((m) => String(m.uid ?? m.id) === modelId)
    if (!ok && selectableModels[0]) setModelId(String(selectableModels[0].uid ?? selectableModels[0].id))
  }, [attachments.length, selectableModels, modelId])

  useEffect(() => {
    const list = listRef.current
    if (!list) return
    // 空态内容比滚动区高时，滚到底会把「从任务开始」和标题顶出可视区（只剩半截字）。
    // 没有对话时停在顶部，保证空态从第一行开始读。
    if (messages.length === 0) {
      list.scrollTo({ top: 0 })
      return
    }
    list.scrollTo({ top: list.scrollHeight, behavior: 'smooth' })
  }, [messages, busy])

  /** 画布助手按选中模型的通道判定：免费用完自动半价转付费兜底，窗口未开/双不足才拦 */
  const gate = walletGate(
    selectableModels.find((m) => String(m.uid ?? m.id) === modelId),
    { credits, freeCredits, windowOpen: freeWindowOpen },
  )

  /** 当前选中的模型：只用于展示摘要，费用文案仍复用 modelCreditLabel */
  const currentModel = selectableModels.find((m) => String(m.uid ?? m.id) === modelId)

  /** 回复里已带结算余额：先用它立刻回填，再拉一次双钱包补上免费窗口信息 */
  function applyReplyBalances(res: { paid_credits_left?: number; free_credits_left?: number }) {
    const paid = typeof res.paid_credits_left === 'number' ? res.paid_credits_left : null
    const free = typeof res.free_credits_left === 'number' ? res.free_credits_left : null
    if (paid !== null || free !== null) {
      setBalances(paid ?? useCanvasStore.getState().credits, free ?? useCanvasStore.getState().freeCredits)
    }
    void refreshBalances().then((snap) => {
      if (snap) setBalances(snap.credits, snap.freeCredits, snap.freeWallet)
    })
  }

  async function send(text?: string) {
    const msg = (text ?? input).trim()
    if (!msg || busy || !modelId || gate.blocked) return
    // 先抢锁再动状态：抢不到说明另一轮已经在跑（例如切 tab 前那一轮），
    // 此时连用户消息都不该先落进列表，否则会出现"发了但没人处理"的假象。
    const token = beginTurn(turnKey)
    if (!token) return
    setInput('')
    setError('')
    const history = messages.map((m) => ({ role: m.role, content: m.content }))
    setMessages((m) => [...m, { role: 'user', content: msg }])

    // 模式影响提示词后缀，让同一个入口能出不同结果
    const suffix =
      mode === 'plan'
        ? '\n（只要方案说明，不要改画布，operations 返回空数组）'
        : mode === 'run'
          ? '\n（搭好节点后追加一个 run 操作，直接把流程跑起来）'
          : ''

    try {
      await runTurn({
        message: msg + suffix,
        history,
        toolResults: [],
        toolRound: 0,
        askRound: 0,
      })
    } catch (e) {
      failTurn(e)
    } finally {
      // 带 token 解锁：万一这一轮已经被僵尸兜底释放（或已被新的一轮接管），
      // 这里的 finally 不能把别人的锁解开。
      endTurn(turnKey, token)
    }
  }

  /** 请求失败：报错 + 一条兜底消息，并把附件清掉（避免下次又是同一张图） */
  function failTurn(e: unknown) {
    setError(e instanceof Error ? e.message : '请求失败')
    setMessages((m) => [...m, { role: 'assistant' as const, content: '抱歉，刚才出错了，请再试一次。' }])
    setAttachments([])
  }

  /**
   * 一次完整的「模型 → 执行 → 回执」循环。
   *
   * 循环上限由服务端给：`next_tool_round` 只在模型这一轮真的用了工具 op 才 > 0，
   * 且服务端 `tool_round` 到 2 就不再放工具。这里再夹一次 `MAX_TOOL_ROUNDS`，
   * 免得老服务端不返回该字段时前端自己死循环（每轮都是真金白银的模型调用）。
   */
  async function runTurn(input: {
    message: string
    history: { role: string; content: string }[]
    toolResults: ToolResultPayload[]
    toolRound: number
    askRound: number
  }): Promise<void> {
    const res = await agentTurn({
      message: input.message,
      model_id: modelId,
      history: input.history,
      nodes: nodes.map((n) => ({
        id: n.id,
        kind: n.data.kind,
        title: n.data.title,
        prompt: n.data.prompt,
      })),
      referenced_ids: resolveMentions(input.message),
      image_asset_ids: attachments.map((a) => a.id),
      // 空数组不发：老服务端不认识这些字段，发空值只会让提示词多一段废话
      tool_results: input.toolResults.length > 0 ? input.toolResults : undefined,
      tool_round: input.toolRound,
      ask_round: input.askRound,
    })

    // 助手走的是按量计费的文本模型，回复后两个钱包都可能变
    applyReplyBalances(res)

    // 统一执行器：原有 5 个 op 交给 store，新 op 在前端执行，ask_user 只出卡片
    const outcome = await executeAgentOps(res.operations, { seenOpIds: seenOpIds.current })
    // 撞名检查必须在执行**前**取标题快照：执行后就分不清哪个是刚建的了
    const dupeWarnings = duplicateTitleWarnings(
      outcome.legacy,
      nodes.map((n) => n.data.title),
    )
    const applied = outcome.legacy.length > 0 ? applyOperations(outcome.legacy as AgentOperation[]) : 0

    const runOp = outcome.legacy.find((o) => o.op === 'run') as { ids?: unknown } | undefined
    if (runOp && Array.isArray(runOp.ids)) {
      void run(runOp.ids as string[])
    }

    // 服务端执行的回执（目前只有 web_fetch）与前端的合在一起给用户看
    const receipts = [
      ...outcome.results.map((r) => ({ tool: r.tool, ok: r.ok, summary: r.summary })),
      ...serverToolResults(res),
      // 撞名提示也要给模型看（下一轮它才知道别再造一个），所以同时进 receipts 与 toolResults
      ...dupeWarnings.map((summary) => ({ tool: 'add_node', ok: false, summary })),
    ]

    setMessages((m) => [
      ...m,
      {
        role: 'assistant' as const,
        content: res.reply,
        ops: applied > 0 ? (outcome.legacy as AgentOperation[]) : undefined,
        applied: applied + outcome.applied,
        receipts: receipts.length > 0 ? receipts : undefined,
        blocked: outcome.blocked.length > 0 ? outcome.blocked : undefined,
        questions: outcome.questions.length > 0 ? outcome.questions : undefined,
        askRound: input.askRound + 1,
        deletes: outcome.pendingDeletes.length > 0 ? outcome.pendingDeletes : undefined,
      },
    ])

    // 有工具回执就再跑一轮：模型看到真实数据才能接着做（服务端计数兜上限）
    const round = nextToolRound(res)
    const payload = toToolResultsPayload([
      ...outcome.toolResults,
      ...dupeWarnings.map((summary) => ({ tool: 'add_node', ok: false, summary })),
    ])
    if (shouldContinueWithTools(outcome) && round > 0 && round <= MAX_TOOL_ROUNDS && payload.length > 0) {
      await runTurn({ ...input, toolResults: payload, toolRound: round })
    }
  }

  /**
   * 回答追问卡。
   *
   * 协议没有工具回调，所以答案只能作为**一条新的用户消息**重发 —— 也就是
   * 会再调用一次模型、再计一次费。卡片上已经写明这一点，这里不再重复提示。
   */
  async function submitAnswers(target: Msg, answers: Record<string, AskAnswer>) {
    const questions = target.questions ?? []
    if (questions.length === 0 || busy) return
    const token = beginTurn(turnKey)
    if (!token) return
    const text = buildAnswerMessage(questions, answers)
    const history = messages.map((m) => ({ role: m.role, content: m.content }))
    // 卡片收起并留痕：用户回头能看见自己当时答了什么
    setMessages((list) =>
      list.map((m) => (m === target ? { ...m, questions: undefined, answered: text } : m)),
    )
    setMessages((list) => [...list, { role: 'user', content: text }])
    try {
      await runTurn({
        message: text,
        history,
        toolResults: [],
        toolRound: 0,
        // 第 4 次追问服务端会直接丢弃，这里先夹住，免得白发一次请求
        askRound: Math.min(MAX_ASK_ROUNDS, target.askRound ?? 1),
      })
    } catch (e) {
      failTurn(e)
    } finally {
      endTurn(turnKey, token)
    }
  }

  /** 用户点了确认卡上的"删除"：这时才真的动文件（服务端校验 confirm + 引用） */
  async function confirmDelete(assetId: string) {
    setDeleteState((s) => ({ ...s, [assetId]: { status: 'working' } }))
    try {
      const receipt = await deleteAgentAsset(assetId)
      setDeleteState((s) => ({
        ...s,
        [assetId]: {
          status: 'done',
          message: receipt.restorable
            ? `已删除「${receipt.label}」，文件在暂存区，可撤销`
            : `已删除「${receipt.label}」`,
        },
      }))
      // 素材列表同步移除，@ 提及里不会再有它
      setLibrary((prev) => prev.filter((item) => item.id !== assetId))
    } catch (e) {
      // 超时 ≠ 失败：请求可能已经到服务端并删掉了，只是回执没回来。
      // 这种情况必须给"结果未知"的终态（并提示刷新确认），不能报"删除失败"。
      setDeleteState((s) => ({
        ...s,
        [assetId]: {
          status: e instanceof AssetOpTimeout ? 'unknown' : 'failed',
          message: e instanceof Error ? e.message : '删除失败',
        },
      }))
    }
  }

  /** 删错了：把行与文件一起放回素材库 */
  async function undoDelete(assetId: string) {
    setDeleteState((s) => ({ ...s, [assetId]: { status: 'working' } }))
    try {
      await restoreAgentAsset(assetId)
      setDeleteState((s) => ({ ...s, [assetId]: { status: 'restored', message: '已恢复' } }))
      const fresh = await listLibrary().catch(() => null)
      if (fresh) setLibrary(fresh)
    } catch (e) {
      setDeleteState((s) => ({
        ...s,
        [assetId]: {
          status: e instanceof AssetOpTimeout ? 'unknown' : 'failed',
          message: e instanceof Error ? e.message : '恢复失败',
        },
      }))
    }
  }

  // @ 候选：节点 + 图片素材
  const mentionCandidates = useMemo(() => {
    if (!mention) return []
    const q = mention.query.toLowerCase()
    const nodeItems = nodes
      .filter((n) => !q || n.data.title.toLowerCase().includes(q))
      .map((n) => ({ kind: 'node' as const, id: n.id, label: n.data.title, nodeKind: n.data.kind }))
    const imgItems = library
      .filter((it) => !q || (it.label || '').toLowerCase().includes(q) || '图片'.includes(q))
      .slice(0, 4)
      .map((it) => ({ kind: 'image' as const, id: it.id, label: it.label || '图片素材', nodeKind: 'image' }))
    return [...nodeItems, ...imgItems].slice(0, 8)
  }, [mention, nodes, library])

  /** 从文本里解析出 @到的节点 id —— 用户删掉文字后引用也该失效，所以按文本反查 */
  function resolveMentions(text: string): string[] {
    const ids: string[] = []
    // 标题从长到短匹配，避免「主视觉」被「主视」抢先命中
    const sorted = [...nodes].sort((a, b) => b.data.title.length - a.data.title.length)
    for (const n of sorted) {
      if (text.includes(`@${n.data.title}`) && !ids.includes(n.id)) ids.push(n.id)
    }
    return ids
  }

  /** 光标处是否在 @ 语境里，是就打开菜单 */
  function syncMention(value: string, caret: number) {
    const before = value.slice(0, caret)
    const at = before.lastIndexOf('@')
    if (at === -1) {
      setMention(null)
      return
    }
    // @ 前面必须是开头或空白，否则当成普通字符
    const prev = before[at - 1]
    if (prev && !/\s/.test(prev)) {
      setMention(null)
      return
    }
    const query = before.slice(at + 1)
    // 查询词里不能再有空格或换行，否则视为结束
    if (/[\s\n]/.test(query)) {
      setMention(null)
      return
    }
    setMention({ query, start: at })
    setMentionIdx(0)
  }

  function pickMention(item: { kind: 'node' | 'image'; id: string; label: string }) {
    if (!mention) return
    const ta = taRef.current
    const caret = ta?.selectionStart ?? input.length
    const next = input.slice(0, mention.start) + `@${item.label} ` + input.slice(caret)
    setInput(next)
    setMention(null)
    // 引用图片时把图也附上，模型才能真正看到
    if (item.kind === 'image' && !attachments.some((a) => a.id === item.id)) {
      const url = libThumbs[item.id]
      if (url) setAttachments((a) => [...a, { id: item.id, url, label: item.label }])
    }
    const pos = mention.start + item.label.length + 2
    requestAnimationFrame(() => {
      ta?.focus()
      ta?.setSelectionRange(pos, pos)
    })
  }

  const empty = messages.length === 0

  return (
    <div className="ap-root">
      <div className="ap-head">
        <span className="ap-head-note">当前对话</span>
        <Tooltip
          content={
            busy
              ? '助手正在回复，请稍候再开新对话'
              : empty
                ? '当前已经是新对话'
                : '清空当前画布对话，开始新对话'
          }
        >
          <button
            type="button"
            className="ap-new"
            onClick={() => {
              setMessages([])
              setError('')
              // 新对话 = 新的一段工作：op_id 去重表跟着清空，否则同名 op_id 可能被误判
              seenOpIds.current = new Set()
              setDeleteState({})
            }}
            disabled={empty || busy}
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
              <path d="M12 5v14M5 12h14" />
            </svg>
            新对话
          </button>
        </Tooltip>
      </div>

      <div className="ap-model-row">
        <label className="ap-label" htmlFor="ap-model">模型</label>
        <Select
          id="ap-model"
          ariaLabel="模型"
          value={modelId}
          onChange={setModelId}
          disabled={busy}
          style={{
            flex: 1,
            minWidth: 0,
            height: 32,
            padding: '0 8px',
            border: '1px solid var(--border-l2, #ffffff1c)',
            borderRadius: 'var(--radius-control, 10px)',
            background: 'var(--canvas-node-bg, #171b1f)',
            color: 'var(--text-primary, #f5f7fa)',
            fontSize: 13,
          }}
          options={
            selectableModels.length === 0
              ? [{ value: '', label: '无可用模型' }]
              : selectableModels.map((m) => ({
                  value: String(m.uid ?? m.id),
                  label: m.display_name,
                }))
          }
        />
      </div>
      {currentModel && (
        <p
          className="ap-model-summary"
          title={`${currentModel.display_name} · ${modelCreditLabel(currentModel)}`}
        >
          <span className="ap-model-cost">{modelCreditLabel(currentModel)}</span>
          <span className="ap-model-note">按实际用量结算</span>
        </p>
      )}
      {selectableModels.length === 0 && (
        <div className="ap-hint" role="status">没有可用的文本模型，请联系管理员上架后再试。</div>
      )}

      {/* 消息区独立滚动，输入区固定在下方 */}
      <div ref={listRef} className="ap-list">
        {empty ? (
          <div className="ap-empty">
            <div className="ap-empty-intro">
              <span className="ap-empty-eyebrow">从任务开始</span>
              <p className="ap-empty-title">把想法落成节点流程</p>
              <p className="ap-empty-copy">描述你的目标，或选择一个操作开始。</p>
            </div>

            {/*
              原来这里是四张等高灰卡（28px 图标块 + 箭头 + 内边框），占掉半个面板，
              读起来像「设置项列表」而不是「开始对话」。四个建议本身保留（能力不删），
              改成一行可换行的文字芯：默认无边框无底色，悬停才浮起。
            */}
            <div className="ap-suggests" role="group" aria-label="快捷操作">
              <span className="ap-suggests-label">试试这些</span>
              {CAPABILITIES.map((c) => (
                <button
                  key={c.label}
                  type="button"
                  className="ap-suggest"
                  onClick={() => void send(c.prompt)}
                  disabled={busy || !modelId || gate.blocked}
                >
                  <svg
                    width="12"
                    height="12"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d={c.icon} />
                  </svg>
                  {c.label}
                </button>
              ))}
            </div>
            <p className="ap-empty-note">对话按画布分开保存：切到别的画布不串台，切回来还在。</p>
            <button
              type="button"
              className="ap-guide-link"
              data-testid="agent-node-guide"
              onClick={() => useNodeGuide.getState().show()}
            >
              了解节点与连线
              <span>30 秒图解 →</span>
            </button>
          </div>
        ) : (
          <>
            {messages.map((m, i) => (
              <div key={i} className={`ap-msg ap-msg--${m.role}`}>
                <span className="ap-role">{m.role === 'user' ? '你' : '助手'}</span>
                <div className="ap-bubble">{m.content}</div>
                {typeof m.applied === 'number' && m.applied > 0 && (
                  <span className="ap-ops">已在画布上执行 {m.applied} 个操作</span>
                )}

                {/*
                  工具回执：读了几条节点、删了什么、抓了哪个网页。
                  默认收起 —— 用户多数时候只想知道"做了没有"，要核对时再展开。
                */}
                {m.receipts && m.receipts.length > 0 && (
                  <details className="ap-receipts">
                    <summary>工具回执 {m.receipts.length} 条</summary>
                    <ul>
                      {m.receipts.map((r, k) => (
                        <li key={k} className={r.ok ? 'ap-receipt' : 'ap-receipt ap-receipt--bad'}>
                          <code>{r.tool}</code>
                          <span>{r.summary}</span>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}

                {/* 被拒的操作必须露出来：模型想做但越界/不认识，用户得知道为什么没做 */}
                {m.blocked && m.blocked.length > 0 && (
                  <ul className="ap-blocked">
                    {m.blocked.map((reason, k) => (
                      <li key={k}>{reason}</li>
                    ))}
                  </ul>
                )}

                {/* 素材删除确认：模型只能"申请"，点不点是用户的事 */}
                {m.deletes && m.deletes.length > 0 && (
                  <div className="ap-delete" role="group" aria-label="素材删除确认">
                    <div className="ap-delete-title">助手申请删除这些素材，需要你确认</div>
                    {m.deletes.map((d) => {
                      const state = deleteState[d.assetId]?.status ?? 'pending'
                      const note = deleteState[d.assetId]?.message
                      return (
                        <div key={d.assetId} className="ap-delete-row">
                          <code className="ap-delete-id">{d.assetId.slice(0, 8)}…</code>
                          {state === 'pending' && (
                            <>
                              <button
                                type="button"
                                className="ap-delete-yes"
                                onClick={() => void confirmDelete(d.assetId)}
                              >
                                确认删除
                              </button>
                              <button
                                type="button"
                                className="ap-delete-no"
                                onClick={() =>
                                  setDeleteState((s) => ({ ...s, [d.assetId]: { status: 'kept' } }))
                                }
                              >
                                保留
                              </button>
                            </>
                          )}
                          {state === 'working' && <span className="ap-delete-note">处理中…</span>}
                          {state === 'done' && (
                            <>
                              <span className="ap-delete-note">{note}</span>
                              <button
                                type="button"
                                className="ap-delete-no"
                                onClick={() => void undoDelete(d.assetId)}
                              >
                                撤销
                              </button>
                            </>
                          )}
                          {state === 'restored' && <span className="ap-delete-note">已恢复</span>}
                          {state === 'kept' && <span className="ap-delete-note">已保留，没有删除</span>}
                          {state === 'unknown' && (
                            <>
                              <span className="ap-delete-note ap-delete-note--warn">
                                {note ??
                                  '请求已发出但没等到回执：操作结果未知，请刷新确认，不要直接重复点击。'}
                              </span>
                              <button
                                type="button"
                                className="ap-delete-no"
                                onClick={() => {
                                  void listLibrary()
                                    .then((fresh) => setLibrary(fresh))
                                    .catch(() => setError('刷新素材库失败，请稍后重试'))
                                }}
                              >
                                刷新素材库
                              </button>
                            </>
                          )}
                          {state === 'failed' && (
                            <span className="ap-delete-note ap-delete-note--bad">{note ?? '操作失败'}</span>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}

                {/* 追问已答：留痕，免得用户事后不知道自己当时答了什么 */}
                {m.answered && (
                  <details className="ap-answered">
                    <summary>你的回答</summary>
                    <pre>{m.answered}</pre>
                  </details>
                )}

                {m.questions && m.questions.length > 0 && (
                  <AskCard
                    questions={m.questions}
                    hint={answerCostHint(currentModel?.credit_rate)}
                    disabled={busy}
                    onSubmit={(answers) => void submitAnswers(m, answers)}
                  />
                )}
              </div>
            ))}
            {busy && (
              <div className="ap-planning" role="status">
                <span className="ap-planning-dot" aria-hidden="true" />
                正在规划画布…
              </div>
            )}
          </>
        )}
      </div>

      {/*
        错误一行放在空态/消息分支之外：
        上传失败时即使一条消息都没有，也必须看得见原因。
      */}
      {error && (
        <div className="ap-error" role="alert">{error}</div>
      )}

      <div className="ap-composer">
        {gate.blocked && (
          <div className="ap-gate" role="status">{gate.message}</div>
        )}
        {!gate.blocked && gate.notice && (
          <div className="ap-gate ap-gate-note" role="status">{gate.notice}</div>
        )}

        {mention && mentionCandidates.length > 0 && (
          <div className="ap-mentions" role="group" aria-label="引用候选">
            <div className="ap-mentions-hint">引用节点（↑↓ 选择，Enter 确认）</div>
            {mentionCandidates.map((n, i) => (
              <button
                key={`${n.kind}-${n.id}`}
                type="button"
                className={`ap-mention${i === mentionIdx ? ' ap-mention--active' : ''}`}
                /*
                 * 按下鼠标时只阻止默认行为（保住 textarea 焦点，避免菜单被 blur 关掉），
                 * 真正"选中"只走 onClick：鼠标与键盘（Enter/Space）都只执行一次。
                 */
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => pickMention(n)}
                onMouseEnter={() => setMentionIdx(i)}
              >
                <span className="ap-mention-kind">
                  {n.kind === 'image' ? '图片' : n.nodeKind}
                </span>
                {n.kind === 'image' && libThumbs[n.id] && (
                  <img src={libThumbs[n.id]} alt="" className="ap-mention-thumb" />
                )}
                <span className="ap-mention-label" title={n.label}>{n.label}</span>
              </button>
            ))}
          </div>
        )}

        <div className="ap-input-shell">
          {attachments.length > 0 && (
            <div className="ap-attachments">
              {attachments.map((a) => (
                <div key={a.id} className="ap-attachment">
                  <img src={a.url} alt={a.label} title={a.label} className="ap-attachment-img" />
                  <button
                    type="button"
                    className="ap-remove"
                    aria-label={`移除附件 ${a.label}`}
                    title="移除"
                    onClick={() => setAttachments((list) => list.filter((x) => x.id !== a.id))}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}
          <textarea
            ref={taRef}
            className="ap-input"
            value={input}
            onChange={(e) => {
              setInput(e.target.value)
              syncMention(e.target.value, e.target.selectionStart ?? e.target.value.length)
            }}
            onClick={(e) => {
              const t = e.currentTarget
              syncMention(t.value, t.selectionStart ?? t.value.length)
            }}
            onBlur={() => window.setTimeout(() => setMention(null), 150)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.nativeEvent.isComposing || e.keyCode === 229)) return
              // @ 菜单打开时，方向键和回车归菜单用
              if (mention && mentionCandidates.length > 0) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault()
                  setMentionIdx((i) => (i + 1) % mentionCandidates.length)
                  return
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault()
                  setMentionIdx((i) => (i - 1 + mentionCandidates.length) % mentionCandidates.length)
                  return
                }
                if (e.key === 'Enter' || e.key === 'Tab') {
                  e.preventDefault()
                  pickMention(mentionCandidates[mentionIdx])
                  return
                }
                if (e.key === 'Escape') {
                  e.preventDefault()
                  setMention(null)
                  return
                }
              }
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                void send()
              }
            }}
            placeholder="开始你的创作，或者 @ 引用节点"
            rows={2}
            disabled={busy}
          />

          <div className="ap-tools">
            <div
              className="ap-mode-wrap"
              onKeyDown={(e) => {
                /*
                 * Esc 挂在触发按钮与弹层的共同容器上：
                 * 打开后焦点仍在触发按钮（它是弹层的兄弟节点），
                 * 只挂在弹层上会让"在触发按钮上按 Esc"这条真实路径收不到事件。
                 */
                if (e.key !== 'Escape' || !modeOpen) return
                e.preventDefault()
                e.stopPropagation()
                setModeOpen(false)
                modeBtnRef.current?.focus()
              }}
            >
              <button
                ref={modeBtnRef}
                type="button"
                className="ap-mode"
                aria-expanded={modeOpen}
                aria-controls="ap-mode-menu"
                onClick={() => setModeOpen((v) => !v)}
                disabled={busy}
              >
                {MODES.find((m) => m.key === mode)?.label}
                <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" aria-hidden="true">
                  <path d="M6 9l6 6 6-6" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </button>
              {modeOpen && (
                <div
                  id="ap-mode-menu"
                  className="ap-mode-menu"
                  role="group"
                  aria-label="创作模式"
                >
                  {MODES.map((m) => (
                    <button
                      key={m.key}
                      type="button"
                      className={`ap-mode-item${mode === m.key ? ' ap-mode-item--active' : ''}`}
                      aria-pressed={mode === m.key}
                      onClick={() => {
                        setMode(m.key)
                        setModeOpen(false)
                        modeBtnRef.current?.focus()
                      }}
                    >
                      <span className="ap-mode-label">{m.label}</span>
                      <span className="ap-mode-hint">{m.hint}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            <button
              type="button"
              className="ap-attach"
              onClick={() => fileRef.current?.click()}
              disabled={uploading || busy}
              title="添加图片"
              aria-label="添加图片"
            >
              {uploading ? (
                <span className="ap-attach-busy">…</span>
              ) : (
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M20 11.5l-7.8 7.8a5 5 0 01-7.1-7.1l8.5-8.5a3.5 3.5 0 015 5l-8.5 8.5a2 2 0 01-2.9-2.8l7.8-7.8" />
                </svg>
              )}
            </button>
            <input
              ref={fileRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              multiple
              tabIndex={-1}
              aria-hidden="true"
              style={{ display: 'none' }}
              onChange={(e) => {
                const files = [...(e.target.files ?? [])].slice(0, 4 - attachments.length)
                for (const f of files) void addImage(f)
                e.target.value = ''
              }}
            />

            <div className="ap-tools-spacer" />

            {(() => {
              const ids = resolveMentions(input)
              if (ids.length === 0) return null
              return <span className="ap-refcount">已引用 {ids.length} 个节点</span>
            })()}

            <Tooltip content={
              busy
                ? '正在规划画布，请稍候'
                : gate.blocked
                  ? gate.message
                  : !input.trim()
                    ? '先输入想创作的内容'
                    : !modelId ? '请先选择文本模型' : '发送（Enter）'
            }>
              <button
                type="button"
                className="ap-send"
                onClick={() => void send()}
                disabled={busy || !input.trim() || !modelId || gate.blocked}
                aria-label="发送"
                aria-busy={busy}
              >
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M12 19V5M6 11l6-6 6 6" />
                </svg>
              </button>
            </Tooltip>
          </div>
        </div>
        <div className="ap-composer-hint" aria-hidden="true">
          <span>@ 引用画布节点</span>
          <span><kbd>Enter</kbd> 发送 · <kbd>Shift</kbd> + <kbd>Enter</kbd> 换行</span>
        </div>
      </div>
    </div>
  )
}
