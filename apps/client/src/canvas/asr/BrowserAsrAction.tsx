import { useEffect, useRef, useState } from 'react'

import { fetchAssetBlobData } from '@/api/client'
import { clearNodeFailure, setNodeFailure } from '@/canvas/nodeFailure'
import { useCanvasStore } from '@/store/canvas'

import {
  BrowserAsrFailureError,
  describeBrowserAsrError,
  isBrowserAudioAsrSupported,
  transcribeBrowserAudio,
  type BrowserAsrFailure,
} from './browserAsr'
import { downloadTranscript, saveTranscript, type SaveTranscriptResult } from './saveTranscript'
import './BrowserAsrAction.css'

/**
 * 本地识别入口（浏览器原生 `SpeechRecognition`，不花钱、不碰密钥）。
 *
 * 能力闸门在最外层：`isBrowserAudioAsrSupported()` 为 false 时**整块 return null**。
 * 为什么不是"渲染一个灰按钮"：灰按钮读起来是"这个功能坏了"，不渲染读起来是"这里没有这个功能"，
 * 后者才是事实 —— 这个运行时确实没有可用的语音识别服务。理由写在这里，别再改成 disabled。
 *
 * 四种状态：未开始 / 识别中（可取消）/ 成功（存成素材 + 复制 + 下载）/ 失败（诚实文案）。
 * 取消必须真的打断底层识别（`AbortController` → `asr.destroy()` → 原生 `abort()`），
 * 只把转圈藏起来等于把识别会话和音频轨道留在后台跑。
 */

type Phase = 'idle' | 'running' | 'done' | 'failed'

/**
 * 落盘状态。成功分两种：`asset`（已存成服务端素材、节点拿得到 `assetId`）、
 * `local`（没存上，只在本机，`error` 是原因）。两种都保住文字。
 */
type SaveState =
  | { status: 'idle' }
  | { status: 'saving' }
  /** `persisted` = 指针有没有真的落盘（`flushSave` 成功）。false 时界面要如实说。 */
  | { status: 'asset'; assetId: string; persisted: boolean }
  | { status: 'local'; path?: string; error: string }
  | { status: 'failed'; error: string }

export interface BrowserAsrActionProps {
  /** 要识别的音频资产 id（来自节点已选素材或上游连线）。 */
  assetId?: string
  /** 只用于给下载文件起名，缺省走 `转写结果.txt`。 */
  assetName?: string
  /** 宿主节点 id：存成素材后把 `assetId` 写回这个节点。缺省则不写。 */
  nodeId?: string
}

/** 把任意异常收敛成"能显示给人看"的一条。 */
function toFailure(error: unknown): BrowserAsrFailure {
  if (error instanceof BrowserAsrFailureError) {
    return { code: error.code, message: error.message, retryable: error.retryable }
  }
  const message = error instanceof Error && error.message.trim() ? error.message.trim() : ''
  return message
    ? { code: 'unknown', message, retryable: true }
    : describeBrowserAsrError('unknown')
}

export function BrowserAsrAction({ assetId, assetName, nodeId }: BrowserAsrActionProps) {
  // 能力闸门：不支持就整块不存在（见文件头注释里对"灰按钮"的解释）。
  if (!isBrowserAudioAsrSupported()) return null
  return <BrowserAsrPanel assetId={assetId} assetName={assetName} nodeId={nodeId} />
}

