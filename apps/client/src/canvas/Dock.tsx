import type { NodeKind } from '@huabu/shared'
import { useReactFlow, useStore } from '@xyflow/react'
import { useEffect, useRef, useState } from 'react'

import { useCanvasStore } from '@/store/canvas'
import { useNodeGuide } from '@/onboarding/nodeGuideStore'

import './Dock.css'

/** 只列真实可用的节点类型。新类型接好生成链路后再放进来。 */
interface NodeMenuEntry {
  kind: NodeKind
  label: string
  hint: string
  icon: string
}

const NODE_GROUPS: { label: string; items: NodeMenuEntry[] }[] = [
  {
    label: '基础创作',
    items: [
      { kind: 'text', label: '文本', hint: '自由文本 · 提示词', icon: 'text' },
      { kind: 'image', label: '图片', hint: '文生图 / 图生图', icon: 'image' },
      { kind: 'audio', label: '音频', hint: '文字转配音', icon: 'audio' },
      { kind: 'video', label: '视频', hint: '文生视频 / 图生视频', icon: 'video' },
      { kind: 'transcribe', label: '转文字', hint: '音频转文字', icon: 'transcribe' },
    ],
  },
  {
    label: '短剧与导演',
    items: [
      // 剧本节点：正文分场 + 一键拆镜；复用 text 的图标 key，不引新图标库
      { kind: 'script', label: '剧本', hint: '场次 · 拆镜', icon: 'text' },
      // 角色卡：产物是定妆照（image），复用 image 图标；面板还要管音色，所以 hint 里点出来
      { kind: 'character', label: '角色卡', hint: '设定 · 参考图 · 音色', icon: 'image' },
      // 导演台：体检 + 批量归一；不调模型、不生成、不扣费
      { kind: 'director', label: '导演台', hint: '体检 · 批量归一', icon: 'text' },
    ],
  },
]

const ICONS: Record<string, string> = {
  plus: 'M12 5v14M5 12h14',
  close: 'M6 6l12 12M18 6L6 18',
  image: 'M4 5h16v14H4zM8 11l3 3 3-4 4 5H6zM9 8.5h.01',
  text: 'M5 6h14M12 6v12M9 18h6',
  audio: 'M4 10v4M8 6v12M12 9v6M16 5v14M20 10v4',
  video: 'M4 6h11v12H4zM15 10l5-3v10l-5-3z',
  transcribe: 'M4 7h16M4 12h10M4 17h13',
  template: 'M4 5h7v6H4zM13 5h7v6h-7zM4 13h16v6H4z',
  storyboard: 'M4 5h16v14H4zM9.5 5v14M14.5 5v14M4 9h16M4 15h16',
  assembly: 'M4 6h7v12H4zM13 6h7v12h-7zM11 12h2M7.5 9.5v5M17 9.5l-1.5 2.5H18',
  layout: 'M4 5h6v6H4zM14 13h6v6h-6zM14 5h6v3h-6zM4 16h6v3H4zM10 8h4M17 8v5M7 11v5',
}

function Icon({ name, size = 16 }: { name: string; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ flex: '0 0 auto' }}
      aria-hidden="true"
    >
      <path d={ICONS[name]} />
    </svg>
  )
}

/**
 * 底部悬浮 Dock：添加节点、模板入口、分镜创作入口、分镜成片入口、撤销重做与缩放。
 *
 * `onOpenAssembly` 是「分镜成片」：把当前画布上已就绪的视频按顺序送进剪辑台。
 * 它和「分镜创作」是两条独立的入口，任何一条都不该把另一条挤掉。
 */
