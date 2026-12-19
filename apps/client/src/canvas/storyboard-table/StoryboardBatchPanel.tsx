import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { listModels, validateAssets, type ModelDto, type OwnedAssetMeta } from '@/api/client'
import { useProjectStore } from '@/project/store'
import { canvasBinding, isSameStoryboardBinding, useCanvasStore, type CanvasBinding } from '@/store/canvas'
import { currentToken } from '@/store/identity'
import { useRunner, type RunMode } from '@/canvas/runnerStore'

import type { AssetKindMap } from './batchCommon'

import './StoryboardImageBatchPanel.css'

/**
 * 分镜「批量生成」（图片 / 视频）共用的面板。
 *
 * 两种批次只有"候选怎么派生、确认时冻结什么、提交给谁"不同，其余六条硬边界
 * 完全一致，所以只写一份（图片面板与视频面板都是这里的薄包装）：
 * 1. **选择即数据**：候选来自各级 planner，默认只勾"没有产物且现在可执行"的镜头；
 *    已有产物的必须显式勾选，并明确提示会再次扣费、旧产物留在素材库。
 * 2. **确认才提交**：没点确认就一个任务都不发；点过确认后按钮不再能提交第二遍。
 * 3. **同一来源**：点确认那一刻冻结每镜参数；`listModels` / `validateAssets` 两个
 *    await 之后再实时派生一次做对照，任何漂移整批 0 提交（不拿旧快照付费）。
 * 4. **权威素材类型**：图片引用需要 `supports_reference`，文本产物不算图片输入，
 *    音频/视频引用直接拒绝 —— 类型只认服务端元数据。
 * 5. **生命周期分离**：确认之后批次归 runner 所有；关窗/切视图都不取消它，
 *    进度仍在顶部运行条上，重新打开本表也能看到。
 * 6. **面板实例自己的在飞请求**：关窗/卸载后迟到的目录与归属响应不更新 UI。
 */

/** 一镜在面板上的展示信息（由各批次的 planner item 投影而来） */
export interface BatchPanelItemView {
  name: string
  /** 表内序号（1 起） */
  order: number
  /** 状态/模型/价格/通道合成的整行说明 */
  statusText: string
  /** 扣费通道（摘要里分开报付费/免费镜数） */
  wallet: 'paid' | 'free' | null
  /** 已有产物时的补充说明（会再次扣费、旧产物留在素材库）；没有就是空串 */
  assetNote: string
  /**
   * 台词/正文预览（只有配音批次传）。
   *
   * 音频批次的"确认内容"就是这段台词，用户必须能在这里读到它；图片/视频不传，
   * 渲染与行为都与 R9/R10 完全一致。
   */
  prompt?: string
  /** 不能选/不能生成的原因；可选时为空串 */
  blockedReason: string
  /** 还没拿到权威 kind 时的提示（不是阻塞原因） */
  referenceHint: string
}

export interface BatchPanelContext {
  nodes: ReturnType<typeof useCanvasStore.getState>['nodes']
  edges: ReturnType<typeof useCanvasStore.getState>['edges']
  groups: ReturnType<typeof useCanvasStore.getState>['groups']
  models: readonly ModelDto[]
  credits: number
  freeCredits: number
}

/** 确认那一刻交给 planner 的全部输入（两种批次形状一致） */
export interface BatchPanelBuildInput<Item> {
  context: BatchPanelContext
  items: readonly Item[]
  binding: CanvasBinding
  token: string | null
  navigation: string | null
  freshModels: readonly ModelDto[]
  ownedAssets: readonly OwnedAssetMeta[]
  balances: { credits: number; freeCredits: number }
}

export type BatchPanelValidateResult<Item> =
  | { ok: true; chosen: readonly Item[] }
  | { ok: false; message: string }

