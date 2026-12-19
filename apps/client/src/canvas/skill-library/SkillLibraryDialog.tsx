import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'

import {
  SKILL_PAGE_SIZE,
  fetchSkillCatalog,
  fetchSkillDetail,
  type SkillCatalogPage,
  type SkillDetail,
  type SkillPart,
  type SkillSource,
  type SkillSummary,
} from '@/api/client'
import { useRunner } from '@/canvas/runnerStore'
import { Select } from '@/components/Select'
import { canvasBinding, useCanvasStore } from '@/store/canvas'

import {
  ALL_CATEGORY,
  SEARCH_DEBOUNCE_MS,
  SEARCH_MAX_LENGTH,
  categoryTabs,
  composeSkillPrompt,
  describeError,
  formatCount,
  insertPosition,
  nodeKindLabel,
  pageCount,
  rangeText,
  searchTooLong,
} from './skillPrompt'
import { defaultSkillModel, modelsForSkill, skillModelKey, skillRunBlocker } from './applySkill'

import './SkillLibraryDialog.css'

/**
 * 「技能库」：把平台上的技能（含 SKILL.md 正文）翻出来，看一眼，直接落成画布节点。
 *
 * 几条刻意的取舍：
 * 1. **只做检索与插入**：技能本身由服务端构建产物提供，这里不改任何技能数据；
 * 2. **插入不关窗**：用户往往要连着插好几条，关窗等于每次重开、重搜、重翻页；
 * 3. **正文原样给**：`doc` 是 Markdown 原文，用 `<pre>` 纯文本展示 —— 不引渲染库、
 *    也不 `dangerouslySetInnerHTML`，第三方正文里的任何 HTML 都只是字符；
 * 4. **失败不装空**：列表/详情失败一律给中文错误 + 重试，绝不渲染成"没有技能"。
 */
export interface SkillLibraryDialogProps {
  onClose: () => void
}

type LoadStatus = 'loading' | 'ready' | 'error'
type Notice = { tone: 'ok' | 'error'; text: string }

/**
 * 卡片/详情上的节点类型标签。
 *
 * 剧本类技能统一落成 `script` 节点（见 `insertSkill`），标签也如实写「剧本」；
 * 其余仍按服务端的 `node_kind` 走 `nodeKindLabel`。不去改 `skillPrompt.ts` 里的
 * `nodeKindLabel`：那是纯函数层，服务端本来只会给那四种 `node_kind`。
 */
function skillKindLabel(skill: { category: string; node_kind: string }): string {
  return skill.category === 'script' ? '剧本' : nodeKindLabel(skill.node_kind)
}

/**
 * 「来源」分段：全库只有两类来源（LibTV 模板 1601 条、Toonflow 方法论 47 条）。
 *
 * 为什么需要它：列表按 `use_pv` 降序（全局热度），方法论是本地语料、`use_pv=0`，
 * 搜「分镜」时第一条方法论排在第 368 位。改排序会动数据层、波及 1601 条老条目；
 * 分段只是**展示选择**，点一下就能只看方法论。默认「全部」，不改变默认行为。
 */
const SOURCE_TABS: { key: '' | SkillSource; label: string; hint: string }[] = [
  { key: '', label: '全部', hint: '' },
  { key: 'toonflow', label: '方法论', hint: 'Toonflow 制作流程，47 条' },
  { key: 'liblib', label: '模板', hint: 'LibTV 技能模板，1601 条' },
]

/** 焦点环：窗口内所有可聚焦控件（Tab 在窗口里循环，不漏到背后的画布） */
const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])'

