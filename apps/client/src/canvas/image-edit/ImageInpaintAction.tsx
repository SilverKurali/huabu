import type { CanvasNodeData } from '@huabu/shared'
import { useEffect, useRef, useState } from 'react'

import { canImageEdit } from '@/canvas/image-edit/imageEdit'

import { ImageInpaintDialog } from './ImageInpaintDialog'

/**
 * 图片节点上的「局部重绘」入口。
 *
 * 与「编辑」里的服务端重绘不同：这里走**涂色参考 + 本地蒙版合成**的降级方案，
 * 因为供应商普遍不支持原生 mask 参数。资格判定与「编辑」一致。
 */
export function ImageInpaintAction({ nodeId, data }: { nodeId: string; data: CanvasNodeData }) {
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
        data-testid="image-inpaint-action"
        className="nodrag"
        title="局部重绘（涂抹选区，选区外保留原像素）"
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
        局部重绘
      </button>
      {open && (
        <ImageInpaintDialog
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