export interface BatchPanelConfig<Item, Plan> {
  /** 运行条上的进度模式（与 runnerStore 的 RunMode 一致：images / videos / audios） */
  progressMode: Exclude<RunMode, 'canvas'>
  /** 面板 testid 前缀（sbb=图片、sbv=视频；靠它区分两套用例） */
  testId: string
  title: string
  subtitle: string
  emptyHint: string
  /** 正在跑时面板上的提示 */
  runningText: string
  limit: number
  confirmLabel: (count: number) => string

  /** 派生候选（只读，不改画布）；kinds 未拿到时传 undefined */
  plan: (
    context: BatchPanelContext,
    kinds?: AssetKindMap,
  ) => { items: readonly Item[]; defaultSelected: readonly string[] }
  groupId: (item: Item) => string
  revealNodeId: (item: Item) => string
  /** 这一镜要提交的引用 id（来自 planner 的 collectInputs 结果，用于批查归属） */
  references: (item: Item) => readonly string[]
  view: (item: Item) => BatchPanelItemView
  selectable: (item: Item) => boolean
  validate: (items: readonly Item[], selected: readonly string[]) => BatchPanelValidateResult<Item>

  /** 用刚复核过的目录/归属/余额 + 实时画布冻结批次 */
  build: (input: BatchPanelBuildInput<Item>) => { ok: true; plan: Plan } | { ok: false; message: string }
  itemCount: (plan: Plan) => number
  /** 交给 runner（确认之后批次归 runner，关窗不取消） */
  run: (plan: Plan) => void
}

export interface StoryboardBatchPanelProps<Item, Plan> {
  /** 返回分镜表（父级入口切换；不关闭整个窗口） */
  onBack: () => void
  /** 定位回画布节点 */
  onRevealNode: (nodeId: string) => void
  config: BatchPanelConfig<Item, Plan>
}

