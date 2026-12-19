import { modelChannel, type CanvasNodeData, type NodeKind } from '@huabu/shared'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'

import { favoriteVoice, generate, getTask, listModels, optimizePrompt, refreshBalances, type ModelDto } from '@/api/client'
import { FormDialog } from '@/components/FormDialog'
import { LibraryPicker } from '@/components/LibraryPicker'
import { Select } from '@/components/Select'
import { useProjectStore } from '@/project/store'
import {
  balancesRevision, canvasBinding, isSameBinding, useCanvasStore,
} from '@/store/canvas'
import { currentToken } from '@/store/identity'
import { scheduleAutoDismiss, useTaskStore } from '@/task/store'
import { claimTaskPoll, releaseTaskPoll } from '@/task/taskPollLease'
import { modelCreditLabel, receiptBalances, walletGate } from '../balances'
import { generationRequestParams, resolveGenerationParams } from '../generationParams'
import { collectInputsFromData } from '../inputs'
import { promptBlockReason } from '../runGuards'
import { useRunner } from '../runnerStore'
import { clearNodeFailure, setNodeFailure } from '../nodeFailure'
import { friendlyUpstreamError } from '../upstreamErrors'
import { CAMERA_MOTIONS } from './cameraMotions'

/** 无参数控件的节点品类显示的静态说明（图片/视频/角色卡走 genParams Select 控件） */
const PRESETS: Partial<Record<NodeKind, string>> = {
  audio: '中文 · 24k · mp3',
  text: '自动',
  transcribe: '自动识别语种',
  edit: '16:9 · 720P · 30s',
  script: '20 集 · 每集 90s',
  director: '16:9 · 720P',
}

/** 按供应商分组；只有一个供应商时不显示组名，避免多余层级 */
function groupByProvider(list: ModelDto[]): [string, ModelDto[]][] {
  const groups = new Map<string, ModelDto[]>()
  for (const m of list) {
    const key = m.provider_name || m.provider || '其他'
    const arr = groups.get(key)
    if (arr) arr.push(m)
    else groups.set(key, [m])
  }
  if (groups.size <= 1) {
    const only = [...groups.entries()][0]
    // 单供应商返回空组名，渲染时用 optgroup 会显示空标签，所以标记一下
    return only ? [['', only[1]]] : []
  }
  return [...groups.entries()]
}

/**
 * 参数区。`collapsed` 只由创意节点（图片/视频/文本）传入：
 * 组件本身始终挂载 —— 本地草稿、模型选择、错误与任务轮询都在这里，
 * 收起只改变渲染形态，绝不通过条件卸载来"收起"。
 */
