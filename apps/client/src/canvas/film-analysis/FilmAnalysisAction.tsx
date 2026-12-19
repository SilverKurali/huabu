import type { CanvasNodeData } from '@huabu/shared'
import { useEffect, useRef, useState } from 'react'

import { useCanvasStore } from '@/store/canvas'

import { canAnalyzeFilmNode, readFilmAnalysisContext } from './filmAnalysis'
import { FilmAnalysisDialog } from './FilmAnalysisDialog'

/**
 * 视频节点上的「视频拉片」入口。
 *
 * 只有真的能拉片时才渲染按钮（video + 有产物 + idle/succeeded + 无 task），
 * 不摆禁用按钮假装有这个功能。口径与 `FrameCaptureAction` 完全一致，
 * 只是这里换成了"把整段视频切成镜头"。
 */
export function FilmAnalysisAction({ nodeId, data }: { nodeId: string; data: CanvasNodeData }) {
  const [open, setOpen] = useState(false)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const eligible = canAnalyzeFilmNode(data).ok

  // 失去资格（变 running/failed/产物被换掉/被删）时必须把 open 清掉：
  // 否则等节点重新变成 succeeded 时窗口会**自动弹回来**去分析另一段视频。
  useEffect(() => {
    if (!eligible && open) setOpen(false)
  }, [eligible, open])

  if (!eligible) return null

  function start() {
    // 打开那一刻再读一次完整上下文：缺绑定/导航对不上/源不满足条件就不开窗
    if (!readFilmAnalysisContext(nodeId)) {
      useCanvasStore.getState().setConnectionNotice(
        '拉片窗口没能打开：画布或这个视频的状态刚刚变了，请等视频就绪后再试',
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
        data-testid="film-analysis-action"
        className="nodrag"
        title="本地切分镜头，逐镜头 AI 标注景别/角度/运镜，并一键建分镜节点"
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
        视频拉片
      </button>
      {open && (
        <FilmAnalysisDialog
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
