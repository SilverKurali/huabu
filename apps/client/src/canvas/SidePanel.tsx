import { useReactFlow } from '@xyflow/react'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import { openStudio } from '@/studios/session'

import { AgentPanel } from './AgentPanel'
import { locateInCanvas } from './director/locate'
import { panNodeIntoSafeArea } from './panIntoSafeArea'
import { useCanvasStore, type CanvasGroup, type CanvasNode } from '@/store/canvas'

import './SidePanel.css'

const PANEL_W = 320

const TABS = [
  { key: 'agent' as const, label: '对话' },
  { key: 'outline' as const, label: '大纲' },
]

/**
 * 节点类型图标：与 `canvas/nodes/NodeCard.tsx` 的 KIND_ICONS 同一套路径。
 * 那份是节点卡私有常量，这里不跨目录引用（nodes/ 不归侧栏改），两边新增 NodeKind 时要一起补。
 * 类型名同理，与 NodeCard 的 KIND_TEXT 同词。
 */
const KIND_ICONS: Record<CanvasNode['data']['kind'], string> = {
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

const KIND_TEXT: Record<CanvasNode['data']['kind'], string> = {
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
 * 状态徽标：只说真实状态，不编进度。
 * 文案与 `canvas/nodes/NodeStatusBadge.tsx` 的 STATUS_TEXT 同词（都是给用户读的中文）。
 * `idle`（待生成）不出徽标 —— 大多数节点都是待生成，全部铺徽标等于没有信息。
 */
const STATUS_TEXT: Record<CanvasNode['data']['status'], string> = {
  idle: '待生成',
  queued: '排队中',
  running: '生成中',
  succeeded: '已生成',
  failed: '生成失败',
}

const STATUS_TONE: Record<CanvasNode['data']['status'], string> = {
  idle: 'idle',
  queued: 'queued',
  running: 'running',
  succeeded: 'ok',
  failed: 'failed',
}

/** 类型图标：只做装饰，类型名由整行的 title / 无障碍文案承载 */
function KindIcon({ kind }: { kind: CanvasNode['data']['kind'] }) {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={KIND_ICONS[kind] ?? KIND_ICONS.text} />
    </svg>
  )
}

/**
 * 大纲里的节点行：类型图标 + 标题 + 状态徽标 + 定位箭头。
 *
 * 之前这里是纯文字 `<div>{title}</div>`：看不出节点类型、看不出生成到什么状态，
 * 也不能点 —— 大纲只能"读"，不能"去"。现在整行是按钮，点一下平移到该节点；
 * 定位复用既有 `focusNode`（locateInCanvas + panNodeIntoSafeArea），不新增定位实现。
 */
function NodeRow({
  node,
  onLocate,
  trailing,
}: {
  node: CanvasNode
  onLocate: () => void
  trailing?: ReactNode
}) {
  const kind = node.data.kind
  const status = node.data.status ?? 'idle'
  return (
    <button
      type="button"
      className="sp-node"
      onClick={onLocate}
      title={`定位到 ${node.data.title}（${KIND_TEXT[kind] ?? kind}）`}
      data-kind={kind}
      data-status={status}
    >
      <span className="sp-node-icon" aria-hidden="true">
        <KindIcon kind={kind} />
      </span>
      <span className="sp-node-title">{node.data.title}</span>
      <span className="sp-node-kind">{KIND_TEXT[kind] ?? kind}</span>
      {status !== 'idle' && (
        <span className="sp-badge" data-tone={STATUS_TONE[status] ?? 'idle'}>
          {STATUS_TEXT[status] ?? status}
        </span>
      )}
      {trailing}
      <span className="sp-node-locate" aria-hidden="true">
        →
      </span>
    </button>
  )
}

function PanelIcon({ size = 16 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <path d="M15 4v16" />
    </svg>
  )
}

function StudioIcon({ kind }: { kind: 'photo' | 'film' }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {kind === 'photo' ? (
        <>
          <rect x="3.5" y="4" width="17" height="16" rx="2.5" />
          <circle cx="8.5" cy="9" r="1.25" />
          <path d="M4 17l5-5 3.5 3 2.5-3 5 5" />
        </>
      ) : (
        <>
          <rect x="3" y="5" width="18" height="14" rx="2.5" />
          <path d="M8 5v14M16 5v14M3 9h5M3 15h5M16 9h5M16 15h5" />
        </>
      )}
    </svg>
  )
}