export function PromptPanel({
  nodeId,
  data,
  collapsed = false,
}: {
  nodeId: string
  data: CanvasNodeData
  collapsed?: boolean
}) {
  const updateNodeData = useCanvasStore((s) => s.updateNodeData)
  const addNotice = useTaskStore((s) => s.add)
  const updateNotice = useTaskStore((s) => s.update)
  const edges = useCanvasStore(useShallow((s) => s.edges.filter((edge) => edge.target === nodeId)))
  const upstreamData = useCanvasStore(useShallow((s) =>
    s.edges
      .filter((edge) => edge.target === nodeId)
      .map((edge) => s.nodes.find((node) => node.id === edge.source)?.data),
  ))
  const credits = useCanvasStore((s) => s.credits)
  const freeCredits = useCanvasStore((s) => s.freeCredits)
  const freeWallet = useCanvasStore((s) => s.freeWallet)
  const setBalances = useCanvasStore((s) => s.setBalances)

  const allModels = useCanvasStore((s) => s.models)
  const refreshModelsIfStale = useCanvasStore((s) => s.refreshModelsIfStale)
  // 节点品类 ≠ 模型品类：script 借用 text 模型（见 packages/shared 的 MODEL_CHANNEL），
  // 所以模型目录与能力判断一律按「生成通道」取，而不是直接比 data.kind。
  const channel = modelChannel(data.kind)
  const models = useMemo(() => allModels.filter((m) => m.kind === channel), [allModels, channel])

  // 从素材库手动挑的参考图（与上游连线互不干扰，合并去重）
  const [libOpen, setLibOpen] = useState(false)
  const inputs = useMemo(
    () => collectInputsFromData(nodeId, data, upstreamData, edges),
    [nodeId, data, upstreamData, edges],
  )
  const referenceIds = inputs.referenceIds
  const batchRunning = useRunner((s) => s.running)

  /** 上游里有没有真正的图片产物（决定是否需要「支持参考图/读图」的模型） */
  const upstreamImage = useMemo(
    () => upstreamData.some((source) => {
      // 角色卡的产物也是图片（定妆照），必须和 image 一样触发图片输入筛选，
      // 否则接了角色卡的下游节点会选到读不了图的模型，生成时才失败
      const kind = source?.kind
      return (kind === 'image' || kind === 'character') && Boolean(source?.assetId)
    }),
    [upstreamData],
  )

  /** 手动从素材库挑的参考图也是图片输入，同样要筛模型能力 */
  const manualImages = data.refAssetIds?.length ?? 0
  const hasImageInput = upstreamImage || (manualImages > 0 && (channel === 'image' || channel === 'text'))

  /**
   * 有图片输入时，按节点类型筛选可用模型：
   * - 图片节点：需要支持参考图（图生图）
   * - 文本节点：需要支持读图（多模态理解，用来"看懂这张图再写剧本"）
   * - 其他类型：不涉及图片输入，全部可选
   */
  const [modelId, setModelId] = useState(data.modelId ?? '')
  const [voice, setVoice] = useState(data.voice ?? '')
  const [camera, setCamera] = useState('')
  // R90：比例/分辨率/时长，持久在节点数据上（批量运行、刷新画布都不丢）
  const [ratio, setRatio] = useState(data.ratio ?? '')
  const [resolution, setResolution] = useState(data.resolution ?? '')
  const [duration, setDuration] = useState(data.duration ?? '')

  const currentModel = useMemo(
    () => models.find((m) => String(m.uid ?? m.id) === modelId),
    [models, modelId],
  )
  const voices = currentModel?.voices ?? []

  /**
   * 参数选项：优先用所选模型声明的 supported_params（后台按模型自动匹配），
   * 缺省回落到通用档。只有图片/视频通道有这组参数。
   */
  const genParams = useMemo(
    () => resolveGenerationParams(data.kind, currentModel),
    [data.kind, currentModel],
  )

  // 模型声明的档位变了（切模型/目录刷新）时把不合法的选项归位到第一档
  useEffect(() => {
    if (!genParams) return
    const patch: Partial<CanvasNodeData> = {}
    if (ratio && !genParams.ratios.includes(ratio)) {
      setRatio(genParams.ratios[0])
      patch.ratio = genParams.ratios[0]
    }
    const resOptions = genParams.resolutions.map(String)
    if (resolution && !resOptions.includes(resolution)) {
      setResolution(resOptions[0])
      patch.resolution = resOptions[0]
    }
    if (channel === 'video') {
      const durOptions = genParams.durations.map(String)
      if (duration && !durOptions.includes(duration)) {
        setDuration(durOptions[0])
        patch.duration = durOptions[0]
      }
    }
    if (Object.keys(patch).length) updateNodeData(nodeId, patch)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [genParams])

  // 切换模型时，如果新模型有音色列表而当前音色不在其中，重置为第一个。
  // 模型目录还没加载完时一律不动：否则已保存的非默认音色会被清空再回填默认值。
  useEffect(() => {
    if (models.length === 0 || !currentModel) return
    if (voices.length === 0) {
      if (voice) {
        setVoice('')
        updateNodeData(nodeId, { voice: undefined })
      }
      return
    }
    if (!voices.some((v) => v.id === voice)) {
      setVoice(voices[0].id)
      updateNodeData(nodeId, { voice: voices[0].id })
    }
  }, [models.length, currentModel, voices, voice, nodeId, updateNodeData])

  const usableModels = useMemo(() => {
    let list = models
    // 只有真的有图片输入时才筛：上游文字是拼进提示词的，
    // 不需要模型支持参考图
    if (hasImageInput) {
      if (channel === 'image') list = models.filter((m) => m.supports_reference)
      else if (channel === 'text') list = models.filter((m) => m.supports_image_input)
    }
    // 免费优先、再按价格从低到高排。默认落在第一个上，
    // 这样新节点不会一上来就用最贵的中转模型
    return [...list].sort((a, b) => a.credit_rate - b.credit_rate || a.id.localeCompare(b.id))
  }, [models, hasImageInput, channel])

  const [text, setText] = useState(data.prompt ?? '')
  const [optimizing, setOptimizing] = useState(false)
  const [error, setError] = useState('')
  const [voiceFeedback, setVoiceFeedback] = useState<string | null>(null)
  /**
   * 只表示"这一次提交还在飞"（保存→提交→拿到 task_id）。
   * 任务是否在跑由下面的 polling 派生，绝不用一个会被 effect 卡住的布尔量表达执行态：
   * runner 可能比本地轮询更快拿到终态并清掉 taskId，之前那种 setBusy(true) 就再也回不来。
   */
  const [submitting, setSubmitting] = useState(false)
  const pollRef = useRef<number | null>(null)
  /**
   * 当前轮询实例的作废函数。cleanup/卸载都必须调它 —— 只 clearInterval 是不够的：
   * 已经发出的那一次 `getTask` 回来时还会照常写节点与余额。
   */
  const pollStopRef = useRef<(() => void) | null>(null)
  /** 组件是否还挂着：卸载后所有在飞请求一律作废 */
  const aliveRef = useRef(true)
  const submitLock = useRef(false)

  useEffect(() => {
    // 挂载时只在目录过期（>15s）时才真的拉：一屏多个节点逐个挂载，
    // 每个都打一次 /api/models 会打爆接口。后台增删模型由 TopBar 的
    // 30s 轮询兜底同步。
    void refreshModelsIfStale()
  }, [refreshModelsIfStale])

  useEffect(() => {
    if (models.length === 0) return
    // 节点里存的模型还在可选列表里就保留，否则退到第一个
    const stillValid = usableModels.some((m) => String(m.uid ?? m.id) === modelId)
    if (!stillValid) {
      const next = usableModels.length ? String(usableModels[0].uid ?? usableModels[0].id) : ''
      if (next === modelId) return
      setModelId(next)
      // 必须写回节点：批量运行时靠它知道每个节点该用哪个模型
      updateNodeData(nodeId, { modelId: next || undefined })
    }
  }, [models.length, usableModels, modelId, nodeId, updateNodeData])

  useEffect(() => { setText(data.prompt ?? '') }, [data.prompt])
  useEffect(() => { setModelId(data.modelId ?? '') }, [data.modelId])

  useEffect(() => {
    // StrictMode 下 effect 会 setup → cleanup → setup 走两遍：这里必须**重新挂上**
    // 存活标记，否则第二轮 setup 之后 alive 永远是 false，真实预览里的每次轮询
    // 都会被上下文守卫挡掉（功能看起来完全失效）。
    // 旧请求不会因为这一行复活：cleanup 已经把它所属的那个轮询实例 invalidate 掉了，
    // 每个实例只认自己的 invalidated，不认"组件后来又被挂载"。
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      if (pollRef.current) window.clearInterval(pollRef.current)
      pollStopRef.current?.()
      pollStopRef.current = null
    }
  }, [])

  /**
   * 终态后余额可能因退款/补扣变化，顶栏不能停在提交时的数字。
   *
   * `allow` 在**响应回来的那一刻**再判一次：这期间可能已经卸载/切图/换账号，
   * 迟到的余额绝不能写到新图上。
   */
  function refreshBalance(allow: () => boolean = () => true) {
    // 发请求这一刻的余额版本：回来时若已经有更晚的余额写入（例如另一镜的
    // generate 回执），这份响应就是过期的，绝不能把它盖回去。
    const revision = balancesRevision()
    void refreshBalances().then((snap) => {
      if (!snap || !allow()) return
      if (balancesRevision() !== revision) return
      setBalances(snap.credits, snap.freeCredits, snap.freeWallet)
    })
  }

  /**
   * 当前上下文是否还是"发起这次读写时的那一个"。
   *
   * 绑定的是**完整**上下文：画布/会话/保存世代/画布世代（`canvasBinding` 全部字段）、
   * 导航目标、token 原文。只看 nodeId 不够 —— 切图后同一 nodeId 仍然存在。
   */
  function contextOf(bind: ReturnType<typeof canvasBinding>, token: string | null) {
    return () => {
      if (!aliveRef.current) return false
      if (currentToken() !== token) return false
      if (bind) {
        if (!isSameBinding(bind)) return false
        return useProjectStore.getState().canvasId === bind.canvasId
      }
      // 发起时没有绑定（无画布/无身份）：这期间一旦有了上下文，旧请求就属于过去
      return canvasBinding() === null
    }
  }

  /** 轮询：只认同一个节点上的同一个任务，且上下文没变；每次 await 前后都复核 */
  function pollTask(taskId: string) {
    pollStopRef.current?.()
    // 接管这个任务的轮询权：加载后的兜底对账（`canvas/reconcileTasks`）见到有人
    // 接管就不插手，否则它会抢在面板前面写回终态，把余额刷新、结算警告、上游
    // 错误翻译一起跳过（面板随即判"taskId 已被清"直接收工）。
    const lease = claimTaskPoll(taskId)
    if (!lease) return
    const inContext = contextOf(canvasBinding(), currentToken())
    let invalidated = false
    let finished = false
    const stopInterval = () => {
      if (pollRef.current) {
        window.clearInterval(pollRef.current)
        pollRef.current = null
      }
      // 轮询收工（终态/失效/换任务）就交还接管权，让对账重新有机会接管
      releaseTaskPoll(taskId, lease)
    }
    const invalidate = () => {
      invalidated = true
      stopInterval()
      if (pollStopRef.current === invalidate) pollStopRef.current = null
    }
    pollStopRef.current = invalidate

    const ownsTask = () => {
      if (invalidated || !inContext()) return false
      const node = useCanvasStore.getState().nodes.find((item) => item.id === nodeId)
      return Boolean(node) && node?.data.taskId === taskId
    }

    const tick = async () => {
      if (finished || !ownsTask()) {
        stopInterval()
        return
      }
      let task
      try {
        task = await getTask(taskId)
      } catch {
        /* 轮询偶发失败，下一轮再试；上下文由下一轮的 ownsTask 再判一次 */
        return
      }
      if (finished || !ownsTask()) {
        stopInterval()
        return
      }
      if (task.status === 'succeeded') {
        finished = true
        stopInterval()
        // 成功但结算成欠款：内容照常保留，只把"欠多少积分"讲清楚
        const billingWarning = task.billing?.warning ?? undefined
        updateNodeData(nodeId, {
          status: 'succeeded',
          assetId: task.asset_id ?? undefined,
          taskId: undefined,
          billingWarning,
        })
        updateNotice(taskId, { status: 'succeeded', billingWarning })
        scheduleAutoDismiss(taskId)
        // 成功了就把上一次的失败原因抹掉：健康节点上挂着旧理由比没有理由更糟
        clearNodeFailure(nodeId)
        refreshBalance(inContext)
      } else if (task.status === 'failed') {
        finished = true
        stopInterval()
        updateNodeData(nodeId, { status: 'failed', taskId: undefined, billingWarning: undefined })
        // 上游错误翻成人话（"queue is full"→"上游繁忙…"），认不出的保留原文
        const humanMessage = friendlyUpstreamError(task.error_message)
        // 同一份原文也落到节点上：toast 三秒后消失，节点上的理由要一直在
        setNodeFailure(nodeId, { message: task.error_message, code: task.error_code })
        updateNotice(taskId, {
          status: 'failed',
          errorCode: task.error_code ?? undefined,
          errorMessage: task.error_message ?? undefined,
        })
        setError(humanMessage)
        refreshBalance(inContext)
      }
    }
    // 先立刻查一次：刷新后恢复轮询时不用空等一个周期
    void tick()
    pollRef.current = window.setInterval(() => void tick(), 2000)
  }

  /** 服务端仍在跑的节点：刷新页面或切走再回来要接着轮询，而不是重新提交 */
  const activeTaskId = data.taskId
  const resuming = Boolean(activeTaskId) && (data.status === 'queued' || data.status === 'running')
  /**
   * 执行态一律从权威数据派生：
   * - submitting：本地提交还没返回；
   * - polling：节点上真的挂着一个排队/运行中的任务。
   * 只要 taskId 被清掉（本地轮询或 runner 任意一方拿到终态），busy 立刻变 false。
   */
  const busy = submitting || resuming
  useEffect(() => {
    if (!activeTaskId || !resuming) return
    pollTask(activeTaskId)
    // 卸载/换任务时必须让在飞的那次 getTask 作废（只清 interval 不够）
    return () => pollStopRef.current?.()
    // resuming 变化不需要重启轮询，只认任务 id
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTaskId])

  async function optimize() {
    if (optimizing) return
    const prompt = text.trim()
    if (!prompt) {
      setError('请先填写提示词再优化')
      return
    }
    setOptimizing(true)
    setError('')
    try {
      const res = await optimizePrompt(prompt)
      setText(res.optimized)
      updateNodeData(nodeId, { prompt: res.optimized })
    } catch (err) {
      setError(err instanceof Error ? err.message : '优化失败')
    } finally {
      setOptimizing(false)
    }
  }

  async function send() {
    const prompt = text.trim()
    if (!canSend || submitLock.current) return
    if (useCanvasStore.getState().nodes.find((n) => n.id === nodeId)?.data.taskId) return
    // 防呆闸：占位/空提示词绝不提交（不标失败、不发请求、不扣费）
    const guardReason = promptBlockReason(
      { kind: data.kind, prompt: text, refAssetIds: data.refAssetIds },
      inputs.connections.length > 0,
    )
    if (guardReason) {
      setError(guardReason)
      return
    }
    // 保存 + 提交之间有 await，用锁挡住连点造成的重复提交/重复扣费
    submitLock.current = true
    setSubmitting(true)
    setError('')
    try {
      // 新建的节点可能还没落库，先强制保存一次再生成
      await useCanvasStore.getState().flushSave()
      const requestParams = generationRequestParams(
        { kind: data.kind, ratio, resolution, duration },
        currentModel,
      )
      const res = await generate(
        nodeId,
        modelId,
        prompt,
        referenceIds,
        requestParams.size,
        voice || undefined,
        requestParams.duration,
      )
      // 回执里两个钱包的真实余额（服务端字段与通道无关），直接回填
      const next = receiptBalances(res, { credits, freeCredits })
      setBalances(next.credits, next.freeCredits, freeWallet)
      // 新任务开始：上一次的结算警告说的已经不是这一次，必须清掉
      updateNodeData(nodeId, { status: 'queued', taskId: res.task_id, prompt, billingWarning: undefined })
      // 重新跑起来了：上一次的失败原因（可能挂着"排队已满"）必须立刻撤掉
      clearNodeFailure(nodeId)
      addNotice({
        id: res.task_id,
        nodeId,
        nodeTitle: data.title,
        modelId: models.find((m) => String(m.uid ?? m.id) === modelId)?.display_name ?? modelId,
      })
      pollTask(res.task_id)
    } catch (err) {
      setError(err instanceof Error ? err.message : '生成失败')
    } finally {
      // 拿到 task_id 之后执行态由 polling 表达，这里必须释放提交锁
      submitLock.current = false
      setSubmitting(false)
    }
  }

  // 按**选中模型的钱包**判定：免费用完自动半价转付费兜底（与服务端一致），
  // 窗口未开（07:00 前）或免费+付费都不足时才真正拦截
  const chosen = usableModels.find((m) => String(m.uid ?? m.id) === modelId) ?? currentModel
  const modelIsFree = Boolean(chosen?.is_free)
  const freeRate = chosen?.free_credit_rate ?? 1
  const gate = walletGate(chosen, { credits, freeCredits, windowOpen: freeWallet?.window_open })
  /**
   * 额度提示**全屏只说一次**：顶栏钱包胶囊（`TopBar` 的「付费欠 N · 去充值」）已经
   * 常驻讲钱包状况，节点上再逐节点重复三行（欠款 / 免费不足 / 兜底告知）只会把
   * 每个节点都染红。节点只在「这一次真的发不出去」或「这一次会走半价兜底」时说一句，
   * 其余交给钱包胶囊。
   */
  const quotaLine = gate.blocked
    ? { tone: 'var(--danger, #ef4444)', text: gate.message }
    : gate.notice
      ? { tone: 'var(--warning, #f59e0b)', text: gate.notice }
      : null
  const canSend = !gate.blocked && Boolean(text.trim() || referenceIds.length) && !busy && !batchRunning &&
    !activeTaskId && inputs.errors.length === 0 &&
    usableModels.some((m) => String(m.uid ?? m.id) === modelId) &&
    data.status !== 'running' && data.status !== 'queued'

  /**
   * 生成钮上的标价：与下拉里的 `modelCreditLabel` 同一口径（免费钱包说免费积分，
   * 文本类是预扣后按量结算），只是换成「生成 · N 积分」这种一句话说法。
   */
  const generateLabel = !chosen
    ? '生成'
    : modelIsFree
      ? `生成 · ${freeRate} 免费积分`
      : chosen.kind === 'text'
        ? `生成 · 预扣 ${chosen.credit_rate} 积分`
        : `生成 · ${chosen.credit_rate} 积分`

  /*
   * 收起态必须仍然可见的信息：来源与连接、超限提示、失败原因、欠款、
   * 免费额度不足、结算提醒，以及"任务还在跑，收起不影响回填"。
   * 它们渲染在表单容器之外，收起时不会被 hidden 连带隐藏；
   * PromptPanel 实例自始至终是同一个（表单只是 hidden），轮询与草稿都不受影响。
   */
  const billingNotice = !error && !gate.blocked ? data.billingWarning : undefined
  const hasNotice = inputs.connections.length > 0 || referenceIds.length > 3 || Boolean(error) ||
    Boolean(quotaLine) || Boolean(billingNotice) || resuming

  const notices = (
    <div className="np-notices" data-testid="node-panel-notices">
      {resuming && (
        <div role="status" style={{ color: 'var(--text-secondary, #b2bbc5)' }}>
          任务进行中：收起参数不影响结果回填
        </div>
      )}
      {inputs.connections.map((input) => (
        <div
          key={input.sourceId}
          role="status"
          style={{ color: input.error ? 'var(--text-secondary, #b2bbc5)' : 'var(--brand-ink, var(--brand, #04caf6))' }}
        >
          已连接 · {input.label} · {input.title} · {input.error || '已就绪'}
        </div>
      ))}
      {referenceIds.length > 3 && <div role="alert">最多使用 3 份输入素材，请减少连线或手动引用</div>}
      {error && <div style={{ color: 'var(--danger, #ef4444)' }}>{error}</div>}
      {!error && quotaLine && (
        <div role="status" style={{ color: quotaLine.tone }}>{quotaLine.text}</div>
      )}
      {billingNotice && <div style={{ color: 'var(--warning, #f59e0b)' }}>{billingNotice}</div>}
    </div>
  )

  const form = (
    <div
      // np-deck：这一层是卡片最底部的实色面板，底角要跟着卡片一起圆（NodeCard.css）
      className="nodrag nopan np-deck"
      style={{
        borderTop: '1px solid var(--border-l1, #ffffff12)',
        padding: 10,
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        background: 'color-mix(in srgb, var(--surface-page, #0d1114) 55%, var(--canvas-node-bg, #171b1f))',
      }}
    >
      {/*
        常驻提示（不是 toast）：文本节点的正文在附件里，提示词字段只是驱动的输入。
        两者容易混为一谈——用户改了提示词以为改了剧本。toast 会消失，这条不会。
      */}
      {data.kind === 'text' && data.assetId ? (
        <div
          data-testid="prompt-attachment-hint"
          style={{ fontSize: 11, lineHeight: 1.4, color: 'var(--text-tertiary, #89949f)' }}
        >
          全文在附件里（只读），这里只改提示词——改这里不会改附件
        </div>
      ) : null}
      <span style={{ color: 'var(--text-secondary, #b2bbc5)', fontSize: 12, fontWeight: 500 }}>提示词</span>
      <textarea
        value={text}
        aria-label={`节点提示词：${data.title}`}
        onChange={(e) => {
          setText(e.target.value)
          updateNodeData(nodeId, { prompt: e.target.value })
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void send()
        }}
        placeholder={
          data.kind === 'text'
            ? '描述你想要的文本内容'
            : data.kind === 'audio'
              ? '输入要朗读的文字'
              : '描述你想要的画面内容；连接上游可使用其结果'
        }
        rows={2}
        style={{
          resize: 'none',
          background: 'var(--canvas-bg, #101315)',
          border: '1px solid var(--border-l2, #ffffff1c)',
          borderRadius: 'var(--radius-control, 10px)',
          color: 'var(--text-primary, #f5f7fa)',
          fontSize: 13,
          lineHeight: 1.6,
          padding: 10,
          outline: 'none',
          fontFamily: 'inherit',
        }}
      />

      <button
        type="button"
        data-testid="prompt-optimize"
        onClick={() => void optimize()}
        disabled={optimizing || !text.trim()}
        title="用文本模型把简单描述扩写成详细提示词"
        style={{
          alignSelf: 'flex-end',
          background: 'transparent',
          border: '1px solid var(--border-l2, #ffffff1c)',
          borderRadius: 'var(--radius-control, 10px)',
          color: optimizing ? 'var(--text-tertiary, #89949f)' : 'var(--brand-ink, var(--brand, #04caf6))',
          fontSize: 11,
          padding: '2px 8px',
          cursor: optimizing ? 'not-allowed' : 'pointer',
        }}
      >
        {optimizing ? '优化中…' : '✨ 优化'}
      </button>

      {inputs.connections.map((input) => (
        <div key={input.sourceId} role="status" style={{ fontSize: 11, color: input.error ? 'var(--text-secondary, #b2bbc5)' : 'var(--brand-ink, var(--brand, #04caf6))' }}>
          已连接 · {input.label} · {input.title} · {input.error || '已就绪'}
        </div>
      ))}
      {referenceIds.length > 3 && <div role="alert" style={{ fontSize: 11 }}>最多使用 3 份输入素材，请减少连线或手动引用</div>}

      {(data.kind === 'image' || data.kind === 'text' || data.kind === 'video') && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11 }}>
          {(data.refAssetIds?.length ?? 0) > 0 ? (
            <span style={{ display: 'flex', alignItems: 'center', gap: 5, color: 'var(--brand-ink, var(--brand, #04caf6))' }}>
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M4 7h16M4 12h16M4 17h10" strokeLinecap="round" />
              </svg>
              手动参考图 {data.refAssetIds?.length} 张
            </span>
          ) : (
            <span style={{ color: 'var(--text-tertiary, #89949f)' }}>{upstreamImage ? '参考图来自上游' : '可添加参考图'}</span>
          )}
          <button
            onClick={() => setLibOpen(true)}
            style={{
              marginLeft: 'auto',
              background: 'none',
              border: 'none',
              color: 'var(--brand-ink, var(--brand, #04caf6))',
              fontSize: 11,
              cursor: 'pointer',
              padding: 0,
            }}
          >
            添加参考图
          </button>
          {Boolean(data.refAssetIds?.length) && <button onClick={() => updateNodeData(nodeId, { refAssetIds: [] })} style={{ background: 'none', border: 'none', color: 'var(--text-secondary, #b2bbc5)', fontSize: 11 }}>清除</button>}
        </div>
      )}

      {libOpen && (
        <LibraryPicker
          kind="image"
          onPick={(id) => updateNodeData(nodeId, { refAssetIds: [...new Set([...(data.refAssetIds ?? []), id])] })}
          onClose={() => setLibOpen(false)}
        />
      )}

      {error && (
        <div style={{ color: 'var(--danger, #ef4444)', fontSize: 11, lineHeight: 1.4 }}>{error}</div>
      )}
      {!error && quotaLine && (
        <div role="status" style={{ color: quotaLine.tone, fontSize: 11, lineHeight: 1.4 }}>
          {quotaLine.text}
        </div>
      )}
      {billingNotice && (
        <div style={{ color: 'var(--warning, #f59e0b)', fontSize: 11, lineHeight: 1.4 }}>{billingNotice}</div>
      )}

      <div className="np-control-deck" style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
        <Select
          ariaLabel="生成模型"
          value={modelId}
          onChange={(next) => {
            setModelId(next)
            updateNodeData(nodeId, { modelId: next })
          }}
          disabled={busy || usableModels.length === 0}
          style={{ color: 'var(--text-secondary, #b2bbc5)', fontSize: 12, flex: '1 1 150px', minWidth: 0, maxWidth: 190 }}
          options={
            usableModels.length === 0
              ? [{ value: '', label: models.length ? '无支持当前输入的模型' : '无可用模型' }]
              : groupByProvider(usableModels).flatMap(([prov, list]) =>
                  list.map((m) => ({
                    value: String(m.uid ?? m.id),
                    label: `${m.display_name} · ${modelCreditLabel(m)}`,
                    group: prov || undefined,
                  })),
                )
          }
        />
        {voices.length > 0 && (
          <Select
            ariaLabel="音色"
            title="音色"
            value={voice}
            onChange={(next) => {
              setVoice(next)
              updateNodeData(nodeId, { voice: next })
            }}
            disabled={busy}
            style={{ color: 'var(--text-secondary, #b2bbc5)', fontSize: 12, maxWidth: 110 }}
            options={voices.map((v) => ({ value: v.id, label: v.label }))}
          />
        )}
        {voices.length > 0 && voice && (
          <button
            type="button"
            title="收藏当前音色到音色库"
            aria-label="收藏音色"
            style={{
              background: 'transparent',
              border: 'none',
              color: 'var(--text-tertiary, #89949f)',
              fontSize: 12,
              cursor: 'pointer',
              padding: '0 2px',
            }}
            onClick={() => {
              const v = voices.find((x) => x.id === voice)
              if (!v) return
              void favoriteVoice(v.id, v.label).then(
                () => setVoiceFeedback('已收藏音色，可在「音色库」查看'),
                () => setVoiceFeedback('收藏失败'),
              )
            }}
          >
            ♥
          </button>
        )}
        {channel === 'video' && (
          <Select
            ariaLabel="运镜"
            title="运镜"
            value={camera}
            onChange={(next) => {
              setCamera('')
              if (!next) return
              const motion = CAMERA_MOTIONS.find((m) => m.id === next)
              if (!motion) return
              const value = text.trim() ? `${text.trim()}，${motion.hint}` : motion.hint
              setText(value)
              updateNodeData(nodeId, { prompt: value })
            }}
            disabled={busy}
            style={{ color: 'var(--text-secondary, #b2bbc5)', fontSize: 12, maxWidth: 110 }}
            options={[
              { value: '', label: '无运镜' },
              ...CAMERA_MOTIONS.map((m) => ({ value: m.id, label: m.label })),
            ]}
          />
        )}
        {genParams ? (
          <>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <span style={{ color: 'var(--text-tertiary, #89949f)', fontSize: 11 }}>比例</span>
              <Select
                ariaLabel="画面比例"
                title="画面比例"
                testId="gen-ratio"
                value={ratio || genParams.ratios[0]}
                onChange={(next) => {
                  setRatio(next)
                  updateNodeData(nodeId, { ratio: next })
                }}
                disabled={busy}
                style={{ color: 'var(--text-secondary, #b2bbc5)', fontSize: 12, padding: '2px 8px' }}
                options={genParams.ratios.map((r) => ({ value: r, label: r }))}
              />
            </span>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <span style={{ color: 'var(--text-tertiary, #89949f)', fontSize: 11 }}>分辨率</span>
              <Select
                ariaLabel="分辨率"
                title={channel === 'video' ? '分辨率（高度）' : '分辨率（长边）'}
                testId="gen-resolution"
                value={resolution || String(genParams.resolutions[0])}
                onChange={(next) => {
                  setResolution(next)
                  updateNodeData(nodeId, { resolution: next })
                }}
                disabled={busy}
                style={{ color: 'var(--text-secondary, #b2bbc5)', fontSize: 12, padding: '2px 8px' }}
                options={genParams.resolutions.map((r) => ({
                  value: String(r),
                  label: channel === 'video' ? `${r}P` : `${r}`,
                }))}
              />
            </span>
            {channel === 'video' && genParams.durations.length > 0 && (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <span style={{ color: 'var(--text-tertiary, #89949f)', fontSize: 11 }}>时长</span>
                <Select
                  ariaLabel="时长"
                  title="视频时长（秒）"
                  testId="gen-duration"
                  value={duration || String(genParams.durations[0])}
                  onChange={(next) => {
                    setDuration(next)
                    updateNodeData(nodeId, { duration: next })
                  }}
                  disabled={busy}
                  style={{ color: 'var(--text-secondary, #b2bbc5)', fontSize: 12, padding: '2px 8px' }}
                  options={genParams.durations.map((d) => ({ value: String(d), label: `${d}s` }))}
                />
              </span>
            )}
          </>
        ) : (
          <span
            style={{
              color: 'var(--text-tertiary, #89949f)',
              fontSize: 11,
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
            }}
          >
            {PRESETS[data.kind]}
          </span>
        )}
        {/*
          核心生成动作：带文字的「生成 · N 积分」。
          原先是一枚 28px 圆形「↑」——不说做了什么，也不说自己要花多少，
          点下去才知道扣多少积分（计划书 C4）。动词全产品统一用「生成」，
          title 里的快捷键提示保持原样（既有测试与肌肉记忆都靠它）。
        */}
        <button
          type="button"
          onClick={() => void send()}
          disabled={!canSend}
          aria-label="生成"
          title="生成（Ctrl/Cmd + Enter）"
          className="np-generate"
          data-testid="gen-submit"
        >
          {busy ? (resuming ? '生成中…' : '提交中…') : generateLabel}
        </button>
      </div>
    </div>
  )

  return (
    <>
      {/* 收起时只隐藏表单本体；提示条仍留在可见容器里 */}
      <div className="np-form" data-testid="node-panel-form" hidden={collapsed}>
        {form}
      </div>
      {collapsed && hasNotice && notices}
      {voiceFeedback !== null && (
        <FormDialog
          mode="alert"
          title="收藏音色"
          description={voiceFeedback}
          onClose={() => setVoiceFeedback(null)}
        />
      )}
    </>
  )
}
