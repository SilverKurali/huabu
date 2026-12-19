import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'

import { listModels, validateAssets, type ModelDto, type OwnedAssetMeta } from '@/api/client'
import { chooseModels, missingModelReason } from '@/canvas/guided/modelChoice'
import { canvasBinding, isSameBinding, useCanvasStore, type CanvasBinding } from '@/store/canvas'
import { Select } from '@/components/Select'

import {
  MAX_SHOTS,
  MAX_SHOT_MOTION,
  MAX_SHOT_PROMPT,
  MAX_SHOT_TITLE,
  MAX_STORYBOARD_CONTEXT,
  MAX_STORYBOARD_SCRIPT,
  autoShotTitle,
  parseStoryboardScript,
  planStoryboard,
  type StoryboardForm,
  type StoryboardMode,
  type StoryboardShot,
} from './planner'

import { AiStoryboardSplitter } from './AiStoryboardSplitter'
import { StoryboardReference, type ReferenceSelection } from './StoryboardReference'
import './StoryboardDialog.css'

/**
 * 「分镜创作」向导。
 *
 * 职责有三件：把脚本按空行整理成可编辑的镜头、让用户**显式**选图片/视频模型、
 * 把校验过的一整批交给 store 原子插入。它自己绝不生成、绝不扣费、绝不保存。
 *
 * 两道护栏和引导模板一致：
 * 1. `opToken`：关闭/卸载会 +1，迟到的目录响应直接丢弃；
 * 2. `canvasBinding()`：每次 await 之后重新比对会话与画布世代，A→B→A、换账号、
 *    重新登录都会让结果失效 —— 绝不把节点插到已经离开的图上。
 */
export interface StoryboardDialogProps {
  origin: { x: number; y: number }
  onClose: () => void
}

const CATALOG_FAILED = '无法读取模型目录，暂时不能插入'
const CATALOG_EMPTY = '后台没有启用任何模型'
const BINDING_LOST = '插入期间画布或账号已变化，未插入任何节点'
const REFERENCE_MISSING = '角色参考图已不存在或不属于当前账号，请重新选择（未插入任何节点）'
const REFERENCE_WRONG_KIND = '角色参考图必须是图片素材，请重新选择（未插入任何节点）'
const REFERENCE_CHECK_FAILED = '无法确认角色参考图的归属，未插入任何节点'

/**
 * 本机 token 原文：`isSameBinding` 只比服务器 + 用户 + 世代，
 * 同 subject 的 token 在别处被替换时世代不变，必须单独比对（与 R3 AI 拆镜同一口径）。
 */
function readToken(): string | null {
  try {
    return localStorage.getItem('huabu_token')
  } catch {
    return null
  }
}

function newShotId(): string {
  return `shot-${crypto.randomUUID()}`
}

function blankShot(index: number): StoryboardShot {
  return { id: newShotId(), title: autoShotTitle(index), prompt: '', motion: '' }
}

/**
 * 自动编号跟随当前顺序；**用户手动改过的标题一律不动**。
 *
 * 是否"手动改过"由窗口自己记账（`manualTitles` 里的镜头 id），
 * 不能再看标题长什么样：用户完全可能手动输入"镜头 99"，
 * 按形态判断会把它当成自动标题覆写掉。标题留空/只有空格时不记账，仍按编号约定。
 */
function renumberShots(shots: StoryboardShot[], manualTitles: ReadonlySet<string>): StoryboardShot[] {
  return shots.map((shot, index) => (
    manualTitles.has(shot.id) ? shot : { ...shot, title: autoShotTitle(index) }
  ))
}

/** 当前镜头里有没有值得保护的内容：有就先把"替换"问清楚，绝不直接覆盖 */
function hasUserEdits(shots: StoryboardShot[], manualTitles: ReadonlySet<string>): boolean {
  if (shots.length > 1) return true
  return shots.some((shot) => (
    shot.prompt.trim() !== ''
    || shot.motion.trim() !== ''
    || manualTitles.has(shot.id)
  ))
}

/** 同名模型挂多个供应商时补上渠道名；value 始终是 uid ?? id，不受展示影响 */
function optionLabel(options: ModelDto[], model: ModelDto): string {
  const providers = new Set(options.map((item) => item.provider_name || item.provider))
  if (providers.size <= 1) return model.display_name
  return `${model.display_name} · ${model.provider_name || model.provider}`
}

