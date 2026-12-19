import type { CanvasNodeData } from '@huabu/shared'
import { useEffect, useRef, useState } from 'react'

import {
  buildExportItems,
  downloadBlob,
  exportFileName,
  exportableNodes,
  requestExport,
  type ExportOutcome,
} from './exportZip'

/**
 * 顶栏上的「导出 N 项」入口。
 *
 * 一个可导出节点都没有时**不渲染**（不摆禁用按钮）：用户点不动又不知道为什么，
 * 比没有这个入口更差 —— 与「拼合图片」同一个判断。
 */
export interface ExportActionProps {
  /** 当前选中的节点（由 Toolbar 从 React Flow store 取，保持单一来源） */
  selected: { id: string; data: CanvasNodeData }[]
}

interface Notice {
  ok: boolean
  text: string
}

/** 成功文案：有跳过时把"为什么少了几个"一并说清，并指向 zip 里的说明文件 */
function successText(outcome: ExportOutcome): string {
  const exported = outcome.exported ?? 0
  const skipped = outcome.skipped ?? 0
  if (skipped > 0) {
    return `已导出 ${exported} 项，跳过 ${skipped} 项（详见压缩包里的「_导出说明.txt」）`
  }
  return `已导出 ${exported} 项`
}

export function ExportAction({ selected }: ExportActionProps) {
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<Notice | null>(null)
  /**
   * 卸载后不再 setState。
   * 打包大素材要几秒到几十秒，这期间用户很可能切走画布 —— 那时组件已经卸载，
   * 写回 `busy` / `notice` 只会留下一条"组件已卸载还在更新"的日志。
   */
  const aliveRef = useRef(true)
  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const nodes = exportableNodes(selected)
  if (nodes.length === 0) return null

  async function run() {
    if (busy) return
    setBusy(true)
    setNotice(null)
    // 导出的是**点击那一刻**的选中：中途改选不该把已发出的请求换掉，
    // 提示里的条数说的也始终是这一批
    let outcome: ExportOutcome
    try {
      outcome = await requestExport(buildExportItems(selected))
    } catch {
      // requestExport 承诺不抛；真抛了也要给用户一句话，不能静默
      outcome = { ok: false, message: '导出失败，请稍后重试' }
    }
    if (!aliveRef.current) return
    setBusy(false)
    if (!outcome.ok || !outcome.blob) {
      setNotice({ ok: false, text: outcome.message ?? '导出失败，请稍后重试' })
      return
    }
    // 先落盘再报成功：下载没触发却说"已导出"，用户会在下载目录里白找
    downloadBlob(outcome.blob, exportFileName())
    setNotice({ ok: true, text: successText(outcome) })
  }

  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
      <button
        type="button"
        data-testid="export-zip-action"
        className="nodrag"
        disabled={busy}
        title={`把选中的 ${nodes.length} 项图片/视频/音频打成一个压缩包下载`}
        onClick={(event) => {
          event.stopPropagation()
          void run()
        }}
        style={{
          height: 28,
          padding: '0 10px',
          borderRadius: 'var(--radius-control, 10px)',
          border: '1px solid var(--border-l2, #ffffff1c)',
          background: 'transparent',
          color: busy ? 'var(--text-tertiary, #89949f)' : 'var(--text-secondary, #b2bbc5)',
          fontSize: 12,
          fontFamily: 'inherit',
          cursor: busy ? 'default' : 'pointer',
        }}
      >
        {busy ? '导出中…' : `导出 ${nodes.length} 项`}
      </button>
      {notice && (
        <span
          role={notice.ok ? 'status' : 'alert'}
          data-testid="export-zip-notice"
          style={{
            fontSize: 12,
            color: notice.ok ? 'var(--text-secondary, #b2bbc5)' : 'var(--danger, #ef4444)',
            // 结果里带条数与跳过原因，别让它把顶栏按钮挤出视野
            maxWidth: 320,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {notice.text}
        </span>
      )}
    </div>
  )
}
