import { useEffect, useRef, useState } from 'react'

import { fetchAssetBlob, validateAssets } from '@/api/client'
import { LibraryPicker } from '@/components/LibraryPicker'
import { isSameBinding, type CanvasBinding } from '@/store/canvas'

import './StoryboardDialog.css'

/**
 * 「分镜创作」里的**可选角色参考图**。
 *
 * 一张共用图绑定本批全部图片镜头：这里只负责"选哪张、能不能用、预览长什么样"，
 * 既不生成也不扣费，更不把名字拼进 prompt 冒充参考 —— 真正的引用由 planner 写进
 * 每个图片节点的 `params.ref_asset_ids`。
 *
 * 异步只有三条来源，各自有独立的序号：
 * 1. 素材归属校验（`validateAssets`）：A/B 乱序返回只认最新一次选择；
 * 2. 预览 blob（`fetchAssetBlob`）：换图/移除/关闭/迟到都释放，绝不泄漏；
 * 3. 素材库选择器：每次打开一个独立实例，旧实例迟到的 `onPick` / `onClose`
 *    既不能认领旧上传，也不能关掉用户新开的选择器。
 *
 * 此外每个 `await` 之后都重新比对画布绑定：切画布、换账号、同一账号重新登录
 * （A→B→A）都会让这张图的归属结论失效，宁可让用户重选，也不把旧结论写进画布。
 */
export type ReferenceStatus = 'checking' | 'ok' | 'missing' | 'wrong-kind' | 'error'

export interface ReferenceSelection {
  id: string
  label: string
  status: ReferenceStatus
}

export interface StoryboardReferenceProps {
  /** AI 确认/调用、本地替换确认、提交插入期间冻结：不能打开/更换/移除 */
  frozen: boolean
  /** 打开向导时绑定的画布/会话；每次 await 之后重新比对 */
  binding: CanvasBinding | null
  /** 每次选择变化回调（null = 没选）；父窗口据此生成 form 与禁用插入 */
  onChange: (next: ReferenceSelection | null) => void
  /** 素材库 portal 打开状态：父窗口据此暂停焦点守卫与 Esc */
  onPickerOpenChange: (open: boolean) => void
}

const REASON: Record<'missing' | 'wrong-kind' | 'error', string> = {
  missing: '这张素材已不存在或不属于当前账号，请重新选择',
  'wrong-kind': '只能选图片素材（音频/视频不能当角色参考图）',
  error: '无法确认素材归属，请稍后重试',
}

const STATUS_TEXT: Record<ReferenceStatus, string> = {
  checking: '正在校验这张图…',
  ok: '已选择',
  missing: '素材不可用',
  'wrong-kind': '类型不支持',
  error: '校验失败',
}

/** 折叠文案：说清"能做什么、不能承诺什么"，不叫角色锁定 */
const HINT = '参考图有助于保持角色外观，实际效果取决于模型；选择与校验不生成、不扣费，上传的图片会保留在素材库。'

const BINDING_LOST = '选择角色参考图期间画布或账号已变化，请重新选择'

/**
 * 本机 token 原文。
 *
 * `isSameBinding` 只比服务器 + 用户 + 世代：同一 subject 的 token 在别的标签页被
 * 轮换时，任何 epoch 都不会变，旧请求照样"看起来还在同一会话"。R3 的 AI 拆镜
 * 已经额外比对 token 原文，这里沿用同一口径（不改全局 CanvasBinding 协议）。
 */
function readToken(): string | null {
  try {
    return localStorage.getItem('huabu_token')
  } catch {
    return null
  }
}

