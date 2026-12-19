import type { CanvasNodeData } from '@huabu/shared'
import { useEffect, useRef, useState } from 'react'

import { canImageEdit } from '@/canvas/image-edit/imageEdit'

import { ImagePresetsDialog } from './ImagePresetsDialog'

/**
 * 图片节点上的「可控拍摄参数」入口（多角度机位 / 打光光位 / 全景）。
 *
 * 资格判定复用 `canImageEdit`：image + 有产物 + idle/succeeded + 无 task。
 * 三者都要拿原图当参考图重拍，条件与「编辑」完全一致，所以不另写一套判定。
 */
export function ImagePresetsAction({ nodeId, data }: { nodeId: string; data: CanvasNodeData }) {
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
        data-testid="image-presets-action"
        className="nodrag"
        title="拍摄参数（多角度机位 / 打光光位 / 全景）"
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
        拍摄参数
      </button>
      {open && (
        <ImagePresetsDialog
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
