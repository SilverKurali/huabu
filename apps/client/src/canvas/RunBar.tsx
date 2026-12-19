import { useEffect, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'

import { Tooltip } from '@/components/Tooltip'
import { useCanvasStore } from '@/store/canvas'

import { locateInCanvas } from './director/locate'
import { useNodeFailure } from './nodeFailure'
import { useRunner, type RunFailure } from './runnerStore'

/**
 * 画布运行控制条：一键跑完整条链路，显示进度与失败项。
 * 放在顶栏执行组里，跑的时候变成进度条。
 *
 * 窄屏/异常组合下的布局由 TopBar.css 的 `.tb-run*` 负责：
 * 按钮组允许换行，进度文字可截断（全文在 title 里），动作保持可见。
 */
export function RunBar() {
  const progress = useRunner()
  const runAll = useRunner((s) => s.run)
  const cancel = useRunner((s) => s.cancel)
  const reset = useRunner((s) => s.reset)
  const [failuresOpen, setFailuresOpen] = useState(false)
  const failuresRef = useRef<HTMLDivElement>(null)
  const failureTriggerRef = useRef<HTMLButtonElement>(null)
  const runAllButtonRef = useRef<HTMLButtonElement>(null)
  const stopButtonRef = useRef<HTMLButtonElement>(null)
  const focusStopFromBarRef = useRef(false)
  const wasRunningRef = useRef(false)
  const stopFocusedRef = useRef(false)
  const failedNodes = useCanvasStore(useShallow((state) =>
    state.nodes.filter((node) => node.data.status === 'failed'),
  ))
  const failedNodeById = new Map(failedNodes.map((node) => [node.id, node] as const))
  const failureItems: RunFailure[] = progress.failureItems.length === progress.failed.length
    && progress.failureItems.every((item, index) => item.reason === progress.failed[index])
    ? progress.failureItems
    : progress.failed.map((reason) => ({ reason }))
  const failureRows = failureItems.map((item) => ({
    ...item,
    node: item.nodeId ? failedNodeById.get(item.nodeId) : undefined,
  }))
  const retryNodeIds = [...new Set(failureRows.flatMap((item) => item.node ? [item.node.id] : []))]

  useEffect(() => {
    if (progress.failed.length > 0) return
    setFailuresOpen(false)
  }, [progress.failed.length])

  useEffect(() => {
    if (!failuresOpen) return
    const onDown = (event: MouseEvent) => {
      if (!failuresRef.current?.contains(event.target as Node)) setFailuresOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    return () => window.removeEventListener('mousedown', onDown)
  }, [failuresOpen])

  useEffect(() => {
    const wasRunning = wasRunningRef.current
    wasRunningRef.current = progress.running
    if (progress.running) {
      if (!wasRunning && focusStopFromBarRef.current) stopButtonRef.current?.focus()
      return
    }
    if (wasRunning && focusStopFromBarRef.current) {
      focusStopFromBarRef.current = false
      if (stopFocusedRef.current) runAllButtonRef.current?.focus()
    }
    stopFocusedRef.current = false
  }, [progress.running])

  function closeFailuresAndFocus() {
    setFailuresOpen(false)
    failureTriggerRef.current?.focus()
  }

  function resetAndFocusRunAll() {
    setFailuresOpen(false)
    reset()
    runAllButtonRef.current?.focus()
  }

  function runFromBar() {
    focusStopFromBarRef.current = true
    void runAll().finally(() => {
      if (!useRunner.getState().running) focusStopFromBarRef.current = false
    })
  }

  function retryFailed() {
    focusStopFromBarRef.current = true
    setFailuresOpen(false)
    void runAll(retryNodeIds).finally(() => {
      if (!useRunner.getState().running) focusStopFromBarRef.current = false
    })
  }

  if (progress.running) {
    const pct = progress.total ? Math.round((progress.done / progress.total) * 100) : 0
    const current = progress.current || '准备中'
    // 分镜批量出图/出视频/出配音与整图运行共用这条运行条：
    // 只换文案，行为（进度/停止后续/结算）完全一致
    const label = progress.mode === 'images'
      ? '批量出图进度'
      : progress.mode === 'videos'
        ? '批量视频进度'
        : progress.mode === 'audios' ? '批量配音进度' : '整条链路的运行进度'
    const prefix = progress.mode === 'images'
      ? '批量出图 '
      : progress.mode === 'videos'
        ? '批量视频 '
        : progress.mode === 'audios' ? '批量配音 ' : ''
    return (
      <div className="tb-run">
        <div
          className="tb-run-bar"
          role="progressbar"
          aria-label={label}
          aria-valuenow={pct}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div
            style={{
              position: 'absolute',
              inset: 0,
              width: `${pct}%`,
              background: 'var(--brand, #04caf6)',
            }}
          />
        </div>
        <span className="tb-run-progress" title={current}>
          {prefix}
          {progress.done}/{progress.total} · {current}
        </span>
        <div className="tb-run-actions">
          <Tooltip content="停止后续任务：还没交给上游的任务会立即取消并退回预扣积分；已经交给上游的会跑到结束并正常结算">
            <button
              ref={stopButtonRef}
              type="button"
              onClick={cancel}
              onFocus={() => { stopFocusedRef.current = true }}
              onBlur={() => { stopFocusedRef.current = false }}
              style={ghostBtn}
            >
              停止后续
            </button>
          </Tooltip>
        </div>
      </div>
    )
  }

  return (
    <div className="tb-run">
      {progress.total > 0 && (
        <span
          className="tb-run-progress"
          title={
            progress.skipped > 0
              ? `本轮已处理节点数 / 本轮总节点数；另有 ${progress.skipped} 个节点没参与本轮（点旁边的提醒看原因）`
              : '本轮已处理节点数 / 本轮总节点数'
          }
        >
          本轮 {progress.done}/{progress.total}
          {progress.skipped > 0 && ` · ${progress.skipped} 个没跑`}
        </span>
      )}
      {progress.warnings.length > 0 && (
        <RunNotice
          kind="warning"
          count={progress.warnings.length}
          details={progress.warnings}
          onClear={resetAndFocusRunAll}
        />
      )}
      {progress.pending.length > 0 && (
        <RunNotice
          kind="pending"
          count={progress.pending.length}
          details={progress.pending}
          onClear={resetAndFocusRunAll}
        />
      )}
      {/*
       * 运行器级停止原因（C1）：批次提前结束 / 用户停了后续 / 有结果未确认。
       * 它不是失败（不计入「N 个失败」），但必须说出来——否则「本轮 1/5」看起来像正常跑完。
       */}
      {progress.stopped !== '' && (
        <RunNotice
          kind="stopped"
          count={1}
          details={[progress.stopped]}
          onClear={resetAndFocusRunAll}
        />
      )}
      {progress.failed.length > 0 && (
        <div
          ref={failuresRef}
          className="tb-failures"
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || !failuresOpen) return
            event.preventDefault()
            event.stopPropagation()
            closeFailuresAndFocus()
          }}
        >
          <button
            ref={failureTriggerRef}
            type="button"
            onClick={() => setFailuresOpen((open) => !open)}
            title="查看失败项、定位节点或只重试失败项"
            aria-haspopup="dialog"
            aria-expanded={failuresOpen}
            aria-controls="run-failure-list"
            style={{ ...ghostBtn, color: 'color-mix(in srgb, var(--danger, #ef4444) 82%, var(--text-primary, #f5f7fa))' }}
          >
            {progress.failed.length} 个失败
          </button>
          {failuresOpen && (
            <div
              id="run-failure-list"
              className="tb-failure-panel"
              role="dialog"
              aria-label="失败项"
            >
              <div className="tb-failure-title">本轮失败项</div>
              <div className="tb-failure-list">
                {failureRows.map((item, index) => item.node ? (
                  <FailureListItem
                    key={`${item.node.id}-${index}`}
                    nodeId={item.node.id}
                    title={item.node.data.title || item.node.id}
                    reason={item.reason}
                    onLocate={() => {
                      if (!item.node) return
                      locateInCanvas([item.node.id])
                      closeFailuresAndFocus()
                    }}
                  />
                ) : (
                  <RunnerFailureListItem
                    key={`runner-${index}-${item.reason}`}
                    reason={item.reason}
                  />
                ))}
              </div>
              <div className="tb-failure-actions">
                <button type="button" style={ghostBtn} onClick={resetAndFocusRunAll}>清除结果</button>
                <Tooltip content={retryNodeIds.length === 0 ? '没有可重试的失败节点' : '只重新运行本轮失败的节点'}>
                  <button
                    type="button"
                    className="tb-retry-failed"
                    disabled={retryNodeIds.length === 0}
                    onClick={retryFailed}
                  >
                    仅重试失败项（{retryNodeIds.length}）
                  </button>
                </Tooltip>
              </div>
            </div>
          )}
        </div>
      )}
      <div className="tb-run-actions">
        <button
          ref={runAllButtonRef}
          type="button"
          className="tb-run-all"
          onClick={runFromBar}
          title="按依赖顺序自动运行整条链路"
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M8 5v14l11-7z" />
          </svg>
          运行全部
        </button>
      </div>
    </div>
  )
}

