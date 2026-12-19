import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'

import { listModels, type ModelDto } from '@/api/client'

import {
  canvasBinding,
  isSameStoryboardBinding,
  useCanvasStore,
  type CanvasBinding,
} from '@/store/canvas'

import { useProjectStore } from '@/project/store'
import { Select } from '@/components/Select'
import { currentIdentity, sessionKey } from '@/store/identity'

import {
  DUBBING_TEXT_LIMIT,
  FOCUSABLE,
  audioModelOptions,
  audioStatusHint,
  clipSpeaker,
  codePointLength,
  dubbingModelLabel,
  dubbingTextProblem,
  modelKey,
  voiceLabel,
} from './dubbing'
import { StoryboardAudioBatchPanel } from './StoryboardAudioBatchPanel'
import { StoryboardImageBatchPanel } from './StoryboardImageBatchPanel'
import { StoryboardVideoBatchPanel } from './StoryboardVideoBatchPanel'
import { audioStatusLabel, deriveRows, isRowBusy, nodeStatusLabel } from './rows'
import { storyboardToCsv } from './exportCsv'
import { estimateStoryboardBudget } from '@/canvas/budget/estimate'
import { useRunner } from '@/canvas/runnerStore'
import {
  speakerCharacters,
  speakerHint,
  suggestVoiceForSpeaker,
} from '@/canvas/character/speakerVoice'
import { STAGE_ORDER, planPipeline, type PipelineStage } from './pipeline'
import { canRunShot, planShotRun } from './shotRun'
import {
  FILTER_LABEL,
  ROW_FILTERS,
  SEARCH_MAX_LENGTH,
  filterAndSearch,
  filterCounts,
  type RowFilter,
} from './filter'
import { usePreviewAsset } from './usePreviewAsset'
import { openDirector3DShot } from '@/studios/NodeStudioAction'
import type { DirectorShotContext } from '@/studios/types'

import './StoryboardTableDialog.css'

/**
 * 「分镜表」：把画布上已有的镜头分组集中列出来，逐行看预览/真实状态、改两个提示词、定位回画布。
 *
 * 三条边界（对应 spec 的数据与安全边界）：
 * 1. **只读派生**：行来自 `groups/nodes/edges`，合法形态只有"1 图片（+1 视频 + 图片→视频边）"，
 *    其它一律进"已跳过"列表并写明原因，绝不猜节点、绝不改画布顺序。
 * 2. **原子保存**：两个提示词交给 store 的一次动作。跨会话/跨画布/成员变化/外部改过/执行中/超预算
 *    都零写入，并把原因如实显示；草稿一直留在窗口里（镜头消失时变成"孤立草稿"，只允许复制或取消）。
 * 3. **上下文强绑定**：切画布（含"导航已换、旧图还没卸载"的间隙）、换账号/换 token 一律强制关闭。
 *    这不只依赖渲染后的 effect —— 每个会写出去的动作（保存/定位/确认放弃）在执行前都再核对一次，
 *    因为"另一个标签页同账号重新登录"只换本机 token，不会触发这里重新渲染。
 */
export interface StoryboardTableDialogProps {
  onClose: () => void
  /** 定位回画布：由 CanvasPage 走既有的节点焦点通道实现 */
  onRevealNode: (nodeId: string) => void
}

const EMPTY_HINT = '画布上还没有可管理的镜头。先用「分镜创作」按脚本建立镜头分组（每个空行一个镜头），'
  + '或把已有的 1 个图片节点（可再带 1 个视频节点并连好图生视频、可选 1 个音频节点）框进一个分组。'

/** 本机 token 原文：同 subject 重新登录时 sessionKey 不变，必须单独比对 */
function readToken(): string | null {
  try {
    return localStorage.getItem('huabu_token')
  } catch {
    return null
  }
}

function identitySignature(): string {
  return `${sessionKey(currentIdentity())}|${readToken() ?? ''}`
}

/**
 * 编辑器草稿。
 *
 * `imageNodeId` / `videoNodeId` 是**打开这一刻**的成员：保存时按它们核对分组，
 * 分组后来少了/多了成员会被 store 拒绝，而不是"只写剩下的那一半"。
 * `base*` 是打开/保存那一刻的已保存值，用来判脏、也用来发现外部修改。
 */
interface EditorState {
  groupId: string
  imageNodeId: string
  videoNodeId: string | null
  /**
   * 打开这一刻已有配音节点的 id（没有配音就是 null）。
   *
   * 它不参与提示词编辑，但必须进成员快照：分组里多了/少了 audio 时保存要拒绝，
   * 而不是"整镜从表里消失"或悄悄只写一半。
   */
  audioNodeId: string | null
  image: string
  video: string
  baseImage: string
  baseVideo: string
}

/**
 * 配音草稿。
 *
 * 这里**不是**第二个台词数据源：它只保存"还没提交的新配音"这一次输入。
 * 一旦提交成功，台词就只活在新建的 audio 节点上，关窗再开显示的是节点的真实值；
 * 修改既有配音一律回到那个节点（定位按钮），表内不会再打开一份可编辑的副本。
 *
 * `imageNodeId` / `videoNodeId` 是打开那一刻的成员，保存时交给 store 做精确快照核对。
 */
interface DubbingDraft {
  groupId: string
  imageNodeId: string
  videoNodeId: string | null
  text: string
  speaker: string
  modelId: string
  voice: string
}

/** 两份配音草稿是否完全相同：保存成功返回时用它判断面板里还是不是提交的那一份 */
function sameDraft(a: DubbingDraft, b: DubbingDraft): boolean {
  return a.groupId === b.groupId
    && a.imageNodeId === b.imageNodeId
    && a.videoNodeId === b.videoNodeId
    && a.text === b.text
    && a.speaker === b.speaker
    && a.modelId === b.modelId
    && a.voice === b.voice
}

/** 表内批量视图：图片（R9 原入口）、视频（R10）、配音（R14，旁增不替换） */
export type BatchView = 'image' | 'video' | 'audio'

type Pending =
  | { kind: 'close' }
  | { kind: 'reveal'; nodeId: string }
  | { kind: 'switch'; groupId: string }
  | { kind: 'dubbing'; groupId: string }
  | { kind: 'batch'; mode: BatchView }
  | { kind: 'director'; groupId: string }
  | { kind: 'dubbing-cancel' }
  | { kind: 'cancel' }

/**
 * 预估是"按现有产物"算的，不含重跑；重跑要再付一次，所以必须让用户知道这一点。
 * 同理：`missing > 0` 时 total 只是下限（找不到模型的条目没算钱）。
 */
const BUDGET_HINT = '按现有产物估算：已生成的镜头不计入；重跑需另算；找不到可用模型的条目没有计入金额'

/** 一行预算文案：金额拆通道 + 钱包拆分 + 缺口。只提示不禁用（最终以服务端结算为准）。 */
function budgetText(budget: ReturnType<typeof estimateStoryboardBudget>): string {
  const parts = budget.channels
    .filter((channel) => channel.count > 0)
    .map((channel) => `${CHANNEL_LABEL[channel.channel]} ${channel.credits}`)
  let text = `预计 ${budget.total} 积分（${parts.join(' · ')}）`
  // 钱包拆分：免费 + 半价兜底 + 纯付费
  if (budget.fallbackItems > 0) {
    text += `，付费 ${budget.paid}（含半价兜底 ${budget.fallbackPaid}）/ 免费 ${budget.freeCredits}`
    text += `，${budget.fallbackItems} 项免费额度已用完将走半价付费`
  } else if (budget.freeCredits > 0) {
    text += `，付费 ${budget.paid} / 免费 ${budget.freeCredits}`
  }
  if (budget.missing > 0) text += `；${budget.missing} 项找不到可用模型，实际会更贵`
  return text
}

const CHANNEL_LABEL: Record<'image' | 'video' | 'audio', string> = {
  image: '图', video: '视频', audio: '配音',
}

/** 生产线 chip 上的阶段名：比预算行的简称更完整（chip 里有空间） */
const STAGE_LABEL: Record<'image' | 'video' | 'audio', string> = {
  image: '图片', video: '视频', audio: '配音',
}

