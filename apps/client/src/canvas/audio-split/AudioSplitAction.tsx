import type { CanvasNodeData } from '@huabu/shared'
import { useEffect, useRef, useState } from 'react'

import { canvasBinding, useCanvasStore } from '@/store/canvas'

import { AudioSplitDialog } from './AudioSplitDialog'

/** 这个音频节点现在能不能分割（audio + 有产物 + idle/succeeded + 无 task） */
export function canSplitAudio(data: {
  kind: string
  status: string
  assetId?: string | null
  taskId?: string | null
}): boolean {
  if (data.kind !== 'audio') return false
  if (!data.assetId) return false
  if (data.taskId) return false
  if (data.status === 'queued' || data.status === 'running' || data.status === 'failed') return false
  return data.status === 'idle' || data.status === 'succeeded'
}

/**
 * 音频节点上的「分割」入口：把一段长音频按时间点切成多段音频节点。
 */
export function AudioSplitAction({ nodeId, data }: { nodeId: string; data: CanvasNodeData }) {
  const [open, setOpen] = useState(false)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const eligible = canSplitAudio(data)

  useEffect(() => {
    if (!eligible && open) setOpen(false)
  }, [eligible, open])

  if (!eligible) return null

  function start() {
    if (!canvasBinding()) {
      useCanvasStore.getState().setConnectionNotice('分割窗口没能打开：画布状态刚刚变了，请重试')
      return
    }
    setOpen(true)
  }

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        data-testid="audio-split-action"
        className="nodrag"
        title="按时间点把这段音频切成多段，保存为多个音频节点"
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
        分割
      </button>
      {open && (
        <AudioSplitDialog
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