export function StoryboardReference({
  frozen,
  binding,
  onChange,
  onPickerOpenChange,
}: StoryboardReferenceProps) {
  const [selection, setSelection] = useState<ReferenceSelection | null>(null)
  const [error, setError] = useState('')
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const [previewFailed, setPreviewFailed] = useState(false)
  /** 当前打开的选择器实例（null = 没开）；每次打开都换新 id */
  const [pickerId, setPickerId] = useState<number | null>(null)

  const aliveRef = useRef(true)
  /** 选择/移除序号：A/B 乱序只认最新一次 */
  const assetSeq = useRef(0)
  /** 作废在飞操作（移除、卸载）的序号 */
  const opSeq = useRef(0)
  /** 预览序号：迟到的 blob 不能盖住后一次选择 */
  const previewSeq = useRef(0)
  const blobRef = useRef<string | null>(null)
  const pickerSeq = useRef(0)
  const pickerIdRef = useRef<number | null>(null)
  const pickerBindRef = useRef<{
    token: number
    bind: CanvasBinding | null
    tokenAtStart: string | null
  } | null>(null)
  const bindingRef = useRef(binding)
  const onChangeRef = useRef(onChange)
  const onPickerOpenChangeRef = useRef(onPickerOpenChange)

  useEffect(() => { bindingRef.current = binding }, [binding])
  useEffect(() => { onChangeRef.current = onChange }, [onChange])
  useEffect(() => { onPickerOpenChangeRef.current = onPickerOpenChange }, [onPickerOpenChange])

  /** 释放当前预览 blob：换图、移除、关闭、迟到结果统一走这里 */
  function releasePreview() {
    previewSeq.current += 1
    const url = blobRef.current
    blobRef.current = null
    setPreviewUrl(null)
    if (url) URL.revokeObjectURL(url)
  }

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      assetSeq.current += 1
      opSeq.current += 1
      pickerIdRef.current = null
      pickerBindRef.current = null
      const url = blobRef.current
      blobRef.current = null
      if (url) URL.revokeObjectURL(url)
    }
  }, [])

  function publish(next: ReferenceSelection | null) {
    setSelection(next)
    onChangeRef.current(next)
  }

  async function loadPreview(id: string, label: string) {
    const seq = ++previewSeq.current
    const op = opSeq.current
    const bind = bindingRef.current
    const tokenAtStart = readToken()
    let url: string | null = null
    try {
      url = await fetchAssetBlob(id)
    } catch {
      url = null
    }
    if (!aliveRef.current || seq !== previewSeq.current || op !== opSeq.current) {
      if (url) URL.revokeObjectURL(url)
      return
    }
    // 预览 blob 是异步最后一段：画布/账号/本机 token 任一变了，这张图只许释放，
    // 绝不许画出来；同时把参考图明确标成不可用，不能退回"没选图"。
    if (readToken() !== tokenAtStart || !bind || !isSameBinding(bind)) {
      if (url) URL.revokeObjectURL(url)
      publish({ id, label, status: 'error' })
      setError(BINDING_LOST)
      return
    }
    if (!url) {
      setPreviewFailed(true)
      return
    }
    const previous = blobRef.current
    blobRef.current = url
    setPreviewUrl(url)
    setPreviewFailed(false)
    if (previous) URL.revokeObjectURL(previous)
  }

  async function checkAsset(id: string, label: string) {
    const seq = ++assetSeq.current
    const op = opSeq.current
    const bind = bindingRef.current
    const tokenAtStart = readToken()
    publish({ id, label, status: 'checking' })
    setError('')
    setPreviewFailed(false)
    // 校验中的节点绝不挂着上一张图冒充新选择
    releasePreview()

    let status: ReferenceStatus
    try {
      const found = await validateAssets([id])
      const hit = found.find((asset) => asset && asset.id === id)
      if (!hit) status = 'missing'
      else if (hit.kind !== 'image') status = 'wrong-kind'
      else status = 'ok'
    } catch {
      status = 'error'
    }

    // 旧选择 / 已移除 / 已卸载：结论一律不落地
    if (!aliveRef.current || seq !== assetSeq.current || op !== opSeq.current) return
    // 换过画布/账号/本机 token：这张图的归属结论对当前上下文无效。
    // 明确标成"不可用"而不是清空 —— 清空会被父窗口当成"用户没选图"而放行无图插入。
    if (readToken() !== tokenAtStart || !bind || !isSameBinding(bind)) {
      publish({ id, label, status: 'error' })
      setError(BINDING_LOST)
      return
    }

    publish({ id, label, status })
    setError(status === 'ok' ? '' : REASON[status])
    if (status === 'ok') void loadPreview(id, label)
  }

  /** 每次打开都分配独立实例 id，并记下这一刻的作废序号与画布绑定 */
  function openPicker() {
    if (frozen) return
    const instance = ++pickerSeq.current
    pickerIdRef.current = instance
    pickerBindRef.current = {
      token: opSeq.current,
      bind: bindingRef.current,
      tokenAtStart: readToken(),
    }
    setPickerId(instance)
    onPickerOpenChangeRef.current(true)
  }

  /** 只允许关闭"当前这个"实例：旧实例迟到的 onClose 不能关掉新选择器 */
  function closePicker(instance?: number) {
    if (instance !== undefined && instance !== pickerIdRef.current) return
    pickerIdRef.current = null
    pickerBindRef.current = null
    setPickerId(null)
    onPickerOpenChangeRef.current(false)
  }

  /**
   * 素材库回调：实例 id、打开时的作废序号、打开时的画布绑定三者都对得上才算数。
   *
   * 先"消费"实例再开始校验：LibraryPicker 会在 onPick 之后紧接着调用同一个实例的
   * onClose，那个 onClose 必须变成空操作，否则刚发起的合法校验会被自己关掉。
   */
  function handlePick(instance: number, id: string, label: string) {
    if (instance !== pickerIdRef.current) return
    const opened = pickerBindRef.current
    closePicker(instance)
    if (!opened) return
    if (opened.token !== opSeq.current) return
    if (readToken() !== opened.tokenAtStart || !opened.bind || !isSameBinding(opened.bind)) {
      // 这一选属于别的会话：先把上一张图的在飞操作与预览一起作废，
      // 再发布"新选择不可用"。否则旧图的 blob 会顶着新名字继续显示。
      assetSeq.current += 1
      opSeq.current += 1
      setPreviewFailed(false)
      releasePreview()
      publish({ id, label, status: 'error' })
      setError(BINDING_LOST)
      return
    }
    void checkAsset(id, label)
  }

  function remove() {
    if (frozen) return
    assetSeq.current += 1
    opSeq.current += 1
    releasePreview()
    setError('')
    setPreviewFailed(false)
    publish(null)
  }

  const busy = selection?.status === 'checking'

  return (
    <div className="storyboard-field storyboard-reference" data-testid="storyboard-reference">
      <div className="storyboard-label">
        角色参考图（可选）
        <span className="storyboard-dim"> 一张共用图 · 绑定本批全部图片镜头</span>
      </div>

      <div className="storyboard-ref-row">
        {selection ? (
          <>
            <div className="storyboard-ref-thumb">
              {previewUrl ? (
                <img
                  data-testid="storyboard-reference-preview"
                  className="storyboard-ref-img"
                  src={previewUrl}
                  alt=""
                />
              ) : previewFailed ? (
                <span data-testid="storyboard-reference-preview-failed" className="storyboard-ref-missing">
                  预览不可用
                </span>
              ) : (
                <span className="storyboard-ref-missing">{busy ? '校验中…' : '预览不可用'}</span>
              )}
            </div>
            <div className="storyboard-ref-meta">
              <span data-testid="storyboard-reference-name" className="storyboard-ref-name" title={selection.label}>
                {selection.label}
              </span>
              <span data-testid="storyboard-reference-status" className="storyboard-dim">
                {STATUS_TEXT[selection.status]}
              </span>
            </div>
            <button
              type="button"
              data-testid="storyboard-reference-open"
              className="storyboard-chip"
              disabled={frozen}
              onClick={openPicker}
            >
              更换
            </button>
            <button
              type="button"
              data-testid="storyboard-reference-remove"
              className="storyboard-chip"
              disabled={frozen}
              onClick={remove}
            >
              移除
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              data-testid="storyboard-reference-open"
              className="storyboard-chip"
              disabled={frozen}
              onClick={openPicker}
            >
              从素材库选择 / 上传
            </button>
            <span data-testid="storyboard-reference-status" className="storyboard-dim">
              还没有选择（按原来的无图模式生成）
            </span>
          </>
        )}
      </div>

      {error && (
        <div role="alert" data-testid="storyboard-reference-error" className="storyboard-error" style={{ marginTop: 6 }}>
          {error}
        </div>
      )}

      <div className="storyboard-dim storyboard-ref-hint">{HINT}</div>

      {pickerId !== null && (
        <LibraryPicker
          kind="image"
          onPick={(id, label) => handlePick(pickerId, id, label)}
          onClose={() => closePicker(pickerId)}
        />
      )}
    </div>
  )
}
