import type { CanvasNodeData } from '@huabu/shared'
import { useEffect, useRef, useState } from 'react'

import { useCanvasStore } from '@/store/canvas'

import { canCaptureFromNode, readFrameCaptureContext } from './frameCapture'
import { VideoFrameCaptureDialog } from './VideoFrameCaptureDialog'

/**
 * 视频节点上的「截取画面」入口。
 *
 * 只有真的能截时才渲染按钮（video + 有产物 + idle/succeeded + 无 task）；
 * 不摆一个禁用按钮假装有这个功能。点开是 portal 弹窗，不改变节点卡的布局语义。
 */
export function FrameCaptureAction({ nodeId, data }: { nodeId: string; data: CanvasNodeData }) {
  const [open, setOpen] = useState(false)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const eligible = canCaptureFromNode(data).ok

  // 失去资格（变 running/failed/产物被换掉/被删）时必须把 open 清掉：
  // 否则等节点重新变成 succeeded 时，窗口会**自动弹回来**去抓新 source，
  // 而用户从未再点过入口。恢复资格后要用户重新点一次才打开。
  useEffect(() => {
    if (!eligible && open) setOpen(false)
  }, [eligible, open])

  if (!eligible) return null

  function start() {
    // 打开那一刻再读一次完整上下文：缺绑定/导航对不上/源不满足入口条件就不开窗
    if (!readFrameCaptureContext(nodeId)) {
      useCanvasStore.getState().setConnectionNotice(
        '截帧窗口没能打开：画布或这个视频的状态刚刚变了，请等视频就绪后再试',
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
        data-testid="frame-capture-action"
        className="nodrag"
        title="截取视频当前画面，保存为新的参考图片节点"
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
        截取画面
      </button>
      {open && (
        <VideoFrameCaptureDialog
          nodeId={nodeId}
          onClose={() => {
            setOpen(false)
            // 关窗后焦点回到入口，键盘用户不会掉到画布顶上
            if (buttonRef.current && document.contains(buttonRef.current)) buttonRef.current.focus()
          }}
        />
      )}
    </>
  )
}
