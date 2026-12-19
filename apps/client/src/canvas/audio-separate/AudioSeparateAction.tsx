import type { CanvasNodeData } from '@huabu/shared'
import { useEffect, useRef, useState } from 'react'

import { canSeparateAudio } from '@/canvas/audio-separate/audioSeparate'

import { AudioSeparateDialog } from './AudioSeparateDialog'

/**
 * 音频节点上的「人声分离」入口（R83 依赖模型能力）。
 * 资格判定：audio + 有产物 + idle/succeeded + 无 task。
 */
export function AudioSeparateAction({ nodeId, data }: { nodeId: string; data: CanvasNodeData }) {
  const [open, setOpen] = useState(false)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const eligible = canSeparateAudio(data).ok

  useEffect(() => {
    if (!eligible && open) setOpen(false)
  }, [eligible, open])

  if (!eligible) return null

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        data-testid="audio-separate-action"
        className="nodrag"
        title="把人声与伴奏分离开"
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
        人声分离
      </button>
      {open && (
        <AudioSeparateDialog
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
