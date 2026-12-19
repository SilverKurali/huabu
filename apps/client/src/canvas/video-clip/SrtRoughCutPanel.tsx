import { useState } from 'react'

import { serverTimestampMs, type LibraryItem } from '@/api/client'

import { clipOperationBlocks, type ClipOperation } from './clipOperation'
import type { ClipSaveStatus } from './clipVideo'
import {
  confirmedRoughCutItems,
  formatRoughCutTime,
  type SrtRoughCutItem,
} from './srtRoughCut'

/** 候选素材的创建时间：服务端时间戳统一按 UTC 解析后再换成本地时间显示。 */
function formatServerTime(value: string): string {
  const ms = serverTimestampMs(value)
  return ms === undefined ? value : new Date(ms).toLocaleString('zh-CN', { hour12: false })
}

const STATUS_LABEL: Record<ClipSaveStatus, string> = {
  saved: '已保存为新素材和节点',
  busy: '暂时不可保存',
  rejected: '保存被拒绝',
  'not-inserted': '已进素材中心，但未加入画布',
  aborted: '已中止',
  unknown: '结果未知',
}

/** 一段"结果未知"的对账进度，只在那一段下面显示。 */
export type ReconcileState =
  | { status: 'searching' }
  | { status: 'found'; candidates: LibraryItem[] }
  | { status: 'failed'; message: string }

/**
 * 解决一段悬而未决的片段：
 *  - `search`：结果未知 → 去素材中心找疑似的新素材；
 *  - `insert`：把素材中心里已有的素材认领进画布（对账认出来的，或 not-inserted 的那一段）；
 *  - `dismiss`：用户确认那段没有生成，允许重新采用。
 */
export type SrtResolveAction = 'search' | 'insert' | 'dismiss'

interface SrtRoughCutPanelProps {
  items: readonly SrtRoughCutItem[]
  operation: ClipOperation | null
  adoptionBlockReason: string | null
  filmBlockReason: string | null
  reconcile?: Readonly<Record<string, ReconcileState>>
  onMove: (id: string, direction: -1 | 1) => void
  onSetRemoved: (id: string, removed: boolean) => void
  onAdopt: () => void
  onFilm: () => void
  onResolve: (id: string, action: SrtResolveAction, assetId?: string) => void
}