export function Dock({
  onOpenTemplates,
  onOpenStoryboard,
  onOpenAssembly,
}: {
  onOpenTemplates?: (origin: { x: number; y: number }) => void
  onOpenStoryboard?: (origin: { x: number; y: number }) => void
  onOpenAssembly?: () => void
} = {}) {
  const setPlacement = useCanvasStore((s) => s.setPlacement)
  const placement = useCanvasStore((s) => s.placement)
  const zoom = useStore((s) => s.transform[2])
  const { screenToFlowPosition, fitView } = useReactFlow()
  const [open, setOpen] = useState(false)
  const boxMode = useCanvasStore((s) => s.boxMode)
  const setBoxMode = useCanvasStore((s) => s.setBoxMode)
  const handMode = useCanvasStore((s) => s.handMode)
  const setHandMode = useCanvasStore((s) => s.setHandMode)
  const canUndo = useCanvasStore((s) => s.canUndo)
  const canRedo = useCanvasStore((s) => s.canRedo)
  const undo = useCanvasStore((s) => s.undo)
  const redo = useCanvasStore((s) => s.redo)
  const clipboard = useCanvasStore((s) => s.clipboard)
  const pasteClipboard = useCanvasStore((s) => s.pasteClipboard)
  const autoLayout = useCanvasStore((s) => s.autoLayout)
  const setConnectionNotice = useCanvasStore((s) => s.setConnectionNotice)
  const layoutTargetCount = useCanvasStore((s) => {
    const selected = s.nodes.reduce((count, node) => count + (node.selected ? 1 : 0), 0)
    return selected >= 2 ? selected : s.nodes.length
  })
  const wrapRef = useRef<HTMLDivElement>(null)
  const addButtonRef = useRef<HTMLButtonElement>(null)

  function closeMenu() {
    if (!open) return
    setOpen(false)
    addButtonRef.current?.focus()
  }

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) closeMenu()
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      closeMenu()
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  function pick(kind: NodeKind) {
    closeMenu()
    setPlacement(kind)
  }

  /** 分镜流程的插入落点：视口中心偏左上一点，与模板入口保持一致的手感 */
  function storyboardOrigin() {
    const point = screenToFlowPosition({
      x: window.innerWidth / 2,
      y: window.innerHeight / 2,
    })
    return { x: point.x - 420, y: point.y - 110 }
  }

  function runAutoLayout() {
    closeMenu()
    const result = autoLayout()
    if (result.hadCycle) {
      setConnectionNotice('检测到循环连线，已在保留所有连线的情况下完成自动布局')
    }
    if (result.nodeIds.length > 0) {
      const nodes = result.nodeIds.map((id) => ({ id }))
      requestAnimationFrame(() => {
        void fitView({ nodes, padding: 0.2, duration: 260 })
      })
    }
  }

  return (
    <div
      ref={wrapRef}
      style={{
        position: 'absolute',
        left: '50%',
        bottom: 16,
        transform: 'translateX(-50%)',
        zIndex: 'var(--z-dock, 40)',
        display: 'flex',
        alignItems: 'flex-end',
        maxWidth: 'calc(100% - var(--space-6, 24px))',
      }}
    >
      {open && (
        <div className="dock-menu" aria-label="添加内容">
          {NODE_GROUPS.map((group, idx) => (
            <div key={group.label} role="group" aria-label={group.label}>
              {idx > 0 && <div className="dock-menu-divider" />}
              <div className="dock-menu-label">{group.label}</div>
              {group.items.map((t) => (
                <button
                  key={t.kind}
                  type="button"
                  onClick={() => pick(t.kind)}
                  className="dock-menu-row"
                >
                  <span className="dock-menu-icon">
                    <Icon name={t.icon} />
                  </span>
                  <span className="dock-menu-copy">
                    <span className="dock-menu-title">{t.label}</span>
                    <span className="dock-menu-hint">{t.hint}</span>
                  </span>
                </button>
              ))}
            </div>
          ))}

          {onOpenTemplates && (
            <>
              <div className="dock-menu-divider" />
              <div className="dock-menu-label">复用已有</div>
              <button
                onClick={() => {
                  closeMenu()
                  const point = screenToFlowPosition({
                    x: window.innerWidth / 2,
                    y: window.innerHeight / 2,
                  })
                  onOpenTemplates({ x: point.x - 420, y: point.y - 110 })
                }}
                data-testid="dock-templates"
                data-tour="dock-templates"
                className="dock-menu-row"
              >
                <span className="dock-menu-icon dock-menu-icon--accent">
                  <Icon name="template" />
                </span>
                <span className="dock-menu-copy">
                  <span className="dock-menu-title">从模板开始</span>
                  <span className="dock-menu-hint">商品图 / 参考图生视频 / 文案配图</span>
                </span>
              </button>
            </>
          )}

          {onOpenStoryboard && (
            <>
              <div className="dock-menu-divider" />
              <div className="dock-menu-label">从脚本开始</div>
              <button
                onClick={() => {
                  closeMenu()
                  onOpenStoryboard(storyboardOrigin())
                }}
                data-testid="dock-storyboard-menu"
                className="dock-menu-row"
              >
                <span className="dock-menu-icon dock-menu-icon--accent">
                  <Icon name="storyboard" />
                </span>
                <span className="dock-menu-copy">
                  <span className="dock-menu-title">分镜创作</span>
                  <span className="dock-menu-hint">粘贴脚本 → 按空行整理 → 批量建镜头节点</span>
                </span>
              </button>
            </>
          )}

          {/* 添加菜单是新手最迷茫的时刻：8 种类型不知道选哪个。给图解一个入口。 */}
          <div className="dock-menu-divider" />
          <button
            onClick={() => {
              closeMenu()
              useNodeGuide.getState().show()
            }}
            data-testid="dock-node-guide"
            className="dock-menu-row"
          >
            <span className="dock-menu-icon dock-menu-icon--accent">
              <Icon name="text" />
            </span>
            <span className="dock-menu-copy">
              <span className="dock-menu-title">不知道选哪个？看 30 秒图解</span>
              <span className="dock-menu-hint">每种节点是干嘛的、谁连谁，一看就懂</span>
            </span>
          </button>
        </div>
      )}

      <div className="dock-bar">
        {/* 编辑组：撤销 / 重做 / 粘贴 */}
        <div className="dock-group" role="group" aria-label="编辑">
          <button
            className="dock-icon-btn"
            onClick={() => undo()}
            disabled={!canUndo}
            title="撤销（Ctrl+Z）"
            aria-label="撤销"
            data-testid="dock-undo"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              <path d="M9 14L4 9l5-5" /><path d="M4 9h9a6 6 0 010 12H8" />
            </svg>
          </button>
          <button
            className="dock-icon-btn"
            onClick={() => redo()}
            disabled={!canRedo}
            title="重做（Ctrl+Shift+Z / Ctrl+Y）"
            aria-label="重做"
            data-testid="dock-redo"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              <path d="M15 14l5-5-5-5" /><path d="M20 9h-9a6 6 0 000 12h5" />
            </svg>
          </button>
          <button
            className="dock-icon-btn"
            onClick={() => pasteClipboard()}
            disabled={!clipboard}
            data-testid="dock-paste"
            aria-label="粘贴"
            title={clipboard
              ? '粘贴刚复制的节点与分组（Ctrl+V）'
              // 取不到节点剪贴板时也给一条真实可行的说明，不假装能粘
              : '剪贴板是空的：先选中节点复制，再回到这里粘贴'}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              <rect x="9" y="9" width="11" height="12" rx="2" />
              <path d="M15 9V6a2 2 0 00-2-2H6a2 2 0 00-2 2v9a2 2 0 002 2h3" />
            </svg>
          </button>
        </div>

        <span className="dock-divider" aria-hidden="true" />

        {/* 视图组：框选 / 平移 / 缩放 */}
        <div className="dock-group" role="group" aria-label="选择与移动">
          <button
            className="dock-icon-btn"
            aria-pressed={boxMode}
            onClick={() => {
              const next = !boxMode
              setBoxMode(next)
              if (next) closeMenu()
            }}
            title={boxMode ? '退出框选' : '框选节点'}
            aria-label={boxMode ? '退出框选' : '框选节点'}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
              <rect x="4" y="4" width="9" height="12" rx="1.5" strokeDasharray="3 2" />
              <path d="M13 16l5 4 1.2-3.4L23 15z" fill="currentColor" stroke="none" />
            </svg>
          </button>
          <button
            className="dock-icon-btn"
            aria-pressed={handMode}
            onClick={() => setHandMode(!handMode)}
            title={handMode ? '退出平移' : '平移画布'}
            aria-label={handMode ? '退出平移' : '平移画布'}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              <path d="M18 11V6.5a1.5 1.5 0 00-3 0V11M15 11V5a1.5 1.5 0 00-3 0v6M12 11V6.5a1.5 1.5 0 00-3 0V15" />
              <path d="M9 13.5V12a1.5 1.5 0 00-3 0v3.5c0 3 2.5 5.5 5.5 5.5H14c2.5 0 4-1.5 4-4v-4" />
            </svg>
          </button>
          <button
            className="dock-icon-btn"
            onClick={runAutoLayout}
            disabled={layoutTargetCount < 2}
            title={layoutTargetCount < 2 ? '自动布局：至少需要两个节点' : '自动布局'}
            aria-label="自动布局"
            data-testid="dock-auto-layout"
          >
            <Icon name="layout" />
          </button>
          <button
            type="button"
            className="dock-zoom"
            data-testid="dock-zoom"
            onClick={() => void fitView({ padding: 0.2, duration: 260 })}
            title="适配画布视图（居中显示全部节点）"
            aria-label={`当前缩放 ${Math.round((zoom ?? 1) * 100)}%，点击适配画布`}
          >
            {Math.round((zoom ?? 1) * 100)}%
          </button>
        </div>

        {(onOpenStoryboard || onOpenAssembly) && (
          <>
            <span className="dock-divider" aria-hidden="true" />
            <div className="dock-group dock-create-group" role="group" aria-label="创作">
              {/* 分镜创作：常显入口，不需要选中节点、也不用先展开添加菜单 */}
              {onOpenStoryboard && (
                <button
                  data-testid="dock-storyboard"
                  data-tour="dock-storyboard"
                  aria-label="分镜创作"
                  title="分镜创作：把脚本按空行整理成镜头，批量建图片/视频节点（不生成、不扣费）"
                  onClick={() => onOpenStoryboard(storyboardOrigin())}
                  className="dock-action"
                >
                  <Icon name="storyboard" />
                  分镜创作
                </button>
              )}
              {/* 分镜成片：把画布上已就绪的视频按顺序送进真实剪辑台（不生成、不扣费） */}
              {onOpenAssembly && (
                <button
                  data-testid="dock-assembly"
                  data-tour="dock-assembly"
                  aria-label="分镜成片"
                  title="分镜成片：把画布上已就绪的视频按顺序送进视频剪辑台，再沿用原有导出/回存（不生成、不扣费）"
                  onClick={() => {
                    closeMenu()
                    onOpenAssembly()
                  }}
                  className="dock-action"
                >
                  <Icon name="assembly" />
                  分镜成片
                </button>
              )}
            </div>
          </>
        )}

        <span className="dock-divider" aria-hidden="true" />

        {/* 新建内容：整条 Dock 唯一的主操作 */}
        <button
          ref={addButtonRef}
          className="dock-add"
          data-tour="dock-add"
          data-open={open || Boolean(placement)}
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          title={open ? '收起' : '添加节点'}
          aria-label={open ? '收起添加菜单' : '添加'}
        >
          <Icon name={open ? 'close' : 'plus'} size={16} />
          {open ? '收起' : '添加'}
        </button>
      </div>
    </div>
  )
}
