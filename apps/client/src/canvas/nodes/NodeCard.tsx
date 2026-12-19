import type { CanvasNodeData } from '@huabu/shared'
import { Handle, Position, useReactFlow } from '@xyflow/react'
import { useEffect, useRef, useState, type ReactNode } from 'react'

import { useCanvasStore } from '@/store/canvas'

import { panNodeIntoSafeArea } from '../panIntoSafeArea'
import { modelCreditLabel } from '../balances'
import { incomingEdgeCount, selectedNodeCount } from '../graphDerived'

import { NodeStatusBadge } from './NodeStatusBadge'

import './NodeCard.css'

const KIND_TEXT: Record<CanvasNodeData['kind'], string> = {
  image: '图片',
  video: '视频',
  audio: '音频',
  text: '文本',
  transcribe: '转文字',
  edit: '剪辑',
  script: '剧本',
  director: '导演台',
  character: '角色卡',
}

/**
 * 节点卡外壳。
 *
 * `creative` 只由图片/视频/文本节点启用：参数区默认收起，单选这一个节点或用键盘
 * 进入编辑时展开；其它类型不传该 prop，行为与之前完全一致（参数区常驻）。
 *
 * 参数区组件始终挂载：`renderFooter(open)` 每次都以同一个组件类型渲染，
 * React 会复用同一个实例，PromptPanel 里的本地草稿、错误与任务轮询不会被打断。
 */
