import type { CanvasNodeData } from '@huabu/shared'
import { useEffect, useRef, useState } from 'react'

import { canEditVideo } from '@/canvas/video-edit/videoEdit'

import { VideoEditDialog } from './VideoEditDialog'

/**
 * 视频节点上的「编辑」入口（R83 依赖模型能力）。
 * 资格判定：video + 有产物 + idle/succeeded + 无 task。
 */
export function VideoEditAction({ nodeId, data }: { nodeId: string; data: CanvasNodeData }) {
  const [open, setOpen] = useState(false)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const eligible = canEditVideo(data).ok

  useEffect(() => {
    if (!eligible && open) setOpen(false)
  }, [eligible, open])

  if (!eligible) return null

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        data-testid="video-edit-action"
        className="nodrag"
        title="视频增强 / 去字幕 / 抠图"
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
        <VideoEditDialog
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
