import type { CanvasNodeData } from '@huabu/shared'
import { useMemo } from 'react'

import { useAsset } from '@/api/useAsset'
import { useCanvasStore } from '@/store/canvas'
import { StudioNodeAction } from '@/studios/NodeStudioAction'

import { useNodeFailure } from '../nodeFailure'
import { collectDownstreamIds } from '../runner'
import { useRunner } from '../runnerStore'

import { DownloadButton } from './DownloadButton'

/**
 * 失败态用的红：与设计合约的 --danger 同源（原来写死 #f53f3f / #ff7875，
 * 与令牌系统脱钩，换主题就不同步 —— 计划书 C11）。
 */
const FAIL_RED = 'var(--danger, #ef4444)'
const FAIL_RED_TEXT = 'color-mix(in srgb, var(--danger, #ef4444) 82%, var(--text-primary, #f5f7fa))'

const LABEL: Record<CanvasNodeData['kind'], string> = {
  image: '图片',
  video: '视频',
  audio: '音频',
  text: '文本',
  transcribe: '转文字',
  edit: '剪辑',
  script: '剧本',
  director: '导演台',
  character: '角色卡',
}

/**
 * 作品区。`creative` 只由图片/视频/文本节点传入：
 * 让作品占更大面积、空态更短，避免在没作品时先摆一大块空白。
 * 其它类型不传该 prop，渲染与之前完全一致。
 */