export function NodeCard({
  id,
  data,
  selected,
  children,
  footer,
  renderFooter,
  creative = false,
}: {
  id?: string
  data: CanvasNodeData
  selected?: boolean
  children?: ReactNode
  footer?: ReactNode
  /** 创意节点：参数区收起/展开，展开状态由外壳管理 */
  creative?: boolean
  /** 需要知道展开状态的参数区；保持挂载，仅切换渲染形态 */
  renderFooter?: (open: boolean) => ReactNode
}) {
  // 标题就地改名：双击或聚焦后按 Enter 进入，Enter/失焦提交，Esc 放弃
  const renameNode = useCanvasStore((s) => s.renameNode)
  // 视口实例：面板展开时把节点平移出浮层遮挡区（dock / 右侧 AI 侧栏）
  const rf = useReactFlow()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(data.title)

  /** 当前画布上被选中的节点数：多选时不自动展开任何参数区 */
  const selectedCount = useCanvasStore((s) => selectedNodeCount(s.nodes))
  const [mode, setMode] = useState<'auto' | 'open' | 'closed'>('auto')
  const autoOpen = Boolean(selected) && selectedCount === 1
  const open = creative ? mode === 'open' || (mode === 'auto' && autoOpen) : true

  /**
   * 判断节点"有没有内容"：只认真实字段。
   * 有产物（assetId）没有提示词也是编辑已有结果，不能叫"开始编辑"；
   * 有上游连线或手动参考图说明已经有输入，也不该说"还没有内容"。
   * 排队/生成中同理——那是有内容在跑，不是空节点。
   */
  const hasUpstreamEdge = useCanvasStore((s) =>
    creative && id ? incomingEdgeCount(s.edges, id) > 0 : false,
  )
  const hasContent = Boolean(data.prompt?.trim()) ||
    Boolean(data.assetId) ||
    hasUpstreamEdge ||
    (data.refAssetIds?.length ?? 0) > 0 ||
    data.status === 'queued' ||
    data.status === 'running'

  const cardRef = useRef<HTMLDivElement>(null)
  const focusPanelNext = useRef(false)
  const wasOpen = useRef(open)
  /** 稳定 id：开关按钮用 aria-controls 指向参数区容器 */
  const panelId = id ? `node-params-${id}` : undefined

  // 取消选中后回到"跟随选中"：手动收起不会被记到下一次选中上
  useEffect(() => {
    if (!selected) setMode('auto')
  }, [selected])

  // 多选时最多留一个参数区（用户手动打开的那个），其余一律收起
  useEffect(() => {
    if (selectedCount > 1 && mode === 'open') setMode('auto')
  }, [selectedCount, mode])

  /*
   * 自动收起（取消选中、进入多选、外部把 selected 改掉）不会走 collapse()，
   * 焦点若还停在即将隐藏的输入里就会留在一个不可见控件上。这里统一兜住：
   * 任何 open: true → false 的转变，都把卡片内残留的焦点移回卡片。
   */
  useEffect(() => {
    if (wasOpen.current && !open) {
      const card = cardRef.current
      if (card && card.contains(document.activeElement)) card.focus()
    }
    wasOpen.current = open
  }, [open])

  // 只有"显式进入编辑"（键盘/按钮）才抢焦点；点选节点不打断画布操作
  useEffect(() => {
    if (!open || !focusPanelNext.current) return
    focusPanelNext.current = false
    const panel = cardRef.current?.querySelector<HTMLElement>('[data-node-panel] textarea, [data-node-panel] select')
    panel?.focus()
  }, [open])

  /**
   * 面板一展开（无论手动点「编辑」、Enter 还是选中自动展开）就把节点
   * 平移出浮层遮挡区：模板链末端常落在右侧 AI 侧栏/底部 dock 底下，
   * 不避让的话「编辑」「生成」按钮物理点不到。
   * 只认"收起 → 展开"的跳变：常开面板（非 creative）与重复渲染不平移，
   * 否则打开一张画布就会莫名挪视口。
   */
  const wasPanelOpen = useRef(false)
  useEffect(() => {
    const prev = wasPanelOpen.current
    wasPanelOpen.current = open
    if (!creative || !open || prev || !id) return
    panNodeIntoSafeArea(
      id,
      () => rf.getViewport(),
      (v) => { void rf.setViewport(v, { duration: 260 }) },
    )
  }, [open, id, rf, creative])

  function expand() {
    focusPanelNext.current = true
    setMode('open')
  }

  function collapse() {
    // 收起前先把焦点从即将隐藏的输入里移出来，不能把焦点留在不可见控件里
    const card = cardRef.current
    if (card && card.contains(document.activeElement)) card.focus()
    setMode('closed')
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (!creative) return
    // Esc 在卡片内任何位置都表示"退出编辑"：焦点会先被移回卡片，不会留在隐藏控件里
    if (event.key === 'Escape') {
      if (!open) return
      event.preventDefault()
      collapse()
      return
    }
    // Enter 只在焦点落在卡片本身时接管，输入框里的 Enter 仍按各自语义走
    if (event.target !== cardRef.current) return
    if (event.key === 'Enter') {
      event.preventDefault()
      if (!open) expand()
    }
  }

  function startRename() {
    if (!id) return
    setDraft(data.title)
    setEditing(true)
  }

  function commit() {
    setEditing(false)
    if (!id) return
    renameNode(id, draft)
  }

  const toggleLabel = open ? '收起' : (hasContent ? '编辑' : '开始编辑')

  return (
    <div
      ref={cardRef}
      data-tour="node-card"
      data-testid="node-card"
      data-expanded={creative ? (open ? 'true' : 'false') : undefined}
      role={creative ? 'group' : undefined}
      aria-label={creative ? `${data.title}（${KIND_TEXT[data.kind]}节点）` : undefined}
      tabIndex={creative ? 0 : undefined}
      onKeyDown={onKeyDown}
      className={`nc-card${creative ? ' nc-card--creative' : ''}${selected ? ' nc-card--selected' : ''}`}
      data-kind={data.kind}
      data-status={data.status}
      style={{
        width: 350,
        minHeight: 220,
        background: 'var(--canvas-node-bg, #171b1f)',
        border: `1px solid ${selected ? 'var(--canvas-node-border-selected, #04caf6)' : 'transparent'}`,
      }}
    >
      <Handle type="target" position={Position.Left} title="输入：连接上游节点的结果" aria-label="输入连接点" />
      <div className="nc-header">
        <span className="nc-kind-mark" aria-hidden="true">
          <KindIcon kind={data.kind} />
        </span>
        {editing && id ? (
          <input
            autoFocus
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={commit}
            onKeyDown={(event) => {
              if (event.key === 'Enter') { event.preventDefault(); commit() }
              if (event.key === 'Escape') {
                // 只取消改名，不触发外壳的"退出编辑"
                event.stopPropagation()
                setEditing(false)
                setDraft(data.title)
              }
            }}
            className="nodrag nc-rename-input"
            aria-label="节点标题"
            maxLength={80}
          />
        ) : (
          <span
            role={id ? 'button' : undefined}
            tabIndex={id ? 0 : undefined}
            aria-label={id ? `重命名节点：${data.title}` : undefined}
            onDoubleClick={startRename}
            onKeyDown={(event) => {
              if (!id || (event.key !== 'Enter' && event.key !== ' ')) return
              event.preventDefault()
              event.stopPropagation()
              startRename()
            }}
            title={id ? '双击改名，或聚焦后按 Enter' : data.title}
            className="nc-title"
          >
            {data.title}
          </span>
        )}
        {creative && (
          <button
            type="button"
            className="nc-toggle nodrag"
            data-testid="node-edit-toggle"
            aria-expanded={open}
            aria-controls={panelId}
            onClick={() => (open ? collapse() : expand())}
            title={open ? '收起参数，先看作品' : '展开提示词、模型与参考素材'}
          >
            <span>{toggleLabel}</span>
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d={open ? 'M4 10l4-4 4 4' : 'M4 6l4 4 4-4'} stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        )}
      </div>
      {/* 第二层：状态徽标。常驻一行，位置固定在标题之下、作品之上 */}
      <NodeStatusBadge nodeId={id} status={data.status} />
      <div className="nc-body">{children}</div>

      {/* 第四层：模型与价格。创意节点收起态常显，展开后由 PromptPanel 模型下拉承载，避免卡片内重复展示 */}
      {(!creative || !open) && <NodeMeta data={data} />}

      {/*
        参数区：同一个组件实例，展开/收起只切换渲染形态。
        容器本身不加 hidden —— 收起态的提示条（来源/失败/欠款/结算）必须仍然可见，
        隐藏只发生在 PromptPanel 内部的表单容器上。
      */}
      <div data-node-panel="" id={panelId}>
        {renderFooter ? renderFooter(open) : footer}
      </div>

      {creative && !open && <NodeSummary nodeId={id} data={data} hasContent={hasContent} />}
      <Handle
        type="source"
        position={Position.Right}
        data-tour="node-connect"
        title="输出：拖到另一节点左侧输入点"
        aria-label="输出连接点"
      />
    </div>
  )
}