function RunNotice({ kind, count, details, onClear }: {
  kind: 'warning' | 'pending' | 'stopped'
  count: number
  details: string[]
  onClear: () => void
}) {
  const warning = kind === 'warning'
  const stopped = kind === 'stopped'
  // 停止原因默认展开：它只有一句话，收起来就等于没说
  const [open, setOpen] = useState(stopped)
  const summary = stopped
    ? '本轮提前结束'
    : warning ? `${count} 项提醒` : `${count} 项结果待确认`
  const detailsLabel = stopped
    ? '提前结束原因'
    : warning ? '提醒详情' : '结果待确认详情'
  const detailsId = stopped
    ? 'run-stopped-details'
    : warning ? 'run-warning-details' : 'run-pending-details'
  const color = stopped
    ? 'var(--warning, #f59e0b)'
    : warning
      ? 'color-mix(in srgb, var(--warning, #f59e0b) 88%, var(--text-primary, #f5f7fa))'
      : 'color-mix(in srgb, var(--warning, #f59e0b) 72%, var(--text-primary, #f5f7fa))'
  const clearLabel = stopped
    ? '清除提前结束提示'
    : warning ? '清除提醒' : '清除待确认'

  return (
    <div className="tb-notice">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={detailsId}
        title={open ? '点击收起详情' : '点击展开详情'}
        onClick={() => setOpen((value) => !value)}
        style={{ ...ghostBtn, color }}
      >
        {summary}
      </button>
      <button
        type="button"
        className="tb-notice-clear"
        aria-label={clearLabel}
        title={clearLabel}
        onClick={onClear}
        style={{ ...ghostBtn, color }}
      >
        清除
      </button>
      {open && (
        <div
          id={detailsId}
          className="tb-notice-details"
          role="region"
          aria-label={detailsLabel}
        >
          <ul>
            {details.map((detail, index) => <li key={`${index}-${detail}`}>{detail}</li>)}
          </ul>
        </div>
      )}
    </div>
  )
}

function RunnerFailureListItem({ reason }: { reason: string }) {
  return (
    <div
      className="tb-failure-item"
      role="note"
      style={{ cursor: 'default' }}
    >
      <span
        className="tb-failure-reason"
        style={{ display: 'block', overflow: 'visible', WebkitLineClamp: 'unset' }}
      >
        {reason}
      </span>
    </div>
  )
}

function FailureListItem({ nodeId, title, reason, onLocate }: {
  nodeId: string
  title: string
  reason: string
  onLocate: () => void
}) {
  const failure = useNodeFailure(nodeId)
  return (
    <button type="button" className="tb-failure-item" onClick={onLocate} title="定位到失败节点">
      <span className="tb-failure-name">{title}</span>
      <span className="tb-failure-reason">{failure?.reason ?? reason}</span>
    </button>
  )
}

const ghostBtn: React.CSSProperties = {
  height: 26,
  padding: '0 9px',
  borderRadius: 'var(--radius-control, 10px)',
  border: '1px solid var(--border-l2, #ffffff1c)',
  background: 'transparent',
  color: 'var(--text-secondary, #b2bbc5)',
  fontSize: 11,
  cursor: 'pointer',
  flex: '0 0 auto',
}