export function NodeBody({
  data,
  creative = false,
  nodeId,
}: {
  data: CanvasNodeData
  creative?: boolean
  /** 有 id 才能读到"这个节点为什么失败"；不传时失败态与以前完全一致 */
  nodeId?: string
}) {
  const asset = useAsset(data.assetId)
  const failure = useNodeFailure(nodeId)
  const edges = useCanvasStore((state) => state.edges)
  const running = useRunner((state) => state.running)
  const run = useRunner((state) => state.run)
  const retryDisabled = running || Boolean(data.taskId)
  const hasDownstream = useMemo(
    () => data.status === 'failed' && nodeId ? collectDownstreamIds(edges, nodeId).length > 1 : false,
    [data.status, edges, nodeId],
  )

  function retryActions(recent: boolean) {
    if (!nodeId) return null
    return (
      <div style={recent ? recentRetryActionsStyle : retryActionsStyle}>
        <button
          type="button"
          className="nodrag nopan"
          style={retryButtonStyle}
          disabled={retryDisabled}
          onClick={() => void run([nodeId])}
        >
          重试
        </button>
        {hasDownstream && (
          <button
            type="button"
            className="nodrag nopan"
            style={retryButtonStyle}
            disabled={retryDisabled}
            onClick={() => void run(collectDownstreamIds(edges, nodeId))}
          >
            含下游
          </button>
        )}
      </div>
    )
  }

  const recentFailure = data.status === 'failed' && data.assetId ? (
    <div style={recentFailureStyle} role="alert">
      <span style={recentFailureTextStyle}>最近生成失败，当前显示历史版本</span>
      {retryActions(true)}
    </div>
  ) : null

  if (data.status === 'queued' || data.status === 'running') {
    /*
     * 「排队中」与「生成中」是两件事：前者还在等 worker 领任务，上游根本没开跑，
     * 转圈会让人以为已经在算了（计划书 C13）。排队用静止的虚线环，生成才转。
     * 已用时（秒）由标题下的状态徽标层负责，这里只说状态本身。
     */
    const queued = data.status === 'queued'
    return (
      <div style={boxStyle}>
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8 }}>
          {queued
            ? <div className="nb-queue-ring" style={queueRingStyle} aria-hidden="true" />
            : <div className="nb-loading-spinner" style={spinnerStyle} aria-hidden="true" />}
          <span>{queued ? '排队中，等待算力…' : '生成中…'}</span>
        </div>
      </div>
    )
  }

  if (data.status === 'failed' && !data.assetId && !nodeId) {
    // 没有节点 id 的调用方（新写的、或还没改成传 id 的）保持**逐像素**的历史样子：
    // 一个居中的红字"生成失败"。这是本次改动的安全网，不许顺手把它也升级掉。
    return <div style={{ ...boxStyle, color: FAIL_RED }}>生成失败</div>
  }

  if (data.status === 'failed' && !data.assetId) {
    // 高度与以前完全一致（`boxStyle` 固定 150px），只把里面的内容从四个字换成
    // "原因 + 下一步"：多出来的文字用 line-clamp 吃掉，绝不把卡片撑高。
    return (
      <div style={failedBoxStyle} role="alert">
        <span style={failedTitleStyle}>
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
            <path d="M12 8v5M12 17h.01" />
            <circle cx="12" cy="12" r="9" />
          </svg>
          生成失败
        </span>
        {failure ? (
          <>
            {/* 第一行只放中文原因；错误码与上游原文只挂在悬停提示里（详情层） */}
            <span style={failedReasonStyle} title={failure.detail ?? failure.reason}>{failure.reason}</span>
            <span style={failedActionStyle} title={failure.action}>{failure.action}</span>
          </>
        ) : (
          <span style={failedHintStyle}>
            上次失败的原因没有保存在本机，可在「任务中心」按时间找到这条任务
          </span>
        )}
        {retryActions(false)}
      </div>
    )
  }

  if (asset?.error) return <div role="alert" style={boxStyle}>{asset.error}</div>
  if (data.assetId && !asset) return <div style={boxStyle}>正在加载结果…</div>

  if (asset?.type === 'image' && asset.url) {
    return (
      <div style={{ position: 'relative' }}>
        <img
          src={asset.url}
          alt={data.title}
          style={{
            width: '100%',
            display: 'block',
            borderRadius: 'var(--radius-control, 10px)',
            border: '1px solid var(--border-l1, #ffffff12)',
            ...(creative
              ? { maxHeight: 300, objectFit: 'contain' as const, background: 'var(--canvas-bg, #101315)' }
              : {}),
          }}
        />
        <DownloadButton url={asset.url} filename={`${safeName(data.title)}.png`} />
        <StudioNodeAction nodeKind={data.kind} assetId={data.assetId} title={data.title} />
        {recentFailure}
      </div>
    )
  }

  if (asset?.type === 'video' && asset.url) {
    return (
      <div style={{ position: 'relative' }}>
        <video
          src={asset.url}
          controls
          loop
          style={{
            width: '100%',
            display: 'block',
            borderRadius: 'var(--radius-control, 10px)',
            border: '1px solid var(--border-l1, #ffffff12)',
            ...(creative
              ? { maxHeight: 300, objectFit: 'contain' as const, background: 'var(--canvas-bg, #101315)' }
              : {}),
          }}
        />
        <DownloadButton url={asset.url} filename={`${safeName(data.title)}.mp4`} />
        <StudioNodeAction nodeKind={data.kind} assetId={data.assetId} title={data.title} />
        {recentFailure}
      </div>
    )
  }

  if (asset?.type === 'audio' && asset.url) {
    return (
      <div style={{ position: 'relative', padding: 6, borderRadius: 'var(--radius-control, 10px)', border: '1px solid var(--border-l1, #ffffff12)' }}>
        <audio src={asset.url} controls style={{ width: '100%' }} />
        <DownloadButton url={asset.url} filename={`${safeName(data.title)}.mp3`} />
        {recentFailure}
      </div>
    )
  }

  if (asset?.type === 'text') {
    return (
      <div style={{ position: 'relative' }}>
      <div
        className="nodrag nowheel"
        style={{
          maxHeight: 260,
          overflow: 'auto',
          padding: 10,
          borderRadius: 'var(--radius-control, 10px)',
          background: 'var(--canvas-node-bg, #171b1f)',
          border: '1px solid var(--border-l1, #ffffff12)',
          color: 'var(--text-secondary, #b2bbc5)',
          fontSize: 12,
          lineHeight: 1.7,
          whiteSpace: 'pre-wrap',
          userSelect: 'text',
        }}
      >
        {asset.text}
      </div>
        <DownloadButton text={asset.text} filename={`${safeName(data.title)}.txt`} />
        {recentFailure}
      </div>
    )
  }

  // 内容节点（剧本 / 文本）已经写好、但还没有结果时，把内容本身显示出来。
  // 原来这里落到兜底那一行「填写内容或连接上游，生成剧本」——可短剧模板刚落下的
  // 剧本节点里其实已经带着整份分集大纲（题材/受众/看点/画风/分集），用户却看到
  // 一个空盒子加一句"去填写"，会以为模板没生效。
  const authored = data.prompt?.trim()
  if (authored && (data.kind === 'script' || data.kind === 'text')) {
    return (
      <div className="nc-authored-wrap" style={{ position: 'relative' }}>
        <div
          className="nodrag nowheel nc-authored"
          style={{
            maxHeight: 190,
            overflow: 'auto',
            padding: 10,
            borderRadius: 'var(--radius-control, 10px)',
            background: 'var(--canvas-node-bg, #171b1f)',
            border: '1px solid var(--border-l1, #ffffff12)',
            color: 'var(--text-secondary, #b2bbc5)',
            fontSize: 12,
            lineHeight: 1.7,
            whiteSpace: 'pre-wrap',
            userSelect: 'text',
          }}
        >
          {authored}
        </div>
        <div
          style={{
            marginTop: 6,
            fontSize: 11,
            color: 'var(--text-tertiary, #89949f)',
          }}
        >
          内容已经填好，还没有结果
        </div>
      </div>
    )
  }

  if (creative) {
    return (
      <div className="nc-empty" style={{ ...boxStyle, height: 112, gap: 4, padding: '0 12px', textAlign: 'center', alignContent: 'center' }}>
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="4" y="4" width="16" height="16" rx="4" />
          <path d="M12 8v8M8 12h8" />
        </svg>
        <span style={{ fontSize: 12, color: 'var(--text-secondary, #b2bbc5)' }}>还没有作品</span>
        <span style={{ fontSize: 11, color: 'var(--text-tertiary, #89949f)', lineHeight: 1.45 }}>
          点右上角「开始编辑」写提示词，或拖入素材
        </span>
      </div>
    )
  }

  return <div style={boxStyle}>填写内容或连接上游，生成{LABEL[data.kind]}</div>
}