const KIND_ICONS: Record<CanvasNodeData['kind'], string> = {
  image: 'M4 5h16v14H4zM8 11l3 3 3-4 4 5H6zM9 8.5h.01',
  video: 'M4 6h11v12H4zM15 10l5-3v10l-5-3z',
  audio: 'M4 10v4M8 6v12M12 9v6M16 5v14M20 10v4',
  text: 'M5 6h14M12 6v12M9 18h6',
  transcribe: 'M4 7h16M4 12h10M4 17h13',
  edit: 'M4 6h7v12H4zM13 6h7v12h-7zM11 12h2',
  script: 'M6 4h9l3 3v13H6zM14 4v4h4M9 12h6M9 16h6',
  director: 'M4 5h16v14H4zM4 10h16M9 5v14',
  character: 'M12 12a4 4 0 100-8 4 4 0 000 8zM4 21a8 8 0 0116 0',
}

function KindIcon({ kind }: { kind: CanvasNodeData['kind'] }) {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round">
      <path d={KIND_ICONS[kind]} />
    </svg>
  )
}

/**
 * 收起态摘要：类型 / 状态 / 模型 / 来源数量 + 可发现的编辑入口。
 * 只用节点里真实存在的字段，没有模型或没有来源就照实说。
 */
/**
 * 第四层：模型与价格。
 * 模型名与价格是两个相邻元素 —— 既有用法（以及 `creativeNodes.test.tsx`）按
 * `模型 m1` 这样的**精确文本**取模型名，价格必须自成一体，不能拼进同一段文字。
 */
function NodeMeta({ data }: { data: CanvasNodeData }) {
  const models = useCanvasStore((s) => s.models)
  const model = data.modelId
    ? models.find((m) => String(m.uid ?? m.id) === data.modelId)
    : undefined
  const name = model?.display_name ?? data.modelId ?? '未选模型'

  return (
    <div className="nc-meta" data-testid="node-meta">
      <span className="nc-meta-model" title={name}>{name}</span>
      {model && <span className="nc-meta-price">{modelCreditLabel(model)}</span>}
    </div>
  )
}

function NodeSummary({
  nodeId,
  data,
  hasContent,
}: {
  nodeId?: string
  data: CanvasNodeData
  hasContent: boolean
}) {
  /*
   * 只数连接数，不在这里遍历节点/边：
   * 拖动时 nodes 每帧都在变，若在这里跑 collectInputs，100 个节点会变成每帧 O(n²)。
   * 逐条来源的说明由仍然挂载的 PromptPanel 收起态负责。
   */
  const edgeCount = useCanvasStore((s) => incomingEdgeCount(s.edges, nodeId))
  const inputCount = edgeCount + (data.refAssetIds?.length ?? 0)

  return (
    <div className="nc-summary" data-testid="node-summary">
      <div className="nc-summary-row">
        <span className="nc-chip">{KIND_TEXT[data.kind]}</span>
        <span className="nc-summary-refs">
          {inputCount > 0 ? `${inputCount} 份来源` : '无来源'}
        </span>
      </div>
      {!hasContent && (
        <p className="nc-summary-hint">
          还没有内容：点右上角按钮写提示词，或从上游接入素材。
        </p>
      )}
    </div>
  )
}
