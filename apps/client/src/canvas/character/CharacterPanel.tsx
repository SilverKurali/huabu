import type { CanvasNodeData } from '@huabu/shared'
import { useEffect, useMemo, useRef, useState } from 'react'

import { fetchAssetBlob } from '@/api/client'
import { LibraryPicker } from '@/components/LibraryPicker'
import { Select } from '@/components/Select'
import { useCanvasStore } from '@/store/canvas'

import { MAX_TARGET_PROMPT, MAX_TARGET_REFS } from './applyCharacter'
import CharacterShareDialog from './CharacterShareDialog'
import { PromptPanel } from '../nodes/PromptPanel'

import './CharacterPanel.css'

/**
 * 角色卡节点的参数区。
 *
 * 角色卡不新增任何节点字段（契约 §0）：角色名 = `title`，设定正文 = `prompt`，
 * 参考图 = `refAssetIds`，音色 = `voice`。所以这个面板只是**已有字段的一种专门编辑方式**，
 * 下面既有的分镜表 / 字幕 / 配音读到的仍是同一个数据源，不存在第二套角色存储。
 *
 * 三条边界：
 * 1. 参考图只走既有的 `LibraryPicker`，不另造上传入口——否则"素材库"会分裂成两处；
 * 2. 音色是**给配音用的角色音色**，与本节点（image 通道）的生成无关，界面上必须写清；
 * 3. 「应用角色」只写节点、不生成、不扣费，且一次应用只留一条撤销。
 */

/** 设定正文字数按 Unicode 码点计，与解析层/服务端同一口径（emoji 算 1 不算 2） */
function codePointLength(text: string): number {
  return Array.from(text).length
}

/** 目录里所有 audio 模型的音色合并去重：音色跟着供应商走，不同模型可能同名 */
function mergeVoices(
  models: readonly { kind: string; voices?: { id: string; label: string }[] }[],
): { id: string; label: string }[] {
  const seen = new Map<string, string>()
  for (const model of models) {
    if (model.kind !== 'audio') continue
    for (const voice of model.voices ?? []) {
      if (!voice?.id || seen.has(voice.id)) continue
      seen.set(voice.id, voice.label || voice.id)
    }
  }
  return [...seen].map(([id, label]) => ({ id, label }))
}

export interface CharacterPanelProps {
  nodeId: string
  data: CanvasNodeData
}

