import type { CanvasNodeData } from '@huabu/shared'
import { useEffect, useRef, useState } from 'react'

import { canGridSplitNode } from '@/canvas/grid-split/gridSplit'
import { readGridSplitContext } from '@/canvas/grid-split/saveGridSplit'
import { useCanvasStore } from '@/store/canvas'

import { ImageDescribeDialog } from './ImageDescribeDialog'

/**
 * 图片节点上的「AI 描述」入口（图生文）。
 *
 * 资格判定复用 R13 宫格切分的同一套口径（image + 有产物 + idle/succeeded + 无 task）。
 */
export function ImageDescribeAction({ nodeId, data }: { nodeId: string; data: CanvasNodeData }) {
  const [open, setOpen] = useState(false)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const eligible = canGridSplitNode(data).ok

  useEffect(() => {
    if (!eligible && open) setOpen(false)
  }, [eligible, open])

  if (!eligible) return null

  function start() {
    if (!readGridSplitContext(nodeId)) {
      useCanvasStore.getState().setConnectionNotice(
        '描述窗口没能打开：画布或这个图片的状态刚刚变了，请等图片就绪后再试',
      )
      return
    }
    setOpen(true)
  }

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        data-testid="image-describe-action"
        className="nodrag"
        title="用视觉模型读图，生成这张图的中文画面描述"
        onClick={(event) => {
          event.stopPropagation()
          start()
        }}
        style={{
          marginTop: 8,
          width: '100%',
          fontSize: 12,
          padding: '5px 10px',
          borderRadius: 'var(--radius-button, 10px)',
          border: '1px solid var(--border-l2, #ffffff1c)',
          background: 'transparent',
          color: 'var(--text-primary, #f5f7fa)',
          cursor: 'pointer',
        }}
      >
        AI 描述
      </button>
      {open && (
        <ImageDescribeDialog
          nodeId={nodeId}
          onClose={() => {
            setOpen(false)
            if (buttonRef.current && document.contains(buttonRef.current)) buttonRef.current.focus()
          }}
        />
      )}
    </>
  )
}