export function StoryboardBatchPanel<Item, Plan>({
  onBack, onRevealNode, config,
}: StoryboardBatchPanelProps<Item, Plan>) {
  const nodes = useCanvasStore((s) => s.nodes)
  const edges = useCanvasStore((s) => s.edges)
  const groups = useCanvasStore((s) => s.groups)
  const models = useCanvasStore((s) => s.models)
  const credits = useCanvasStore((s) => s.credits)
  const freeCredits = useCanvasStore((s) => s.freeCredits)
  const loadModels = useCanvasStore((s) => s.loadModels)

  const progress = useRunner()

  /**
   * 面板**本地**的模型目录。
   *
   * 确认时那次 `listModels()` 是权威价：价格/通道变了必须让用户看到新价，
   * 否则界面永远停着旧价（例如 3），每次都只报"价格已变化"却没法重新核对确认。
   * 只更新这一份本地目录：不写回全局 `store.models`（那是别的面板的目录，
   * 发布它会连带改写旧节点的默认值），也不改任何节点参数。
   */
  const [localModels, setLocalModels] = useState<ModelDto[] | null>(null)
  const [kinds, setKinds] = useState<AssetKindMap | null>(null)
  const [kindsNote, setKindsNote] = useState('')
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set<string>())
  /** 用户动过勾选之后就不再跟着默认值重算（避免"手动选了又被刷新掉"） */
  const [touched, setTouched] = useState(false)
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [submitted, setSubmitted] = useState<number | null>(null)

  const aliveRef = useRef(true)
  /**
   * 两条独立的实例序号：
   * - `kindsSeqRef`：素材类型批查的序号（目录/引用一变就作废旧响应）；
   * - `confirmSeqRef`：一次确认的序号（关窗/卸载才作废）。
   *
   * 共用一个计数器会让"面板重渲染导致重新批查素材"把正在进行的确认判成过期，
   * 于是确认静默中止、按钮永远停在提交中 —— 这是必须分开的两件事。
   */
  const kindsSeqRef = useRef(0)
  const confirmSeqRef = useRef(0)
  const defaultsAppliedRef = useRef(false)
  /**
   * 选择是否已被"确认动作"冻结。
   *
   * 默认勾选是**跟着候选重算**的（候选随目录/忙态变化），而确认是一次跨 await 的
   * 异步流程：如果确认期间某一镜变成忙态/音色失效，默认值会悄悄把它从选择里抹掉，
   * 甚至补进第 13 镜 —— 用户看到的是"我确认的 3 镜"，实际处理的是另一组。
   * 所以一旦点下确认就冻结选择：失败后原样保留，失效项由用户自己取消。
   * 用 ref 而不是只靠 state：ref 是同步的，能在同一个 tick 里生效。
   */
  const selectionFrozenRef = useRef(false)

  const catalog = localModels ?? models
  const context = useMemo<BatchPanelContext>(
    () => ({ nodes, edges, groups, models: catalog, credits, freeCredits }),
    [nodes, edges, groups, catalog, credits, freeCredits],
  )
  /** 还没有权威素材类型时的候选（引用能力只能推测） */
  const guessedTable = useMemo(() => config.plan(context), [config, context])
  const table = useMemo(
    () => (kinds ? config.plan(context, kinds) : guessedTable),
    [config, context, kinds, guessedTable],
  )

  useEffect(() => {
    // StrictMode 会 setup → cleanup → setup：setup 里必须**重新挂上**存活标记，
    // 否则第二轮 setup 之后所有在飞响应都会被当成"组件已卸载"而丢弃。
    // 旧请求不会因此复活：cleanup 已经把它们的实例序号顶掉了。
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      kindsSeqRef.current++
      confirmSeqRef.current++
    }
  }, [])

  useEffect(() => {
    if (!models.length) void loadModels()
  }, [models.length, loadModels])

  // 权威素材类型：候选里出现的引用 id 一次性批查
  useEffect(() => {
    const seq = ++kindsSeqRef.current
    const ids = [...new Set(guessedTable.items.flatMap((item) => config.references(item)))]
    if (ids.length === 0) {
      setKinds(new Map())
      setKindsNote('')
      return
    }
    let live = true
    validateAssets(ids)
      .then((assets: OwnedAssetMeta[]) => {
        if (!live || seq !== kindsSeqRef.current || !aliveRef.current) return
        setKinds(new Map(assets.map((asset) => [asset.id, asset.kind])))
        setKindsNote('')
      })
      .catch(() => {
        if (!live || seq !== kindsSeqRef.current || !aliveRef.current) return
        // 拿不到权威类型：候选仍可勾选（推测只用于提示），确认时会再核对一次
        setKinds(null)
        setKindsNote('暂时核对不了参考素材的类型与归属，确认时会再核对一次')
      })
    return () => { live = false }
  }, [config, guessedTable])

  /** 默认勾选：没有产物且现在可执行的前 N 个；用户动过之后不再覆盖 */
  const defaultKey = table.defaultSelected.join('|')
  useEffect(() => {
    if (touched || selectionFrozenRef.current) return
    if (table.items.length === 0) return
    defaultsAppliedRef.current = true
    setSelected((current) => {
      const next = new Set(table.defaultSelected)
      if (current.size === next.size && [...next].every((id) => current.has(id))) return current
      return next
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [defaultKey, touched, table.items.length])

  const chosen = table.items.filter((item) => selected.has(config.groupId(item)))
  const paidCount = chosen.filter((item) => config.view(item).wallet === 'paid').length
  const freeCount = chosen.filter((item) => config.view(item).wallet === 'free').length

  const toggle = useCallback((item: Item) => {
    const view = config.view(item)
    const id = config.groupId(item)
    setTouched(true)
    setNotice(null)
    if (selected.has(id)) {
      const next = new Set(selected)
      next.delete(id)
      setSelected(next)
      return
    }
    if (!config.selectable(item)) {
      setNotice({ tone: 'error', text: `${view.name} 现在不能生成：${view.blockedReason}` })
      return
    }
    if (selected.size >= config.limit) {
      setNotice({
        tone: 'error',
        text: `一次最多选 ${config.limit} 个镜头（已选 ${selected.size} 个），请先取消一个，不会自动截断`,
      })
      return
    }
    setSelected(new Set([...selected, id]))
  }, [config, selected, setTouched, setNotice, setSelected])

  const contextLost = () => {
    const bind = canvasBinding()
    return !bind || !isSameStoryboardBinding(bind)
  }

  async function confirm() {
    if (submitting || submitted !== null) return
    if (useRunner.getState().running) {
      setNotice({
        tone: 'error',
        text: '已经有一个运行在进行（整图运行或上一批分镜批次），等它结束后再确认',
      })
      return
    }
    if (contextLost()) {
      setNotice({ tone: 'error', text: '画布或账号已变化，未提交任何生成' })
      return
    }
    // 点确认这一刻的实时候选：每镜的快照与"同一来源"比对都用它。
    // 模型用**本面板本地目录**（可能是上一次确认刚刚复核到的新价），
    // 否则界面显示 9、候选却按全局的 3 算，第二次确认永远过不了。
    const liveState = useCanvasStore.getState()
    const liveTable = config.plan(
      {
        nodes: liveState.nodes,
        edges: liveState.edges,
        groups: liveState.groups,
        models: catalog,
        credits: liveState.credits,
        freeCredits: liveState.freeCredits,
      },
      kinds ?? undefined,
    )
    const check = config.validate(liveTable.items, [...selected])
    if (!check.ok) {
      setNotice({ tone: 'error', text: check.message })
      return
    }
    const bind = canvasBinding()
    if (!bind) {
      setNotice({ tone: 'error', text: '画布上下文已失效，未提交任何生成' })
      return
    }
    const token = currentToken()
    const navigation = useProjectStore.getState().canvasId
    const seq = ++confirmSeqRef.current
    /**
     * 本**实例**是否还有权改自己的界面状态（loading / 已确认计数 / 提示）。
     *
     * 只认实例序号 + 是否还挂着：上下文变了也要把按钮解锁，否则用户处理完外部变化
     * 之后连"再确认一次"都点不了。
     */
    const owns = () => seq === confirmSeqRef.current && aliveRef.current
    /**
     * 确认那一刻的**完整上下文**：token 原文 + 导航目标 + 画布绑定。
     *
     * `listModels` / `validateAssets` 都是 await，期间换账号、切画布（含"导航先变、
     * 旧图还没卸载"的间隙）、同一张图被重新装载都会让这次确认作废。runner 自己会挡住
     * 旧上下文的任务，但面板如果照旧写"已确认 N 镜"，用户就会以为已经提交了。
     * 所以每个 await 之后、以及最终 dispatch 之前都要在这里复核一次。
     */
    const sameContext = () =>
      currentToken() === token
      && (!navigation || useProjectStore.getState().canvasId === navigation)
      && isSameStoryboardBinding(bind)
    /** 上下文失效：明确"这次什么都没提交"，并把界面交还给用户 */
    const abandon = () => {
      setNotice({ tone: 'error', text: '画布或账号已变化，未提交任何生成' })
    }

    // 从这里开始要跨 await：先冻结当前选择，任何候选重算都不许再改它
    selectionFrozenRef.current = true
    setTouched(true)
    setSubmitting(true)
    setNotice(null)
    try {
      let fresh: ModelDto[]
      try {
        fresh = await listModels()
      } catch {
        if (!owns()) return
        setNotice({ tone: 'error', text: '暂时取不到模型目录，未生成任何内容' })
        return
      }
      if (!owns()) return
      if (!sameContext()) {
        abandon()
        return
      }
      // 先把权威目录落到本地：即使这次整批 0 提交，界面也必须显示新价/新通道，
      // 这样用户"重新核对"之后的第二次显式确认才可能通过。
      setLocalModels(fresh)

      const refs = [...new Set(check.chosen.flatMap((item) => config.references(item)))]
      let owned: OwnedAssetMeta[] = []
      if (refs.length > 0) {
        try {
          owned = await validateAssets(refs)
        } catch {
          if (!owns()) return
          setNotice({ tone: 'error', text: '暂时核对不了引用素材的归属，未生成任何内容' })
          return
        }
      }
      if (!owns()) return
      if (!sameContext()) {
        abandon()
        return
      }

      const store = useCanvasStore.getState()
      const result = config.build({
        // 两个 await 之后的**实时**状态：与点确认那一刻的候选快照逐字段对照
        context: {
          nodes: store.nodes,
          edges: store.edges,
          groups: store.groups,
          models: catalog,
          credits: store.credits,
          freeCredits: store.freeCredits,
        },
        items: check.chosen,
        binding: bind,
        token,
        navigation,
        freshModels: fresh,
        ownedAssets: owned,
        balances: { credits: store.credits, freeCredits: store.freeCredits },
      })
      if (!result.ok) {
        setNotice({ tone: 'error', text: result.message })
        return
      }
      // 最终 dispatch 前的**现读**复核：上面两个 await 期间用户可能已经点了
      // 「运行全部」并真的跑起来了。此时不能再宣布"已确认"——批次会被 running
      // 锁挡回去，按钮却永久锁死，用户以为已经提交。
      // 从这里到拿到锁之间**没有 await**：检查、同步调用、标记在同一个 tick 里。
      if (!sameContext()) {
        abandon()
        return
      }
      if (useRunner.getState().running) {
        setNotice({
          tone: 'error',
          text: '另一个运行刚刚已经开始（整图运行或上一批分镜批次），本批没有提交任何镜头；'
            + '你的选择还在，等它结束后再确认一次',
        })
        return
      }
      if (owned.length > 0 || refs.length === 0) {
        setKinds(new Map(owned.map((asset) => [asset.id, asset.kind])))
      }
      const count = config.itemCount(result.plan)
      setSubmitted(count)
      setNotice({
        tone: 'ok',
        text: `已确认 ${count} 镜，正在逐个生成：进度看顶部运行条；`
          + '关闭这个窗口不会取消已提交的批次，重新打开本表可以继续查看',
      })
      // 批次归 runner：这里不等它跑完，面板关掉也不影响
      config.run(result.plan)
    } finally {
      if (owns()) setSubmitting(false)
    }
  }

  const runningHere = progress.running && progress.mode === config.progressMode
  const confirmDisabled = submitting || submitted !== null || chosen.length === 0 || progress.running
  const id = (suffix: string) => `${config.testId}-${suffix}`

  return (
    <section className="sbb" aria-label={config.title} data-testid={config.testId}>
      <div className="sbb-head">
        <div className="sbb-head-main">
          <div className="sbt-title">{config.title}</div>
          <div className="sbt-sub">{config.subtitle}</div>
        </div>
        <div className="sbt-row-actions">
          <button
            type="button"
            className="sbt-chip sbt-chip--ghost"
            data-testid={id('back')}
            onClick={onBack}
          >
            返回分镜表
          </button>
        </div>
      </div>

      {notice && (
        <div
          className="sbt-notice"
          data-tone={notice.tone}
          data-testid={notice.tone === 'error' ? id('error') : id('notice')}
          role={notice.tone === 'error' ? 'alert' : 'status'}
        >
          {notice.text}
        </div>
      )}

      {kindsNote && (
        <div className="sbt-dim" data-testid={id('kinds-note')}>{kindsNote}</div>
      )}

      {submitted !== null && (
        <div className="sbb-progress" data-testid={id('progress')}>
          <div>
            已提交 {submitted} 镜，由运行器逐个执行。关闭窗口不会取消；
            进度与"停止后续"在顶部运行条上。
          </div>
          {progress.mode === config.progressMode && (
            <div className="sbt-dim" data-testid={id('progress-detail')}>
              {progress.done}/{progress.total}
              {progress.current ? ` · ${progress.current}` : ''}
              {progress.failed.length > 0 ? ` · ${progress.failed.length} 个失败` : ''}
              {progress.pending.length > 0 ? ` · ${progress.pending.length} 项结果待确认` : ''}
            </div>
          )}
          {progress.pending.length > 0 && submitted !== null && (
            <ul className="sbb-list" data-testid={id('pending')}>
              {progress.pending.map((text) => <li key={text}>{text}</li>)}
            </ul>
          )}
        </div>
      )}

      {table.items.length === 0 ? (
        <div className="sbt-empty" data-testid={id('empty')}>{config.emptyHint}</div>
      ) : (
        <div className="sbb-list-wrap">
          <ul className="sbb-list" data-testid={id('items')}>
            {table.items.map((item) => {
              const view = config.view(item)
              const groupId = config.groupId(item)
              const isSelected = selected.has(groupId)
              return (
                <li
                  key={groupId}
                  className="sbb-item"
                  data-testid={id(`item-${groupId}`)}
                  data-selected={isSelected ? 'true' : undefined}
                  data-blocked={config.selectable(item) ? undefined : 'true'}
                >
                  <label className="sbb-item-label">
                    <input
                      type="checkbox"
                      className="sbb-check"
                      data-testid={id(`check-${groupId}`)}
                      checked={isSelected}
                      // 已选中的项即使后来失效也允许取消：否则整批被它卡死，
                      // 用户只能关窗丢掉全部选择。只禁止"新选"不可执行的镜头。
                      disabled={
                        submitting
                        || submitted !== null
                        || (!config.selectable(item) && !isSelected)
                      }
                      onChange={() => toggle(item)}
                    />
                    <span className="sbb-item-body">
                      <span className="sbb-item-title">
                        {view.name}
                        <span className="sbt-dim"> · #{view.order}</span>
                      </span>
                      <span className="sbt-dim" data-testid={id(`status-${groupId}`)}>
                        {view.statusText}
                      </span>
                      {view.prompt && (
                        <span
                          className="sbb-prompt"
                          data-testid={id(`prompt-${groupId}`)}
                          title={view.prompt}
                        >
                          {view.prompt}
                        </span>
                      )}
                      {view.assetNote && (
                        <span className="sbb-regen" data-testid={id(`regen-${groupId}`)}>
                          {view.assetNote}
                        </span>
                      )}
                      {view.blockedReason && (
                        <span className="sbb-blocked" role="status" data-testid={id(`blocked-${groupId}`)}>
                          不能生成：{view.blockedReason}
                        </span>
                      )}
                      {!view.blockedReason && view.referenceHint && (
                        <span className="sbt-dim" data-testid={id(`hint-${groupId}`)}>
                          {view.referenceHint}
                        </span>
                      )}
                    </span>
                  </label>
                  <button
                    type="button"
                    className="sbt-chip sbt-chip--ghost"
                    data-testid={id(`reveal-${groupId}`)}
                    onClick={() => onRevealNode(config.revealNodeId(item))}
                  >
                    定位
                  </button>
                </li>
              )
            })}
          </ul>
        </div>
      )}

      <div className="sbb-foot">
        <div className="sbt-dim" data-testid={id('summary')}>
          已选 {chosen.length}/{config.limit}
          {paidCount > 0 ? ` · 付费 ${paidCount} 镜` : ''}
          {freeCount > 0 ? ` · 免费 ${freeCount} 镜` : ''}
          {' · '}
          各镜按自己模型的真实价格扣费，不做跨钱包合计
        </div>
        <div className="sbt-row-actions">
          {runningHere && (
            <span className="sbt-dim" data-testid={id('running')}>{config.runningText}</span>
          )}
          <button
            type="button"
            className="sbt-chip sbt-chip--brand"
            data-testid={id('confirm')}
            disabled={confirmDisabled}
            onClick={() => void confirm()}
          >
            {submitted !== null ? `已确认 ${submitted} 镜` : config.confirmLabel(chosen.length)}
          </button>
        </div>
      </div>
    </section>
  )
}