export function SrtRoughCutPanel({
  items,
  operation,
  adoptionBlockReason,
  filmBlockReason,
  reconcile = {},
  onMove,
  onSetRemoved,
  onAdopt,
  onFilm,
  onResolve,
}: SrtRoughCutPanelProps) {
  const [orderAnnouncement, setOrderAnnouncement] = useState('')
  const confirmed = confirmedRoughCutItems(items)
  const removed = items.filter((item) => item.removed)
  const editingBlocked = operation !== null
  const resolvingBlocked = clipOperationBlocks(operation, 'claim')
  const filmOpening = operation === 'film'

  function move(id: string, direction: -1 | 1, index: number) {
    onMove(id, direction)
    setOrderAnnouncement(`已${direction < 0 ? '上移' : '下移'}第 ${index + 1} 段，确认顺序已更新`)
  }

  return (
    <section className="vc-srt" aria-label="SRT AI 粗剪方案">
      <p className="vc-srt-warning">
        当前使用 FFmpeg -c copy 无损快剪，实际切点受关键帧影响；SRT 显示时间不等于编码级精确切点。
        仅依据字幕文本分组，不烧录字幕，也不代表理解视觉内容。
      </p>
      <p className="vc-srt-help">
        生成方案会把完整的字幕文本和剪辑描述发送给所选的文本模型；字幕只用来挑选要保留的条目。
      </p>
      <p className="vc-srt-help">
        删除只影响本次确认顺序；已经创建的新素材和节点不会删除。组间可重排，未出现的 cue 不保留。
        重新生成方案时，字幕与时间完全相同的段会沿用已有的保存记录，不会重复采用。
      </p>
      <p role="status" className="vc-visually-hidden">{orderAnnouncement}</p>

      {confirmed.length > 0 && (
        <ol className="vc-srt-list" role="list">
          {confirmed.map((item, index) => {
            const { segment } = item
            const state = reconcile[item.id]
            return (
              <li className="vc-srt-item" key={item.id} data-testid="srt-rough-cut-item">
                <div className="vc-srt-item-head">
                  <strong>
                    第 {index + 1} 段 · <span>{`${formatRoughCutTime(segment.start_ms, segment.start)}–${formatRoughCutTime(segment.end_ms, segment.end)}`}</span>
                  </strong>
                  <div className="vc-srt-item-actions">
                    <button
                      type="button"
                      className="vc-btn vc-btn--quiet"
                      disabled={editingBlocked || index === 0}
                      onClick={() => move(item.id, -1, index)}
                    >
                      上移第 {index + 1} 段
                    </button>
                    <button
                      type="button"
                      className="vc-btn vc-btn--quiet"
                      disabled={editingBlocked || index === confirmed.length - 1}
                      onClick={() => move(item.id, 1, index)}
                    >
                      下移第 {index + 1} 段
                    </button>
                    <button
                      type="button"
                      className="vc-btn vc-btn--quiet"
                      disabled={editingBlocked}
                      onClick={() => onSetRemoved(item.id, true)}
                    >
                      删除第 {index + 1} 段
                    </button>
                  </div>
                </div>
                <p className="vc-srt-reason">{segment.reason || segment.note}</p>
                {segment.cues && segment.cues.length > 0 && (
                  <ul className="vc-srt-cues" role="list" aria-label={`第 ${index + 1} 段字幕`}>
                    {segment.cues.map((cue) => <li key={cue.cueId}>{cue.text}</li>)}
                  </ul>
                )}
                {item.save && (
                  <p className={`vc-srt-save vc-srt-save--${item.save.status}`} data-testid="srt-rough-cut-save-status">
                    {STATUS_LABEL[item.save.status]}：<span>{item.save.message}</span>
                  </p>
                )}

                {item.save?.status === 'unknown' && (
                  <div className="vc-srt-reconcile" data-testid="srt-rough-cut-reconcile">
                    {state?.status === 'searching' && (
                      <p className="vc-srt-help">正在素材中心里查找这段时间新建的剪辑…</p>
                    )}
                    {state?.status === 'failed' && (
                      <p className="vc-srt-block">对账没有完成：{state.message}。可以再试一次。</p>
                    )}
                    {state?.status === 'found' && state.candidates.length > 0 && (
                      <>
                        <p className="vc-srt-help">
                          素材中心里有 {state.candidates.length} 个疑似这段剪辑的新素材，请核对名称与时间后再认领：
                        </p>
                        <ul role="list" className="vc-srt-candidates">
                          {state.candidates.map((asset) => (
                            <li key={asset.id}>
                              <span>
                                {asset.label} · {formatServerTime(asset.created_at)}
                              </span>
                              <button
                                type="button"
                                className="vc-btn vc-btn--quiet"
                                disabled={resolvingBlocked}
                                onClick={() => onResolve(item.id, 'insert', asset.id)}
                              >
                                就是这段，加入画布
                              </button>
                            </li>
                          ))}
                        </ul>
                      </>
                    )}
                    {state?.status === 'found' && state.candidates.length === 0 && (
                      <p className="vc-srt-help">没有找到疑似这段剪辑的新素材。</p>
                    )}
                    {(!state || state.status === 'failed') && (
                      <button
                        type="button"
                        className="vc-btn vc-btn--quiet"
                        disabled={resolvingBlocked}
                        onClick={() => onResolve(item.id, 'search')}
                      >
                        对账：去素材中心查找
                      </button>
                    )}
                    {state && state.status !== 'searching' && (
                      <button
                        type="button"
                        className="vc-btn vc-btn--quiet"
                        disabled={resolvingBlocked}
                        onClick={() => onResolve(item.id, 'dismiss')}
                      >
                        确认没有生成，重新采用
                      </button>
                    )}
                  </div>
                )}

                {item.save?.status === 'not-inserted' && item.save.assetId && (
                  <button
                    type="button"
                    className="vc-btn vc-btn--quiet"
                    disabled={resolvingBlocked}
                    onClick={() => onResolve(item.id, 'insert', item.save!.assetId)}
                  >
                    加入画布（素材已在素材中心）
                  </button>
                )}
              </li>
            )
          })}
        </ol>
      )}

      {removed.length > 0 && (
        <div className="vc-srt-removed">
          <h3>已删除的段</h3>
          <ul role="list">
            {removed.map((item) => (
              <li key={item.id}>
                <span>{item.segment.reason || item.segment.note}</span>
                <button
                  type="button"
                  className="vc-btn vc-btn--quiet"
                  disabled={editingBlocked}
                  onClick={() => onSetRemoved(item.id, false)}
                >
                  恢复「{item.segment.reason || item.segment.note}」
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="vc-srt-submit">
        <button
          type="button"
          className="vc-btn vc-btn--primary"
          disabled={editingBlocked || adoptionBlockReason !== null}
          onClick={onAdopt}
          data-testid="video-clip-srt-adopt"
        >
          {operation === 'adopt' ? '采用中…' : '批量采用为新素材和节点'}
        </button>
        {adoptionBlockReason && adoptionBlockReason !== filmBlockReason && <p className="vc-srt-block">{adoptionBlockReason}</p>}
        <button
          type="button"
          className="vc-btn vc-btn--quiet"
          disabled={editingBlocked || filmBlockReason !== null}
          onClick={onFilm}
          data-testid="video-clip-srt-film"
        >
          {filmOpening ? '正在送入…' : '送入 FilmCraft'}
        </button>
        {filmBlockReason && <p className="vc-srt-block">{filmBlockReason}</p>}
        <p className="vc-srt-help">只打开 FilmCraft 并带入有序素材，不自动导出成片。</p>
      </div>
    </section>
  )
}
