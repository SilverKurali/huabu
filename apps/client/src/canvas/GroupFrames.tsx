import { ViewportPortal } from '@xyflow/react'
import { useState } from 'react'

import { useRunner } from './runnerStore'
import { useCanvasStore } from '@/store/canvas'

const NODE_W = 350
const NODE_H = 420

/**
 * 已保存分组的边框。
 *
 * 用 ViewportPortal 渲染在画布坐标系里，所以跟着平移缩放走。
 * 之前框图是跟着「框选模式」的临时状态画的，一切到平移模式就消失了，
 * 但侧边栏分组还在——两边对不上。现在分组是持久对象，框就一直画着。
 */
export function GroupFrames() {
  const groups = useCanvasStore((s) => s.groups)
  const nodes = useCanvasStore((s) => s.nodes)
  const renameGroup = useCanvasStore((s) => s.renameGroup)
  const removeGroup = useCanvasStore((s) => s.removeGroup)
  const run = useRunner((s) => s.run)
  const running = useRunner((s) => s.running)
  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState('')

  if (groups.length === 0) return null

  return (
    <ViewportPortal>
      {groups.map((g) => {
        // 优先按成员 id 取节点；老数据没有成员列表时退回「中心点落在框内」
        const byId = g.memberIds.length > 0
        const members = byId
          ? nodes.filter((n) => g.memberIds.includes(n.id))
          : nodes.filter((n) => {
              const cx = n.position.x + NODE_W / 2
              const cy = n.position.y + NODE_H / 2
              return cx >= g.x && cx <= g.x + g.w && cy >= g.y && cy <= g.y + g.h
            })
        const count = members.length

        // 框 = 成员包围盒 + 留白，节点移动时自动贴合
        let box = { x: g.x, y: g.y, w: g.w, h: g.h }
        if (byId && count > 0) {
          const xs = members.map((n) => n.position.x)
          const ys = members.map((n) => n.position.y)
          const x2 = Math.max(...members.map((n) => n.position.x + (n.measured?.width ?? NODE_W)))
          const y2 = Math.max(...members.map((n) => n.position.y + (n.measured?.height ?? NODE_H)))
          const pad = 32
          box = {
            x: Math.min(...xs) - pad,
            y: Math.min(...ys) - pad,
            w: x2 - Math.min(...xs) + pad * 2,
            h: y2 - Math.min(...ys) + pad * 2,
          }
        }

        return (
          <div key={g.id}>
            {/* 边框：不拦鼠标，节点照常可点可拖 */}
            <div
              style={{
                position: 'absolute',
                left: box.x,
                top: box.y,
                width: box.w,
                height: box.h,
                border: '1.5px solid color-mix(in srgb, var(--brand, #04caf6) 55%, transparent)',
                borderRadius: 'var(--radius-control, 10px)',
                background: 'color-mix(in srgb, var(--brand, #04caf6) 4%, transparent)',
                pointerEvents: 'none',
                zIndex: 'var(--z-canvas, 0)',
              }}
            />

            {/* 分组标签单独一层，避免被节点压住 */}
            <div
              style={{
                position: 'absolute',
                left: box.x,
                top: box.y - 26,
                display: 'flex',
                alignItems: 'center',
                gap: 5,
                height: 22,
                padding: '0 8px',
                borderRadius: 'var(--radius-control, 10px)',
                background: 'color-mix(in srgb, var(--brand, #04caf6) 22%, var(--float-bg, #191e22))',
                border: '1px solid color-mix(in srgb, var(--brand, #04caf6) 40%, transparent)',
                pointerEvents: 'auto',
                whiteSpace: 'nowrap',
                zIndex: 'var(--z-node-actions, 20)',
              }}
            >
              {editing === g.id ? (
                <input
                  autoFocus
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onBlur={() => {
                    renameGroup(g.id, draft)
                    setEditing(null)
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      renameGroup(g.id, draft)
                      setEditing(null)
                    }
                    if (e.key === 'Escape') setEditing(null)
                  }}
                  style={{
                    width: Math.max(60, draft.length * 13),
                    height: 16,
                    border: 'none',
                    background: 'transparent',
                    color: 'var(--text-primary, #f5f7fa)',
                    fontSize: 11,
                    outline: 'none',
                    padding: 0,
                  }}
                />
              ) : (
                <span
                  onDoubleClick={() => {
                    setEditing(g.id)
                    setDraft(g.name)
                  }}
                  title="双击改名"
                  style={{ fontSize: 11, color: 'var(--text-primary, #f5f7fa)', cursor: 'text' }}
                >
                  {g.name}
                </span>
              )}
              <span style={{ fontSize: 'var(--fs-micro, 11px)', color: 'var(--text-tertiary, #89949f)' }}>{count}</span>
              <button
                onClick={() => void run(members.map((n) => n.id))}
                disabled={running || count === 0}
                title="运行这个分组里的节点"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 3,
                  height: 16,
                  padding: '0 5px',
                  border: 'none',
                  borderRadius: 'var(--radius-control, 10px)',
                  background: count ? 'var(--brand, #04caf6)' : 'transparent',
                  color: count ? 'var(--on-brand, #000000)' : 'var(--text-tertiary, #89949f)',
                  fontSize: 'var(--fs-micro, 11px)',
                  cursor: count && !running ? 'pointer' : 'default',
                }}
              >
                <svg width="8" height="8" viewBox="0 0 24 24" fill="currentColor">
                  <path d="M8 5v14l11-7z" />
                </svg>
                运行
              </button>
              <button
                onClick={() => removeGroup(g.id)}
                title="删除分组"
                style={{
                  width: 15,
                  height: 15,
                  display: 'grid',
                  placeItems: 'center',
                  border: 'none',
                  borderRadius: 'var(--radius-control, 10px)',
                  background: 'transparent',
                  color: 'var(--text-tertiary, #89949f)',
                  fontSize: 11,
                  cursor: 'pointer',
                  padding: 0,
                }}
              >
                ×
              </button>
            </div>
          </div>
        )
      })}
    </ViewportPortal>
  )
}
