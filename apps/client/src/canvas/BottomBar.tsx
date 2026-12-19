import { useStore } from '@xyflow/react'

import { useCanvasStore } from '@/store/canvas'

export function BottomBar() {
  // 直接读 React Flow store 的 transform[2]，避免与画布实际缩放不一致
  const zoom = useStore((s) => s.transform[2])
  const count = useCanvasStore((s) => s.nodes.length)

  return (
    <footer
      style={{
        height: 36,
        flex: '0 0 36px',
        display: 'flex',
        alignItems: 'center',
        gap: 16,
        padding: '0 12px',
        background: 'var(--body-bg, #0d1114)',
        borderTop: '1px solid var(--border-l1, #ffffff12)',
        color: 'var(--text-tertiary, #89949f)',
        fontSize: 12,
      }}
    >
      <span>缩放 {Math.round((zoom ?? 1) * 100)}%</span>
      <span>节点 {count}</span>
      <span style={{ marginLeft: 'auto' }}>双击画布新建节点</span>
    </footer>
  )
}