function safeName(title: string) {
  return (title || 'huabu').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60)
}

const boxStyle: React.CSSProperties = {
  height: 150,
  display: 'grid',
  placeItems: 'center',
  border: '1px solid var(--border-l1, #ffffff12)',
  borderRadius: 'var(--radius-md, 12px)',
  background: 'color-mix(in srgb, var(--canvas-bg, #101315) 70%, var(--canvas-node-bg, #171b1f))',
  color: 'var(--text-tertiary, #89949f)',
  fontSize: 13,
}

/**
 * 失败态：沿用 `boxStyle` 的固定 150px 高度，只把布局换成纵向三段。
 *
 * 为什么不用 `minHeight`：卡片高度一变，画布上的连线、分组框、用户记住的位置全跟着动。
 * 原因最多 3 行、动作最多 2 行，剩下的用省略号吃掉（`title` 里有全文，鼠标悬停可读）。
 */
const failedBoxStyle: React.CSSProperties = {
  ...boxStyle,
  position: 'relative',
  height: 150,
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'flex-start',
  justifyContent: 'center',
  gap: 6,
  padding: '12px',
  overflow: 'hidden',
  textAlign: 'left',
  border: `1px solid color-mix(in srgb, ${FAIL_RED} 24%, transparent)`,
  borderRadius: 'var(--radius-control, 10px)',
  background: `color-mix(in srgb, ${FAIL_RED} 6%, var(--canvas-node-bg, #171b1f))`,
}

const failedTitleStyle: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 6,
  color: FAIL_RED_TEXT,
  fontSize: 13,
  fontWeight: 600,
}

const failedReasonStyle: React.CSSProperties = {
  color: 'var(--text-secondary, #b2bbc5)',
  fontSize: 12,
  lineHeight: 1.5,
  wordBreak: 'break-word',
  display: '-webkit-box',
  WebkitLineClamp: 3,
  WebkitBoxOrient: 'vertical',
  overflow: 'hidden',
}

const failedActionStyle: React.CSSProperties = {
  color: 'var(--text-secondary, #b2bbc5)',
  fontSize: 12,
  lineHeight: 1.5,
  wordBreak: 'break-word',
  display: '-webkit-box',
  WebkitLineClamp: 2,
  WebkitBoxOrient: 'vertical',
  overflow: 'hidden',
}

const failedHintStyle: React.CSSProperties = {
  color: 'var(--text-secondary, #b2bbc5)',
  fontSize: 12,
  lineHeight: 1.5,
  wordBreak: 'break-word',
  display: '-webkit-box',
  WebkitLineClamp: 3,
  WebkitBoxOrient: 'vertical',
  overflow: 'hidden',
}

const retryActionsStyle: React.CSSProperties = {
  position: 'absolute',
  top: 10,
  right: 10,
  display: 'flex',
  gap: 6,
}

const retryButtonStyle: React.CSSProperties = {
  flex: '0 0 auto',
  padding: '2px 10px',
  border: `1px solid color-mix(in srgb, ${FAIL_RED} 35%, transparent)`,
  borderRadius: 'var(--radius-control, 10px)',
  background: `color-mix(in srgb, ${FAIL_RED} 8%, var(--canvas-node-bg, #171b1f))`,
  color: FAIL_RED_TEXT,
  fontSize: 11,
  lineHeight: 1.5,
  whiteSpace: 'nowrap',
  cursor: 'pointer',
}

const recentFailureStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 8,
  marginTop: 8,
  padding: '6px 8px',
  border: `1px solid color-mix(in srgb, ${FAIL_RED} 24%, transparent)`,
  borderRadius: 'var(--radius-control, 10px)',
  background: `color-mix(in srgb, ${FAIL_RED} 6%, var(--canvas-node-bg, #171b1f))`,
  color: FAIL_RED_TEXT,
  fontSize: 12,
}

const recentFailureTextStyle: React.CSSProperties = {
  flex: '1 1 auto',
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
}

const recentRetryActionsStyle: React.CSSProperties = {
  display: 'flex',
  flex: '0 0 auto',
  gap: 6,
}

/** 排队中的静止虚线环：与生成中的转圈同尺寸，切换状态时布局不跳 */
const queueRingStyle: React.CSSProperties = {
  width: 18,
  height: 18,
  borderRadius: '50%',
  border: '2px dashed var(--border-l2, #ffffff1c)',
}

const spinnerStyle: React.CSSProperties = {
  width: 18,
  height: 18,
  borderRadius: '50%',
  border: '2px solid var(--border-l2, #ffffff1c)',
  borderTopColor: 'var(--brand, #04caf6)',
}