export function SidePanel() {
  const nodes = useCanvasStore((s) => s.nodes)
  const groups = useCanvasStore((s) => s.groups)
  const renameGroup = useCanvasStore((s) => s.renameGroup)
  const removeGroup = useCanvasStore((s) => s.removeGroup)
  const setBoxMode = useCanvasStore((s) => s.setBoxMode)
  const { setViewport, getViewport } = useReactFlow()
  const [tab, setTab] = useState<'agent' | 'outline'>('agent')
  const [collapsed, setCollapsed] = useState(false)
  const [hoverTab, setHoverTab] = useState(false)
  const revealTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(revealTimer.current), [])
  function hideTab() {
    window.clearTimeout(revealTimer.current)
    setHoverTab(false)
  }
  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({})
  const [query, setQuery] = useState('')
  const cancelPanRef = useRef<(() => void) | null>(null)
  useEffect(() => () => cancelPanRef.current?.(), [])

  const NODE_W = 350
  const NODE_H = 420

  /** 每个分组包含哪些节点：按节点中心点是否落在框内判定，拖动进出会自动生效 */
  const membersOf = useMemo(() => {
    const map: Record<string, typeof nodes> = {}
    for (const g of groups) {
      map[g.id] =
        g.memberIds.length > 0
          ? nodes.filter((n) => g.memberIds.includes(n.id))
          : nodes.filter((n) => {
              const cx = n.position.x + NODE_W / 2
              const cy = n.position.y + NODE_H / 2
              return cx >= g.x && cx <= g.x + g.w && cy >= g.y && cy <= g.y + g.h
            })
    }
    return map
  }, [groups, nodes])

  /** 不属于任何分组的节点 */
  const looseNodes = useMemo(() => {
    const inGroup = new Set<string>()
    for (const list of Object.values(membersOf)) for (const n of list) inGroup.add(n.id)
    return nodes.filter((n) => !inGroup.has(n.id))
  }, [nodes, membersOf])

  const normalizedQuery = query.trim().toLocaleLowerCase()
  const searchResults = useMemo(() => {
    if (!normalizedQuery) return []
    return nodes.filter((node) =>
      `${node.data.title} ${node.id}`.toLocaleLowerCase().includes(normalizedQuery),
    )
  }, [nodes, normalizedQuery])

  /** 把视口移到分组位置 */
  function focusGroup(g: CanvasGroup) {
    const w = window.innerWidth - PANEL_W
    const h = window.innerHeight
    const zoom = Math.min(Math.min(w / (g.w + 160), h / (g.h + 160)), 1.5)
    setViewport(
      {
        x: w / 2 - (g.x + g.w / 2) * zoom,
        y: h / 2 - (g.y + g.h / 2) * zoom,
        zoom,
      },
      { duration: 400 },
    )
  }

  function focusNode(nodeId: string) {
    cancelPanRef.current?.()
    locateInCanvas([nodeId])
    cancelPanRef.current = panNodeIntoSafeArea(
      nodeId,
      getViewport,
      (viewport) => { void setViewport(viewport, { duration: 180 }) },
    )
  }

  function startRename(g: CanvasGroup) {
    setEditing(g.id)
    setDraft(g.name)
  }

  function commitRename(g: CanvasGroup) {
    renameGroup(g.id, draft)
    setEditing(null)
  }

  return (
    <>
      <aside
        className="sp-shell"
        data-collapsed={collapsed}
        aria-hidden={collapsed}
        inert={collapsed}
      >
        <div className="sp-inner">
          <div className="sp-head">
            <div className="sp-title-row">
              <div className="sp-identity">
                <span className="sp-identity-mark" aria-hidden="true">
                  <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                    <rect x="3" y="4" width="7" height="6" rx="1.5" />
                    <rect x="14" y="14" width="7" height="6" rx="1.5" />
                    <path d="M10 7h3a4 4 0 014 4v3M14 17h-3a4 4 0 01-4-4v-3" />
                  </svg>
                </span>
                <div className="sp-identity-copy">
                  <span className="sp-title">画布助手</span>
                  <span className="sp-subtitle">理解画布，协助创作</span>
                </div>
              </div>
              <div className="sp-head-actions">
                <button
                  type="button"
                  className="sp-icon sp-studio"
                  onClick={() => openStudio('photo')}
                  title="打开图像编辑台（本地编辑，不扣积分）"
                  aria-label="打开图像编辑台"
                  data-testid="sidepanel-open-photo"
                >
                  <StudioIcon kind="photo" />
                </button>
                <button
                  type="button"
                  className="sp-icon sp-studio"
                  onClick={() => openStudio('film')}
                  title="打开视频剪辑台（本地编辑，不扣积分）"
                  aria-label="打开视频剪辑台"
                  data-testid="sidepanel-open-film"
                >
                  <StudioIcon kind="film" />
                </button>
                <span className="sp-action-divider" aria-hidden="true" />
                <button
                  type="button"
                  className="sp-icon sp-collapse"
                  onClick={() => setCollapsed(true)}
                  title="收起侧栏"
                  aria-label="收起侧栏"
                >
                  <PanelIcon />
                </button>
              </div>
            </div>
            <div className="sp-tabs" role="group" aria-label="侧栏视图">
              {TABS.map((t) => (
                <button
                  key={t.key}
                  type="button"
                  className={`sp-tab${tab === t.key ? ' sp-tab--active' : ''}`}
                  aria-pressed={tab === t.key}
                  onClick={() => setTab(t.key)}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </div>

          {tab === 'agent' ? (
            <AgentPanel />
          ) : (
            <div className="sp-body">
              <div className="sp-search">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
                  <circle cx="11" cy="11" r="6" />
                  <path d="M16 16l4 4" />
                </svg>
                <input
                  className="sp-search-input"
                  aria-label="搜索节点"
                  placeholder="搜索节点名称或 ID"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') setQuery('')
                  }}
                />
                {query && (
                  <button
                    type="button"
                    className="sp-search-clear"
                    aria-label="清空节点搜索"
                    onClick={() => setQuery('')}
                  >
                    ×
                  </button>
                )}
              </div>

              {normalizedQuery ? (
                <section className="sp-section" aria-label="节点搜索结果">
                  <h3 className="sp-section-title">搜索结果（{searchResults.length}）</h3>
                  {searchResults.length === 0 ? (
                    <p className="sp-empty">没有匹配的节点，试试标题中的其它关键词或节点 ID。</p>
                  ) : (
                    <div className="sp-nodes">
                      {searchResults.map((node) => (
                        <button
                          key={node.id}
                          type="button"
                          className="sp-search-result"
                          onClick={() => focusNode(node.id)}
                          title={`定位到 ${node.data.title}（${KIND_TEXT[node.data.kind] ?? node.data.kind}）`}
                        >
                          <span className="sp-node-icon" aria-hidden="true">
                            <KindIcon kind={node.data.kind} />
                          </span>
                          <span className="sp-search-result-copy">
                            <span className="sp-search-result-line">
                              <span className="sp-search-result-title">{node.data.title}</span>
                              {node.data.status !== 'idle' && (
                                <span
                                  className="sp-badge"
                                  data-tone={STATUS_TONE[node.data.status] ?? 'idle'}
                                >
                                  {STATUS_TEXT[node.data.status] ?? node.data.status}
                                </span>
                              )}
                            </span>
                            <span className="sp-search-result-id">{node.id}</span>
                          </span>
                          <span aria-hidden="true">→</span>
                        </button>
                      ))}
                    </div>
                  )}
                </section>
              ) : (
                <>
              {groups.length > 0 && (
                <section className="sp-section">
                  <h3 className="sp-section-title">分组（{groups.length}）</h3>
                  {groups.map((g) => {
                    const open = openGroups[g.id] !== false
                    const members = membersOf[g.id] ?? []
                    return (
                      <div key={g.id} className="sp-group">
                        <div className="sp-group-head">
                          <button
                            type="button"
                            className="sp-icon"
                            onClick={() => setOpenGroups((m) => ({ ...m, [g.id]: !open }))}
                            title={open ? '收起' : '展开'}
                            aria-label={`${open ? '收起' : '展开'}分组 ${g.name}`}
                            aria-expanded={open}
                          >
                            <svg
                              width="10"
                              height="10"
                              viewBox="0 0 24 24"
                              fill="currentColor"
                              aria-hidden="true"
                              className="sp-group-chevron"
                              data-open={open}
                            >
                              <path d="M9 5l7 7-7 7z" />
                            </svg>
                          </button>
                          {editing === g.id ? (
                            <input
                              autoFocus
                              className="sp-rename"
                              aria-label={`分组名称：${g.name}`}
                              value={draft}
                              onChange={(e) => setDraft(e.target.value)}
                              onBlur={() => commitRename(g)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') commitRename(g)
                                if (e.key === 'Escape') setEditing(null)
                              }}
                            />
                          ) : (
                            <button
                              type="button"
                              className="sp-group-name"
                              onClick={() => focusGroup(g)}
                              title="点击平移到这个分组"
                            >
                              {g.name}
                              <span className="sp-count">{members.length}</span>
                            </button>
                          )}
                          <button
                            type="button"
                            className="sp-icon"
                            onClick={() => startRename(g)}
                            title="重命名"
                            aria-label={`重命名分组 ${g.name}`}
                          >
                            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                              <path d="M12 20h9M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4z" strokeLinecap="round" strokeLinejoin="round" />
                            </svg>
                          </button>
                          <button
                            type="button"
                            className="sp-icon sp-icon--danger"
                            onClick={() => removeGroup(g.id)}
                            title="删除分组"
                            aria-label={`删除分组 ${g.name}`}
                          >
                            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                              <path d="M6 6l12 12M18 6L6 18" strokeLinecap="round" />
                            </svg>
                          </button>
                        </div>
                        {open && members.length > 0 && (
                          <div className="sp-group-members">
                            {members.map((n) => (
                              <NodeRow key={n.id} node={n} onLocate={() => focusNode(n.id)} />
                            ))}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </section>
              )}

              <section className="sp-section">
                <h3 className="sp-section-title">
                  {groups.length > 0 ? `未分组（${looseNodes.length}）` : `节点（${nodes.length}）`}
                </h3>
                {nodes.length === 0 ? (
                  <p className="sp-empty">画布还没有节点，点底部的 + 添加</p>
                ) : (
                  <div className="sp-nodes">
                    {(groups.length > 0 ? looseNodes : nodes).map((n) => (
                      <NodeRow key={n.id} node={n} onLocate={() => focusNode(n.id)} />
                    ))}
                  </div>
                )}
                {groups.length === 0 && (
                  <button type="button" className="sp-box" onClick={() => setBoxMode(true)}>
                    框选节点建立分组
                  </button>
                )}
              </section>
                </>
              )}
            </div>
          )}
        </div>
      </aside>

      {/* 收起后：鼠标靠近右上角时滑出的小标签 */}
      {collapsed && (
        <div
          className="huabu-panel-tab"
          onMouseEnter={() => {
            window.clearTimeout(revealTimer.current)
            revealTimer.current = window.setTimeout(() => setHoverTab(true), 180)
          }}
          onMouseLeave={hideTab}
          onFocus={() => {
            window.clearTimeout(revealTimer.current)
            setHoverTab(true)
          }}
          onBlur={hideTab}
        >
          <button
            type="button"
            onClick={() => { hideTab(); setCollapsed(false) }}
            title="展开侧栏"
            aria-label="展开侧栏"
            style={{
              transform: hoverTab ? 'translateX(0)' : 'translateX(92%)',
              opacity: hoverTab ? 1 : 0,
            }}
          >
            <PanelIcon size={17} />
          </button>
        </div>
      )}
    </>
  )
}
