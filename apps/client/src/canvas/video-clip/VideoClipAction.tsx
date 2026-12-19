import type { CanvasNodeData } from '@huabu/shared'
import { useEffect, useRef, useState } from 'react'

import { useCanvasStore } from '@/store/canvas'

import { canClipVideo, readClipContext } from './clipVideo'
import { VideoClipDialog } from './VideoClipDialog'

/**
 * 视频节点上的「剪辑」入口（FilmCraft 快捷剪辑）。
 *
 * 只有真的能剪辑时才渲染按钮（video + 有产物 + idle/succeeded + 无 task）。
 * 点开是 portal 弹窗，不改变节点卡的布局语义。
 */
export function VideoClipAction({ nodeId, data }: { nodeId: string; data: CanvasNodeData }) {
  const [open, setOpen] = useState(false)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const eligible = canClipVideo(data).ok

  useEffect(() => {
    if (!eligible && open) setOpen(false)
  }, [eligible, open])

  if (!eligible) return null

  function start() {
    if (!readClipContext(nodeId)) {
      useCanvasStore.getState().setConnectionNotice(
        '剪辑窗口没能打开：画布或这个视频的状态刚刚变了，请等视频就绪后再试',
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
        data-testid="video-clip-action"
        className="nodrag"
        title="拖选入点/出点，把这段视频无损截取成新的视频节点"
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
        剪辑
      </button>
      {open && (
        <VideoClipDialog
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
