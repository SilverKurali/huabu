import {
  Controls,
  MiniMap,
  ReactFlow,
  useReactFlow,
  useViewport,
  MarkerType,
  SelectionMode,
  getNodesBounds,
  type Connection,
  type Edge,
  type NodeTypes,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import './Canvas.css'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { useCanvasStore, type CanvasNode } from '@/store/canvas'
import { schemeForBackground, useTheme } from '@/theme/ThemeProvider'
import { useAppConfig } from '@/store/appConfig'
import { TEMPLATES, describeMissing, type TemplateId } from '@/store/templates'
import { useProjectStore } from '@/project/store'
import { useTaskStore } from '@/task/store'

if (import.meta.env.DEV) {
  ;(window as unknown as Record<string, unknown>).__huabu = {
    store: useCanvasStore,
    tasks: useTaskStore,
    projects: useProjectStore,
  }
}
import { FlowEdge } from './FlowEdge'
import { GroupFrames } from './GroupFrames'
import { decidePaste, useCanvasShortcuts } from './useCanvasShortcuts'
import { connectionError, inputLabel, isValidConnection } from './connection'
import { OffscreenHint } from './OffscreenHint'
import { PlacementLayer } from './PlacementLayer'
import type { GuidedTemplateId } from './guided/templateSpecs'
import AudioNode from './nodes/AudioNode'
import CharacterNode from './nodes/CharacterNode'
import TranscribeNode from './nodes/TranscribeNode'
import DirectorNode from './nodes/DirectorNode'
import EditNode from './nodes/EditNode'
import ImageNode from './nodes/ImageNode'
import ScriptNode from './nodes/ScriptNode'
import TextNode from './nodes/TextNode'
import VideoNode from './nodes/VideoNode'

const GOAL_ICONS = {
  script: 'M6 4h9l3 3v13H6zM14 4v4h4M9 12h6M9 16h6',
  image: 'M4 5h16v14H4zM8 11l3 3 3-4 4 5H6zM9 8.5h.01',
  video: 'M4 6h11v12H4zM15 10l5-3v10l-5-3z',
  text: 'M5 6h14M12 6v12M9 18h6',
} as const

function GoalIcon({ kind }: { kind: keyof typeof GOAL_ICONS }) {
  return (
    <span className="canvas-goal-icon" aria-hidden="true">
      <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round">
        <path d={GOAL_ICONS[kind]} />
      </svg>
    </span>
  )
}

const edgeTypes = { flow: FlowEdge }

const nodeTypes: NodeTypes = {
  image: ImageNode,
  video: VideoNode,
  audio: AudioNode,
  transcribe: TranscribeNode,
  text: TextNode,
  edit: EditNode,
  script: ScriptNode,
  director: DirectorNode,
  character: CharacterNode,
}

type SourceState = Pick<CanvasNode['data'], 'title' | 'kind' | 'status' | 'assetId'>
type TargetState = Pick<CanvasNode['data'], 'title' | 'kind'>
type CachedVisibleEdge = {
  edge: Edge
  source: SourceState | undefined
  target: TargetState | undefined
  visible: Edge
}

export type VisibleEdgesDerivation = {
  inputEdges: Edge[]
  visibleEdges: Edge[]
  cache: Map<string, CachedVisibleEdge>
}

function sameSource(a: SourceState | undefined, b: SourceState | undefined): boolean {
  return a === b || Boolean(a && b
    && a.title === b.title && a.kind === b.kind && a.status === b.status && a.assetId === b.assetId)
}

function sameTarget(a: TargetState | undefined, b: TargetState | undefined): boolean {
  return a === b || Boolean(a && b && a.title === b.title && a.kind === b.kind)
}

export function deriveVisibleEdges(
  nodes: CanvasNode[],
  edges: Edge[],
  previous: VisibleEdgesDerivation | null = null,
): VisibleEdgesDerivation {
  const nodesById = new Map(nodes.map((node) => [node.id, node]))
  const cache = new Map<string, CachedVisibleEdge>()
  let reusePrevious = previous?.inputEdges === edges && previous.visibleEdges.length === edges.length

  const visibleEdges = edges.map((edge) => {
    const source = nodesById.get(edge.source)
    const target = nodesById.get(edge.target)
    const sourceState = source && {
      title: source.data.title, kind: source.data.kind, status: source.data.status, assetId: source.data.assetId,
    }
    const targetState = target && { title: target.data.title, kind: target.data.kind }
    const cached = previous?.cache.get(edge.id)
    if (cached?.edge === edge && sameSource(cached.source, sourceState) && sameTarget(cached.target, targetState)) {
      cache.set(edge.id, cached)
      return cached.visible
    }
    reusePrevious = false

    const supported = source && target && isValidConnection(source.data.kind, target.data.kind)
    const running = source?.data.status === 'running' || source?.data.status === 'queued'
    const failed = !supported || source?.data.status === 'failed'
    const ready = !failed && !running && Boolean(source?.data.assetId)
    const state = !supported ? '不支持此输入' : failed ? '上游失败' : running ? '上游生成中' : ready ? '已就绪' : '待上游生成'
    const color = ready ? 'var(--brand, #04caf6)' : 'var(--edge, #86909c)'
    const visible: Edge = { ...edge,
      type: 'flow',
      label: `${source && target ? inputLabel(source.data.kind, target.data.kind) : '输入'} · ${state}`,
      ariaLabel: `${source?.data.title} → ${target?.data.title}：${state}`,
      animated: running,
      markerEnd: { type: MarkerType.ArrowClosed, color },
      style: { stroke: color, strokeWidth: 2, strokeDasharray: ready ? undefined : '5 4' },
      labelStyle: { fill: 'var(--text-secondary, #b2bbc5)', fontSize: 11 },
      labelBgStyle: { fill: 'var(--canvas-bg, #101315)', fillOpacity: 0.95 },
      labelBgPadding: [7, 4] as [number, number],
      labelBgBorderRadius: 4,
    }
    cache.set(edge.id, { edge, source: sourceState, target: targetState, visible })
    return visible
  })

  if (reusePrevious && previous) return previous
  return { inputEdges: edges, visibleEdges, cache }
}

/** 点阵背景：gap 随缩放收敛在 16–80 逻辑像素，屏幕间距 = gap * zoom。 */
function DotGrid() {
  const { x, y, zoom } = useViewport()
  const gap = Math.min(80, Math.max(16, Math.round(16 / zoom)))
  const size = Math.max(4, gap * zoom)
  return (
    <div
      aria-hidden
      style={{
        position: 'absolute',
        inset: 0,
        pointerEvents: 'none',
        zIndex: 'var(--z-canvas, 0)',
        backgroundImage: 'radial-gradient(circle, var(--canvas-dot, #343b40) 1px, transparent 1px)',
        backgroundSize: `${size}px ${size}px`,
        backgroundPosition: `${x % size}px ${y % size}px`,
      }}
    />
  )
}

export function Canvas({
  onOpenTemplates,
  onOpenPresets,
  interactionEnabled = true,
}: {
  onOpenTemplates?: (origin: { x: number; y: number }, templateId?: GuidedTemplateId) => void
  onOpenPresets?: () => void
  interactionEnabled?: boolean
} = {}) {
  const theme = useTheme()
  const isLightTheme = schemeForBackground(theme.colors.bodyBg) === 'light'
  const nodes = useCanvasStore((s) => s.nodes)
  const placement = useCanvasStore((s) => s.placement)
  const boxMode = useCanvasStore((s) => s.boxMode)
  const handMode = useCanvasStore((s) => s.handMode)
  const viewport = useCanvasStore((s) => s.viewport)
  const setViewport = useCanvasStore((s) => s.setViewport)
  const notice = useCanvasStore((s) => s.connectionNotice)
  const setNotice = useCanvasStore((s) => s.setConnectionNotice)
  // 断线提示里的「撤销」入口：删除走的是既有 undo 历史（onEdgesChange → edit()）
  const canUndo = useCanvasStore((s) => s.canUndo)
  const undo = useCanvasStore((s) => s.undo)
  const {
    setViewport: _setViewport,
    getViewport: _getViewport,
    getNodes,
    fitView,
  } = useReactFlow<CanvasNode>()
  if (import.meta.env.DEV) {
    ;(window as unknown as Record<string, unknown>).__huabuViewport = {
      set: _setViewport,
      get: _getViewport,
    }
  }
  const edges = useCanvasStore((s) => s.edges)
  const onNodesChange = useCanvasStore((s) => s.onNodesChange)
  const onEdgesChange = useCanvasStore((s) => s.onEdgesChange)
  const onConnect = useCanvasStore((s) => s.onConnect)
  const beginDrag = useCanvasStore((s) => s.beginDrag)
  const endDrag = useCanvasStore((s) => s.endDrag)
  const reconnectEdge = useCanvasStore((s) => s.reconnectEdge)
  const dropAssets = useCanvasStore((s) => s.dropAssets)
  const insertTemplate = useCanvasStore((s) => s.insertTemplate)
  const modelsLoaded = useCanvasStore((s) => s.modelsLoaded)
  const loadedCanvasId = useCanvasStore((s) => s.canvasId)
  const pendingTaskFocus = useProjectStore((s) => s.pendingTaskFocus)
  const clearPendingTaskFocus = useProjectStore((s) => s.clearPendingTaskFocus)
  /** 已处理过的焦点请求：StrictMode/重复渲染不会二次选中或二次 fitView */
  const focusedRequest = useRef<number | null>(null)
  const { screenToFlowPosition } = useReactFlow()
  const wrapRef = useRef<HTMLDivElement>(null)
  useCanvasShortcuts(interactionEnabled)

  /**
   * 连线提示自动消失。「已断开这条连线」这类气泡是瞬时反馈，此前没有任何
   * 定时清除，设置后会一直挂在画布上方直到下一次连线/切画布才被顶掉。
   * 时长随文案长度伸缩：短提示 2.5 秒足够，长错误（如被跳过的节点清单）
   * 最多给 8 秒。新提示顶掉旧计时时重启计时。
   */
  const noticeSeq = useRef(0)
  useEffect(() => {
    if (!notice) return
    const my = ++noticeSeq.current
    const ms = Math.min(8000, 2500 + notice.length * 60)
    const timer = setTimeout(() => {
      // 过期提示：只有仍是我这一次设置的文案才清除，避免清掉后来者的新提示
      if (noticeSeq.current === my) setNotice('')
    }, ms)
    return () => clearTimeout(timer)
  }, [notice, setNotice])

  /**
   * 任务中心的一次性节点焦点。
   *
   * 只有"画布内容已经是目标画布"（`loadedCanvasId` 与焦点里的 canvasId 一致）才允许
   * 选中：节点 id 只在单张画布内唯一，图还没切过去就按 id 选中，会误选同名节点。
   * 节点已不存在时只清焦点并提示，不重建、不重跑。
   * 选中走 `onNodesChange` 的 select 变更——那是纯 UI 状态：不置脏、不记撤销、不改参数。
   */
  useEffect(() => {
    if (!pendingTaskFocus) return
    if (focusedRequest.current === pendingTaskFocus.requestId) return
    if (loadedCanvasId !== pendingTaskFocus.canvasId) return

    const target = nodes.find((node) => node.id === pendingTaskFocus.nodeId)
    if (!target) {
      // 目标图已装好但节点没了：清焦点 + 说明，宁可什么都不选
      focusedRequest.current = pendingTaskFocus.requestId
      clearPendingTaskFocus(pendingTaskFocus.requestId)
      setNotice('任务目标节点已不存在，已为你打开所在画布')
      return
    }

    focusedRequest.current = pendingTaskFocus.requestId
    const changes = nodes
      .filter((node) => node.selected && node.id !== target.id)
      .map((node) => ({ type: 'select' as const, id: node.id, selected: false }))
    changes.push({ type: 'select' as const, id: target.id, selected: true })
    onNodesChange(changes)
    void fitView({ nodes: [{ id: target.id }], duration: 260, padding: 0.8 })
    // 只清焦点：预取画布由 CanvasPage 消费（子组件的 effect 先于父组件执行，
    // 在这里清掉会让页面以为"没有预取"，从而多发一次 GET 并覆盖本地内容），
    // 清理时机是下一次主动导航/刷新/退出。
    clearPendingTaskFocus(pendingTaskFocus.requestId)
  }, [
    pendingTaskFocus, loadedCanvasId, nodes, onNodesChange, fitView,
    clearPendingTaskFocus, setNotice,
  ])

  // 空画布「更多起点」默认收起：首屏只留 3 个起点
  const [moreOpen, setMoreOpen] = useState(false)

  /**
   * 引导对话框（短剧/漫剧、商品视觉、图生视频……）的落点锚点：画布中心偏左上。
   *
   * 这些对话框在 canvas/guided/ 里按 origin 向右铺节点（x = origin.x + i * gap），
   * 它们自己不做视口对齐，所以这里保持原锚点，不跟着一键流程一起改。
   */
  const emptyCanvasOrigin = useCallback(() => {
    const rect = wrapRef.current?.getBoundingClientRect()
    const center = screenToFlowPosition({
      x: (rect?.left ?? 0) + (wrapRef.current?.clientWidth ?? 0) / 2,
      y: (rect?.top ?? 0) + (wrapRef.current?.clientHeight ?? 0) / 2,
    })
    return { x: center.x - 420, y: center.y - 110 }
  }, [screenToFlowPosition])

  /** 视口中心（画布坐标）：一键流程的插入锚点 */
  const viewportCenter = useCallback(() => {
    const rect = wrapRef.current?.getBoundingClientRect()
    return screenToFlowPosition({
      x: (rect?.left ?? 0) + (wrapRef.current?.clientWidth ?? 0) / 2,
      y: (rect?.top ?? 0) + (wrapRef.current?.clientHeight ?? 0) / 2,
    })
  }, [screenToFlowPosition])

  /**
   * 插入后把这一批新节点居中到视口里。
   *
   * 为什么不在插入时算落点：模板宽度随节点数变（3 列 ≈ 1200px），
   * 旧锚点是"窗口中心减 420/110"的固定估算，图一宽整块就溢出到右下角
   * （用户看到的"点模板插进去就在偏右下"）。这里等一帧让 React Flow 量完尺寸，
   * 再按真实包围盒 fitView，任何宽度的模板都落在视口中心；maxZoom 1 保证只缩小不放大。
   */
  const centerOnInserted = useCallback((ids: string[]) => {
    if (ids.length === 0) return
    requestAnimationFrame(() => {
      void fitView({ nodes: ids.map((id) => ({ id })), duration: 0, maxZoom: 1, padding: 0.2 })
    })
  }, [fitView])

  /** 一键流程：插入 + 按真实包围盒居中（不生成、不扣费、不改视口缩放上限） */
  const insertTemplateCentered = useCallback((templateId: TemplateId) => {
    const store = useCanvasStore.getState()
    const before = new Set(store.nodes.map((node) => node.id))
    const result = store.insertTemplate(templateId, viewportCenter())
    if (!result.ok) {
      store.setConnectionNotice(result.message ?? describeMissing(result.missing))
      return
    }
    const added = useCanvasStore.getState().nodes
      .filter((node) => !before.has(node.id))
      .map((node) => node.id)
    centerOnInserted(added)
  }, [centerOnInserted, viewportCenter])

  /** 拖文件进来：位置换成画布坐标后交给 store 上传建节点 */
  const handleFiles = useCallback(async (files: File[], client: { x: number; y: number }) => {
    if (files.length === 0) return
    const point = screenToFlowPosition(client)
    const result = await dropAssets(files, point)
    const state = useCanvasStore.getState()
    if (result.aborted) {
      state.setConnectionNotice('上传期间切换了画布或账号，未插入素材（素材仍在素材库）')
      return
    }
    if (result.skipped.length > 0) {
      state.setConnectionNotice(`${result.skipped[0].name}：${result.skipped[0].reason}`)
    } else if (result.inserted > 0) {
      state.setConnectionNotice(result.documentNote ?? `已导入 ${result.inserted} 个素材节点`)
    }
  }, [dropAssets, screenToFlowPosition])

  // 窗口级兜底：任何没被画布接住的拖放都不能让 Electron 把界面导航到 file://
  useEffect(() => {
    const block = (event: DragEvent) => { event.preventDefault() }
    window.addEventListener('dragover', block)
    window.addEventListener('drop', block)
    return () => {
      window.removeEventListener('dragover', block)
      window.removeEventListener('drop', block)
    }
  }, [])

  // 剪贴板唯一的粘贴入口：按键不再拦，图片/节点由 paste 事件统一判定
  useEffect(() => {
    if (!interactionEnabled) return
    const onPaste = (event: ClipboardEvent) => {
      const decision = decidePaste(event, {
        hasNodeClipboard: Boolean(useCanvasStore.getState().clipboard),
      })
      if (decision.action === 'ignore') return
      // 只有真的要在画布上做事时才拦默认行为（文本框/弹窗/iframe 已在判定里放行）
      event.preventDefault()
      if (decision.action === 'files') {
        const rect = wrapRef.current?.getBoundingClientRect()
        void handleFiles(decision.files, {
          x: (rect?.left ?? 0) + (rect?.width ?? 0) / 2,
          y: (rect?.top ?? 0) + (rect?.height ?? 0) / 2,
        })
        return
      }
      useCanvasStore.getState().pasteClipboard()
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [handleFiles, interactionEnabled])

  const handleValidConnection = useCallback(
    (connection: Connection | { source: string; target: string }) => {
      return !connectionError(connection, nodes, edges)
    },
    [nodes, edges],
  )

  const visibleEdgesCache = useRef<VisibleEdgesDerivation | null>(null)
  const visibleEdges = useMemo(() => {
    const next = deriveVisibleEdges(nodes, edges, visibleEdgesCache.current)
    visibleEdgesCache.current = next
    return next.visibleEdges
  }, [edges, nodes])

  function finishSelection() {
    if (!boxMode) return
    const selected = getNodes().filter((node) => node.selected)
    if (!selected.length) return
    const store = useCanvasStore.getState()
    const ids = selected.map((node) => node.id)
    if (store.groups.some((g) => g.memberIds.length === ids.length && ids.every((id) => g.memberIds.includes(id)))) return
    const bounds = getNodesBounds(selected)
    store.addGroup({ x: bounds.x - 32, y: bounds.y - 32, w: bounds.width + 64, h: bounds.height + 64 }, ids)
  }

  return (
    <div
      ref={wrapRef}
      onDragOver={(event) => { event.preventDefault() }}
      onDrop={(event) => {
        event.preventDefault()
        const files = Array.from(event.dataTransfer?.files ?? [])
        if (files.length === 0) return
        void handleFiles(files, { x: event.clientX, y: event.clientY })
      }}
      style={{ width: '100%', height: '100%', background: 'var(--canvas-bg, #101315)' }}
    >
      <ReactFlow<CanvasNode>
        nodes={nodes}
        edges={visibleEdges}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onConnect={onConnect}
        onNodeDragStart={beginDrag}
        onNodeDragStop={endDrag}
        onReconnect={(oldEdge, connection) => {
          reconnectEdge(oldEdge.id, { source: connection.source, target: connection.target })
        }}
        edgesReconnectable
        reconnectRadius={16}
        deleteKeyCode={['Delete', 'Backspace']}
        edgeTypes={edgeTypes}
        nodeTypes={nodeTypes}
        isValidConnection={handleValidConnection}
        minZoom={0.1}
        maxZoom={8}
        viewport={viewport}
        onViewportChange={setViewport}
        selectionOnDrag={!placement && boxMode && !handMode}
        selectionMode={SelectionMode.Partial}
        onSelectionEnd={finishSelection}
        panOnDrag={placement ? false : boxMode ? [1, 2] : true}
        nodesDraggable={!handMode && !placement}
        nodesConnectable={!handMode && !placement}
        onConnectStart={() => setNotice('从右侧输出拖到左侧输入；松开即可连接')}
        onConnectEnd={(_, state) => {
          if (state.isValid) return
          const source = state.fromNode?.id
          const target = state.toNode?.id
          setNotice(source && target
            ? connectionError({ source, target }, nodes, edges) || '请从输出连接到输入'
            : '未连接：请将连线拖到另一节点的输入点')
        }}
        panOnScroll
        proOptions={{ hideAttribution: true }}
      >
        <DotGrid />
        <PlacementLayer interactionEnabled={interactionEnabled} />
        <GroupFrames />
        <OffscreenHint />
        <MiniMap
          pannable
          zoomable
          maskColor={isLightTheme ? 'rgba(15, 23, 42, 0.14)' : 'rgba(0,0,0,0.6)'}
          style={{
            background: 'var(--controls-bg, #20262b)',
            border: '1px solid var(--border-l2, #ffffff1c)',
            borderRadius: 'var(--radius-control, 10px)',
            width: 160,
            height: 100,
          }}
          nodeColor="var(--canvas-node-bg, #171b1f)"
          nodeStrokeColor="var(--edge, #86909c)"
        />
        <Controls
          showInteractive={false}
          style={{
            background: 'var(--controls-bg, #20262b)',
            border: '1px solid var(--border-l2, #ffffff1c)',
            borderRadius: 'var(--radius-control, 10px)',
            color: 'var(--text-primary, #f5f7fa)',
          }}
        />
      </ReactFlow>
      {nodes.length === 0 && !placement && (
        <div className="canvas-empty">
          <div className="canvas-empty-eyebrow">空画布 · 开始创作</div>
          <h2 className="canvas-empty-title">你想先做什么？</h2>
          <p className="canvas-empty-copy">
            选择一个目标，先得到可编辑的节点流程。确认内容后再运行，不会自动扣费。
          </p>
          <div className="canvas-goal-grid">
            {onOpenPresets && (
              <button className="canvas-goal" data-testid="template-open-preset" onClick={onOpenPresets}>
                <GoalIcon kind="script" />
                <span className="canvas-goal-copy">
                  <strong>短剧 / 漫剧</strong>
                  <span>从题材、角色和分集大纲开始</span>
                </span>
                <span className="canvas-goal-arrow" aria-hidden="true">→</span>
              </button>
            )}
            {onOpenTemplates && (
              <>
                <button className="canvas-goal" data-testid="template-open-guided" data-tour="template-guided" onClick={() => onOpenTemplates(emptyCanvasOrigin(), 'product-photo')}>
                  <GoalIcon kind="image" />
                  <span className="canvas-goal-copy">
                    <strong>商品视觉</strong>
                    <span>用商品原图和卖点制作主图</span>
                  </span>
                  <span className="canvas-goal-arrow" aria-hidden="true">→</span>
                </button>
                <button className="canvas-goal" data-testid="template-open-image-video" onClick={() => onOpenTemplates(emptyCanvasOrigin(), 'image-to-video')}>
                  <GoalIcon kind="video" />
                  <span className="canvas-goal-copy">
                    <strong>图生视频</strong>
                    <span>让一张参考图自然地动起来</span>
                  </span>
                  <span className="canvas-goal-arrow" aria-hidden="true">→</span>
                </button>
              </>
            )}
          </div>
          {/*
            首屏只给 3 个起点（上面三张卡）。其余入口不删，收进这个默认收起的
            「更多起点」：文案配图（引导模板）与三条一键流程仍在，只是不再同屏抢注意力。
          */}
          <div className="canvas-empty-more">
            <button
              type="button"
              className="canvas-more-toggle"
              data-testid="template-more-toggle"
              aria-expanded={moreOpen}
              aria-controls="canvas-more-panel"
              onClick={() => setMoreOpen((open) => !open)}
            >
              <span>{moreOpen ? '收起更多起点' : '更多起点'}</span>
              <span className="canvas-more-hint">
                {onOpenTemplates ? `文案配图 · ${TEMPLATES.length} 条一键流程` : `${TEMPLATES.length} 条一键流程`}
              </span>
            </button>
            {moreOpen && (
              <div className="canvas-more-panel" id="canvas-more-panel">
                {onOpenTemplates && (
                  <button
                    type="button"
                    className="canvas-quick-button"
                    data-testid="template-open-copy-image"
                    onClick={() => onOpenTemplates(emptyCanvasOrigin(), 'copy-to-image')}
                    title="把一句文案变成社媒封面"
                  >
                    文案配图
                  </button>
                )}
                {TEMPLATES.map((template) => (
                  <button
                    key={template.id}
                    type="button"
                    className="canvas-quick-button"
                    data-testid={`template-${template.id}`}
                    onClick={() => insertTemplateCentered(template.id)}
                    title={template.description}
                  >
                    {template.name}
                  </button>
                ))}
              </div>
            )}
          </div>
          <p className="canvas-empty-footnote">
            也可以从底部「添加」创建节点，或把图片、音频直接拖进画布。
            {modelsLoaded && ' 缺少模型时会明确提示，不会假装能生成。'}
          </p>
        </div>
      )}
      {notice && (
        <div className="canvas-connection-notice">
          <span role="status">{notice}</span>
          {/*
            断线之后给一条回退路径：删除本身已经进了 undo 历史（Ctrl+Z 也能撤），
            但把入口直接摆在提示条上，省得用户去记快捷键。
          */}
          {notice.startsWith('已断开') && canUndo && (
            <button
              type="button"
              className="canvas-notice-undo"
              data-testid="canvas-notice-undo"
              title="撤销断开（Ctrl+Z）"
              onClick={() => {
                undo()
                setNotice('')
              }}
            >
              撤销
            </button>
          )}
        </div>
      )}
    </div>
  )
}
