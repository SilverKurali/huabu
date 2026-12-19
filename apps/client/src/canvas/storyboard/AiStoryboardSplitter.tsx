import { useEffect, useRef, useState } from 'react'

import {
  ApiError,
  listModels,
  refreshBalances,
  splitStoryboard,
  type ModelDto,
} from '@/api/client'
import { priceNote, walletGate } from '@/canvas/balances'
import { Select } from '@/components/Select'
import { useDialogFocus } from '@/components/useDialogFocus'
import { canvasBinding, isSameBinding, useCanvasStore, type CanvasBinding } from '@/store/canvas'
import { currentIdentity } from '@/store/identity'

import { AI_SPLIT_INVALID_MESSAGE, parseAiSplitResponse, type AiSplitReceipt } from './aiSplit'
import {
  MAX_STORYBOARD_CONTEXT,
  MAX_STORYBOARD_SCRIPT,
  textLength,
  type StoryboardShot,
} from './planner'

/**
 * 「AI 自动拆镜」区域。
 *
 * 它是窗口里**唯一**会调用模型、会扣费的地方，因此自己的状态机也最严：
 *
 * - 显式选文本模型（默认空），价格与钱包闸门都按所选那条模型显示；
 * - 收费前重读模型目录，只按 uid 精确命中，**绝不换通道兜底**；
 * - 有镜头编辑时先在本区域内确认"整批替换"，取消就一个请求都不发；
 * - 每次 await 之后都用 opToken + canvasBinding + token 复核，迟到的结果
 *   不写镜头、不写余额（换号、轮换 token、画布 A→B→A 都挡住）；
 * - 同步提交锁挡双击，失败不自动重试（重试等于再收一次钱）。
 *
 * 它不碰图：结果只交给父窗口回填镜头卡，图片/视频仍由用户自己点插入与运行。
 */
export interface AiStoryboardSplitterProps {
  /** 父窗口的脚本（AI 只读，绝不改写） */
  script: string
  /** 统一画面设定（同上） */
  context: string
  /** 父窗口刚拉到的模型目录；null 表示还在加载 */
  models: ModelDto[] | null
  catalogLoading: boolean
  catalogError: string
  /** 父窗口自己的提交/本地替换确认中：冻结本区域（但不含本区域自身的 busy） */
  frozen: boolean
  /** 当前镜头里有没有值得保护的用户编辑 */
  edited: boolean
  /** 打开时绑定的画布/会话，每次 await 之后重新比对 */
  binding: CanvasBinding | null
  /** 父窗口据此冻结脚本/设定/镜头编辑/本地整理/插入（关闭始终可用） */
  onBusy: (busy: boolean) => void
  /** 只有校验通过的整批镜头才会交出去 */
  onResult: (shots: StoryboardShot[]) => void
  /** 收费前重读到的目录可以回灌父窗口（下架/改价后用户能当场重选） */
  onCatalogUpdate: (models: ModelDto[]) => void
}

const CATALOG_FAILED = '无法读取模型目录，未发起调用、未扣费'
const BINDING_LOST = '调用期间画布或账号已变化，结果未写入镜头'
const COST_NOTE = (
  '调用会按所选文本模型的配置收费：免费模型走免费额度，'
  + '付费模型按次或按实际用量结算，以选中模型的价格说明为准'
)
const CANCEL_NOTE = '请求发出后无法在服务端取消；关闭窗口也可能已经结算，请以顶栏余额为准'

function readToken(): string | null {
  try {
    return localStorage.getItem('huabu_token')
  } catch {
    return null
  }
}

/** 文本模型候选：只认带 uid 的 text 模型（服务端新接口只接受 uid） */
function textModelsOf(models: ModelDto[] | null): ModelDto[] {
  if (!models) return []
  return models.filter((model) => model.kind === 'text' && typeof model.uid === 'string' && model.uid.trim() !== '')
}