function BrowserAsrPanel({ assetId, assetName, nodeId }: BrowserAsrActionProps) {
  const [phase, setPhase] = useState<Phase>('idle')
  const [text, setText] = useState('')
  const [failure, setFailure] = useState<BrowserAsrFailure | null>(null)
  const [notice, setNotice] = useState('')
  const [save, setSave] = useState<SaveState>({ status: 'idle' })
  const abortRef = useRef<AbortController | null>(null)
  const urlRef = useRef<string | null>(null)
  const mountedRef = useRef(true)

  /** 释放这次识别用到的 object URL（音频字节本身不需要留存）。 */
  function releaseUrl() {
    if (!urlRef.current) return
    URL.revokeObjectURL(urlRef.current)
    urlRef.current = null
  }

  // 卸载时先取消识别再回收 URL：组件没了还让识别会话活着就是泄漏。
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      abortRef.current?.abort()
      abortRef.current = null
      releaseUrl()
    }
  }, [])

  function filenameOption() {
    return assetName ? `${assetName}-转写` : undefined
  }

  /**
   * 落盘并把结果写回节点 —— 与服务端识别那条路**落在同一个字段**上：
   * `TranscribePanel` 的付费成功分支写的是
   * `{ status: 'succeeded', assetId: task.asset_id, taskId: undefined }`，
   * 这里写同样三个字段，所以 `inputs.ts` 收集到的 `referenceIds`、
   * `NodeBody` 渲染的正文、下游取到的内容全都走同一条既有路径，没有新 schema。
   *
   * `saveTranscript` 在"上传失败"时不抛错而是返回 `mode: 'local'`，
   * 所以这里的 catch 只覆盖"连本机下载都没成"的极端情况 —— 那种情况下仍保留文字。
   */
  async function commit(value: string) {
    setSave({ status: 'saving' })
    let saved: SaveTranscriptResult
    try {
      saved = await saveTranscript(value, { filename: filenameOption() })
    } catch (error) {
      if (!mountedRef.current) return
      setSave({
        status: 'failed',
        error: error instanceof Error && error.message.trim() ? error.message.trim() : '保存失败',
      })
      return
    }
    if (!mountedRef.current) return
    if (saved.mode === 'asset') {
      const store = useCanvasStore.getState()
      let persisted = true
      if (nodeId) {
        store.updateNodeData(nodeId, {
          status: 'succeeded',
          assetId: saved.assetId,
          taskId: undefined,
        })
        /**
         * 指针只落在内存里时，用户在这一个 autosave 防抖窗口内关掉标签页就会留下
         * "素材在服务端、节点指不到它"的孤儿 —— 从用户视角就是"转写没了"。
         * 所以写完立刻主动落一次盘，而不是等防抖。
         *
         * `flushSave()` 在保存没真正成功时会**抛错**（见 `store/canvas.ts` 的实现），
         * 所以必须包起来：既不制造未处理的 rejection，也不静默吞掉。
         * 失败时**不回滚 `assetId`** —— 素材确实存在，抹掉指针只会再造一个孤儿；
         * 也不许说"存好了" —— 界面上如实写"画布还没保存上"。
         */
        try {
          await store.flushSave()
        } catch {
          persisted = false
        }
      }
      if (!mountedRef.current) return
      setSave({ status: 'asset', assetId: saved.assetId, persisted })
      return
    }
    setSave({ status: 'local', path: saved.path, error: saved.uploadError ?? '没有存成素材' })
  }

  async function start() {
    if (!assetId || phase === 'running') return
    const controller = new AbortController()
    abortRef.current = controller
    setPhase('running')
    setFailure(null)
    if (nodeId) clearNodeFailure(nodeId)
    setNotice('')
    setText('')
    setSave({ status: 'idle' })
    try {
      const asset = await fetchAssetBlobData(assetId, { signal: controller.signal })
      if (controller.signal.aborted) return
      const url = URL.createObjectURL(asset.blob)
      urlRef.current = url
      const result = await transcribeBrowserAudio(url, { signal: controller.signal })
      if (!mountedRef.current || controller.signal.aborted) return
      setText(result)
      setPhase('done')
      // 识别一出来就落盘：用户不需要再点一次"保存"，也就不会出现"忘了保存"的窗口。
      void commit(result)
    } catch (error) {
      if (!mountedRef.current) return
      // 取消不是失败：回到未开始，不弹错误、不写失败文案。
      if (error instanceof DOMException && error.name === 'AbortError') {
        setPhase('idle')
        return
      }
      const failure = toFailure(error)
      setFailure(failure)
      setPhase('failed')
      // 不碰节点状态（识别失败时节点仍该是 idle，正文还在面板里），
      // 只把原因挂上去：面板一收，用户就只剩节点上那块地方可看
      if (nodeId) setNodeFailure(nodeId, { message: failure.message, code: failure.code })
    } finally {
      if (abortRef.current === controller) abortRef.current = null
      releaseUrl()
    }
  }

  function cancel() {
    // 真取消：abort 会一路走到 `asr.destroy()`，原生那边收到 abort() 才会停。
    abortRef.current?.abort()
    setPhase('idle')
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
      setNotice('已复制到剪贴板')
    } catch {
      setNotice('复制失败，请手动选中下面的文字复制')
    }
  }

  function download() {
    // 下载走纯本机路径：素材已经存过的时候再上传一次没有意义。
    try {
      const filename = downloadTranscript(text, { filename: filenameOption() })
      setNotice(`已触发下载：${filename}`)
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '保存失败')
    }
  }

  const canStart = Boolean(assetId) && phase !== 'running'
  /**
   * 不可重试的失败（本构建没有语音服务）连"再来一次"的入口都不留 ——
   * 一个只能再失败一次的按钮比没有按钮更糟。
   */
  const blocked = phase === 'failed' && failure !== null && !failure.retryable
  const savedAsAsset = save.status === 'asset'
  /** 存成素材后节点正文会渲染同一段文字，面板不能再来一份（DOM 里两份同样的内容，用户分不清哪份是哪份）。 */
  const showTextarea = phase === 'done' && !savedAsAsset

  function disclaimer() {
    if (savedAsAsset) {
      return '已存为素材：节点正文可读、可连线给下游。识别在本机完成，不扣积分。'
    }
    if (save.status === 'local' || save.status === 'failed') {
      return '没能存成素材：结果只在下面这个框里，复制或下载后可自己放进文本节点；这时连线给下游是走不通的。'
    }
    return '识别在本机完成，不扣积分。识别结束后会自动存成素材并写回这个节点，下游可以直接连线；万一存不上，结果会退回本机下载，不会丢。'
  }

  return (
    <div className="basr" data-testid="browser-asr">
      <div className="basr-head">
        <span className="basr-title">本地识别</span>
        <span className="basr-hint">不花钱，在这台机器上做</span>
      </div>

      <div className="basr-actions">
        {!blocked && (
          <button
            type="button"
            className="basr-btn"
            onClick={() => void start()}
            disabled={!canStart}
            title={assetId ? '用浏览器自带识别转成文字，不消耗积分' : '先在上面选一段音频'}
            data-testid="browser-asr-start"
          >
            {phase === 'done' ? '重新识别' : '本地识别'}
          </button>
        )}
        {phase === 'running' && (
          <button
            type="button"
            className="basr-btn basr-btn--ghost"
            onClick={cancel}
            data-testid="browser-asr-cancel"
          >
            取消
          </button>
        )}
        {!assetId && !blocked && <span className="basr-hint">先在上面选一段音频</span>}
      </div>

      {phase === 'running' && (
        <div className="basr-state" role="status" data-testid="browser-asr-progress">
          正在识别…
        </div>
      )}

      {phase === 'failed' && failure && (
        <div className="basr-state basr-state--error" role="alert" data-testid="browser-asr-error">
          <span>{failure.message}</span>
          {/* 重试只对"这一次没成"的错误开放；本构建没有识别服务时连按钮都不渲染。 */}
          {!failure.retryable && (
            <span className="basr-hint">
              这条路在当前环境里不通，别再试了 —— 用上面的「识别语音」走服务端，或换内置浏览器。
            </span>
          )}
        </div>
      )}

      {phase === 'done' && (
        <div className="basr-result" data-testid="browser-asr-result">
          {save.status === 'saving' && (
            <div className="basr-hint" role="status" data-testid="browser-asr-saving">
              正在存成素材…
            </div>
          )}

          {save.status === 'asset' && (
            <div className="basr-hint" role="status" data-testid="browser-asr-saved">
              {save.persisted
                ? '已存为素材：节点正文可读、可连线给下游。'
                : '已存为素材，但画布还没保存上——等下次自动保存。'}
            </div>
          )}

          {(save.status === 'local' || save.status === 'failed') && (
            <div className="basr-state basr-state--error" role="alert" data-testid="browser-asr-save-error">
              <span>没存成素材：{save.error}</span>
              <span className="basr-hint">文字还在这儿，下面可以复制或下载，不会丢。</span>
            </div>
          )}

          {showTextarea && (
            <textarea
              className="basr-text"
              readOnly
              value={text}
              rows={Math.min(8, Math.max(3, text.split('\n').length + 1))}
              aria-label="本地识别结果"
              data-testid="browser-asr-text"
            />
          )}

          <div className="basr-actions">
            <button
              type="button"
              className="basr-btn basr-btn--ghost"
              onClick={() => void copy()}
              data-testid="browser-asr-copy"
            >
              复制
            </button>
            <button
              type="button"
              className="basr-btn basr-btn--ghost"
              onClick={download}
              data-testid="browser-asr-download"
            >
              下载 .txt
            </button>
          </div>
        </div>
      )}

      {notice && (
        <div className="basr-hint" role="status" data-testid="browser-asr-notice">
          {notice}
        </div>
      )}

      {/* 诚实文案：按实际情况说，不软化也不夸大。三种状态三句话，见 `disclaimer()`。 */}
      <div className="basr-hint" data-testid="browser-asr-disclaimer">
        {disclaimer()}
      </div>
    </div>
  )
}