export function CharacterPanel({ nodeId, data }: CharacterPanelProps) {
  const nodes = useCanvasStore((s) => s.nodes)
  const models = useCanvasStore((s) => s.models)
  const updateNodeData = useCanvasStore((s) => s.updateNodeData)

  const [pickerOpen, setPickerOpen] = useState(false)
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null)
  const [thumbs, setThumbs] = useState<Record<string, string>>({})
  const [thumbErrors, setThumbErrors] = useState<Record<string, boolean>>({})
  const [applying, setApplying] = useState(false)
  const [shareOpen, setShareOpen] = useState(false)

  /** 卸载后迟到的响应不许再写状态 */
  const aliveRef = useRef(true)
  useEffect(() => {
    aliveRef.current = true
    return () => { aliveRef.current = false }
  }, [])

  // 以 store 里的节点为准：节点卡可能还在用上一帧的 props 渲染
  const liveData = nodes.find((node) => node.id === nodeId)?.data ?? data
  const name = liveData.title ?? ''
  const setting = liveData.prompt ?? ''
  const refs = liveData.refAssetIds ?? []
  const voice = liveData.voice ?? ''

  /** 要应用的目标：选中的其它节点。排除自己，否则会把设定写回自己身上 */
  const targets = useMemo(
    () => nodes.filter((node) => node.selected && node.id !== nodeId),
    [nodes, nodeId],
  )

  const voices = useMemo(() => mergeVoices(models), [models])
  const usedChars = codePointLength(setting)
  const overLimit = usedChars > MAX_TARGET_PROMPT
  const refsFull = refs.length >= MAX_TARGET_REFS
  const trimmedName = name.trim()

  /** 参考图缩略图：只为还没取过的那几张拉字节，卸载/移除时释放 */
  useEffect(() => {
    const missing = refs.filter((id) => !thumbs[id] && !thumbErrors[id])
    if (missing.length === 0) return
    let cancelled = false
    void (async () => {
      for (const id of missing) {
        try {
          const url = await fetchAssetBlob(id)
          if (cancelled || !aliveRef.current) {
            URL.revokeObjectURL(url)
            return
          }
          setThumbs((current) => ({ ...current, [id]: url }))
        } catch {
          if (cancelled || !aliveRef.current) return
          // 取不到就说取不到：留个占位，不要让整块面板空着
          setThumbErrors((current) => ({ ...current, [id]: true }))
        }
      }
    })()
    return () => { cancelled = true }
  }, [refs, thumbs, thumbErrors])

  /** 移出参考图列表的 id，它们的 blob URL 必须释放（否则每换一次图就漏一个） */
  useEffect(() => {
    const live = new Set(refs)
    const dropped = Object.keys(thumbs).filter((id) => !live.has(id))
    if (dropped.length === 0) return
    for (const id of dropped) URL.revokeObjectURL(thumbs[id])
    setThumbs((current) => {
      const next = { ...current }
      for (const id of dropped) delete next[id]
      return next
    })
  }, [refs, thumbs])

  // 卸载时把所有还活着的 blob URL 收掉
  useEffect(() => () => {
    setThumbs((current) => {
      for (const url of Object.values(current)) URL.revokeObjectURL(url)
      return {}
    })
  }, [])

  const applyReason = !trimmedName
    ? '先给这个角色起个名字，应用时要用它标记设定段落'
    : targets.length === 0
      ? '先在图选要套用这个角色的节点（图片 / 视频 / 音频），再点应用'
      : ''

  async function apply() {
    if (applyReason || applying) return
    setApplying(true)
    try {
      const result = useCanvasStore.getState().applyCharacter(nodeId)
      if (!aliveRef.current) return
      if (result.message) {
        setNotice({ tone: 'error', text: result.message })
        return
      }
      const skipped = result.skipped
        .map((item) => `${item.title}：${item.reason}`)
        .join('；')
      const headText = `已应用到 ${result.applied} 个节点`
      setNotice(
        result.applied === 0
          ? { tone: 'error', text: skipped ? `没有应用任何节点。${skipped}` : '没有应用任何节点' }
          : { tone: 'ok', text: skipped ? `${headText}；跳过 ${skipped}` : headText },
      )
    } finally {
      if (aliveRef.current) setApplying(false)
    }
  }

  function addRef(assetId: string) {
    if (refsFull) return
    if (refs.includes(assetId)) {
      setPickerOpen(false)
      setNotice({ tone: 'error', text: '这张图已经在这个角色上了' })
      return
    }
    updateNodeData(nodeId, { refAssetIds: [...refs, assetId] })
    setPickerOpen(false)
    setNotice(null)
  }

  function removeRef(assetId: string) {
    updateNodeData(nodeId, { refAssetIds: refs.filter((id) => id !== assetId) })
    setNotice(null)
  }

  return (
    <div className="cp-panel nodrag nopan">
      <label className="cp-field">
        <span className="cp-label">角色名</span>
        <input
          className="cp-input"
          data-testid="cp-name"
          aria-label="角色名"
          value={name}
          placeholder="例如：小满"
          onChange={(event) => updateNodeData(nodeId, { title: event.target.value })}
        />
      </label>

      <label className="cp-field">
        <span className="cp-label">
          设定正文
          <span className={overLimit ? 'cp-count cp-count--over' : 'cp-count'} data-testid="cp-count">
            已用 {usedChars} / {MAX_TARGET_PROMPT}
          </span>
        </span>
        <textarea
          className="cp-input"
          data-testid="cp-setting"
          aria-label="角色设定正文"
          value={setting}
          rows={4}
          placeholder={'外貌、服装、性格、口头禅……\n这段文字应用时会追加到目标节点的提示词里'}
          onChange={(event) => updateNodeData(nodeId, { prompt: event.target.value })}
        />
      </label>
      {overLimit && (
        <div className="cp-hint cp-hint--warn" role="alert" data-testid="cp-over-limit">
          设定已超过 {MAX_TARGET_PROMPT} 字，应用时会被目标节点的提示词上限挡住，请先删减
        </div>
      )}

      <div className="cp-field">
        <span className="cp-label">
          参考图
          <span className="cp-dim">
            {refs.length} / {MAX_TARGET_REFS}
          </span>
        </span>
        {refs.length > 0 && (
          <ul className="cp-refs" data-testid="cp-refs">
            {refs.map((id) => (
              <li key={id} className="cp-ref">
                {thumbs[id] ? (
                  <img className="cp-thumb" src={thumbs[id]} alt="角色参考图" />
                ) : (
                  <span className="cp-thumb cp-thumb--empty">
                    {thumbErrors[id] ? '加载失败' : '…'}
                  </span>
                )}
                <button
                  type="button"
                  className="cp-ref-remove"
                  data-testid={`cp-ref-remove-${id}`}
                  aria-label="移除这张参考图"
                  onClick={() => removeRef(id)}
                >
                  ×
                </button>
              </li>
            ))}
          </ul>
        )}
        <button
          type="button"
          className="cp-btn"
          data-testid="cp-add-ref"
          disabled={refsFull}
          title={refsFull ? `最多 ${MAX_TARGET_REFS} 张参考图` : '从素材库选一张或上传'}
          onClick={() => setPickerOpen(true)}
        >
          {refsFull ? `已达 ${MAX_TARGET_REFS} 张上限` : '添加参考图'}
        </button>
      </div>

      <label className="cp-field">
        <span className="cp-label">
          角色音色
          <span className="cp-dim">给配音用，与本节点生成无关</span>
        </span>
        <Select
          className="cp-input"
          testId="cp-voice"
          ariaLabel="角色音色"
          value={voice ?? ''}
          onChange={(next) => updateNodeData(nodeId, { voice: next || undefined })}
          options={[
            { value: '', label: '不设音色' },
            ...(voice && !voices.some((item) => item.id === voice)
              ? [{ value: voice, label: `${voice}（当前目录里没有）` }]
              : []),
            ...voices.map((item) => ({ value: item.id, label: item.label })),
          ]}
        />
        {voices.length === 0 && (
          <span className="cp-dim">后台还没有启用带音色的音频模型</span>
        )}
      </label>

      <div className="cp-row">
        <button
          type="button"
          className="cp-btn cp-btn--primary"
          data-testid="cp-apply"
          disabled={Boolean(applyReason) || applying}
          title={applyReason || '把设定与参考图写进选中的节点（不生成、不扣费）'}
          onClick={() => void apply()}
        >
          {applying ? '应用中…' : `应用到所选节点${targets.length ? `（${targets.length}）` : ''}`}
        </button>
        {applyReason && <span className="cp-reason" data-testid="cp-apply-reason">{applyReason}</span>}
      </div>

      {notice && (
        <div
          className={notice.tone === 'ok' ? 'cp-notice' : 'cp-notice cp-notice--error'}
          data-testid="cp-notice"
          role={notice.tone === 'ok' ? 'status' : 'alert'}
        >
          {notice.text}
        </div>
      )}

      <p className="cp-foot">
        参考图与设定<strong>有助于</strong>保持一致，实际效果取决于模型；应用角色不生成、不扣费。
        把角色卡放进分镜分组会被分镜表跳过（镜头只认图片 / 视频 / 音频节点）。
      </p>

      <div className="cp-row">
        <button
          type="button"
          className="cp-btn"
          data-testid="cp-share"
          title="把这个角色发布到角色社区，可设付费与收入分配"
          onClick={() => setShareOpen(true)}
        >
          分享到社区
        </button>
      </div>

      <PromptPanel nodeId={nodeId} data={liveData} />

      {pickerOpen && (
        <LibraryPicker
          kind="image"
          onPick={(assetId) => addRef(assetId)}
          onClose={() => setPickerOpen(false)}
        />
      )}

      {shareOpen && (
        <CharacterShareDialog
          source={{ name, setting, refAssetIds: refs, voice }}
          onClose={() => setShareOpen(false)}
        />
      )}
    </div>
  )
}
