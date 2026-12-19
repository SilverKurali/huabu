import type { CanvasNodeData } from '@huabu/shared'
import { useEffect, useRef, useState } from 'react'

import { canImageEdit } from '@/canvas/image-edit/imageEdit'

import { ImageEditDialog } from './ImageEditDialog'

/**
 * 图片节点上的「编辑」入口（R82 依赖模型能力）。
 *
 * 资格判定：image + 有产物 + idle/succeeded + 无 task；点开是 portal 弹窗，
 * 不改变节点卡的布局语义。
 */
export function ImageEditAction({ nodeId, data }: { nodeId: string; data: CanvasNodeData }) {
  const [open, setOpen] = useState(false)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const eligible = canImageEdit(data).ok

  useEffect(() => {
    if (!eligible && open) setOpen(false)
  }, [eligible, open])

  if (!eligible) return null

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        data-testid="image-edit-action"
        className="nodrag"
        title="图片编辑（去背景 / 抠图 / 擦除 / 重绘 / 扩图 / 补光）"
        onClick={(event) => {
          event.stopPropagation()
          setOpen(true)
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
        编辑
      </button>
      {open && (
        <ImageEditDialog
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