export function StoryboardTableDialog({ onClose, onRevealNode }: StoryboardTableDialogProps) {
  const groups = useCanvasStore((s) => s.groups)
  const nodes = useCanvasStore((s) => s.nodes)
  const edges = useCanvasStore((s) => s.edges)
  const storeCanvasId = useCanvasStore((s) => s.canvasId)
  const allModels = useCanvasStore((s) => s.models)
  const paidCredits = useCanvasStore((s) => s.credits)
  const freeCreditsState = useCanvasStore((s) => s.freeCredits)
  const freeWallet = useCanvasStore((s) => s.freeWallet)
  // 整张画布状态：世代刷新（重新装载/重新登录）也伴随一次 store 更新，必须复核原绑定
  const canvasState = useCanvasStore()
  // 导航目标先变、旧图还在 store 里的间隙也要立刻关闭
  const navCanvasId = useProjectStore((s) => s.canvasId)

  const model = useMemo(() => deriveRows({ nodes, edges, groups }), [nodes, edges, groups])
  const rows = model.rows

  /**
   * 行筛选。只影响**视图**：不改行、不改画布、也不影响三个批量面板的默认勾选
   * （那些各有自己的规则，混在一起用户就猜不透"点了会跑哪些"）。
   */
  const [rowFilter, setRowFilter] = useState<RowFilter>('all')
  /** 搜索词：与口径是与关系（先口径后搜索），所以 chip 上的计数始终与口径一致 */
  const [keyword, setKeyword] = useState('')
  const counts = useMemo(() => filterCounts(rows), [rows])
  const visibleRows = useMemo(
    () => filterAndSearch(rows, rowFilter, keyword),
    [rows, rowFilter, keyword],
  )

  /**
   * 整条链的预算预估。
   *
   * 只读派生：不扣费、不提交、不改节点。用户点「批量生成」之前唯一能看到总价的地方
   * ——此前每镜只显示自己那一项，12 镜 × 3 通道要自己加 36 次。
   *
   * 图片/视频的模型 id 不在 `StoryboardTableRow` 上，所以按节点 id 现取。
   */
  const budget = useMemo(
    () => estimateStoryboardBudget(model, allModels, {
      modelOf: (nodeId) => nodes.find((node) => node.id === nodeId)?.data.modelId,
      // 动态折算：把当前真实免费余额喂给预估函数，免费耗尽后超出部分按半价兜底折算成付费，
      // 与服务端 generate.py 的兜底扣费完全对齐——用户看到的预估就是真实会扣的钱。
      freeBalance: freeCreditsState,
      freeWindowOpen: freeWallet?.window_open ?? true,
    }),
    [model, allModels, nodes, freeCreditsState, freeWallet],
  )

  /**
   * 生产线条：三段进度 + "下一步"。
   *
   * 只派生、不执行：点 chip 走的是既有 `requestBatch`（三个批量入口自带模型确认、
   * 预算确认、停止与续跑），再写一套执行只会分叉。
   */
  const pipeline = useMemo(() => planPipeline(model), [model])

  /** 阶段 → 该阶段的预估积分（来自上面 R24 的通道拆分；必须在 budget 之后算） */
  const stageCredits = useMemo(() => {
    const map: Record<PipelineStage, number> = { image: 0, video: 0, audio: 0 }
    for (const channel of budget.channels) map[channel.channel] = channel.credits
    return map
  }, [budget])

  /**
   * 导出镜头清单（CSV）。
   *
   * 与 R22 的媒体导出互补：那边给的是文件，这边给的是"第几镜、画面提示词是什么、
   * 台词是什么、做到哪一步了"——交付给剪辑和客户时两样都要。
   * 0 镜时按钮禁用：导出一个只有表头的空表没有任何意义。
   */
  function exportList() {
    const result = storyboardToCsv(model)
    const blob = new Blob([result.text], { type: 'text/csv;charset=utf-8' })
    const href = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    const now = new Date()
    const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`
      + `${String(now.getDate()).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}`
      + `${String(now.getMinutes()).padStart(2, '0')}`
    anchor.href = href
    anchor.download = `分镜清单-${stamp}.csv`
    anchor.rel = 'noopener'
    anchor.style.display = 'none'
    document.body.appendChild(anchor)
    try {
      anchor.click()
    } finally {
      anchor.remove()
      // 延迟释放：click() 返回时部分浏览器还要去取 blob（与 R22 downloadBlob 同口径）
      window.setTimeout(() => { URL.revokeObjectURL(href) }, 1000)
    }
  }

  /** 展示既有配音的真实模型名/音色名：以当前目录为准，目录里找不到就如实显示 id */
  const catalogModels = canvasState.models ?? []
  const modelOf = (id?: string) => (
    id ? catalogModels.find((item) => modelKey(item) === id) : undefined
  )
  const modelLabelOf = (id?: string) => {
    if (!id) return '未选模型'
    return modelOf(id)?.display_name ?? id
  }

  const [editor, setEditor] = useState<EditorState | null>(null)
  const [dubbing, setDubbing] = useState<DubbingDraft | null>(null)
  /**
   * 表内的批量视图：`null`=分镜表本身，`'image'`=批量生成图片，`'video'`=批量生成视频，
   * `'audio'`=批量生成配音。只切换视图，不关闭窗口、不提交任何生成。
   */
  const [batch, setBatch] = useState<BatchView | null>(null)
  /** 本次打开配音面板时复核过的目录；`null` = 还没拿到（选择框空着，不允许提交） */
  const [audioCatalog, setAudioCatalog] = useState<ModelDto[] | null>(null)
  const [savingDubbing, setSavingDubbing] = useState(false)
  /** 正在试听的镜头（同一时刻只允许一个播放器） */
  const [audition, setAudition] = useState<string | null>(null)
  const [pending, setPending] = useState<Pending | null>(null)
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null)
  const [closed, setClosed] = useState(false)

  const panelRef = useRef<HTMLDivElement>(null)
  const restoreFocusRef = useRef<HTMLElement | null>(null)
  const bindRef = useRef<CanvasBinding | null>(null)
  const signatureRef = useRef(identitySignature())
  /** 强制关闭只发生一次：卸载前的最后几帧不要再触发一次 onClose */
  const closedRef = useRef(false)
  /** 目录请求/保存请求的实例序号：晚到的响应一律丢弃（关闭、切行、重复点击都算过期） */
  const catalogSeqRef = useRef(0)
  const saveSeqRef = useRef(0)
  /**
   * 配音编辑器的实例 id。
   *
   * 打开/结束/切换配音面板都会 +1：一次保存只属于它启动时的那个实例，
   * 期间用户取消、切行、关窗、卸载之后，即使目录晚到也绝不再写回任何镜头。
   */
  const dubbingInstanceRef = useRef(0)
  /** 组件是否还挂着：卸载后所有在飞请求都必须作废（cleanup 里置 false） */
  const aliveRef = useRef(true)
  const dubTextRef = useRef<HTMLTextAreaElement>(null)
  /** 已经因"打开配音面板"落过焦点的镜头：避免每次改字都抢焦点 */
  const dubFocusRef = useRef<string | null>(null)

  /** 配音编辑实例结束：让所有在飞保存/目录请求作废，并收掉"保存中"标记 */
  const endDubbingInstance = useCallback(() => {
    dubbingInstanceRef.current++
    saveSeqRef.current++
    catalogSeqRef.current++
    setSavingDubbing(false)
  }, [])

  const close = useCallback(() => {
    if (closedRef.current) return
    closedRef.current = true
    // 关窗等于结束编辑实例：迟到的保存/目录一律不许再写
    dubbingInstanceRef.current++
    saveSeqRef.current++
    catalogSeqRef.current++
    setClosed(true)
    onClose()
  }, [onClose])

  /** 上下文失效（切画布/换身份）：不提示、不写回、不定位，直接关掉 */
  const forceClose = useCallback((message: string) => {
    if (closedRef.current) return
    closedRef.current = true
    dubbingInstanceRef.current++
    saveSeqRef.current++
    catalogSeqRef.current++
    setEditor(null)
    setDubbing(null)
    setPending(null)
    setNotice({ tone: 'error', text: message })
    setClosed(true)
    onClose()
  }, [onClose])

  // 打开时绑定一次上下文，并把初始焦点收进窗口；关闭/卸载后把焦点还给入口
  useEffect(() => {
    aliveRef.current = true
    bindRef.current = canvasBinding()
    signatureRef.current = identitySignature()
    restoreFocusRef.current = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null
    panelRef.current?.focus()
    return () => {
      // 真卸载（父级直接把窗口摘掉）时没有任何 onClose 可依赖：
      // 必须在这里让本实例所有在飞保存/目录请求作废，否则迟到的保存会照常写进 store。
      aliveRef.current = false
      dubbingInstanceRef.current++
      saveSeqRef.current++
      catalogSeqRef.current++
      const restore = restoreFocusRef.current
      restoreFocusRef.current = null
      // 只还原仍在文档里的元素，别把焦点丢给已经卸载的按钮
      if (restore && document.contains(restore)) restore.focus()
    }
  }, [])

  // 切画布（导航目标先变、旧图还没卸载的间隙也算）就必须关：草稿不能跨图写
  useEffect(() => {
    const bind = bindRef.current
    if (!bind || closedRef.current) return
    if (!isSameStoryboardBinding(bind)) {
      forceClose('画布或账号已变化，分镜表已关闭（未保存的提示词没有写到别的画布上）')
    }
  }, [storeCanvasId, navCanvasId, canvasState, forceClose])

  // 换身份（同 subject 重新登录 token 变了也算）同样强制关闭
  useEffect(() => {
    if (closedRef.current) return
    if (identitySignature() === signatureRef.current) return
    forceClose('登录身份已变化，分镜表已关闭（未保存的提示词没有保留到新身份下）')
  })

  /**
   * 焦点守卫：任何一次渲染后焦点若已经跑到窗口外（典型是点完某个按钮它就消失了），
   * 立刻收回来 —— 否则下一次 Ctrl+Z 会落到背后的画布上。
   */
  useEffect(() => {
    if (closed) return
    const panel = panelRef.current
    if (!panel) return
    const active = document.activeElement
    if (!active || active === document.body || !panel.contains(active)) panel.focus()
  })

  const promptDirty = Boolean(editor) && (
    editor!.image !== editor!.baseImage || editor!.video !== editor!.baseVideo
  )
  // 配音草稿只在"真的写了台词/说话人"时算脏：模型/音色是默认选择，不算未保存内容
  const dubbingDirty = Boolean(dubbing) && (
    dubbing!.text.trim() !== '' || dubbing!.speaker.trim() !== ''
  )
  const dirty = promptDirty || dubbingDirty
  /** 放弃确认里点名是哪一份草稿，避免用户以为丢的是另一边 */
  const dirtyLabel = dubbingDirty && !promptDirty ? '配音草稿' : '提示词改动'
  const currentRow = editor ? rows.find((item) => item.groupId === editor.groupId) : undefined
  /** 镜头已不在表里（分组被删/被别的分组认领/成员变化）：草稿不能再写回任何节点 */
  const orphan = Boolean(editor) && !currentRow
  const busy = currentRow ? isRowBusy(currentRow) : false

  const dubRow = dubbing ? rows.find((item) => item.groupId === dubbing.groupId) : undefined
  /** 配音草稿所在镜头已不在表里：草稿只能复制，不能写 */
  const dubOrphan = Boolean(dubbing) && !dubRow
  /** 这一镜已经有配音（可能别的窗口刚加过）：不允许第二份 */
  const dubDuplicate = Boolean(dubRow?.audioNodeId)
  const dubBusy = dubRow ? isRowBusy(dubRow) : false
  const dubOptions = useMemo(() => audioModelOptions(audioCatalog ?? []), [audioCatalog])
  const dubModel = dubOptions.find((item) => modelKey(item) === dubbing?.modelId)
  const dubVoices = dubModel?.voices ?? []
  const dubTextError = dubbing ? dubbingTextProblem(dubbing.text) : null
  const dubOverLimit = Boolean(dubbing) && codePointLength(dubbing!.text) > DUBBING_TEXT_LIMIT
  /** 选过音色就必须仍然合法；没选过则要求这个模型本来就没有音色（不编造） */
  /** 说话人 → 角色卡音色的建议：只提示，不自动覆盖用户已选的音色 */
  const cast = useMemo(() => speakerCharacters(nodes), [nodes])
  const voiceSuggestion = dubbing ? suggestVoiceForSpeaker(dubbing.speaker, cast) : null
  const dubMissingVoiceHint = dubbing ? speakerHint(dubbing.speaker, cast) : ''

  const dubVoiceValid = dubbing
    ? (dubbing.voice
      ? dubVoices.some((voice) => voice.id === dubbing.voice)
      : dubVoices.length === 0)
    : false
  const canSubmitDubbing = Boolean(dubbing) && !dubOrphan && !dubDuplicate && !dubBusy
    && !savingDubbing && !dubTextError && Boolean(dubbing!.modelId) && dubOptions.length > 0
    && dubVoiceValid

  /**
   * 没有未保存内容时跟随外部变化；有草稿就绝不静默覆盖。
   *
   * 用函数式更新并在"确实不同"时返回**原 state 引用**：返回新对象会让 editor 变化
   * 再触发本 effect，一旦条件恒真就会变成"更新 → 再更新"的无限重渲染。
   */
  useEffect(() => {
    setEditor((current) => {
      if (!current) return current
      const row = rows.find((item) => item.groupId === current.groupId)
      if (!row) return current
      const clean = current.image === current.baseImage && current.video === current.baseVideo
      if (!clean) return current
      const sameMembers = current.imageNodeId === row.imageNodeId
        && current.videoNodeId === row.videoNodeId
        && current.audioNodeId === row.audioNodeId
      if (sameMembers && current.baseImage === row.imagePrompt && current.baseVideo === row.videoPrompt) {
        return current
      }
      return {
        ...current,
        imageNodeId: row.imageNodeId,
        videoNodeId: row.videoNodeId,
        // 别的窗口刚给这一镜加了配音：快照跟着更新，保存提示词时才能精确核对成员
        audioNodeId: row.audioNodeId,
        image: row.imagePrompt,
        video: row.videoPrompt,
        baseImage: row.imagePrompt,
        baseVideo: row.videoPrompt,
      }
    })
  }, [rows, editor])

  /** 干净（没有草稿）的镜头消失时安静退出；有草稿就留成"孤立草稿"，绝不丢内容 */
  useEffect(() => {
    if (!editor) return
    if (rows.some((item) => item.groupId === editor.groupId)) return
    const clean = editor.image === editor.baseImage && editor.video === editor.baseVideo
    if (!clean) return
    setEditor(null)
    setNotice({ tone: 'error', text: '这个镜头已不在画布上（分组或成员已变化），已退出编辑' })
  }, [rows, editor])

  /**
   * 目录到手后补默认选择：模型按 PromptPanel 同一套排序取第一个，音色取它的第一个。
   * 只在"当前选择不在目录里"时改，绝不覆盖用户已经挑好的模型/音色。
   */
  useEffect(() => {
    if (!dubbing || !audioCatalog) return
    setDubbing((current) => {
      if (!current) return current
      const options = audioModelOptions(audioCatalog)
      if (current.modelId && options.some((item) => modelKey(item) === current.modelId)) {
        const model = options.find((item) => modelKey(item) === current.modelId)
        const voices = model?.voices ?? []
        // 模型没有音色时**不清掉**用户已选的音色：那会静默丢掉一次真实选择。
        // 保存时会明确拒绝并要求重选（或换模型），草稿留在窗口里。
        if (voices.length === 0) return current
        if (voices.some((voice) => voice.id === current.voice)) return current
        return { ...current, voice: voices[0].id }
      }
      const first = options[0]
      if (!first) return current.modelId ? { ...current, modelId: '', voice: '' } : current
      return {
        ...current,
        modelId: modelKey(first),
        voice: first.voices?.[0]?.id ?? '',
      }
    })
  }, [audioCatalog, dubbing])

  /** 干净配音草稿的镜头消失时退出；有内容就留下，等用户复制或取消 */
  useEffect(() => {
    if (!dubbing) return
    if (rows.some((item) => item.groupId === dubbing.groupId)) return
    if (dubbing.text.trim() || dubbing.speaker.trim()) return
    endDubbingInstance()
    setDubbing(null)
    setNotice({ tone: 'error', text: '这个镜头已不在画布上（分组或成员已变化），已退出配音编辑' })
  }, [rows, dubbing, endDubbingInstance])

  /** 打开配音面板时把焦点放进台词框（每个镜头只做一次，不抢后续输入的焦点） */
  useEffect(() => {
    if (!dubbing) {
      dubFocusRef.current = null
      return
    }
    if (dubFocusRef.current === dubbing.groupId) return
    dubFocusRef.current = dubbing.groupId
    dubTextRef.current?.focus()
  }, [dubbing])

  /** 取一份新的模型目录：每个 await 之后都复核实例/关闭状态，晚到的一律丢弃 */
  async function loadAudioCatalog() {
    const seq = ++catalogSeqRef.current
    try {
      const list = await listModels()
      if (seq !== catalogSeqRef.current || closedRef.current || !aliveRef.current) return
      setAudioCatalog(list)
    } catch {
      if (seq !== catalogSeqRef.current || closedRef.current || !aliveRef.current) return
      // 目录取不到时不能猜模型：选择框空着，提交按钮保持禁用
      setAudioCatalog([])
    }
  }

  function openDubbing(groupId: string) {
    const row = rows.find((item) => item.groupId === groupId)
    if (!row || row.audioNodeId) return
    setNotice(null)
    // 新实例：上一个配音（或提示词）编辑器的在飞保存就此作废
    endDubbingInstance()
    setEditor(null)
    setAudition(null)
    // 保留上一次复核过的目录，避免选择框先空一拍；保存前还会再取一次最新目录
    setDubbing({
      groupId,
      imageNodeId: row.imageNodeId,
      videoNodeId: row.videoNodeId,
      text: '',
      speaker: '',
      modelId: '',
      voice: '',
    })
    void loadAudioCatalog()
  }

  /**
   * 进入批量出图视图。
   *
   * 只切视图：不生成、不保存、不动选择（选择在面板里重新按当前画布状态派生）。
   * 表内两份编辑器在这里全部收掉，避免"看着批量列表其实还挂着一份未保存草稿"。
   */
  function openBatch(mode: BatchView) {
    endDubbingInstance()
    setEditor(null)
    setDubbing(null)
    setAudition(null)
    setNotice(null)
    setBatch(mode)
  }

  function openRow(groupId: string) {
    const row = rows.find((item) => item.groupId === groupId)
    if (!row) return
    setNotice(null)
    // 表内两份编辑器互斥：打开提示词就把配音草稿收掉（草稿保护在 guard 里已经问过），
    // 同时让该配音实例的在飞保存作废，不许再往任何镜头写
    endDubbingInstance()
    setDubbing(null)
    setAudition(null)
    setEditor({
      groupId,
      imageNodeId: row.imageNodeId,
      videoNodeId: row.videoNodeId,
      audioNodeId: row.audioNodeId,
      image: row.imagePrompt,
      video: row.videoPrompt,
      baseImage: row.imagePrompt,
      baseVideo: row.videoPrompt,
    })
  }

  /**
   * 副作用之前的上下文核对。
   *
   * `canvasBinding()` 只反映"已装载"的画布；token 被别的标签页换掉时这里不会重新渲染，
   * 所以保存/定位/确认放弃都必须**现读现比**一次：签名（服务器 + 用户 + token 原文）
   * 与导航目标、已装载画布全部一致，才允许继续。
   */
  function contextLost(): boolean {
    const bind = bindRef.current
    if (!bind) return true
    if (identitySignature() !== signatureRef.current) return true
    return !isSameStoryboardBinding(bind)
  }

  /** 上下文已失效：零写入、零定位，直接关掉窗口 */
  function guardContext(): boolean {
    if (!contextLost()) return false
    forceClose('登录身份或画布已变化，分镜表已关闭（未保存的提示词没有写出去）')
    return true
  }

  /** 带草稿保护的跳转：有未保存内容就先问清楚，绝不静默丢弃 */
  function guard(action: Pending, run: () => void) {
    if (!dirty) {
      run()
      return
    }
    setPending(action)
  }

  function requestClose() {
    if (guardContext()) return
    guard({ kind: 'close' }, close)
  }

  function requestReveal(nodeId: string) {
    if (guardContext()) return
    guard({ kind: 'reveal', nodeId }, () => {
      onRevealNode(nodeId)
      close()
    })
  }

  function requestSwitch(groupId: string) {
    if (guardContext()) return
    if (editor?.groupId === groupId) return
    guard({ kind: 'switch', groupId }, () => openRow(groupId))
  }

  function openDirector(groupId: string) {
    const live = useCanvasStore.getState()
    const current = deriveRows({ nodes: live.nodes, edges: live.edges, groups: live.groups })
    const row = current.rows.find((item) => item.groupId === groupId)
    if (!row) {
      setNotice({ tone: 'error', text: '镜头分组已失效，未打开 3D 导演台' })
      return
    }
    const image = live.nodes.find((item) => item.id === row.imageNodeId)
    const shotContext: DirectorShotContext = {
      shotId: row.groupId,
      groupId: row.groupId,
      title: row.name,
      intent: row.imagePrompt,
      videoPrompt: row.videoPrompt,
      ...(row.imageAssetId ? { imageAssetId: row.imageAssetId } : {}),
      referenceAssetIds: [...(image?.data.refAssetIds ?? [])],
    }
    try {
      openDirector3DShot(shotContext)
      close()
    } catch (error) {
      setNotice({ tone: 'error', text: error instanceof Error ? error.message : String(error) })
    }
  }

  function requestDirector(groupId: string) {
    if (guardContext()) return
    guard({ kind: 'director', groupId }, () => openDirector(groupId))
  }

  function requestCancel() {
    if (guardContext()) return
    guard({ kind: 'cancel' }, () => {
      setEditor(null)
      setNotice(null)
    })
  }

  /** 打开"添加配音"面板（已有配音的镜头不给这个入口，避免第二份台词来源） */
  function requestDubbing(groupId: string) {
    if (guardContext()) return
    if (dubbing?.groupId === groupId) return
    guard({ kind: 'dubbing', groupId }, () => openDubbing(groupId))
  }

  function requestDubbingCancel() {
    if (guardContext()) return
    guard({ kind: 'dubbing-cancel' }, () => {
      // 用户主动中止：这个实例的在飞保存立刻作废（迟到的目录不会再建节点）
      endDubbingInstance()
      setDubbing(null)
      setNotice(null)
    })
  }

  /**
   * 进入批量视图（图片 / 视频）：有未保存的提示词/配音草稿时先按原规则确认，
   * 绝不静默丢弃；已经在某个批量视图里时不重复切换。
   */
  /**
   * 生产线条上的一个阶段。
   *
   * 三种状态必须能一眼分开，否则会读错：
   * - `total === 0` → 显示 `—` 并禁用：**"这一段没有东西"不是"这一段做完了"**
   *   （没有视频节点 ≠ 视频都做完了），所以既不打勾也不显示 0 积分。
   * - `complete` → 打勾，可点（重新生成也是合法操作）。
   * - 其余 → `done/total` + 该阶段预估积分；`next` 那个高亮并标「下一步」。
   */
  function renderStage(stage: PipelineStage, progress: { total: number; done: number; pending: number; complete: boolean }) {
    const empty = progress.total === 0
    const isNext = pipeline.next === stage
    const credits = stageCredits[stage]
    const label = STAGE_LABEL[stage]
    const cls = ['sbt-stage']
    if (empty) cls.push('sbt-stage--empty')
    else if (progress.complete) cls.push('sbt-stage--done')
    if (isNext) cls.push('sbt-stage--next')
    return (
      <button
        key={stage}
        type="button"
        className={cls.join(' ')}
        data-testid={`sbt-stage-${stage}`}
        data-next={isNext ? 'true' : 'false'}
        disabled={empty}
        title={empty
          ? `表里还没有${label}节点`
          : `打开「批量生成${label}」（这一步${progress.pending > 0 ? `还差 ${progress.pending} 个` : '已全部完成'}）`}
        onClick={() => requestBatch(stage as BatchView)}
      >
        <span className="sbt-stage-name">{label}</span>
        <span className="sbt-stage-progress">
          {empty ? '—' : `${progress.done}/${progress.total}`}
        </span>
        {!empty && credits > 0 && (
          <span className="sbt-stage-cost">{credits} 积分</span>
        )}
        {progress.complete && <span className="sbt-stage-check" aria-hidden>✓</span>}
        {isNext && <span className="sbt-stage-next">下一步</span>}
      </button>
    )
  }

  /**
   * 「跑这一镜」：把该镜还缺产物的节点一起交给运行器。
   *
   * 用 `run(only)` 而不是新写调度：运行器已经处理了拓扑顺序、模型校验、结算、
   * 切画布/换账号作废。这里只负责挑出"该跑的 id"与"为什么跑不了"。
   */
  async function runShot(row: (typeof rows)[number]) {
    const plan = planShotRun(row, {
      hasModel: (id) => Boolean(nodes.find((node) => node.id === id)?.data.modelId),
      busy: isRowBusy(row),
    })
    if (!canRunShot(plan)) {
      setNotice({ tone: 'error', text: plan.message || '这一镜没有可运行的节点' })
      return
    }
    try {
      // 节点必须先落库：运行器按 id 提交，服务端查不到就 404
      await useCanvasStore.getState().flushSave()
      await useRunner.getState().run(plan.nodeIds)
      if (plan.blockers.length > 0) {
        setNotice({
          tone: 'ok',
          text: `已提交 ${plan.nodeIds.length} 项；${plan.blockers.map((item) => item.reason).join('；')}`,
        })
      }
    } catch {
      setNotice({ tone: 'error', text: '提交失败，请稍后重试' })
    }
  }

  function requestBatch(mode: BatchView) {
    if (guardContext()) return
    if (batch === mode) return
    guard({ kind: 'batch', mode }, () => openBatch(mode))
  }

  /** 试听：同一时刻只允许一个；再点一次收起（URL 由预览 hook 释放） */
  function toggleAudition(groupId: string) {
    setAudition((current) => (current === groupId ? null : groupId))
  }

  /**
   * 提交新配音。
   *
   * 保存前**再取一次**模型目录：用户可能在这个面板上停留很久，期间模型下架/音色变了，
   * 拿打开时的旧目录去写就会写出一个面板不认识的组合。这次请求之后要复核三件事：
   * 组件实例没换（重复点击/切行）、上下文没变（关窗/换图/换身份/换 token）、
   * 原选择与音色仍在新目录里。任一不满足都零写入，草稿留在窗口里。
   */
  async function saveDubbing() {
    if (!dubbing) return
    if (guardContext()) return
    const bind = bindRef.current
    if (!bind) {
      setNotice({ tone: 'error', text: '画布上下文已失效，未添加配音（草稿留在窗口里）' })
      return
    }
    if (dubOrphan || dubDuplicate) {
      setNotice({
        tone: 'error',
        text: dubDuplicate
          ? '这一镜已经有配音节点了：请定位到原音频节点修改或生成，未重复创建'
          : '这个镜头已不在画布上，未添加配音（草稿留在窗口里）',
      })
      return
    }
    const problem = dubbingTextProblem(dubbing.text)
    if (problem) {
      setNotice({ tone: 'error', text: problem })
      return
    }
    if (!dubbing.modelId) {
      setNotice({ tone: 'error', text: '请先选择一个配音模型（当前没有可选模型）' })
      return
    }

    // 冻结这一次要提交的内容：await 期间用户继续打字不能改变已提交的语义
    const draft: DubbingDraft = { ...dubbing }
    const seq = ++saveSeqRef.current
    // 这次保存属于哪个配音编辑实例：取消/切行/关窗/卸载之后它必须整体作废
    const instance = dubbingInstanceRef.current
    /** 期间一次 await 过后本实例是否仍然有效（顺序：实例 → 关闭 → 卸载） */
    const ownsSave = () =>
      seq === saveSeqRef.current && instance === dubbingInstanceRef.current
      && !closedRef.current && aliveRef.current

    setSavingDubbing(true)
    let list: ModelDto[]
    try {
      list = await listModels()
    } catch {
      if (!ownsSave()) return
      setSavingDubbing(false)
      setNotice({ tone: 'error', text: '暂时取不到模型目录，未添加配音（草稿留在窗口里）' })
      return
    }
    if (!ownsSave()) return
    setSavingDubbing(false)
    // 迟到的目录：窗口已关、画布/身份/世代已换都不许再写
    if (guardContext()) return

    const options = audioModelOptions(list)
    const model = options.find((item) => modelKey(item) === draft.modelId)
    if (!model) {
      setNotice({
        tone: 'error',
        text: '所选配音模型已不在最新模型目录里，未添加配音（草稿留在窗口里）',
      })
      return
    }
    const voices = model.voices ?? []
    // 曾明确选过音色就必须仍然合法：新旧目录都把音色改空也算失效，绝不静默丢掉
    if (draft.voice) {
      if (!voices.some((voice) => voice.id === draft.voice)) {
        setNotice({
          tone: 'error',
          text: '所选音色已不属于这个配音模型（或该模型现在已没有音色），'
            + '未添加配音（草稿留在窗口里）',
        })
        return
      }
    } else if (voices.length > 0) {
      setNotice({
        tone: 'error',
        text: '这个配音模型需要先选一个音色，未添加配音（草稿留在窗口里）',
      })
      return
    }

    // 写之前最后一次复核实例：await 之后用户可能已经取消/切行
    if (!ownsSave()) return

    const result = useCanvasStore.getState().saveStoryboardDubbing({
      binding: bind,
      groupId: draft.groupId,
      // 成员用**打开配音面板那一刻**的 id：分组后来变了，store 会整体拒绝
      members: {
        image: draft.imageNodeId,
        ...(draft.videoNodeId ? { video: draft.videoNodeId } : {}),
      },
      text: draft.text,
      speaker: draft.speaker,
      modelId: draft.modelId,
      ...(draft.voice ? { voice: draft.voice } : {}),
      validatedModels: list,
    })
    if (!result.ok) {
      // 零写入：草稿原样留着，用户处理完外部变化再试
      setNotice({ tone: 'error', text: result.message })
      return
    }
    setAudioCatalog(list)
    // 只有"提交的这一份草稿没被改过"才关面板：万一期间有新内容，留在面板里不静默丢弃
    setDubbing((current) => (current && sameDraft(current, draft) ? null : current))
    setNotice({
      tone: 'ok',
      text: '已添加配音节点（未扣费）：需要生成时定位到这个音频节点，在原面板里生成',
    })
  }

  /** 孤立配音草稿的出口：先复制出来，再自己决定怎么处理 */
  async function copyDubbingDraft() {
    if (!dubbing) return
    try {
      await navigator.clipboard.writeText(dubbing.text)
      setNotice({ tone: 'ok', text: '台词草稿已复制到剪贴板' })
    } catch {
      setNotice({ tone: 'error', text: '当前环境不允许写剪贴板，请手动选中文本复制' })
    }
  }

  function confirmDiscard() {
    if (guardContext()) return
    const action = pending
    setPending(null)
    setEditor(null)
    // 放弃草稿 = 结束这个配音实例：在飞保存一并作废
    endDubbingInstance()
    setDubbing(null)
    if (!action) return
    if (action.kind === 'close') close()
    else if (action.kind === 'reveal') {
      onRevealNode(action.nodeId)
      close()
    } else if (action.kind === 'switch') openRow(action.groupId)
    else if (action.kind === 'director') openDirector(action.groupId)
    else if (action.kind === 'dubbing') openDubbing(action.groupId)
    else if (action.kind === 'batch') openBatch(action.mode)
  }

  function save() {
    if (!editor) return
    if (guardContext()) return
    const bind = bindRef.current
    if (!bind || orphan) {
      setNotice({ tone: 'error', text: '这个镜头已不在画布上，未保存任何提示词（草稿留在窗口里）' })
      return
    }
    const result = useCanvasStore.getState().saveStoryboardPrompts({
      binding: bind,
      groupId: editor.groupId,
      // 成员用**打开编辑那一刻**的 id：分组后来变了，store 会整体拒绝，不会只写一半
      members: {
        image: editor.imageNodeId,
        ...(editor.videoNodeId ? { video: editor.videoNodeId } : {}),
        // 配音只参与快照核对，不改它的台词/模型/音色
        ...(editor.audioNodeId ? { audio: editor.audioNodeId } : {}),
      },
      expected: {
        image: editor.baseImage,
        ...(editor.videoNodeId ? { video: editor.baseVideo } : {}),
      },
      prompt: {
        image: editor.image,
        ...(editor.videoNodeId ? { video: editor.video } : {}),
      },
    })
    if (!result.ok) {
      // 零写入：草稿保持原样，等用户处理完外部变化再试
      setNotice({ tone: 'error', text: result.message })
      return
    }
    if (!result.changed) {
      setEditor({ ...editor, baseImage: editor.image, baseVideo: editor.video })
      setNotice({ tone: 'ok', text: '提示词没有变化，未写入' })
      return
    }
    setEditor({ ...editor, baseImage: editor.image, baseVideo: editor.video })
    setNotice({ tone: 'ok', text: '已保存这一镜的图片和视频提示词（按一次撤销即可退回保存前）' })
  }

  /** 孤立草稿的唯一出口之一：复制出来，再自己决定怎么处理 */
  async function copyDraft() {
    if (!editor) return
    const text = editor.videoNodeId
      ? `图片提示词：\n${editor.image}\n\n视频提示词：\n${editor.video}`
      : editor.image
    try {
      await navigator.clipboard.writeText(text)
      setNotice({ tone: 'ok', text: '草稿已复制到剪贴板' })
    } catch {
      setNotice({ tone: 'error', text: '当前环境不允许写剪贴板，请手动选中文本复制' })
    }
  }

  /** 窗口内键盘语义：Esc 先关本窗口（有草稿先问），Tab / Shift+Tab 在窗口内循环 */
  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.stopPropagation()
      if (pending) {
        setPending(null)
        return
      }
      // 批量视图里 Esc 先退回分镜表（关窗是分镜表那一层的语义）
      if (batch) {
        setBatch(null)
        return
      }
      requestClose()
      return
    }
    if (event.key !== 'Tab') return
    const panel = panelRef.current
    const focusables = panel?.querySelectorAll<HTMLElement>(FOCUSABLE)
    if (!focusables || focusables.length === 0) return
    const list = Array.from(focusables)
    const first = list[0]
    const last = list[list.length - 1]
    // 初始焦点在 panel 上：Shift+Tab 必须绕到最后一个，不能漏到背后的画布
    if (event.shiftKey && (document.activeElement === first || document.activeElement === panel)) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first.focus()
    }
  }

  if (closed) return null

  return (
    <div
      className="sbt-backdrop"
      onMouseDown={(event) => { if (event.target === event.currentTarget) requestClose() }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="分镜表"
        data-testid="storyboard-table"
        className="sbt-panel"
        ref={panelRef}
        tabIndex={-1}
        onKeyDown={handleKeyDown}
      >
        <header className="sbt-head">
          <div className="sbt-head-main">
            <div className="sbt-title">分镜表</div>
            <div className="sbt-sub">集中查看各镜头的画面、视频和提示词，按画布位置排序</div>
          </div>
          <div className="sbt-head-actions">
            {!batch && (
              <>
                <button
                  type="button"
                  className="sbt-chip"
                  data-testid="sbt-batch-open"
                  onClick={() => requestBatch('image')}
                >
                  批量生成图片
                </button>
                <button
                  type="button"
                  className="sbt-chip"
                  data-testid="sbt-batch-video-open"
                  onClick={() => requestBatch('video')}
                >
                  批量生成视频
                </button>
                <button
                  type="button"
                  className="sbt-chip"
                  data-testid="sbt-batch-audio-open"
                  onClick={() => requestBatch('audio')}
                >
                  批量生成配音
                </button>
              </>
            )}
            <button
              type="button"
              className="sbt-batch-open"
              data-testid="sbt-export-csv"
              disabled={rows.length === 0}
              title={rows.length === 0
                ? '表里还没有镜头，没有可导出的清单'
                : '把这张表导出成 CSV（Excel / WPS / Numbers 都能直接打开）'}
              onClick={exportList}
            >
              导出清单
            </button>
            <span className="sbt-summary" data-testid="sbt-summary">
              共 {rows.length} 个镜头
              {model.skipped.length > 0 ? ` · 跳过 ${model.skipped.length} 个分组` : ''}
            </span>
            {!pipeline.empty && (
              <span className="sbt-pipeline" data-testid="sbt-pipeline">
                {STAGE_ORDER.map((stage) => {
                  const progress = pipeline.stages.find((item) => item.stage === stage)
                  if (!progress) return null
                  return renderStage(stage, progress)
                })}
              </span>
            )}
            {budget.total > 0 && (
              <span className="sbt-budget" data-testid="sbt-budget" title={BUDGET_HINT}>
                {budgetText(budget)}
                {budget.paid > paidCredits && (
                  <span className="sbt-budget-short" data-testid="sbt-budget-short">
                    {' '}付费余额差 {budget.paid - paidCredits}
                  </span>
                )}
              </span>
            )}
            <button type="button" className="sbt-link" data-testid="sbt-close" onClick={requestClose}>
              关闭
            </button>
          </div>
        </header>

        <div className="sbt-body">
          {notice && (
            <div
              className="sbt-notice"
              data-tone={notice.tone}
              data-testid={notice.tone === 'error' ? 'sbt-error' : 'sbt-notice'}
              role={notice.tone === 'error' ? 'alert' : 'status'}
            >
              {notice.text}
            </div>
          )}

          {pending && (
            <div
              className="sbt-confirm"
              role="alertdialog"
              aria-label="放弃未保存的内容"
              data-testid="sbt-discard"
            >
              <div>这一镜还有没保存的{dirtyLabel}，继续会丢弃它们。</div>
              <div className="sbt-row-actions">
                <button
                  type="button"
                  className="sbt-chip sbt-chip--brand"
                  data-testid="sbt-discard-confirm"
                  onClick={confirmDiscard}
                >
                  放弃改动
                </button>
                <button
                  type="button"
                  className="sbt-chip"
                  data-testid="sbt-discard-cancel"
                  onClick={() => setPending(null)}
                >
                  继续编辑
                </button>
              </div>
            </div>
          )}

          {batch === 'image' ? (
            <StoryboardImageBatchPanel
              onBack={() => setBatch(null)}
              onRevealNode={onRevealNode}
            />
          ) : batch === 'video' ? (
            <StoryboardVideoBatchPanel
              onBack={() => setBatch(null)}
              onRevealNode={onRevealNode}
            />
          ) : batch === 'audio' ? (
            <StoryboardAudioBatchPanel
              onBack={() => setBatch(null)}
              onRevealNode={onRevealNode}
            />
          ) : rows.length === 0 ? (
            <div className="sbt-empty" data-testid="sbt-empty">
              {EMPTY_HINT}
            </div>
          ) : (
            <div className="sbt-table-wrap">
              <div className="sbt-filter" role="group" aria-label="按完成情况筛选镜头">
                {ROW_FILTERS.map((filter) => (
                  <button
                    key={filter}
                    type="button"
                    className={filter === rowFilter ? 'sbt-chip sbt-chip--on' : 'sbt-chip'}
                    data-testid={`sbt-filter-${filter}`}
                    aria-pressed={filter === rowFilter}
                    onClick={() => setRowFilter(filter)}
                  >
                    {FILTER_LABEL[filter]} {counts[filter]}
                  </button>
                ))}
                <input
                  className="sbt-input sbt-search"
                  data-testid="sbt-search"
                  aria-label="搜索镜头"
                  placeholder="搜镜头名 / 提示词 / 台词"
                  maxLength={SEARCH_MAX_LENGTH}
                  value={keyword}
                  onChange={(event) => setKeyword(event.target.value)}
                />
                {keyword.trim() && (
                  <button
                    type="button"
                    className="sbt-link"
                    data-testid="sbt-search-clear"
                    onClick={() => setKeyword('')}
                  >
                    清空
                  </button>
                )}
                {visibleRows.length === 0 && (
                  <span className="sbt-dim" data-testid="sbt-filter-empty">
                    {keyword.trim()
                      ? '没有匹配的镜头，换个词或清空搜索'
                      : '这个筛选下没有镜头，换一个口径或点「全部」'}
                  </span>
                )}
              </div>
              <table className="sbt-table" data-testid="sbt-rows">
                <colgroup>
                  <col style={{ width: '17%' }} />
                  <col style={{ width: '12%' }} />
                  <col style={{ width: '12%' }} />
                  <col style={{ width: '11%' }} />
                  <col style={{ width: '11%' }} />
                  <col style={{ width: '22%' }} />
                  <col style={{ width: '15%' }} />
                </colgroup>
                <thead>
                  <tr>
                    <th scope="col">镜头</th>
                    <th scope="col">图片</th>
                    <th scope="col">视频</th>
                    <th scope="col">状态</th>
                    <th scope="col">提示词</th>
                    <th scope="col">配音</th>
                    <th scope="col">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleRows.map((row) => (
                    <tr
                      key={row.groupId}
                      data-testid={`sbt-row-${row.groupId}`}
                      data-active={editor?.groupId === row.groupId ? 'true' : undefined}
                      className={editor?.groupId === row.groupId ? 'is-active' : undefined}
                    >
                      <td>
                        <div className="sbt-shot">{row.name}</div>
                        <div className="sbt-dim">#{row.order} · 图片节点</div>
                        <button
                          type="button"
                          className="sbt-chip"
                          data-testid={`sbt-run-shot-${row.groupId}`}
                          disabled={isRowBusy(row)}
                          title="把这一镜还缺产物的节点一起提交（图 → 视频 → 配音）"
                          onClick={() => void runShot(row)}
                        >
                          跑这一镜
                        </button>
                      </td>
                      <td>
                        <Preview
                          assetId={row.imageAssetId}
                          kind="image"
                          label={`${row.name} 图片`}
                          testId={`sbt-preview-image-${row.groupId}`}
                        />
                      </td>
                      <td>
                        {row.videoNodeId ? (
                          <Preview
                            assetId={row.videoAssetId}
                            kind="video"
                            label={`${row.name} 视频`}
                            testId={`sbt-preview-video-${row.groupId}`}
                          />
                        ) : (
                          <div className="sbt-thumb sbt-thumb--none" data-testid={`sbt-preview-video-none-${row.groupId}`}>
                            无视频节点
                          </div>
                        )}
                      </td>
                      <td>
                        <div className="sbt-status" data-testid={`sbt-status-image-${row.groupId}`}>
                          {nodeStatusLabel(row.imageStatus, Boolean(row.imageAssetId))}
                        </div>
                        {row.videoNodeId && (
                          <div className="sbt-status sbt-dim" data-testid={`sbt-status-video-${row.groupId}`}>
                            {nodeStatusLabel(row.videoStatus ?? 'idle', Boolean(row.videoAssetId))}
                          </div>
                        )}
                      </td>
                      <td>
                        <div className="sbt-dim">图片 {row.imagePrompt.length} 字</div>
                        {row.videoNodeId && (
                          <div className="sbt-dim">视频 {row.videoPrompt.length} 字</div>
                        )}
                      </td>
                      <td data-testid={`sbt-dub-cell-${row.groupId}`}>
                        {row.audioNodeId ? (
                          <>
                            <div
                              className="sbt-dub-text"
                              data-testid={`sbt-dub-text-${row.groupId}`}
                              title={row.audioPrompt}
                            >
                              {row.audioPrompt || '（台词为空）'}
                            </div>
                            <div className="sbt-dim" data-testid={`sbt-dub-model-${row.groupId}`}>
                              {modelLabelOf(row.audioModelId)}
                              {' · '}
                              {row.audioVoice ? voiceLabel(modelOf(row.audioModelId), row.audioVoice) : '无音色'}
                            </div>
                            <div className="sbt-dim" data-testid={`sbt-dub-status-${row.groupId}`}>
                              {audioStatusLabel(row.audioStatus ?? 'idle', Boolean(row.audioAssetId))}
                            </div>
                            {row.audioAssetId && (
                              <div className="sbt-dim" data-testid={`sbt-dub-note-${row.groupId}`}>
                                {audioStatusHint(true)}
                              </div>
                            )}
                            <div className="sbt-row-actions">
                              {row.audioAssetId && (
                                <button
                                  type="button"
                                  className="sbt-chip"
                                  data-testid={`sbt-dub-audition-${row.groupId}`}
                                  onClick={() => toggleAudition(row.groupId)}
                                >
                                  {audition === row.groupId ? '收起试听' : '试听'}
                                </button>
                              )}
                              <button
                                type="button"
                                className="sbt-chip sbt-chip--ghost"
                                data-testid={`sbt-dub-reveal-${row.groupId}`}
                                onClick={() => requestReveal(row.audioNodeId as string)}
                              >
                                定位配音节点
                              </button>
                            </div>
                            {audition === row.groupId && row.audioAssetId && (
                              <Audition
                                assetId={row.audioAssetId}
                                label={`${row.name} 已有音频`}
                                testId={`sbt-dub-player-${row.groupId}`}
                              />
                            )}
                          </>
                        ) : (
                          <div className="sbt-dub-empty">
                            <div className="sbt-dim" data-testid={`sbt-dub-none-${row.groupId}`}>
                              无配音
                            </div>
                            <button
                              type="button"
                              className="sbt-chip"
                              data-testid={`sbt-dub-add-${row.groupId}`}
                              disabled={isRowBusy(row)}
                              onClick={() => requestDubbing(row.groupId)}
                            >
                              添加配音
                            </button>
                          </div>
                        )}
                      </td>
                      <td>
                        <div className="sbt-row-actions">
                          <button
                            type="button"
                            className="sbt-chip"
                            data-testid={`sbt-director-open-${row.groupId}`}
                            onClick={() => requestDirector(row.groupId)}
                          >
                            在 3D 导演台打开
                          </button>
                          <button
                            type="button"
                            className="sbt-chip"
                            data-testid={`sbt-edit-${row.groupId}`}
                            onClick={() => requestSwitch(row.groupId)}
                          >
                            编辑提示词
                          </button>
                          <button
                            type="button"
                            className="sbt-chip sbt-chip--ghost"
                            data-testid={`sbt-reveal-${row.groupId}`}
                            onClick={() => requestReveal(row.imageNodeId)}
                          >
                            定位
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {model.skipped.length > 0 && (
            <section className="sbt-skipped" aria-label="已跳过的分组">
              <div className="sbt-skipped-title">
                已跳过的分组（{model.skipped.length}）
                <span className="sbt-dim">
                  {' '}· 这些分组不符合"1 个图片节点、可选 1 个视频节点（要连好图生视频）、
                  可选 1 个音频节点"的镜头形态，不会出现在表里，画布内容没被改动
                </span>
              </div>
              <ul className="sbt-skipped-list" data-testid="sbt-skipped">
                {model.skipped.map((item) => {
                  // 跳过分组不在表里，用户看到"跳过 3 个分组"却不知道去哪修。
                  // 成员 id 还在 store 的 group 上，所以能直接把它们选中，
                  // 用户回到画布就能看到是哪几个节点出了问题。
                  const memberIds = groups.find((group) => group.id === item.groupId)?.memberIds ?? []
                  const existing = memberIds.filter((id) => nodes.some((node) => node.id === id))
                  return (
                    <li key={item.groupId} data-testid={`sbt-skipped-${item.groupId}`}>
                      <span className="sbt-skipped-name">{item.name}</span>
                      <span className="sbt-dim">{item.reason}</span>
                      {existing.length > 0 && (
                        <button
                          type="button"
                          className="sbt-link"
                          data-testid={`sbt-skipped-select-${item.groupId}`}
                          title={`在画布上选中这 ${existing.length} 个节点，回到画布就能看到要修什么`}
                          onClick={() => {
                            useCanvasStore.getState().selectNodes(existing)
                            onClose()
                          }}
                        >
                          选中成员
                        </button>
                      )}
                    </li>
                  )
                })}
              </ul>
            </section>
          )}

          {dubbing && (
            <section className="sbt-editor" aria-label="添加配音" data-testid="sbt-dubbing">
              <div className="sbt-editor-head">
                <div>
                  <div className="sbt-editor-title" data-testid="sbt-dubbing-title">
                    {dubRow?.name ?? dubbing.groupId}
                  </div>
                  <div className="sbt-dim">
                    {dubOrphan
                      ? '这个镜头已不在画布上，草稿不能再写入任何节点'
                      : '台词写进这一镜新的音频节点；添加本身不扣费，生成在那个节点里做'}
                  </div>
                </div>
                <div className="sbt-row-actions">
                  {dubOrphan ? (
                    <button
                      type="button"
                      className="sbt-chip"
                      data-testid="sbt-dub-copy"
                      onClick={() => void copyDubbingDraft()}
                    >
                      复制草稿
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="sbt-chip sbt-chip--ghost"
                      data-testid="sbt-dub-reveal-draft"
                      onClick={() => requestReveal(dubbing.imageNodeId)}
                    >
                      定位到画布
                    </button>
                  )}
                  <button
                    type="button"
                    className="sbt-chip sbt-chip--ghost"
                    data-testid="sbt-dub-cancel"
                    onClick={requestDubbingCancel}
                  >
                    取消
                  </button>
                  {!dubOrphan && (
                    <button
                      type="button"
                      className="sbt-chip sbt-chip--brand"
                      data-testid="sbt-dub-save"
                      disabled={!canSubmitDubbing}
                      onClick={() => void saveDubbing()}
                    >
                      添加配音
                    </button>
                  )}
                </div>
              </div>

              {dubOrphan && (
                <div className="sbt-conflict" role="alert" data-testid="sbt-dub-orphan">
                  这个镜头已不在画布上（可能被别的分组认领，或成员与连线被改过）。
                  台词草稿不会被写到任何节点上：可以复制后关闭，或取消丢弃。
                </div>
              )}

              {dubDuplicate && (
                <div className="sbt-warn" data-testid="sbt-dub-duplicate">
                  这一镜已经有配音节点了（可能别的窗口刚加过）：请回到画布定位那个音频节点修改/生成，
                  这里不会重复创建。
                </div>
              )}

              {dubBusy && (
                <div className="sbt-warn" data-testid="sbt-busy">
                  有节点正在生成：现在不能添加配音，草稿会留在窗口里。
                </div>
              )}

              {!audioCatalog && (
                <div className="sbt-dim" data-testid="sbt-dub-loading">
                  正在核对模型目录…
                </div>
              )}

              {audioCatalog && dubOptions.length === 0 && (
                <div className="sbt-warn" data-testid="sbt-dub-no-model">
                  当前没有可用的音频模型，暂时不能添加配音。
                </div>
              )}

              <div className="sbt-dub-grid">
                <label className="sbt-field sbt-field--wide">
                  <span className="sbt-label">
                    台词
                    <span className="sbt-dim">
                      {' '}· 必填，最多 {DUBBING_TEXT_LIMIT} 个字符；只写进音频节点，不拼说话人
                    </span>
                  </span>
                  <textarea
                    ref={dubTextRef}
                    className="sbt-textarea sbt-textarea--short"
                    data-testid="sbt-dub-text"
                    value={dubbing.text}
                    disabled={dubOrphan || savingDubbing}
                    onChange={(event) => setDubbing({ ...dubbing, text: event.target.value })}
                  />
                  <span className="sbt-dim" data-testid="sbt-dub-count">
                    {codePointLength(dubbing.text)}/{DUBBING_TEXT_LIMIT}
                  </span>
                  {dubOverLimit && (
                    <span role="alert" className="sbt-dim" data-testid="sbt-dub-text-error">
                      {dubTextError}
                    </span>
                  )}
                </label>
                <label className="sbt-field">
                  <span className="sbt-label">
                    说话人
                    <span className="sbt-dim"> · 可选，只用于节点标题</span>
                  </span>
                  <input
                    className="sbt-input"
                    data-testid="sbt-dub-speaker"
                    value={dubbing.speaker}
                    disabled={dubOrphan || savingDubbing}
                    onChange={(event) => setDubbing({
                      ...dubbing,
                      // 按码点裁剪到 40：与保存层同一套规则，emoji 不会被劈成半个
                      speaker: clipSpeaker(event.target.value),
                    })}
                  />
                </label>
                {voiceSuggestion && dubbing.voice !== voiceSuggestion.voice && (
                  <div className="sbt-suggest" data-testid="sbt-dub-voice-suggest">
                    <span className="sbt-dim">
                      说话人「{voiceSuggestion.characterName}」在角色卡上选了音色：
                      {voiceSuggestion.voice}
                    </span>
                    <button
                      type="button"
                      className="sbt-link"
                      data-testid="sbt-dub-voice-apply"
                      disabled={dubOrphan || savingDubbing}
                      onClick={() => setDubbing({ ...dubbing, voice: voiceSuggestion.voice })}
                    >
                      用这个音色
                    </button>
                  </div>
                )}
                {!voiceSuggestion && dubMissingVoiceHint && (
                  <p className="sbt-dim" data-testid="sbt-dub-voice-hint">{dubMissingVoiceHint}</p>
                )}
                <label className="sbt-field">
                  <span className="sbt-label">配音模型</span>
                  <Select
                    className="sbt-input"
                    testId="sbt-dub-model"
                    value={dubbing.modelId}
                    disabled={dubOrphan || savingDubbing}
                    onChange={(next) => {
                      const option = dubOptions.find((item) => modelKey(item) === next)
                      setDubbing({
                        ...dubbing,
                        modelId: next,
                        // 换模型就跟着换到它的第一个合法音色；没有音色列表就清空
                        voice: option?.voices?.[0]?.id ?? '',
                      })
                    }}
                    options={
                      dubOptions.length === 0
                        ? [{ value: '', label: '无可用音频模型' }]
                        : dubOptions.map((item) => ({
                            value: modelKey(item),
                            label: dubbingModelLabel(item),
                          }))
                    }
                  />
                </label>
                {(dubVoices.length > 0 || Boolean(dubbing.voice)) && (
                  <label className="sbt-field">
                    <span className="sbt-label">音色</span>
                    <Select
                      className="sbt-input"
                      testId="sbt-dub-voice"
                      value={dubbing.voice}
                      disabled={dubOrphan || savingDubbing}
                      onChange={(next) => setDubbing({ ...dubbing, voice: next })}
                      options={[
                        /* 选过的音色在当前目录里不存在时也照实显示：不假装"本来就没有音色" */
                        ...(dubbing.voice && !dubVoices.some((voice) => voice.id === dubbing.voice)
                          ? [{ value: dubbing.voice, label: `${dubbing.voice}（当前目录里没有这个音色）` }]
                          : []),
                        ...dubVoices.map((voice) => ({ value: voice.id, label: voice.label })),
                      ]}
                    />
                  </label>
                )}
                <div className="sbt-dim" data-testid="sbt-dub-price">
                  {dubModel ? `价格：${dubbingModelLabel(dubModel)}` : '尚未选择配音模型'}
                </div>
                <div className="sbt-dim" data-testid="sbt-dub-hint">
                  添加配音不扣费；需要生成时定位到音频节点，用原面板按该模型的真实价格计费。
                </div>
              </div>
            </section>
          )}

          {editor && (
            <section className="sbt-editor" aria-label="编辑镜头提示词" data-testid="sbt-editor">
              <div className="sbt-editor-head">
                <div>
                  <div className="sbt-editor-title" data-testid="sbt-editor-title">
                    {currentRow?.name ?? editor.groupId}
                  </div>
                  <div className="sbt-dim">
                    {orphan
                      ? '这个镜头已不在画布上，草稿不能再写入任何节点'
                      : '同时保存本镜头的图片和视频提示词，可一次撤销'}
                  </div>
                </div>
                <div className="sbt-row-actions">
                  {orphan ? (
                    <button
                      type="button"
                      className="sbt-chip"
                      data-testid="sbt-copy-draft"
                      onClick={() => void copyDraft()}
                    >
                      复制草稿
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="sbt-chip sbt-chip--ghost"
                      data-testid="sbt-editor-reveal"
                      onClick={() => requestReveal(editor.imageNodeId)}
                    >
                      定位到画布
                    </button>
                  )}
                  <button
                    type="button"
                    className="sbt-chip sbt-chip--ghost"
                    data-testid="sbt-cancel"
                    onClick={requestCancel}
                  >
                    取消
                  </button>
                  {!orphan && (
                    <button
                      type="button"
                      className="sbt-chip sbt-chip--brand"
                      data-testid="sbt-save"
                      disabled={busy}
                      onClick={save}
                    >
                      保存
                    </button>
                  )}
                </div>
              </div>

              {orphan && (
                <div className="sbt-conflict" role="alert" data-testid="sbt-orphan">
                  这个镜头已不在画布上（可能被别的分组认领，或成员与连线被改过）。
                  草稿不会被写到任何节点上：可以复制后关闭，或取消丢弃。
                </div>
              )}

              {busy && (
                <div className="sbt-warn" data-testid="sbt-busy">
                  有节点正在生成：现在不能写入提示词，草稿会留在窗口里。
                </div>
              )}

              <div className="sbt-prompt-grid">
                <label className="sbt-field">
                  <span className="sbt-label">
                    图片提示词
                    <span className="sbt-dim"> · 完整已保存内容（含统一设定），不拆分也不截断</span>
                  </span>
                  <textarea
                    className="sbt-textarea"
                    data-testid="sbt-prompt-image"
                    value={editor.image}
                    onChange={(event) => setEditor({ ...editor, image: event.target.value })}
                  />
                </label>
                <label className="sbt-field">
                  <span className="sbt-label">
                    视频提示词
                    <span className="sbt-dim">
                      {editor.videoNodeId
                        ? ' · 这一镜视频节点的现有提示词'
                        : ' · 这一镜没有视频节点'}
                    </span>
                  </span>
                  <textarea
                    className="sbt-textarea"
                    data-testid="sbt-prompt-video"
                    value={editor.video}
                    disabled={!editor.videoNodeId}
                    onChange={(event) => setEditor({ ...editor, video: event.target.value })}
                  />
                </label>
              </div>
            </section>
          )}
        </div>
      </div>
    </div>
  )
}

function Preview({
  assetId,
  kind,
  label,
  testId,
}: {
  assetId?: string
  kind: 'image' | 'video'
  label: string
  testId: string
}) {
  const preview = usePreviewAsset(assetId)
  if (!assetId) {
    return <div className="sbt-thumb sbt-thumb--none" data-testid={`${testId}-empty`}>无素材</div>
  }
  if (preview.status === 'loading') {
    return <div className="sbt-thumb sbt-thumb--none" data-testid={`${testId}-loading`}>加载中…</div>
  }
  if (preview.status === 'error' || !preview.url) {
    return (
      <div className="sbt-thumb sbt-thumb--none" role="alert" data-testid={`${testId}-error`}>
        素材加载失败
      </div>
    )
  }
  if (kind === 'video') {
    return (
      <video
        className="sbt-thumb"
        data-testid={testId}
        src={preview.url}
        aria-label={label}
        muted
        playsInline
        preload="metadata"
      />
    )
  }
  return <img className="sbt-thumb" data-testid={testId} src={preview.url} alt={label} />
}

/**
 * 配音试听：**按需**挂载（点了「试听」才取音频），并且与 `usePreviewAsset` 一样
 * 把实例/画布/身份/完整世代都绑进请求 —— 迟到或跨上下文的 blob 一律不展示，
 * 卸载时同步释放 URL。同一时刻只允许一个（由调用方保证）。
 *
 * 文案只说"已有音频"：那段产物是以前生成的，不保证读的是现在这版台词。
 */
function Audition({ assetId, label, testId }: { assetId: string; label: string; testId: string }) {
  const preview = usePreviewAsset(assetId)
  if (preview.status === 'loading') {
    return <div className="sbt-dim" data-testid={`${testId}-loading`}>加载音频…</div>
  }
  if (preview.status === 'error' || !preview.url) {
    return (
      <div className="sbt-dim" role="alert" data-testid={`${testId}-error`}>
        音频加载失败
      </div>
    )
  }
  return (
    <audio
      className="sbt-audio"
      data-testid={testId}
      src={preview.url}
      aria-label={label}
      // 原生控件本身就是 tab 停靠点；显式给 0 让它在各种实现里都稳定可聚焦
      tabIndex={0}
      controls
      preload="metadata"
    />
  )
}