export function AiStoryboardSplitter({
  script,
  context,
  models,
  catalogLoading,
  catalogError,
  frozen,
  edited,
  binding,
  onBusy,
  onResult,
  onCatalogUpdate,
}: AiStoryboardSplitterProps) {
  const credits = useCanvasStore((state) => state.credits)
  const freeCredits = useCanvasStore((state) => state.freeCredits)

  const [modelId, setModelId] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  /** 非空表示正在本区域内确认"AI 结果会整批替换当前镜头？" */
  const [confirming, setConfirming] = useState(false)
  const [calling, setCalling] = useState(false)

  const opToken = useRef(0)
  const lockRef = useRef(false)
  const confirmCancelRef = useRef<HTMLButtonElement>(null)
  /**
   * 用户"看到的价格"来自哪一份目录。
   *
   * 收费前重读到新目录时，若计价字段变了就不能沿用旧展示直接扣钱：
   * 先把它发布给父窗口（下拉/价格立刻更新），停止本次 POST，等用户再点一次。
   */
  const seenCatalogRef = useRef<ModelDto[] | null>(null)

  // 卸载让所有在飞的结果失效（不写已卸载组件、不写旧钱包）
  useEffect(() => () => { opToken.current++ }, [])

  // 父窗口发布新目录（含本区域回灌的那份）后，基线以 props 为准
  useEffect(() => { seenCatalogRef.current = null }, [models])

  const options = textModelsOf(models)
  const selected = options.find((model) => model.uid === modelId)
  const note = selected ? priceNote(selected) : null
  const gate = walletGate(selected, { credits, freeCredits, windowOpen: useCanvasStore.getState().freeWallet?.window_open })

  const scriptText = script.trim()
  const contextText = context.trim()
  const inputError = scriptText === ''
    ? '脚本还是空的：先粘贴要拆成镜头的剧本'
    : textLength(scriptText) > MAX_STORYBOARD_SCRIPT
      ? `脚本超过 ${MAX_STORYBOARD_SCRIPT} 字，请先删减（不会截断）`
      : textLength(contextText) > MAX_STORYBOARD_CONTEXT
        ? `统一画面设定超过 ${MAX_STORYBOARD_CONTEXT} 字，请先删减`
        : ''

  const busy = confirming || calling
  const catalogReady = !catalogLoading && !catalogError
  const canCall = Boolean(selected) && !frozen && !busy && catalogReady && !gate.blocked && !inputError

  /** 现读现比：调用序号、画布/会话绑定、本机 token 三者都对上才算同一个调用 */
  function stale(token: number, bind: CanvasBinding, tokenAtStart: string | null): boolean {
    if (token !== opToken.current) return true
    if (!isSameBinding(bind)) return true
    return readToken() !== tokenAtStart
  }

  function describeError(err: unknown): string {
    if (err instanceof ApiError) return err.message || '调用失败，未做任何改动'
    // 网络/服务器不确定：绝不能承诺"没扣款"
    return '网络或服务器异常：请求可能已经发出，请刷新余额确认；不会自动重试'
  }

  function applyReceipt(receipt: AiSplitReceipt) {
    if (receipt.paidCreditsLeft === null && receipt.freeCreditsLeft === null) return
    const state = useCanvasStore.getState()
    state.setBalances(
      receipt.paidCreditsLeft ?? state.credits,
      receipt.freeCreditsLeft ?? state.freeCredits,
    )
  }

  /**
   * 用户"看到的价格"指纹：计价文案（价格/口径/tone）+ 通道 + 钱包闸门。
   *
   * 只要这几项有任何变化（免费↔付费、涨价、按量↔按次），就不能沿用旧展示直接
   * 发起收费请求 —— 先把新目录发布出去，让用户核对后**再次点击**。
   */
  function billingSignature(
    catalog: ModelDto[] | null,
    uid: string,
    balances: { credits: number; freeCredits: number },
  ): string | null {
    const model = textModelsOf(catalog).find((item) => item.uid === uid)
    if (!model) return null
    const note = priceNote(model)
    const freshGate = walletGate(model, balances)
    return [
      model.is_free ? 'free' : 'paid',
      note.tone,
      note.label,
      note.detail,
      freshGate.blocked ? freshGate.message : '',
    ].join('|')
  }

  /** 把收费前重读到的目录交回父窗口：下架/改价后用户能当场重选 */
  function publishCatalog(fresh: ModelDto[]) {
    seenCatalogRef.current = fresh
    onCatalogUpdate(fresh)
  }

  /**
   * 只刷新**全局**双钱包：不写组件状态，也不碰镜头。
   *
   * 为什么迟到也要刷：费用确实发生在服务端，若因为弹窗已关闭就完全不刷新，
   * 顶栏会长期显示旧余额，而文案又让用户"以顶栏为准"。
   * 只要服务器 + 用户 + token 都还是同一个会话就刷新；换号/轮换 token 一律不动，
   * 绝不跨账号改别人的钱包。更晚的余额由 refreshBalances 自己的序号保护。
   */
  function refreshGlobalBalances(tokenAtStart: string | null, identityAtStart: ReturnType<typeof currentIdentity>) {
    const sameSession = () => {
      const now = currentIdentity()
      return Boolean(
        identityAtStart
        && now
        && now.server === identityAtStart.server
        && now.userId === identityAtStart.userId
        && readToken() === tokenAtStart,
      )
    }
    if (!sameSession()) return
    void refreshBalances().then((snap) => {
      if (!snap) return
      if (!sameSession()) return
      useCanvasStore.getState().setBalances(snap.credits, snap.freeCredits, snap.freeWallet)
    })
  }

  async function start() {
    const token = opToken.current
    const bind = binding ?? canvasBinding()
    const tokenAtStart = readToken()
    const identityAtStart = currentIdentity()
    const request = { script: scriptText, context: contextText, modelId }

    if (!bind) {
      setError('画布还没准备好，暂时不能调用 AI')
      lockRef.current = false
      setCalling(false)
      onBusy(false)
      return
    }

    setCalling(true)
    setError('')
    setNotice('')
    onBusy(true)

    try {
      // 1) 收费前重读目录：本次校验只用这一份
      let fresh: ModelDto[]
      try {
        fresh = await listModels()
      } catch {
        if (stale(token, bind, tokenAtStart)) return
        setError(CATALOG_FAILED)
        return
      }
      if (stale(token, bind, tokenAtStart)) return

      // 2) 精确 uid：同 id 的另一条挂载（另一个供应商/通道）一律不兜底。
      //    下架/改种类时把最新目录交回去，让下拉里不再留着无效选项。
      // 先按 uid 找（不过滤 kind），这样"下架"和"改成非文本"能给出不同原因
      const chosen = fresh.find(
        (model) => typeof model.uid === 'string' && model.uid === request.modelId,
      )
      if (!chosen) {
        publishCatalog(fresh)
        setModelId('')
        setError('所选文本模型已下架或被停用，请重新选择')
        return
      }
      if (chosen.kind !== 'text') {
        publishCatalog(fresh)
        setModelId('')
        setError('所选模型已不是文本模型，请重新选择')
        return
      }

      // 3) 目录读取期间余额可能变过：用最新余额再判一次通道
      const state = useCanvasStore.getState()
      const balances = { credits: state.credits, freeCredits: state.freeCredits }
      const freshGate = walletGate(chosen, balances)
      if (freshGate.blocked) {
        setError(freshGate.message)
        return
      }

      // 4) 用户看到的价格/通道与刚读到的这份不一致：先停本次（零请求、零扣费），
      //    发布最新目录并要求用户核对后**再次显式点击**。
      const seenSignature = billingSignature(seenCatalogRef.current ?? models, request.modelId, balances)
      const freshSignature = billingSignature(fresh, request.modelId, balances)
      if (seenSignature !== null && freshSignature !== null && seenSignature !== freshSignature) {
        publishCatalog(fresh)
        setError('费用或通道已变化（价格或计费口径不同），请核对价格后再次点击')
        return
      }

      // 5) 输入长度复核（绝不在客户端截断）
      if (!request.script) {
        setError('脚本还是空的：先粘贴要拆成镜头的剧本')
        return
      }
      if (textLength(request.script) > MAX_STORYBOARD_SCRIPT) {
        setError(`脚本超过 ${MAX_STORYBOARD_SCRIPT} 字，请先删减（不会截断）`)
        return
      }
      if (textLength(request.context) > MAX_STORYBOARD_CONTEXT) {
        setError(`统一画面设定超过 ${MAX_STORYBOARD_CONTEXT} 字，请先删减`)
        return
      }

      // 6) 真正收费的那一次请求（只发一次，失败不自动重试）
      let raw: unknown
      try {
        raw = await splitStoryboard({
          script: request.script,
          context: request.context,
          model_id: request.modelId,
        })
      } catch (err) {
        // 请求已经落地：即使本次结果迟到作废，同会话也要刷新一次全局钱包
        refreshGlobalBalances(tokenAtStart, identityAtStart)
        if (stale(token, bind, tokenAtStart)) return
        setError(describeError(err))
        return
      }
      // 同上：先把真实发生的扣费/退款反映到顶栏，再决定要不要回填镜头
      refreshGlobalBalances(tokenAtStart, identityAtStart)
      if (stale(token, bind, tokenAtStart)) return

      // 7) 客户端也做完整校验：无效响应只报错，绝不部分回填
      const parsed = parseAiSplitResponse(raw)
      if (!parsed.ok) {
        setError(parsed.message || AI_SPLIT_INVALID_MESSAGE)
        return
      }

      applyReceipt(parsed.receipt)
      setNotice(`AI 已生成 ${parsed.shots.length} 个镜头，请检查再插入（不会自动插图）`)
      onResult(parsed.shots)
    } finally {
      lockRef.current = false
      if (token === opToken.current) {
        setCalling(false)
        onBusy(false)
      }
    }
  }

  /** 点击入口：同步上锁挡双击；有编辑先确认，确认前一个请求都不发 */
  function request() {
    if (frozen || lockRef.current) return
    if (!canCall) return
    lockRef.current = true
    setError('')
    if (edited) {
      setConfirming(true)
      onBusy(true)
      return
    }
    void start()
  }

  function cancelConfirm() {
    setConfirming(false)
    lockRef.current = false
    onBusy(false)
  }

  function applyConfirm() {
    setConfirming(false)
    void start()
  }

  const confirmFocus = useDialogFocus<HTMLDivElement>({
    open: confirming,
    onClose: cancelConfirm,
    initialFocusRef: confirmCancelRef,
  })

  const emptyHint = catalogLoading
    ? '正在读取模型目录…'
    : catalogError
      ? catalogError
      : models !== null && options.length === 0
        ? '后台没有启用任何文本模型，暂时不能自动拆镜'
        : ''

  return (
    <section className="storyboard-ai" data-testid="storyboard-ai" aria-label="AI 自动拆镜">
      <div className="storyboard-ai-head">
        <span className="storyboard-label">AI 自动拆镜</span>
        <span className="storyboard-dim">所选文本模型读一遍脚本与统一设定，返回 1-12 个可编辑镜头</span>
      </div>

      <label className="storyboard-field">
        <span className="storyboard-label">
          文本模型 *<span className="storyboard-dim"> 必须手动选择，默认不选</span>
        </span>
        <Select
          testId="storyboard-ai-model"
          ariaLabel="AI 拆镜文本模型"
          value={modelId}
          disabled={frozen || busy || options.length === 0}
          onChange={(next) => { setModelId(next); setError(''); setNotice('') }}
          className="storyboard-input"
          options={[
            { value: '', label: '请选择文本模型' },
            ...options.map((model) => ({
              value: String(model.uid ?? model.id),
              label: model.display_name,
            })),
          ]}
        />
      </label>

      {emptyHint && (
        <div data-testid="storyboard-ai-empty" className="storyboard-dim">
          {emptyHint}
        </div>
      )}

      {note && (
        <div data-testid="storyboard-ai-price" className="storyboard-price">
          <div>
            AI 拆镜 · <span className="storyboard-brand">{note.label}</span>
          </div>
          <div className="storyboard-dim">{note.detail}</div>
        </div>
      )}

      {selected && gate.blocked && (
        <div data-testid="storyboard-ai-gate" role="alert" className="storyboard-warn">
          {gate.message}
        </div>
      )}
      {selected && !gate.blocked && gate.notice && (
        <div data-testid="storyboard-ai-gate" role="status" className="storyboard-warn">
          {gate.notice}
        </div>
      )}

      <div className="storyboard-row">
        <button
          type="button"
          data-testid="storyboard-ai-run"
          disabled={!canCall}
          onClick={request}
          className="storyboard-chip is-brand"
        >
          {calling ? 'AI 拆镜中…' : 'AI 自动拆镜'}
        </button>
        <span className="storyboard-dim">{COST_NOTE}；AI 只返回镜头文字，不会生成图片或视频</span>
      </div>

      <div className="storyboard-dim storyboard-ai-note">{CANCEL_NOTE}</div>

      {inputError && (
        <div data-testid="storyboard-ai-input-hint" className="storyboard-warn">
          {inputError}
        </div>
      )}

      {confirming && (
        <div
          {...confirmFocus}
          role="alertdialog"
          aria-label="AI 拆镜会替换当前镜头"
          data-testid="storyboard-ai-confirm"
          className="storyboard-confirm"
        >
          <div>当前镜头里有你编辑过的内容，AI 结果会整批替换（不追加）。</div>
          <div className="storyboard-dim">
            确认后立即调用模型并可能扣费；取消则一个请求都不发，原内容保持不变。
          </div>
          <div className="storyboard-row" style={{ marginTop: 8 }}>
            <button
              type="button"
              data-testid="storyboard-ai-confirm-apply"
              onClick={applyConfirm}
              className="storyboard-chip is-brand"
            >
              确认替换并调用
            </button>
            <button
              ref={confirmCancelRef}
              type="button"
              data-testid="storyboard-ai-confirm-cancel"
              onClick={cancelConfirm}
              className="storyboard-chip"
            >
              取消
            </button>
          </div>
        </div>
      )}

      {error && (
        <div role="alert" data-testid="storyboard-ai-error" className="storyboard-error">
          {error}
        </div>
      )}

      {notice && (
        <div data-testid="storyboard-ai-notice" role="status" className="storyboard-ai-notice">
          {notice}
        </div>
      )}
    </section>
  )
}