const MODE_OPTIONS: { id: StoryboardMode; label: string; hint: string }[] = [
  { id: 'image', label: '图片分镜', hint: '每个镜头 1 个图片节点' },
  { id: 'image-video', label: '图片 + 视频', hint: '每个镜头图片 → 视频，2 个节点 1 条连线' },
]

export function StoryboardDialog({ origin, onClose }: StoryboardDialogProps) {
  const [script, setScript] = useState('')
  const [context, setContext] = useState('')
  const [mode, setMode] = useState<StoryboardMode>('image')
  const [imageModelId, setImageModelId] = useState('')
  const [videoModelId, setVideoModelId] = useState('')
  const [shots, setShots] = useState<StoryboardShot[]>(() => [blankShot(0)])
  /**
   * 用户手动改过标题的镜头 id。
   *
   * 不用 `isAutoTitle` 这类形态判断：那会把用户手写的"镜头 99"当成自动标题覆写。
   * 留空即取消记账（回到按编号约定），替换/整理成功后整批清空。
   */
  const [manualTitles, setManualTitles] = useState<ReadonlySet<string>>(() => new Set())
  const [catalog, setCatalog] = useState<ModelDto[] | null>(null)
  const [catalogError, setCatalogError] = useState('')
  const [scriptError, setScriptError] = useState('')
  const [submitError, setSubmitError] = useState('')
  const [submitting, setSubmitting] = useState(false)
  /** 非空表示正在窗口内确认"替换当前镜头？"：冻结编辑与提交，脚本不清空 */
  const [pendingReplace, setPendingReplace] = useState<StoryboardShot[] | null>(null)
  const [bindingReady, setBindingReady] = useState(false)
  /** 打开时绑定的画布/会话：交给 AI 区域做同样的迟到校验 */
  const [binding, setBinding] = useState<CanvasBinding | null>(null)
  /**
   * AI 区域正在确认或调用模型。
   *
   * 它参与**父窗口**的冻结（脚本/设定/镜头编辑/本地整理/插入），但**不**作为
   * AI 区域自己的 disabled 来源 —— 否则 AI 用自己的 busy 把自己锁死。
   */
  const [aiBusy, setAiBusy] = useState(false)
  /**
   * 已经点过关闭：立刻停止渲染 AI 区域，让它自己卸载、作废在飞请求。
   *
   * 生产里 `onClose` 会让父级卸载整个窗口；但"关闭即作废"不能依赖父级时机 ——
   * 这里自己先卸载 AI 区域，迟到的模型结果就不可能再写回镜头或钱包。
   */
  const [closed, setClosed] = useState(false)
  /**
   * 可选的共用角色参考图。`status !== 'ok'` 时**不能**当成"没选图"放行 ——
   * 那会静默降级成无图插入，用户以为角色图生效了。
   */
  const [reference, setReference] = useState<ReferenceSelection | null>(null)
  /** 素材库 portal 是否打开：打开期间父窗口的焦点守卫与 Esc 都要让路 */
  const [referencePickerOpen, setReferencePickerOpen] = useState(false)

  const opToken = useRef(0)
  const lockRef = useRef(false)
  const bindRef = useRef<CanvasBinding | null>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  /** 打开前的焦点：关闭/卸载后还原，键盘用户不会莫名其妙掉到别处 */
  const restoreFocusRef = useRef<HTMLElement | null>(null)

  const loadCatalog = useCallback(() => {
    const token = opToken.current
    const bind = bindRef.current
    setCatalogError('')
    if (!bind) {
      setCatalogError('画布还没准备好，暂时不能插入')
      return
    }
    listModels()
      .then((list) => {
        if (token !== opToken.current) return
        if (!isSameBinding(bind)) { setCatalogError(BINDING_LOST); return }
        setCatalog(list)
      })
      .catch(() => {
        if (token !== opToken.current) return
        if (!isSameBinding(bind)) { setCatalogError(BINDING_LOST); return }
        setCatalogError(CATALOG_FAILED)
      })
  }, [])

  /** 关闭：立刻作废在飞请求（含 AI 区域），并把焦点还回去 */
  const close = useCallback(() => {
    opToken.current++
    setClosed(true)
    setReferencePickerOpen(false)
    onClose()
  }, [onClose])

  // 打开时绑定一次上下文；卸载让所有在飞的请求失效，并把焦点还回去
  useEffect(() => {
    const bind = canvasBinding()
    bindRef.current = bind
    setBinding(bind)
    setBindingReady(Boolean(bind))
    setCatalog(null)
    loadCatalog()

    // 初始焦点必须在弹窗内：否则 Ctrl+Z 之类的快捷键会落到背后的画布上
    restoreFocusRef.current = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null
    panelRef.current?.focus()

    return () => {
      opToken.current++
      const restore = restoreFocusRef.current
      restoreFocusRef.current = null
      // 只还原仍在文档里的元素，避免把焦点丢给已卸载的节点
      if (restore && document.contains(restore)) restore.focus()
    }
  }, [loadCatalog])

  /**
   * 焦点守卫：任何一次渲染后，如果焦点已经不在窗口里（典型是"确认替换"之类的
   * 按钮点完就消失），立刻把焦点收回来 —— 否则下一次 Ctrl+Z 会落到背后的画布上。
   */
  useEffect(() => {
    // 素材库选择器是 body 上的 portal：它打开期间焦点本来就该在它里面，
    // 这里再抢一次会把用户刚打开的 portal 顶掉。
    if (referencePickerOpen) return
    const panel = panelRef.current
    if (!panel) return
    const active = document.activeElement
    if (!active || active === document.body || !panel.contains(active)) panel.focus()
  })

  // Esc 只关本窗口（两个创作窗口互斥打开，天然是顶层）
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      // 顶层是素材库选择器时，Esc 只关它，不动父窗口
      if (referencePickerOpen) return
      close()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [close, referencePickerOpen])

  const freeze = submitting || pendingReplace !== null || aiBusy
  const catalogLoading = catalog === null && !catalogError
  const catalogUnusable = Boolean(catalogError) || (catalog !== null && catalog.length === 0)

  const form: StoryboardForm = {
    script, context, mode, imageModelId, videoModelId, shots,
    // 没选图时保持 undefined，落回原来的无图合同
    ...(reference?.id ? { referenceAssetId: reference.id } : {}),
  }
  const plan = planStoryboard(form, catalog ?? [])

  /** 选了共用参考图：图片模型必须真的支持参考能力 */
  const needsReference = Boolean(reference?.id)
  const imageOptions = chooseModels(catalog ?? [], 'image', needsReference ? 'reference' : 'none')
  const videoOptions = chooseModels(catalog ?? [], 'video', 'reference')
  const imageMissing = catalog && catalog.length > 0
    ? missingModelReason(catalog, 'image', needsReference ? 'reference' : 'none')
    : null
  const videoMissing = catalog && catalog.length > 0
    ? missingModelReason(catalog, 'video', 'reference')
    : null

  /**
   * 之前选的图片模型不支持参考图。
   *
   * 只做展示与拦下 —— 绝不自动换模型：用户可能正是因为价格/渠道才选的那一条，
   * 换掉之后费用就变了。这里让他自己重选，或者把参考图移除。
   */
  const pickedImage = (catalog ?? []).find((model) => String(model.uid ?? model.id) === imageModelId.trim())
  const referenceModelBlocked = needsReference
    && Boolean(pickedImage)
    && pickedImage!.supports_reference !== true

  /** 参考图还没被权威证明可用（校验中 / 缺失 / 类型错 / 失败 / 已作废） */
  const referenceNotReady = reference !== null && reference.status !== 'ok'
  const canSubmit = plan.ok && bindingReady && !freeze && !catalogLoading && !catalogUnusable
    && !referenceNotReady && !referencePickerOpen
  /**
   * AI 区域冻结：提交中 / 本地替换确认 / 参考图校验中 / 素材库选择器打开。
   * 刻**不**包含 aiBusy —— AI 自己不能用自己的 busy 把自己锁死（沿用 R3 的合同）。
   */
  const aiFrozen = submitting || pendingReplace !== null || referenceNotReady || referencePickerOpen
  const needsVideo = mode === 'image-video'

  /**
   * 窗口内的键盘语义：Esc 只关本窗口；Tab / Shift+Tab 在窗口内循环。
   *
   * 事件在这里止住，不再冒泡到 window —— 画布的快捷键监听在 window 上，
   * 焦点在里面时不该被它劫持（`useCanvasShortcuts` 也按 role=dialog 做了兜底）。
   */
  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    // 素材库选择器（portal）在顶层：Tab / Esc 都由它自己处理
    if (referencePickerOpen) return
    if (event.key === 'Escape') {
      event.stopPropagation()
      close()
      return
    }
    if (event.key !== 'Tab') return
    const focusables = panelRef.current?.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), '
        + 'textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    )
    if (!focusables || focusables.length === 0) return
    const list = Array.from(focusables)
    const first = list[0]
    const last = list[list.length - 1]
    if (event.shiftKey && (document.activeElement === first || document.activeElement === panelRef.current)) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first.focus()
    }
  }

  /**
   * 现在还绑在同一会话、同一画布世代、同一个本机 token 吗？
   * 每个 await 之后都要问一次（有图/无图两条路径都一样）。
   */
  function bindingLost(token: number, tokenAtStart: string | null): boolean {
    if (token !== opToken.current) return true
    const bind = bindRef.current
    if (!bind || !isSameBinding(bind) || readToken() !== tokenAtStart) {
      setSubmitError(BINDING_LOST)
      return true
    }
    return false
  }

  function updateShot(index: number, patch: Partial<StoryboardShot>) {
    if (freeze) return
    const shot = shots[index]
    if (!shot) return
    setShots((prev) => prev.map((item, i) => (i === index ? { ...item, ...patch } : item)))
    if (patch.title !== undefined) {
      const id = shot.id
      const typed = patch.title.trim()
      setManualTitles((prev) => {
        const next = new Set(prev)
        // 留空/只留空格 = 交回"按编号"约定；有内容才算用户标题
        if (typed) next.add(id)
        else next.delete(id)
        return next
      })
    }
  }

  function addShot() {
    if (freeze || shots.length >= MAX_SHOTS) return
    setShots(renumberShots([...shots, blankShot(shots.length)], manualTitles))
  }

  function deleteShot(index: number) {
    if (freeze) return
    const next = shots.filter((_, i) => i !== index)
    const alive = new Set(next.map((shot) => shot.id))
    setShots(renumberShots(next, manualTitles))
    setManualTitles((prev) => new Set([...prev].filter((id) => alive.has(id))))
  }

  function moveShot(index: number, delta: -1 | 1) {
    if (freeze) return
    const target = index + delta
    if (target < 0 || target >= shots.length) return
    const next = shots.slice()
    const [moved] = next.splice(index, 1)
    next.splice(target, 0, moved)
    setShots(renumberShots(next, manualTitles))
  }

  /** 按空行整理：有已编辑镜头时先问一句，否则直接落到镜头卡 */
  function handleParse() {
    if (freeze) return
    const result = parseStoryboardScript(script)
    if (!result.ok) {
      setScriptError(result.message)
      return
    }
    setScriptError('')
    if (hasUserEdits(shots, manualTitles)) {
      setPendingReplace(result.shots)
      return
    }
    replaceShots(result.shots)
  }

  /** 整批换镜头：新镜头都是自动编号，旧的标题记账一并作废 */
  function replaceShots(next: StoryboardShot[]) {
    setShots(next)
    setManualTitles(new Set())
  }

  /**
   * AI 拆镜回填：整批替换，并且**AI 给的标题也算用户内容**。
   *
   * 每个 AI 镜头的 id 都是新生成的（校验层保证），所以旧记账不可能串到新镜头上；
   * 这里把非空标题全部记进 `manualTitles`，后续新增/重排/删除都不会把它们
   * 改回"镜头 NN"。脚本与统一设定保持用户输入，一个字都不动。
   */
  function applyAiShots(next: StoryboardShot[]) {
    setShots(next)
    setManualTitles(new Set(
      next.filter((shot) => shot.title.trim() !== '').map((shot) => shot.id),
    ))
  }

  function confirmReplace() {
    const pending = pendingReplace
    if (!pending) return
    // 立刻清空：双击也只替换一次
    setPendingReplace(null)
    replaceShots(pending)
  }

  function cancelReplace() {
    setPendingReplace(null)
  }

  async function submit() {
    if (lockRef.current) return
    if (!plan.ok || !bindingReady || catalogLoading || catalogUnusable) return
    const token = opToken.current
    const tokenAtStart = readToken()
    const snapshot: StoryboardForm = {
      script, context, mode, imageModelId, videoModelId,
      shots: shots.map((shot) => ({ ...shot })),
      ...(reference?.id ? { referenceAssetId: reference.id } : {}),
    }

    lockRef.current = true
    setSubmitting(true)
    setSubmitError('')

    try {
      // 0) 共用参考图：插入前对**同一个 id** 再做一次权威校验。
      //    用户可能停留很久，素材也可能被删/换号；缺证明就不插入，绝不按无图继续。
      //    这份刚复核过的元数据会作为第五个参数交给 store 再核对一次。
      let validatedReference: OwnedAssetMeta[] | undefined
      if (snapshot.referenceAssetId) {
        const referenceId = snapshot.referenceAssetId
        let hit: OwnedAssetMeta | undefined
        try {
          const found = await validateAssets([referenceId])
          hit = found.find((asset) => asset.id === referenceId)
        } catch {
          if (bindingLost(token, tokenAtStart)) return
          setSubmitError(REFERENCE_CHECK_FAILED)
          return
        }
        if (bindingLost(token, tokenAtStart)) return
        if (!hit) {
          setSubmitError(REFERENCE_MISSING)
          return
        }
        if (hit.kind !== 'image') {
          setSubmitError(REFERENCE_WRONG_KIND)
          return
        }
        validatedReference = [hit]
      }

      // 1) 插入前重读目录：只用这份结果做本次校验与计划
      let fresh: ModelDto[]
      try {
        fresh = await listModels()
      } catch {
        if (bindingLost(token, tokenAtStart)) return
        setSubmitError(CATALOG_FAILED)
        return
      }
      if (bindingLost(token, tokenAtStart)) return
      if (fresh.length === 0) {
        setSubmitError(CATALOG_EMPTY)
        return
      }
      // 下架/能力/价格变化后，窗口里的下拉换成刚刚这一份，用户能当场重选
      setCatalog(fresh)

      // 2) 用快照 + 新鲜目录重新计划：模型下架、参考图能力变化都在这里拦下
      const next = planStoryboard(snapshot, fresh)
      if (!next.ok) {
        setSubmitError(next.blockers.join('；'))
        return
      }

      // 3) 原子插入：store 内再核对一次绑定与合并预算，失败整批零修改
      const bind = bindRef.current
      if (!bind) {
        setSubmitError(BINDING_LOST)
        return
      }
      const result = useCanvasStore.getState().insertStoryboard(
        snapshot,
        origin,
        fresh,
        bind,
        validatedReference,
      )
      if (!result.ok) {
        setSubmitError(result.message ?? '插入失败，画布未改动')
        return
      }
      opToken.current++
      setClosed(true)
      onClose()
    } finally {
      lockRef.current = false
      if (token === opToken.current) setSubmitting(false)
    }
  }

  return (
    <div
      className="storyboard-backdrop"
      onMouseDown={(event) => { if (event.target === event.currentTarget) close() }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="分镜创作"
        data-testid="storyboard-dialog"
        className="storyboard-panel"
        ref={panelRef}
        tabIndex={-1}
        onKeyDown={handleKeyDown}
      >
        <header className="storyboard-head sb-head">
          <div className="sb-head-text">
            <div className="storyboard-title">分镜创作</div>
            <div className="storyboard-sub sb-sub">
              写一段故事，我把它铺成镜头 —— 可按空行整理，也可让 AI 拆镜；每个空行分隔一个镜头。
            </div>
          </div>
          <button
            type="button"
            data-testid="storyboard-close"
            aria-label="关闭分镜创作"
            onClick={close}
            className="storyboard-link"
          >
            关闭
          </button>
        </header>

        <div className="storyboard-body sb-body">
          {/* ① 只问一句：故事写在这里，字数上限跟在行尾淡字里 */}
          <label className="sb-ask">
            <span className="sb-ask-top">
              <span className="sb-ask-q">把你的故事写在这里</span>
              <span className="sb-ask-limit">
                {script.trim() ? `${script.length} 字 · ` : ''}≤ {MAX_STORYBOARD_SCRIPT} 字
              </span>
            </span>
            <textarea
              data-testid="storyboard-script"
              value={script}
              rows={6}
              disabled={freeze}
              placeholder={'雨夜的巷口，她停下脚步\n把伞收了起来\n\n他抬头看她'}
              onChange={(event) => setScript(event.target.value)}
              className="storyboard-input sb-input sb-input--tall"
            />
          </label>

          <div className="sb-quiet-row">
            <button
              type="button"
              data-testid="storyboard-parse"
              disabled={freeze || script.trim() === ''}
              onClick={handleParse}
              className="sb-quiet"
            >
              按空行整理
            </button>
            <span className="sb-hint">
              只按空行分段：不改写、不调用 AI、不生成、不扣费；失败不动已有镜头
            </span>
          </div>

          {scriptError && (
            <div role="alert" data-testid="storyboard-script-error" className="storyboard-error sb-error">
              {scriptError}
            </div>
          )}

          {pendingReplace && (
            <div role="alertdialog" aria-label="替换当前镜头" data-testid="storyboard-replace-confirm" className="storyboard-confirm sb-confirm">
              <div>
                整理出 <b>{pendingReplace.length}</b> 个镜头，要替换当前镜头吗？
              </div>
              <div data-testid="storyboard-replace-summary" className="storyboard-dim">
                当前 {shots.length} 个镜头（含你的标题与描述）会被整批替换，不会追加。
              </div>
              <div className="storyboard-row" style={{ marginTop: 8 }}>
                <button type="button" data-testid="storyboard-replace-apply" onClick={confirmReplace} className="storyboard-chip is-brand">
                  确认替换
                </button>
                <button type="button" data-testid="storyboard-replace-cancel" onClick={cancelReplace} className="storyboard-chip">
                  取消
                </button>
              </div>
            </div>
          )}

          {/* 另一条路：让模型代读脚本。默认收起，避免一进来就被收费说明糊一脸 */}
          <details className="sb-more sb-more--block sb-ai-more">
            <summary>也可以让 AI 拆镜：读一遍你的故事，返回一组可编辑镜头（会调用文本模型并收费）</summary>
            <div className="sb-more-body">
              {!closed && (
              <AiStoryboardSplitter
                script={script}
                context={context}
                models={catalog}
                catalogLoading={catalogLoading}
                catalogError={catalogError}
                frozen={aiFrozen}
                edited={hasUserEdits(shots, manualTitles)}
                binding={binding}
                onBusy={setAiBusy}
                onResult={applyAiShots}
                onCatalogUpdate={setCatalog}
              />
              )}
            </div>
          </details>

          {/* ② 镜头：一张卡一个镜头，只问"这个镜头里发生什么"，其余收进卡内折叠 */}
          <div className="storyboard-shots-head sb-section-head">
            <span className="sb-section-q">每个镜头里发生什么？</span>
            <span className="sb-count">{shots.length}/{MAX_SHOTS}</span>
            <button
              type="button"
              data-testid="storyboard-add-shot"
              disabled={freeze || shots.length >= MAX_SHOTS}
              onClick={addShot}
              className="sb-quiet sb-quiet--push"
            >
              + 加一个镜头
            </button>
          </div>

          {shots.length === 0 && (
            <div className="sb-empty">
              还没有镜头：粘贴脚本后按空行整理，或直接新增一个。
            </div>
          )}

          <div className="storyboard-shots sb-shot-grid">
            {shots.map((shot, index) => (
              <article key={shot.id} data-testid={`storyboard-shot-${index}`} className="storyboard-shot sb-shot">
                <div className="storyboard-shot-head sb-shot-head">
                  <span className="storyboard-shot-no">镜头 {String(index + 1).padStart(2, '0')}</span>
                  <button
                    type="button"
                    data-testid={`storyboard-up-${index}`}
                    aria-label={`上移第 ${index + 1} 个镜头`}
                    disabled={freeze || index === 0}
                    onClick={() => moveShot(index, -1)}
                    className="storyboard-icon"
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    data-testid={`storyboard-down-${index}`}
                    aria-label={`下移第 ${index + 1} 个镜头`}
                    disabled={freeze || index === shots.length - 1}
                    onClick={() => moveShot(index, 1)}
                    className="storyboard-icon"
                  >
                    ↓
                  </button>
                  <button
                    type="button"
                    data-testid={`storyboard-delete-${index}`}
                    aria-label={`删除第 ${index + 1} 个镜头`}
                    disabled={freeze}
                    onClick={() => deleteShot(index)}
                    className="storyboard-icon"
                  >
                    删除
                  </button>
                  <span className="sb-shot-limit">≤ {MAX_SHOT_PROMPT} 字</span>
                </div>

                <label className="sb-ask sb-ask--tight">
                  <textarea
                    data-testid={`storyboard-prompt-${index}`}
                    value={shot.prompt}
                    rows={3}
                    disabled={freeze}
                    onChange={(event) => updateShot(index, { prompt: event.target.value })}
                    className="storyboard-input sb-input"
                  />
                </label>

                <details className="sb-more">
                  <summary>还有 2 项可以留空：标题、运镜</summary>
                  <div className="sb-more-body">
                    <label className="sb-ask sb-ask--tight">
                      <span className="sb-ask-top">
                        <span className="sb-ask-q sb-ask-q--quiet">给它起个名字？</span>
                        <span className="sb-ask-limit">≤ {MAX_SHOT_TITLE} 字 · 留空按编号</span>
                      </span>
                      <input
                        data-testid={`storyboard-title-${index}`}
                        value={shot.title}
                        disabled={freeze}
                        onChange={(event) => updateShot(index, { title: event.target.value })}
                        className="storyboard-input sb-input"
                      />
                    </label>
                    <label className="sb-ask sb-ask--tight">
                      <span className="sb-ask-top">
                        <span className="sb-ask-q sb-ask-q--quiet">镜头怎么动？</span>
                        <span className="sb-ask-limit">≤ {MAX_SHOT_MOTION} 字 · 出视频时才用</span>
                      </span>
                      <textarea
                        data-testid={`storyboard-motion-${index}`}
                        value={shot.motion}
                        rows={2}
                        disabled={freeze}
                        onChange={(event) => updateShot(index, { motion: event.target.value })}
                        className="storyboard-input sb-input"
                      />
                    </label>
                  </div>
                </details>
              </article>
            ))}
          </div>

          {/* ③ 全局的可留空项：统一画面设定 + 角色参考图 */}
          <details className="sb-more sb-more--block">
            <summary>还有 2 项可选：统一画面设定、角色参考图（不填也能做）</summary>
            <div className="sb-more-body">
              <label className="sb-ask sb-ask--tight">
                <span className="sb-ask-top">
                  <span className="sb-ask-q sb-ask-q--quiet">这一批共同的设定是什么？</span>
                  <span className="sb-ask-limit">≤ {MAX_STORYBOARD_CONTEXT} 字</span>
                </span>
                <textarea
                  data-testid="storyboard-context"
                  value={context}
                  rows={2}
                  disabled={freeze}
                  placeholder="例如：主角小满，民国巷口，胶片颗粒质感"
                  onChange={(event) => setContext(event.target.value)}
                  className="storyboard-input sb-input"
                />
                <span className="sb-hint sb-hint--block">
                  角色 / 场景 / 风格，会加进每个图片 prompt
                </span>
              </label>

              {!closed && (
                <StoryboardReference
                  frozen={freeze}
                  binding={binding}
                  onChange={setReference}
                  onPickerOpenChange={setReferencePickerOpen}
                />
              )}
            </div>
          </details>

          {/* ④ 做什么、用什么做：一律问句，选择结果落在下面的链路预览里 */}
          <div className="sb-models">
            <div className="sb-ask">
              <div className="sb-ask-top">
                <span className="sb-ask-q">每个镜头做成什么？</span>
              </div>
              <Select
                testId="storyboard-mode"
                ariaLabel="分镜模式"
                value={mode}
                disabled={freeze}
                onChange={(next) => {
                  setMode(next === 'image-video' ? 'image-video' : 'image')
                  setVideoModelId('')
                }}
                className="storyboard-input"
                options={MODE_OPTIONS.map((option) => ({
                  value: option.id,
                  label: `${option.label} · ${option.hint}`,
                }))}
              />
            </div>

            <div className="storyboard-models sb-model-grid">
              <div className="sb-ask">
                <div className="sb-ask-top">
                  <span className="sb-ask-q">用哪个模型渲染图片？</span>
                  <span className="sb-ask-limit">必须选</span>
                </div>
                <Select
                  testId="storyboard-image-model"
                  ariaLabel="图片模型"
                  value={imageModelId}
                  disabled={freeze || catalogLoading || imageOptions.length === 0}
                  onChange={setImageModelId}
                  className="storyboard-input"
                  options={[
                    { value: '', label: catalogLoading ? '正在读取模型目录…' : '请选择图片模型' },
                    ...imageOptions.map((item) => ({
                      value: String(item.uid ?? item.id),
                      label: optionLabel(imageOptions, item),
                    })),
                  ]}
                />
                {imageMissing && <span className="storyboard-warn">{imageMissing}</span>}
                {referenceModelBlocked && (
                  <span className="storyboard-warn" data-testid="storyboard-reference-model-warn">
                    所选图片模型不支持参考图，请手动重新选择（不会自动换模型），或移除角色参考图
                  </span>
                )}
              </div>

              {needsVideo && (
                <div className="sb-ask">
                  <div className="sb-ask-top">
                    <span className="sb-ask-q">用哪个模型渲染视频？</span>
                    <span className="sb-ask-limit">只列支持参考图的</span>
                  </div>
                  <Select
                    testId="storyboard-video-model"
                    ariaLabel="视频模型"
                    value={videoModelId}
                    disabled={freeze || catalogLoading || videoOptions.length === 0}
                    onChange={setVideoModelId}
                    className="storyboard-input"
                    options={[
                      { value: '', label: catalogLoading ? '正在读取模型目录…' : '请选择视频模型' },
                      ...videoOptions.map((item) => ({
                        value: String(item.uid ?? item.id),
                        label: optionLabel(videoOptions, item),
                      })),
                    ]}
                  />
                  {videoMissing && <span className="storyboard-warn">{videoMissing}</span>}
                </div>
              )}
            </div>
          </div>

          {catalogError && (
            <div role="alert" data-testid="storyboard-catalog-error" className="storyboard-error sb-error">
              <span>{catalogError}</span>
              <button
                type="button"
                data-testid="storyboard-catalog-retry"
                onClick={() => { setCatalog(null); loadCatalog() }}
                disabled={freeze || !bindingReady}
                className="storyboard-chip"
                style={{ marginLeft: 8 }}
              >
                重新读取目录
              </button>
            </div>
          )}
          {!catalogError && catalog !== null && catalog.length === 0 && (
            <div role="alert" data-testid="storyboard-catalog-empty" className="storyboard-error sb-error">
              {CATALOG_EMPTY}
            </div>
          )}

          {/* ⑤ 结果预览：一条链路 + 逐类价格，替代原来的"价格明细表" */}
          <div className="sb-preview">
            <div className="sb-preview-head">
              <span className="sb-preview-title">插入后画布上会出现</span>
              <span className="sb-preview-count">
                {plan.ok
                  ? `${plan.nodeCount} 个节点 · ${plan.edgeCount} 条连线`
                  : `${shots.length} 个镜头 · 未就绪`}
              </span>
            </div>

            {shots.length === 0 ? (
              <div className="sb-hint">还没有镜头：整理或新增之后，链路会出现在这里。</div>
            ) : (
              <div className="sb-chain">
                <span className="sb-chain-node">{shots.length} 个镜头</span>
                <span className="sb-chain-arrow" aria-hidden="true">→</span>
                <span className="sb-chain-node sb-chain-node--brand">图片节点 × {shots.length}</span>
                {needsVideo && (
                  <>
                    <span className="sb-chain-arrow" aria-hidden="true">→</span>
                    <span className="sb-chain-node">视频节点 × {shots.length}</span>
                  </>
                )}
              </div>
            )}

            {plan.prices.length > 0 ? (
              <div className="storyboard-price sb-price">
                {plan.prices.map((entry) => (
                  <div key={entry.kind} data-testid={`storyboard-price-${entry.kind}`} className="sb-price-line">
                    <div>
                      <span className="sb-price-title">{entry.title}</span>
                      {' · '}
                      <span className="sb-price-value">{entry.note.label}</span>
                    </div>
                    <div className="storyboard-dim">{entry.note.detail}</div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="sb-hint">还没选模型：选好之后这里会写明一次要花多少。</div>
            )}

            <div className="sb-preview-note">
              插入只是把节点摆好：不提交任务、不生成、不扣费；要生成时你自己点运行。
            </div>
          </div>

          {submitError && (
            <div role="alert" data-testid="storyboard-error" className="storyboard-error sb-error">
              {submitError}
            </div>
          )}
        </div>

        <footer className="storyboard-foot sb-foot">
          <div className="sb-foot-text">
            <div data-testid="storyboard-summary" className="storyboard-summary">
              {plan.ok
                ? `将新增 ${plan.nodeCount} 个节点、${plan.edgeCount} 条连线 · ${plan.shots.length} 个镜头`
                : plan.blockers[0] ?? '资料还不完整'}
            </div>
            <div className="storyboard-dim storyboard-note">
              插入会随画布自动保存；未插入的内容关闭后不保留。
            </div>
          </div>
          <button
            type="button"
            data-testid="storyboard-insert"
            disabled={!canSubmit}
            onClick={() => void submit()}
            className="storyboard-primary"
          >
            {submitting ? '插入中…' : '插入分镜流程'}
          </button>
        </footer>
      </div>
    </div>
  )
}