export function SkillLibraryDialog({ onClose }: SkillLibraryDialogProps) {
  const [draft, setDraft] = useState('')
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState(ALL_CATEGORY)
  // 来源分段：'' = 全部（默认，行为与改造前一致）
  const [source, setSource] = useState<'' | SkillSource>('')
  const [page, setPage] = useState(1)
  const [reloadKey, setReloadKey] = useState(0)

  const [listStatus, setListStatus] = useState<LoadStatus>('loading')
  const [listError, setListError] = useState('')
  const [catalog, setCatalog] = useState<SkillCatalogPage | null>(null)

  const [selected, setSelected] = useState<SkillSummary | null>(null)
  /**
   * 从入口条目钻进分条时记住来处（栈），供「回到总览」返回。
   *
   * 栈而不是「一条 parent id」：分条本身不再往下拆，深度实际只有一层，但栈让
   * 「返回」不依赖父条目的名字/字段——那些在打开分条时就已经拿在手里了。
   */
  const [parentStack, setParentStack] = useState<SkillSummary[]>([])
  /** 搜索命中的分条 token：详情回来后自动跳到这一节（跳一次就清空） */
  const [pendingHit, setPendingHit] = useState('')
  const [detailStatus, setDetailStatus] = useState<LoadStatus>('ready')
  const [detailError, setDetailError] = useState('')
  const [detail, setDetail] = useState<SkillDetail | null>(null)
  const [detailReloadKey, setDetailReloadKey] = useState(0)

  const [notice, setNotice] = useState<Notice | null>(null)
  /** 模型目录：给「插入并生成」挑模型用（与 PromptPanel 同一份 store） */
  const models = useCanvasStore((state) => state.models)
  const modelsLoaded = useCanvasStore((state) => state.modelsLoaded)
  const modelsError = useCanvasStore((state) => state.modelsError)
  const loadModels = useCanvasStore((state) => state.loadModels)
  const retryModels = useCanvasStore((state) => state.retryModels)
  useEffect(() => {
    // 注意：读失败时 store 刻意**不**把 `modelsLoaded` 置真（那是"目录可用"的信号），
    // 所以这里不能靠 `modelsLoaded` 判断"要不要再试"，否则失败一次就无限重试。
    // 失败后由下面的三态提示 + 就地重试按钮交给用户决定。
    if (!modelsLoaded && !modelsError) void loadModels()
  }, [modelsLoaded, modelsError, loadModels])

  /** 「插入并生成」进行中：按钮禁用防连点（运行器自己有锁，这里是界面反馈） */
  const [runningId, setRunningId] = useState<string | null>(null)
  /** 用户给某条技能挑的模型（键 = 技能 id，值 = uid ?? id）；没挑就用默认 */
  const [modelChoice, setModelChoice] = useState<Record<string, string>>({})

  const panelRef = useRef<HTMLDivElement>(null)
  const restoreFocusRef = useRef<HTMLElement | null>(null)
  /** 卸载即作废：晚到的响应不许再 setState（React 18 不会为此告警，只能自己守） */
  const unmountedRef = useRef(false)
  /** 请求序号：早发晚到的响应不许覆盖新的筛选结果 */
  const listSeq = useRef(0)
  const detailSeq = useRef(0)
  const closedRef = useRef(false)

  /**
   * 父组件每次渲染都可能传进来新的 `onClose`（CanvasPage 里就是内联箭头函数），
   * 用 ref 存最新的那个，`close` 自身保持稳定，父组件重渲染不会重跑挂载效果。
   */
  const onCloseRef = useRef(onClose)
  useEffect(() => {
    onCloseRef.current = onClose
  }, [onClose])

  const close = useCallback(() => {
    if (closedRef.current) return
    closedRef.current = true
    onCloseRef.current()
  }, [])

  useEffect(() => {
    unmountedRef.current = false
    restoreFocusRef.current = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null
    // 焦点先收进窗口：开着窗口按 Tab 不该跑到背后的画布上
    panelRef.current?.focus()
    return () => {
      unmountedRef.current = true
      const restore = restoreFocusRef.current
      restoreFocusRef.current = null
      if (restore && document.contains(restore)) restore.focus()
    }
  }, [])

  // 搜索防抖：输入框每次按键都改 draft，但只有停下来 300ms 才真的切查询词。
  // `keyword === query` 时直接返回，避免"清空后又被上一轮定时器覆盖"这类毛刺。
  useEffect(() => {
    const keyword = draft.trim()
    if (keyword === query) return
    const timer = window.setTimeout(() => {
      setQuery(keyword)
      setPage(1)
    }, SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [draft, query])

  // 列表：每次请求带序号，晚到的旧响应直接丢弃
  useEffect(() => {
    const seq = ++listSeq.current
    setListStatus('loading')
    setListError('')
    fetchSkillCatalog({
      // 空搜索词等于不过滤：不往查询串里塞 q
      q: query || undefined,
      category: category === ALL_CATEGORY ? undefined : category,
      // 空来源等于不过滤：不往查询串里塞空参数
      source: source || undefined,
      page,
      page_size: SKILL_PAGE_SIZE,
    })
      .then((next) => {
        if (seq !== listSeq.current || unmountedRef.current) return
        setCatalog(next)
        setListStatus('ready')
      })
      .catch((error: unknown) => {
        if (seq !== listSeq.current || unmountedRef.current) return
        setCatalog(null)
        setListStatus('error')
        setListError(describeError(error, '技能列表加载失败'))
      })
  }, [query, category, source, page, reloadKey])

  // 详情：点开哪条取哪条；切卡片时旧请求作废，不给上一张卡片的内容贴到新卡片上
  useEffect(() => {
    if (!selected) {
      setDetail(null)
      setDetailStatus('ready')
      setDetailError('')
      return
    }
    const seq = ++detailSeq.current
    setDetailStatus('loading')
    setDetailError('')
    fetchSkillDetail(selected.id)
      .then((next) => {
        if (seq !== detailSeq.current || unmountedRef.current) return
        setDetail(next)
        setDetailStatus('ready')
      })
      .catch((error: unknown) => {
        if (seq !== detailSeq.current || unmountedRef.current) return
        setDetail(null)
        setDetailStatus('error')
        setDetailError(describeError(error, '技能详情加载失败'))
      })
  }, [selected, detailReloadKey])

  // 搜索命中的是某个小节：详情一到就自动钻进去，用户不必自己在导航里再找一遍
  useEffect(() => {
    if (!pendingHit || detailStatus !== 'ready' || !detail) return
    const hit = (detail.parts ?? []).find((part) => part.part === pendingHit)
    setPendingHit('')
    // 用 `selected` 而不是 `detail` 当来处：前者带着 matched_parts，返回时高亮还在
    if (hit) openPart(hit, selected ?? detail)
    // `selected` 只作为「返回时复原哪份 summary」的取值，只在 pendingHit 非空时用到
  }, [pendingHit, detailStatus, detail, selected])

  /**
   * 卡片 = **入口条目**：分条（`parent` 非空）折进它的入口条目，不单独成卡。
   *
   * 服务端刻意不折（`total` 是产物里的真实条目数，折叠只改展示、不该改数据事实——
   * 将来做「Agent 检索塞上下文」时那 33 条分条还得取得到），所以折叠放在这一层：
   *
   * - 入口条目在本页 → 用入口条目成卡，命中的小节取它的 `matched_parts`；
   * - 入口条目不在本页（页边界把父与子切开）→ 拿这条分条兜底成卡，`id` 指回
   *   入口条目，点进去落到入口条目详情，再自动钻进这一节。
   */
  const items = useMemo(() => {
    const source = catalog?.items ?? []
    const byId = new Map(source.map((item) => [item.id, item]))
    const cards: SkillSummary[] = []
    const seen = new Set<string>()
    for (const item of source) {
      const parentId = item.parent ?? ''
      if (!parentId) {
        if (seen.has(item.id)) continue
        seen.add(item.id)
        cards.push({ ...item, matched_parts: item.matched_parts ?? [] })
        continue
      }
      if (seen.has(parentId)) continue
      seen.add(parentId)
      const parent = byId.get(parentId)
      if (parent) {
        cards.push({ ...parent, matched_parts: parent.matched_parts ?? [] })
        continue
      }
      cards.push({ ...item, id: parentId, parent: '', matched_parts: [] })
    }
    return cards
  }, [catalog])
  const total = catalog?.total ?? 0
  const pageSize = catalog?.page_size && catalog.page_size > 0 ? catalog.page_size : SKILL_PAGE_SIZE
  const pages = pageCount(total, pageSize)
  const tabs = useMemo(() => categoryTabs(catalog?.categories ?? []), [catalog])

  function chooseCategory(next: string) {
    if (next === category) return
    setCategory(next)
    // 换分类必须回第 1 页：不然会请求"新分类的第 7 页"然后显示空列表
    setPage(1)
  }

  function chooseSource(next: '' | SkillSource) {
    if (next === source) return
    setSource(next)
    // 换来源必须回第 1 页：不然会请求「新来源的第 7 页」然后显示空列表
    setPage(1)
  }

  function applySearch() {
    const keyword = draft.trim()
    if (searchTooLong(keyword)) {
      setNotice({
        tone: 'error',
        text: `搜索词最多 ${SEARCH_MAX_LENGTH} 个字，请缩短后再搜`,
      })
      return
    }
    setNotice(null)
    setQuery(keyword)
    setPage(1)
  }

  function clearSearch() {
    setNotice(null)
    setDraft('')
    setQuery('')
    setPage(1)
  }

  function goPage(next: number) {
    const target = Math.min(Math.max(1, next), pages)
    if (target === page) return
    setPage(target)
  }

  function openDetail(item: SkillSummary) {
    setNotice(null)
    setParentStack([])
    // 命中小节就记下来，等详情回来再跳（`parts` 在详情里）；
    // 兜底卡（父条不在本页）没有 matched_parts，用它的 `part` 指路
    setPendingHit(item.matched_parts?.[0] ?? item.part ?? '')
    setSelected(item)
  }

  /**
   * 钻进一条分条：用入口条目的详情当底拼出分条的列表字段。
   *
   * 这样详情面板、插入按钮、模型选择都不用区分「这是分条还是一整条技能」——
   * `SkillDetail` 本来就是 `SkillSummary` 的超集，换个 id 就是另一条。
   */
  function openPart(part: SkillPart, parent: SkillSummary) {
    setNotice(null)
    setPendingHit('')
    // 记住来处的**列表字段**（入口条目那份 summary）：返回时连「命中小节」标记一起复原
    setParentStack((stack) => [...stack, parent])
    setSelected({
      ...parent,
      id: part.id,
      name: `${part.part} · ${part.title}`,
      parent: parent.id,
      part: part.part,
      matched_parts: [],
    })
  }

  function backToParent() {
    const parent = parentStack[parentStack.length - 1]
    if (!parent) return
    setPendingHit('')
    setSelected(parent)
    setParentStack(parentStack.slice(0, -1))
  }

  function closeDetail() {
    setSelected(null)
    setParentStack([])
    setPendingHit('')
  }

  /**
   * 插入画布：只调一次 store 动作。
   *
   * `addFilledNode` 把"建节点 + 写标题/提示词"包在一次 `edit()` 里，
   * 所以一次撤销就能整条拿走；这里再自己拼 addNode + updateNodeData 会留下两条历史。
   *
   * 剧本类技能落成 `script` 节点而不是服务端给的 `node_kind`：只有剧本节点能
   * 分场预览 + 一键拆镜，落到文本节点上那条技能就白插了。
   */
  /**
   * 「插入并生成」：插节点 → 落盘 → 交给运行器跑这一个节点。
   *
   * 为什么不自己轮询：`useRunner.run([nodeId])` 已经把提交、轮询、结算、失败回执、
   * 切画布/换账号时的作废全都实现了。再写一套只会分叉，而且会漏掉结算警告这类细节。
   */
  async function insertAndRun(skill: SkillDetail) {
    const store = useCanvasStore.getState()
    const model = pickModel(skill)
    if (!model) return
    const binding = canvasBinding()
    if (!binding) {
      setNotice({ tone: 'error', text: '画布还没准备好，已取消（没有插入任何节点）' })
      return
    }
    const position = insertPosition(
      store.viewport,
      { width: window.innerWidth, height: window.innerHeight },
      store.nodes.map((node) => node.position),
    )
    const nodeId = store.addFilledNode(skill.node_kind, position, {
      title: skill.name,
      prompt: composeSkillPrompt(skill),
      modelId: skillModelKey(model),
    })
    if (unmountedRef.current) return
    setRunningId(nodeId)
    setNotice({ tone: 'ok', text: `已插入「${skill.name}」，正在生成…` })
    // 这次到底有没有提交给运行器：决定失败时是「可以重试」还是「别再点」
    let submitted = false
    try {
      // 节点必须先落库：运行器按 id 提交，服务端查不到就会 404
      await store.flushSave()
      submitted = true
      if (unmountedRef.current) return
      await useRunner.getState().run([nodeId])
    } catch (error) {
      if (!unmountedRef.current) {
        if (submitted) {
          // 已经提交出去了：这一次真扣不扣费由服务端说了算，再点一次就是**重复提交**，
          // 所以节点留着（用户能在画布上看到它、接着看运行状态），文案明确说"别再点"。
          setNotice({
            tone: 'error',
            text: `已经提交给运行器，但后续出错：${reasonOf(error)}。这次已提交，不要再点一次；到画布上看这个节点的状态`,
          })
        } else {
          // 保存没落地 ⇒ `run()` 根本没被调用 ⇒ **这一次没有提交、也没有计费可能**。
          // 把刚插的节点撤掉，界面回到"什么都没发生"，用户重试不会插出第二个节点。
          // 只报错不撤回是不行的：节点留在画布上，用户会以为"已经插进去了"，
          // 再点一次就是两条节点、两次生成。
          const { deleted } = store.deleteNodes([nodeId])
          // 兜底：万一删不动（节点当时被判忙碌），退回那次插入的历史条目
          if (deleted === 0) useCanvasStore.getState().undo()
          setNotice({
            tone: 'error',
            text: `保存没成功，这次生成没有提交（已撤回插入，可以重试）：${reasonOf(error)}`,
          })
        }
      }
    } finally {
      if (!unmountedRef.current) setRunningId(null)
    }
  }

  /** 异常 → 一句能读的原因（`Error` 取 message，其余转字符串，空值给兜底文案） */
  function reasonOf(error: unknown): string {
    if (error instanceof Error && error.message) return error.message
    const text = String(error ?? '').trim()
    return text || '未知错误'
  }

  /**
   * 模型目录的四态：读取中 / 读失败 / 读到了但没有这类节点的模型 / 就绪。
   *
   * 为什么必须分开而不是"一句通用的没模型"：这三种情况用户要做的事完全不同 ——
   * 读失败是**网络或服务端**的问题（可以重试），没有可用模型是**后台没启用**
   * （重试一万次也一样），还在读是**等一会儿就好**。合并成一句就是在骗人。
   * 起因：`modelsLoaded` 在失败时刻意不为真，旧代码只写了 `if (!modelsLoaded) loadModels()`，
   * 于是失败一次之后弹窗永远停在下拉空、无文案、无重试的"永久读取中"。
   */
  function modelsPhase(nodeKind: string): 'loading' | 'error' | 'empty' | 'ready' {
    if (modelsError) return 'error'
    if (!modelsLoaded) return 'loading'
    return modelsForSkill(models, nodeKind).length === 0 ? 'empty' : 'ready'
  }

  /** 当前技能要用的模型：用户选过就用它，否则按通道挑默认（免费优先） */
  function pickModel(skill: SkillDetail) {
    const usable = modelsForSkill(models, skill.node_kind)
    const chosen = modelChoice[skill.id]
    return usable.find((item) => skillModelKey(item) === chosen)
      ?? defaultSkillModel(models, skill.node_kind)
  }

  function insertSkill(skill: SkillDetail) {
    const store = useCanvasStore.getState()
    const position = insertPosition(
      store.viewport,
      { width: window.innerWidth, height: window.innerHeight },
      store.nodes.map((node) => node.position),
    )
    const asScript = skill.category === 'script'
    store.addFilledNode(asScript ? 'script' : skill.node_kind, position, {
      title: skill.name,
      prompt: composeSkillPrompt(skill),
    })
    setNotice({
      tone: 'ok',
      text: asScript
        ? `已插入「${skill.name}」剧本节点，可直接拆镜`
        : `已插入「${skill.name}」到画布`,
    })
  }

  /** 窗口内键盘语义：Esc 关窗；Tab / Shift+Tab 在窗口内循环 */
  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.stopPropagation()
      event.preventDefault()
      close()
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

  const emptyHint = query
    ? source
      ? `这个关键词在「${source === 'toonflow' ? '方法论' : '模板'}」里没有命中，试试切回「全部」`
      : '这个关键词下没有技能，试试别的词'
    : source
      ? `「${source === 'toonflow' ? '方法论' : '模板'}」里没有匹配的技能，试试切回「全部」`
      : category === ALL_CATEGORY
        ? '技能库还没有内容，稍后再来看看'
        : '这个分类下还没有技能，换个分类试试'

  return (
    <div
      className="sk-backdrop"
      onMouseDown={(event) => { if (event.target === event.currentTarget) close() }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="技能库"
        data-testid="skill-library"
        className="sk-panel"
        ref={panelRef}
        tabIndex={-1}
        onKeyDown={handleKeyDown}
      >
        <header className="sk-head">
          <div className="sk-head-main">
            <div className="sk-title">技能库</div>
            <div className="sk-sub">挑一条技能，插入到画布就是一条带好提示词的节点。</div>
          </div>
          <button type="button" className="sk-link" data-testid="sk-close" onClick={close}>
            关闭
          </button>
        </header>

        <div className="sk-toolbar">
          <div className="sk-tabs" role="group" aria-label="技能分类">
            {tabs.map((tab) => (
              <button
                key={tab.key}
                type="button"
                className="sk-tab"
                aria-pressed={category === tab.key}
                data-testid={`sk-cat-${tab.key}`}
                onClick={() => chooseCategory(tab.key)}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="sk-sources" role="group" aria-label="技能来源">
            {SOURCE_TABS.map((tab) => (
              <button
                key={tab.key || 'all'}
                type="button"
                className="sk-source"
                aria-pressed={source === tab.key}
                title={tab.hint || undefined}
                data-testid={`sk-source-${tab.key || 'all'}`}
                onClick={() => chooseSource(tab.key)}
              >
                {tab.label}
              </button>
            ))}
            {source === '' && (
              <span className="sk-source-hint" data-testid="sk-source-hint">
                按热度混排，方法论沉在后面 —— 只看方法论点「方法论」
              </span>
            )}
          </div>

          <form
            className="sk-search"
            onSubmit={(event) => {
              event.preventDefault()
              applySearch()
            }}
          >
            <input
              className="sk-search-input"
              type="text"
              value={draft}
              placeholder="按技能名称、描述或场景搜索"
              aria-label="搜索技能"
              data-testid="sk-search"
              maxLength={SEARCH_MAX_LENGTH * 4}
              onChange={(event) => setDraft(event.target.value)}
            />
            {(draft || query) && (
              <button
                type="button"
                className="sk-btn"
                data-testid="sk-search-clear"
                onClick={clearSearch}
              >
                清空搜索
              </button>
            )}
          </form>
        </div>

        {notice && (
          <div
            className="sk-notice"
            data-tone={notice.tone}
            data-testid={notice.tone === 'error' ? 'sk-notice-error' : 'sk-notice'}
            role={notice.tone === 'error' ? 'alert' : 'status'}
          >
            {notice.text}
          </div>
        )}

        <div className="sk-body">
          <section className="sk-list" aria-label="技能列表">
            {listStatus === 'loading' && (
              <div className="sk-state" data-testid="sk-loading">正在读取技能…</div>
            )}

            {listStatus === 'error' && (
              <div className="sk-state sk-state--error" data-testid="sk-list-error" role="alert">
                <div>{listError || '技能列表加载失败'}</div>
                <button
                  type="button"
                  className="sk-btn"
                  data-testid="sk-list-retry"
                  onClick={() => setReloadKey((key) => key + 1)}
                >
                  重试
                </button>
              </div>
            )}

            {listStatus === 'ready' && items.length === 0 && (
              <div className="sk-state" data-testid="sk-empty">{emptyHint}</div>
            )}

            {listStatus === 'ready' && items.length > 0 && (
              <ul className="sk-grid" data-testid="sk-grid">
                {items.map((item) => (
                  <li key={item.id}>
                    <button
                      type="button"
                      className="sk-card"
                      aria-pressed={selected?.id === item.id}
                      data-testid={`sk-card-${item.id}`}
                      onClick={() => openDetail(item)}
                    >
                      <SkillCover item={item} />
                      <span className="sk-card-name" data-testid={`sk-name-${item.id}`}>
                        {item.name}
                      </span>
                      <span className="sk-card-meta">
                        {item.category_label} · {skillKindLabel(item)}
                      </span>
                      <span className="sk-card-stats">
                        赞 {formatCount(item.like_count)} · 用 {formatCount(item.use_pv)}
                      </span>
                      {(item.matched_parts?.length ?? 0) > 0 && (
                        <span className="sk-card-hit" data-testid={`sk-hit-${item.id}`}>
                          命中小节 {(item.matched_parts ?? []).join('、')}
                        </span>
                      )}
                    </button>
                  </li>
                ))}
              </ul>
            )}

            {listStatus === 'ready' && (
              <div className="sk-pager">
                <button
                  type="button"
                  className="sk-btn"
                  data-testid="sk-prev"
                  onClick={() => goPage(page - 1)}
                  disabled={page <= 1}
                >
                  上一页
                </button>
                <span className="sk-pager-text" data-testid="sk-page-text">
                  {rangeText(page, pageSize, total)}
                  {pages > 1 ? ` · 第 ${page}/${pages} 页` : ''}
                </span>
                <button
                  type="button"
                  className="sk-btn"
                  data-testid="sk-next"
                  onClick={() => goPage(page + 1)}
                  disabled={page >= pages}
                >
                  下一页
                </button>
              </div>
            )}
          </section>

          {selected && (
            <aside className="sk-detail" data-testid="sk-detail" aria-label="技能详情">
              <header className="sk-detail-head">
                <div className="sk-detail-heading">
                  <div className="sk-detail-title">{selected.name}</div>
                  {selected.part && (
                    <div className="sk-detail-sub" data-testid="sk-detail-breadcrumb">
                      分条 {selected.part}
                      {parentStack[parentStack.length - 1]
                        ? ` · 属于「${parentStack[parentStack.length - 1].name}」`
                        : ''}
                    </div>
                  )}
                </div>
                <div className="sk-detail-head-actions">
                  {parentStack.length > 0 && (
                    <button
                      type="button"
                      className="sk-link"
                      data-testid="sk-part-back"
                      onClick={backToParent}
                    >
                      回到总览
                    </button>
                  )}
                  <button
                    type="button"
                    className="sk-link"
                    data-testid="sk-detail-close"
                    onClick={closeDetail}
                  >
                    收起
                  </button>
                </div>
              </header>

              {detailStatus === 'loading' && (
                <div className="sk-state" data-testid="sk-detail-loading">正在读取技能详情…</div>
              )}

              {detailStatus === 'error' && (
                <div
                  className="sk-state sk-state--error"
                  data-testid="sk-detail-error"
                  role="alert"
                >
                  <div>{detailError || '技能详情加载失败'}</div>
                  <button
                    type="button"
                    className="sk-btn"
                    data-testid="sk-detail-retry"
                    onClick={() => setDetailReloadKey((key) => key + 1)}
                  >
                    重试
                  </button>
                </div>
              )}

              {detailStatus === 'ready' && detail && (
                <div className="sk-detail-body" data-testid="sk-detail-body">
                  <div className="sk-detail-meta">
                    {detail.category_label} · {skillKindLabel(detail)}
                    {' · '}赞 {formatCount(detail.like_count)}
                    {' · '}用 {formatCount(detail.use_pv)}
                  </div>

                  {(detail.parts?.length ?? 0) > 0 && (
                    <section className="sk-field" data-testid="sk-parts">
                      <h3 className="sk-field-title">分条导航（{(detail.parts ?? []).length}）</h3>
                      <div className="sk-parts" role="group" aria-label="分条导航">
                        {(detail.parts ?? []).map((part) => (
                          <button
                            key={part.id}
                            type="button"
                            className="sk-part"
                            // 搜索命中的小节标一下：用户一眼看出是哪个小节对上了关键词
                            data-hit={
                              (selected?.matched_parts ?? []).includes(part.part) ||
                              selected?.part === part.part
                                ? 'true'
                                : undefined
                            }
                            data-testid={`sk-part-${part.part}`}
                            title={part.title}
                            onClick={() => openPart(part, selected)}
                          >
                            <span className="sk-part-token">{part.part}</span>
                            <span className="sk-part-title">{part.title}</span>
                          </button>
                        ))}
                      </div>
                      <p className="sk-field-text sk-dim">
                        这份正文按小节拆成了多条：点一个小节看那一段，插入到画布用的是当前
                        正在查看的这条。
                      </p>
                    </section>
                  )}

                  <section className="sk-field">
                    <h3 className="sk-field-title">技能说明</h3>
                    <p className="sk-field-text">{detail.description || '这条技能没有写说明'}</p>
                  </section>

                  <section className="sk-field">
                    <h3 className="sk-field-title">适用场景</h3>
                    <p className="sk-field-text">{detail.scenario || '这条技能没有写适用场景'}</p>
                  </section>

                  <section className="sk-field">
                    <h3 className="sk-field-title">输入规格</h3>
                    <p className="sk-field-text">{detail.input_spec || '没有单独说明输入'}</p>
                  </section>

                  <section className="sk-field">
                    <h3 className="sk-field-title">输出规格</h3>
                    <p className="sk-field-text">{detail.output_spec || '没有单独说明输出'}</p>
                  </section>

                  <section className="sk-field">
                    <h3 className="sk-field-title">评测结果</h3>
                    <p className="sk-field-text">{detail.eval_result || '这条技能还没有评测结果'}</p>
                  </section>

                  <section className="sk-field">
                    <h3 className="sk-field-title">正文</h3>
                    {detail.doc.trim() ? (
                      <>
                        {detail.doc_truncated && (
                          <div className="sk-doc-note" data-testid="sk-doc-truncated">
                            正文过长已截断
                          </div>
                        )}
                        {/* Markdown 原文按纯文本展示：不渲染、不注入 HTML */}
                        <pre className="sk-doc" data-testid="sk-doc">{detail.doc}</pre>
                      </>
                    ) : (
                      <p className="sk-field-text" data-testid="sk-doc-empty">
                        这条技能没有附带正文
                      </p>
                    )}
                  </section>

                  <label className="sk-field">
                    <h3 className="sk-field-title">生成用模型</h3>
                    <Select
                      className="sk-select"
                      testId="sk-model"
                      ariaLabel="生成用模型"
                      value={modelChoice[detail.id] ?? skillModelKey(pickModel(detail) ?? { id: '', uid: undefined } as never)}
                      onChange={(next) => setModelChoice((current) => ({
                        ...current, [detail.id]: next,
                      }))}
                      options={modelsForSkill(models, detail.node_kind).map((item) => ({
                        value: skillModelKey(item),
                        label: `${item.display_name}${item.is_free ? ' · 免费通道' : ` · ${item.credit_rate} 积分`}`,
                      }))}
                      disabled={modelsPhase(detail.node_kind) !== 'ready'}
                    />
                    {modelsPhase(detail.node_kind) === 'error' && (
                      <div className="sk-models-issue" data-testid="sk-models-error">
                        <p className="sk-field-text sk-warn">
                          读不到模型目录，暂时不能挑模型或直接生成：{modelsError}
                        </p>
                        <button
                          type="button"
                          className="sk-btn sk-btn--mini"
                          data-testid="sk-models-retry"
                          onClick={() => void retryModels()}
                        >
                          重试读取
                        </button>
                      </div>
                    )}
                    {modelsPhase(detail.node_kind) === 'loading' && (
                      <p className="sk-field-text sk-dim" data-testid="sk-models-loading">
                        正在读取模型目录…
                      </p>
                    )}
                    {modelsPhase(detail.node_kind) === 'empty' && (
                      <p className="sk-field-text sk-warn" data-testid="sk-models-empty">
                        后台没有启用这条技能需要的模型，暂时不能直接生成（重试也不会变，需要后台开通对应通道）
                      </p>
                    )}
                    <p className="sk-field-text sk-dim">
                      与「插入到画布」共用同一条通道：这条技能会以
                      {nodeKindLabel(detail.node_kind)}节点的形式落到画布上。
                    </p>
                  </label>

                  <div className="sk-actions">
                    <button
                      type="button"
                      className="sk-btn"
                      data-testid="sk-insert"
                      onClick={() => insertSkill(detail)}
                    >
                      插入到画布
                    </button>
                    <button
                      type="button"
                      className="sk-btn sk-btn--primary"
                      data-testid="sk-insert-run"
                      disabled={Boolean(skillRunBlocker(models, detail.node_kind, pickModel(detail) ? skillModelKey(pickModel(detail)!) : null))
                        || runningId !== null}
                      title={skillRunBlocker(models, detail.node_kind, pickModel(detail) ? skillModelKey(pickModel(detail)!) : null)
                        || '插入节点并立刻生成（会产生积分消耗）'}
                      onClick={() => void insertAndRun(detail)}
                    >
                      {runningId ? '生成中…' : '插入并生成'}
                    </button>
                  </div>
                  {modelsPhase(detail.node_kind) === 'ready' && skillRunBlocker(models, detail.node_kind, pickModel(detail) ? skillModelKey(pickModel(detail)!) : null) && (
                    <p className="sk-field-text sk-dim" data-testid="sk-run-reason">
                      {skillRunBlocker(models, detail.node_kind, pickModel(detail) ? skillModelKey(pickModel(detail)!) : null)}
                    </p>
                  )}
                </div>
              )}
            </aside>
          )}
        </div>
      </div>
    </div>
  )
}

/**
 * 封面：外部 CDN 图片，加载失败就静静空着。
 *
 * 一条坏链不该在控制台炸出红字、更不该让整张卡片崩掉；没有封面时留同尺寸占位，
 * 网格不会因为几张图失败而跳动。
 */
function SkillCover({ item }: { item: SkillSummary }) {
  const [failed, setFailed] = useState(false)
  if (!item.cover_url || failed) {
    return <span className="sk-cover sk-cover--empty" aria-hidden="true" />
  }
  return (
    <img
      className="sk-cover"
      src={item.cover_url}
      alt={item.name}
      loading="lazy"
      onError={() => setFailed(true)}
    />
  )
}
