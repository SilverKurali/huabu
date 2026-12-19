import { useCallback, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent } from 'react'

import type { ModelDto } from '@/api/client'
import { listModels, uploadImage, validateAssets } from '@/api/client'
import { LibraryPicker } from '@/components/LibraryPicker'
import { Select } from '@/components/Select'
import { canvasBinding, isSameBinding, useCanvasStore, type CanvasBinding } from '@/store/canvas'
import './GuidedTemplateDialog.css'

import { chooseModels, missingModelReason } from './modelChoice'
import {
  GUIDED_TEMPLATES,
  findGuidedTemplate,
  planGuided,
  type GuidedForm,
  type GuidedTemplateId,
  type GuidedTextId,
} from './templateSpecs'

/**
 * 「从模板开始」引导弹窗。
 *
 * 这个组件的职责只有三件：收集需求、让用户**显式**选模型、把校验过的东西
 * 一次性交给 store。它本身绝不生成、绝不扣费、绝不保存。
 *
 * 所有异步（读目录、校验素材、上传）都带两道护栏：
 * 1. `opToken`：关闭/切模板/换素材会 +1，旧响应回来发现 token 不同就直接丢弃；
 * 2. `canvasBinding()`：每次 await 之后重新比对会话与画布世代，A→B→A、换账号、
 *    重新登录都会让旧结果失效，绝不把节点插到已经离开的图上。
 */
export interface GuidedTemplateDialogProps {
  origin: { x: number; y: number }
  initialTemplateId?: GuidedTemplateId
  onClose: () => void
}

type AssetStatus = 'checking' | 'ok' | 'missing' | 'wrong-kind' | 'error'

interface PickedAsset {
  id: string
  label?: string
  status: AssetStatus
}

const ASSET_REASON: Record<'missing' | 'wrong-kind' | 'error', string> = {
  missing: '这份素材已不存在或不属于当前账号，请重新选择',
  'wrong-kind': '只能选图片素材',
  error: '无法确认素材归属，请稍后重试',
}

/**
 * 下拉选项文案。
 *
 * 同名模型可能挂在多个供应商下（`id` 相同、`uid` 不同）：只显示 display_name
 * 用户根本分不清该选哪一条。所以只要当前可选项里出现了多个渠道，就补上渠道名；
 * 只有一个渠道时保持原来的干净文案。value 始终是 `uid ?? id`，不受展示影响。
 */
function optionLabel(options: ModelDto[], model: ModelDto): string {
  const providers = new Set(options.map((item) => item.provider_name || item.provider))
  if (providers.size <= 1) return model.display_name
  return `${model.display_name} · ${model.provider_name || model.provider}`
}

const CATALOG_FAILED = '无法读取模型目录，暂时不能插入'
const CATALOG_EMPTY = '后台没有启用任何模型'
const BINDING_LOST = '插入期间画布或账号已变化，未插入任何节点'

function isPortalledSelectFocus(panel: HTMLDivElement, active: HTMLElement): boolean {
  const listbox = active.closest<HTMLElement>('[role="listbox"]')
  if (!listbox?.id) return false
  return Array.from(panel.querySelectorAll<HTMLElement>('[role="combobox"][aria-controls]'))
    .some((trigger) => trigger.getAttribute('aria-controls') === listbox.id)
}

export function GuidedTemplateDialog({ origin, initialTemplateId = 'product-photo', onClose }: GuidedTemplateDialogProps) {
  const [templateId, setTemplateId] = useState<GuidedTemplateId>(initialTemplateId)
  const [texts, setTexts] = useState<Partial<Record<GuidedTextId, string>>>({})
  const [asset, setAsset] = useState<PickedAsset | null>(null)
  const [modelId, setModelId] = useState('')
  const [polishEnabled, setPolishEnabled] = useState(false)
  const [polishModelId, setPolishModelId] = useState('')
  const [catalog, setCatalog] = useState<ModelDto[] | null>(null)
  const [catalogError, setCatalogError] = useState('')
  const [assetError, setAssetError] = useState('')
  const [submitError, setSubmitError] = useState('')
  const [submitting, setSubmitting] = useState(false)
  /** 当前打开的选择器实例（null=没开）；每次打开都换新 id */
  const [pickerId, setPickerId] = useState<number | null>(null)
  const [uploadBusy, setUploadBusy] = useState(false)
  const [bindingReady, setBindingReady] = useState(false)

  /** 弹窗实例操作序号：关闭、切模板、换素材都会递增，用来作废旧请求 */
  const opToken = useRef(0)
  /** 素材校验序号：A/B 乱序返回时只认最后一次选择 */
  const assetToken = useRef(0)
  const bindRef = useRef<CanvasBinding | null>(null)
  /**
   * 选择器实例序号与"当前实例"。
   *
   * LibraryPicker 的 onPick/onClose 是在 upload 的 await **之后**才调用的（旧 props），
   * 期间用户可能已经关掉它、甚至又开了一个新的。只比"当前 token"会把 A 的迟到回调
   * 认领成 B 的选择，所以每次打开都分配独立实例 id，回调必须带着 id 来对。
   */
  const pickerSeq = useRef(0)
  const pickerIdRef = useRef<number | null>(null)
  /** 打开那个实例时的 token 与画布世代 */
  const pickerBindRef = useRef<{ token: number; bind: CanvasBinding | null } | null>(null)
  const lockRef = useRef(false)
  const panelRef = useRef<HTMLDivElement>(null)
  const restoreFocusRef = useRef<HTMLElement | null>(null)

  const spec = findGuidedTemplate(templateId) ?? GUIDED_TEMPLATES[0]

  // 打开时绑定一次上下文，并在关闭（含卸载）时让所有在飞的请求失效
  useEffect(() => {
    let alive = true
    restoreFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    panelRef.current?.focus()
    const bind = canvasBinding()
    bindRef.current = bind
    setBindingReady(Boolean(bind))
    setCatalog(null)
    setCatalogError('')
    // 首次读目录也要过绑定这一关：打开瞬间已经切走/换号就不写任何目录
    listModels()
      .then((list) => {
        if (!alive) return
        if (!bind || !isSameBinding(bind)) { setCatalogError(BINDING_LOST); return }
        setCatalog(list)
      })
      .catch(() => {
        if (!alive) return
        if (!bind || !isSameBinding(bind)) { setCatalogError(BINDING_LOST); return }
        setCatalogError(CATALOG_FAILED)
      })
    return () => {
      alive = false
      opToken.current++
      const restore = restoreFocusRef.current
      restoreFocusRef.current = null
      if (restore && document.contains(restore)) restore.focus()
    }
  }, [])

  // 重渲染后若原控件已消失则收回焦点；portal 下拉与嵌套素材库不是焦点外泄。
  useEffect(() => {
    if (pickerId !== null) return
    const panel = panelRef.current
    if (!panel) return
    const active = document.activeElement
    if (!active || active === document.body || !panel.contains(active)) {
      if (active instanceof HTMLElement && isPortalledSelectFocus(panel, active)) return
      panel.focus()
    }
  })

  const form: GuidedForm = {
    texts,
    assetId: asset?.status === 'ok' ? asset.id : undefined,
    modelId: modelId || undefined,
    polish: spec.hasPolish ? { enabled: polishEnabled, modelId: polishModelId || undefined } : undefined,
  }
  const plan = planGuided(templateId, form, catalog ?? [])
  const catalogLoading = catalog === null && !catalogError
  const catalogUnusable = Boolean(catalogError) || (catalog !== null && catalog.length === 0)

  const kind = spec.modelKind
  const need = spec.modelNeedsReference ? 'reference' : 'none'
  const mainOptions = chooseModels(catalog ?? [], kind, need)
  const mainMissing = catalog && catalog.length > 0
    ? missingModelReason(catalog, kind, need)
    : null
  const polishOptions = chooseModels(catalog ?? [], 'text', 'none')

  const expectedNodes = spec.hasPolish && polishEnabled ? 2 : 1
  const canSubmit = bindingReady && !submitting && !catalogLoading && !catalogUnusable

  function stillCurrent(token: number): boolean {
    return token === opToken.current
  }

  /** 现在还绑在同一会话、同一画布世代吗？（每个 await 之后都要问一次） */
  function bindOk(): boolean {
    const bind = bindRef.current
    return Boolean(bind) && isSameBinding(bind as CanvasBinding)
  }

  /** await 之后的统一检查：先看 token（关闭/切模板），再比对绑定（换画布/换账号）。 */
  function bindingLost(token: number): boolean {
    // token 变了说明弹窗已关闭或被新操作取代：静默退出，不写任何提示
    if (!stillCurrent(token)) return true
    const bind = bindRef.current
    if (!bind || !isSameBinding(bind)) {
      setSubmitError(BINDING_LOST)
      return true
    }
    return false
  }

  function setText(id: GuidedTextId, value: string) {
    setTexts((prev) => ({ ...prev, [id]: value }))
  }

  function switchTemplate(id: GuidedTemplateId) {
    if (id === templateId) return
    opToken.current++
    assetToken.current++
    setTemplateId(id)
    setModelId('')
    setPolishEnabled(false)
    setPolishModelId('')
    setSubmitError('')
    setAssetError('')
    closePicker()
    // 校验中的素材还没结论：直接清掉，避免把"校验中"挂到新模板上
    setAsset((prev) => (prev && prev.status === 'ok' ? prev : null))
  }

  function close() {
    opToken.current++
    closePicker()
    onClose()
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (pickerId !== null) return
    if (event.key === 'Escape') {
      if (event.defaultPrevented) return
      const target = event.target
      if (target instanceof HTMLElement && target.closest('[role="combobox"][aria-expanded="true"]')) return
      event.preventDefault()
      event.stopPropagation()
      close()
      return
    }
    if (event.key !== 'Tab') return
    const panel = panelRef.current
    if (!panel) return
    const active = document.activeElement
    if (active && !panel.contains(active)) {
      if (active instanceof HTMLElement && isPortalledSelectFocus(panel, active)) return
      event.preventDefault()
      panel.focus()
      return
    }
    const focusables = Array.from(panel.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), '
        + 'textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    )).filter((element) => element.tabIndex >= 0)
    if (focusables.length === 0) return
    const first = focusables[0]
    const last = focusables[focusables.length - 1]
    if (event.shiftKey && (active === first || active === panel)) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && (active === last || active === panel)) {
      event.preventDefault()
      first.focus()
    }
  }

  /** 每次打开都分配独立实例 id，并记下这一刻的 token 与世代 */
  function openPicker() {
    const instance = ++pickerSeq.current
    pickerIdRef.current = instance
    pickerBindRef.current = { token: opToken.current, bind: bindRef.current }
    setPickerId(instance)
  }

  /**
   * 只允许"当前这个"选择器被关闭。
   * 旧实例迟到的 onClose 不能把用户刚打开的新选择器关掉。
   */
  function closePicker(instance?: number) {
    if (instance !== undefined && instance !== pickerIdRef.current) return
    pickerIdRef.current = null
    pickerBindRef.current = null
    setPickerId(null)
  }

  /**
   * 素材库回调：实例 id、打开时的 token、打开时的画布世代三者都对得上才算数。
   * 任何一项不符都只是旧结果的回声，直接丢弃（不认领、不关新选择器）。
   */
  function handlePick(instance: number, id: string, label?: string) {
    if (instance !== pickerIdRef.current) return
    const opened = pickerBindRef.current
    closePicker(instance)
    if (!opened) return
    if (opened.token !== opToken.current) return
    if (!opened.bind || !isSameBinding(opened.bind)) {
      setAssetError(BINDING_LOST)
      return
    }
    void checkAsset(id, label)
  }

  const checkAsset = useCallback(async (id: string, label?: string) => {
    const token = ++assetToken.current
    const op = opToken.current
    setAsset({ id, label, status: 'checking' })
    setAssetError('')

    let next: AssetStatus
    try {
      const found = await validateAssets([id])
      const hit = found.find((item) => item.id === id)
      if (!hit) next = 'missing'
      else if (hit.kind !== 'image') next = 'wrong-kind'
      else next = 'ok'
    } catch {
      next = 'error'
    }

    // 旧选择/已关闭：结论一律不落地
    if (token !== assetToken.current || op !== opToken.current) return
    // 已切画布/换账号：这张图的归属结论对当前上下文无效
    if (!bindOk()) {
      setAsset(null)
      setAssetError(BINDING_LOST)
      return
    }
    setAsset({ id, label, status: next })
    setAssetError(next === 'ok' ? '' : ASSET_REASON[next as 'missing' | 'wrong-kind' | 'error'])
  }, [])

  async function upload(file: File | undefined) {
    if (!file) return
    const op = opToken.current
    setUploadBusy(true)
    setAssetError('')
    try {
      const result = await uploadImage(file)
      // 关闭/切模板 → 旧结果作废；换画布/换账号 → 也不能当成本次选择
      if (op !== opToken.current) return
      if (!bindOk()) {
        setAssetError(BINDING_LOST)
        return
      }
      await checkAsset(result.asset_id, file.name)
    } catch (error) {
      if (op !== opToken.current) return
      if (!bindOk()) {
        setAssetError(BINDING_LOST)
        return
      }
      setAssetError(error instanceof Error ? error.message : '上传失败，请重试')
    } finally {
      setUploadBusy(false)
    }
  }

  async function submit() {
    if (lockRef.current) return
    const token = opToken.current
    const specNow = findGuidedTemplate(templateId)
    if (!specNow) return

    // 提交期字段快照：点击之后用户再改表单/素材，不参与这一次插入
    const snapshot: GuidedForm = {
      texts: { ...texts },
      assetId: asset?.status === 'ok' ? asset.id : undefined,
      modelId: modelId || undefined,
      polish: specNow.hasPolish
        ? { enabled: polishEnabled, modelId: polishModelId || undefined }
        : undefined,
    }
    const pickedAsset = asset

    lockRef.current = true
    setSubmitting(true)
    setSubmitError('')

    try {
      // 1) 素材插入前再校验一次（用户可能停留很久，素材也可能被删/换号）
      if (specNow.needsAsset) {
        if (!pickedAsset || pickedAsset.status !== 'ok') {
          setSubmitError(`请选择${specNow.assetLabel}`)
          return
        }
        let verified = false
        let wrongKind = false
        try {
          const found = await validateAssets([pickedAsset.id])
          const hit = found.find((item) => item.id === pickedAsset.id)
          verified = Boolean(hit && hit.kind === 'image')
          // 归属正确但类型不对：和"不存在/不属于你"是两回事，不能共用一个文案
          wrongKind = Boolean(hit && hit.kind !== 'image')
        } catch {
          if (bindingLost(token)) return
          setSubmitError(ASSET_REASON.error)
          return
        }
        if (bindingLost(token)) return
        if (!verified) {
          setSubmitError(wrongKind ? ASSET_REASON['wrong-kind'] : ASSET_REASON.missing)
          return
        }
      }

      // 2) 插入前刷新模型目录：只用结果做本次校验与计划，不写全局
      let fresh: ModelDto[]
      try {
        fresh = await listModels()
      } catch {
        if (bindingLost(token)) return
        setSubmitError(CATALOG_FAILED)
        return
      }
      if (bindingLost(token)) return
      if (fresh.length === 0) {
        setSubmitError(CATALOG_EMPTY)
        return
      }
      // 让弹窗里的下拉与价格换成刚刚这一份：下架/能力变化后用户要能当场重新选
      setCatalog(fresh)

      // 3) 用快照 + 新鲜目录重新计划：下架/能力变化/价格变化都在这里拦下
      const next = planGuided(templateId, snapshot, fresh)
      if (!next.ok) {
        setSubmitError(next.blockers.join('；'))
        return
      }

      // 4) 原子插入（store 内做预算预检、发布已验证目录、一次 insertGraph）
      const result = useCanvasStore.getState().insertGuided(next, origin, fresh)
      if (!result.ok) {
        setSubmitError(result.message ?? '插入失败，画布未改动')
        return
      }
      opToken.current++
      onClose()
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : '插入失败，画布未改动')
    } finally {
      lockRef.current = false
      setSubmitting(false)
    }
  }

  // 只把「必填」摆在台面上：参考图生视频这类没有必填项的模板，用第一个字段顶上，
  // 其余都收进「可以留空」的折叠区 —— 目的是别让人一进来就面对一张表单。
  const requiredFields = spec.fields.filter((field) => field.required)
  const primaryFields = requiredFields.length > 0 ? requiredFields : spec.fields.slice(0, 1)
  const restFields = spec.fields.filter((field) => !primaryFields.includes(field))
  const needChips = [
    spec.needsAsset ? `要 1 张${spec.assetLabel ?? '图'}` : null,
    requiredFields.length > 0 ? '要 1 句话' : null,
  ].filter(Boolean) as string[]

  const renderField = (field: (typeof spec.fields)[number], quiet = false) => (
    <label key={field.id} style={{ display: 'block', marginBottom: quiet ? 8 : 10 }}>
      <span className="gt-ask-top">
        <span className={quiet ? 'gt-ask-q gt-ask-q--quiet' : 'gt-ask-q'}>{ASK_TEXT[field.id] ?? field.label}</span>
        <span className="gt-ask-limit">≤ {field.maxLength} 字</span>
      </span>
      {field.multiline ? (
        <textarea
          data-testid={`guided-field-${field.id}`}
          className="gt-input gt-input--multi"
          value={texts[field.id] ?? ''}
          placeholder={field.placeholder}
          disabled={submitting}
          rows={3}
          onChange={(event) => setText(field.id, event.target.value)}
        />
      ) : (
        <input
          data-testid={`guided-field-${field.id}`}
          className="gt-input"
          value={texts[field.id] ?? ''}
          placeholder={field.placeholder}
          disabled={submitting}
          onChange={(event) => setText(field.id, event.target.value)}
        />
      )}
    </label>
  )

  return (
    <div style={backdropStyle} onMouseDown={(event) => { if (event.target === event.currentTarget) close() }}>
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label="从模板开始"
        data-testid="guided-template-dialog"
        tabIndex={-1}
        onKeyDown={handleKeyDown}
        className="gt-panel"
        style={panelStyle}
      >
        <div className="gt-head">
          <div>
            <div className="gt-title">从模板开始</div>
            <div className="gt-sub">挑一个模板，插一句你的需求 —— 流程我帮你搭好</div>
          </div>
          <button
            onClick={close}
            aria-label="关闭"
            data-testid="guided-close"
            style={{ ...linkButtonStyle, marginLeft: 'auto' }}
          >
            关闭
          </button>
        </div>

        {/* 模板＝三张卡片：图标、一句话、要什么。点哪张，下面就换成哪张的问题 */}
        <div className="gt-cards" role="group" aria-label="选择模板">
          {GUIDED_TEMPLATES.map((item) => {
            const active = item.id === templateId
            return (
              <button
                key={item.id}
                type="button"
                data-testid={`guided-template-${item.id}`}
                aria-pressed={active}
                onClick={() => switchTemplate(item.id)}
                disabled={submitting}
                className={`gt-card${active ? ' is-active' : ''}`}
              >
                <span className="gt-card-top">
                  <KindGlyph kind={item.modelKind} />
                  <span className="gt-card-name">{item.name}</span>
                  {active && <span className="gt-card-check" aria-hidden="true">✓</span>}
                </span>
                <span className="gt-card-desc">{item.description}</span>
                <span className="gt-card-needs">
                  {(item.needsAsset ? [`要 1 张${item.assetLabel ?? '图'}`] : []).map((need) => (
                    <span key={need} className="gt-need">{need}</span>
                  ))}
                  {item.fields.some((field) => field.required) && <span className="gt-need">要 1 句话</span>}
                </span>
              </button>
            )
          })}
        </div>

        <div className="gt-body">
          {primaryFields.map((field) => renderField(field))}
          {needChips.length > 0 && restFields.length === 0 && (
            <div className="gt-ask-hint">说完这句就能插入；后面还能在节点上改。</div>
          )}

          {restFields.length > 0 && (
            <details className="gt-more">
              <summary>还有 {restFields.length} 项细节，可以留空（有默认）</summary>
              <div className="gt-more-body">{restFields.map((field) => renderField(field, true))}</div>
            </details>
          )}

          {spec.needsAsset && (
            <div className="gt-drop">
              <div className="gt-ask-top">
                <span className="gt-ask-q">{spec.assetLabel} *</span>
                <span className="gt-ask-limit">图片，一张就够</span>
              </div>
              <div className="gt-drop-body">
                <button
                  onClick={openPicker}
                  disabled={submitting || uploadBusy}
                  data-testid="guided-pick-asset"
                  style={chipStyle}
                >
                  从素材库选
                </button>
                <label style={{ ...chipStyle, cursor: submitting || uploadBusy ? 'default' : 'pointer' }}>
                  {uploadBusy ? '上传中…' : '上传图片'}
                  <input
                    type="file"
                    accept="image/*"
                    data-testid="guided-upload"
                    disabled={submitting || uploadBusy}
                    tabIndex={-1}
                    onChange={(event) => void upload(event.target.files?.[0])}
                    style={{ display: 'none' }}
                  />
                </label>
                <span data-testid="guided-asset-status" className="gt-drop-status">
                  {asset?.status === 'checking'
                    ? '正在校验素材…'
                    : asset?.status === 'ok'
                      ? `已选择：${asset.label ?? asset.id.slice(0, 8)}`
                      : asset
                        ? '素材不可用'
                        : '还没有选择素材'}
                </span>
              </div>
              {assetError && (
                <div role="alert" data-testid="guided-asset-error" className="gt-error">
                  {assetError}
                </div>
              )}
              <div className="gt-drop-hint">上传的素材会保留在素材库；取消或关闭这个窗口不会删除它。</div>
            </div>
          )}

          <div className="gt-model">
            <div className="gt-ask-top">
              <span className="gt-ask-q">用哪个模型来生成？</span>
              <span className="gt-ask-limit">必须手动选</span>
            </div>
            <Select
              testId="guided-model"
              ariaLabel="生成模型"
              value={modelId}
              disabled={submitting || catalogLoading || mainOptions.length === 0}
              onChange={setModelId}
              style={selectStyle}
              options={[
                { value: '', label: catalogLoading ? '正在读取模型目录…' : '请选择生成模型' },
                ...mainOptions.map((item) => ({
                  value: String(item.uid ?? item.id),
                  label: optionLabel(mainOptions, item),
                })),
              ]}
            />
            {catalogError && (
              <div role="alert" data-testid="guided-catalog-error" className="gt-error">
                {catalogError}
              </div>
            )}
            {!catalogError && catalog !== null && catalog.length === 0 && (
              <div role="alert" data-testid="guided-catalog-empty" className="gt-error">
                {CATALOG_EMPTY}
              </div>
            )}
            {mainMissing && <div role="status" className="gt-warn">{mainMissing}</div>}
          </div>

          {spec.hasPolish && (
            <div className="gt-polish">
              <label className="gt-polish-toggle">
                <input
                  type="checkbox"
                  data-testid="guided-polish-toggle"
                  checked={polishEnabled}
                  disabled={submitting}
                  onChange={(event) => {
                    setPolishEnabled(event.target.checked)
                    if (!event.target.checked) setPolishModelId('')
                  }}
                />
                先把这句文案改写成画面描述（多一个文本节点，默认关闭）
              </label>
              {polishEnabled && (
                <div style={{ marginTop: 8 }}>
                  <Select
                    testId="guided-polish-model"
                    ariaLabel="改写用的文本模型"
                    value={polishModelId}
                    disabled={submitting || catalogLoading || polishOptions.length === 0}
                    onChange={setPolishModelId}
                    style={selectStyle}
                    options={[
                      { value: '', label: catalogLoading ? '正在读取模型目录…' : '请选择文本模型' },
                      ...polishOptions.map((item) => ({
                        value: String(item.uid ?? item.id),
                        label: optionLabel(polishOptions, item),
                      })),
                    ]}
                  />
                </div>
              )}
            </div>
          )}
        </div>

        <div data-testid="guided-price" className="gt-preview">
          <div className="gt-preview-head">
            <span className="gt-preview-title">插入后画布上会出现</span>
            <span className="gt-preview-count">{plan.ok ? plan.nodes.length : expectedNodes} 个节点</span>
          </div>
          <div className="gt-chain">
            {spec.needsAsset && <span className="gt-chain-node">你的{spec.assetLabel ?? '素材'}</span>}
            {spec.hasPolish && polishEnabled && <span className="gt-chain-node">文本 · 改写</span>}
            {(spec.needsAsset || (spec.hasPolish && polishEnabled)) && (
              <span className="gt-chain-arrow" aria-hidden="true">→</span>
            )}
            <span className="gt-chain-node gt-chain-node--brand">生成节点 · {spec.modelKind}</span>
          </div>
          {plan.prices.length === 0 && <div className="gt-preview-note">还没选模型，先选了才知道要花多少</div>}
          {plan.prices.map((entry) => (
            <div key={entry.title} data-testid={`guided-price-${entry.title}`} className="gt-price-line">
              <div className="gt-price-title">
                {entry.title} · <span className="gt-price-value">{entry.note.label}</span>
              </div>
              <div className="gt-price-detail">{entry.note.detail}</div>
            </div>
          ))}
          <div className="gt-preview-note">
            插入只是把节点摆好：不提交任务、不扣费。之后点节点上的 ↑ 或「运行全部」才按上表计费。
          </div>
        </div>

        {submitError && (
          <div role="alert" data-testid="guided-error" className="gt-error gt-error--strong">
            {submitError}
          </div>
        )}

        <div className="gt-foot">
          <span className="gt-foot-note">
            {bindingReady
              ? '免费额度与付费积分各管各的：免费不够不能用付费顶替，付费欠款也不影响免费通道。'
              : '画布还没准备好，暂时不能插入。'}
          </span>
          <button
            onClick={() => void submit()}
            disabled={!canSubmit}
            data-testid="guided-insert"
            className="gt-cta"
            style={{
              ...primaryButtonStyle,
              opacity: canSubmit ? 1 : 0.5,
              cursor: canSubmit ? 'pointer' : 'default',
            }}
          >
            {submitting ? '插入中…' : '插入流程'}
          </button>
        </div>

        {pickerId !== null && (
          <LibraryPicker
            kind="image"
            onPick={(id, label) => handlePick(pickerId, id, label)}
            onClose={() => closePicker(pickerId)}
          />
        )}
      </div>
    </div>
  )
}

/** 模板卡与链路预览上的小图标：按生成节点的类型画，不用文字说明。 */
function KindGlyph({ kind }: { kind: 'image' | 'video' | 'text' | string }) {
  const paths: Record<string, string> = {
    image: 'M4 5h16v14H4zM8 11l3 3 3-4 4 5H6zM9 8.5h.01',
    video: 'M4 6h11v12H4zM15 10l5-3v10l-5-3z',
    text: 'M5 6h14M12 6v12M9 18h6',
  }
  return (
    <svg
      className="gt-glyph"
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.55"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[kind] ?? paths.text} />
    </svg>
  )
}

/** 字段的问句：把「标签 + 星号」换成一句人话，少一点填表感。 */
const ASK_TEXT: Partial<Record<GuidedTextId, string>> = {
  productName: '这是什么商品？',
  sellingPoint: '它好在哪（卖点）',
  style: '想要什么风格',
  motion: '你想让它怎么动？',
  copy: '想配图的那句话',
}

const backdropStyle: CSSProperties = {
  position: 'fixed',
  inset: 0,
  background: 'rgba(0,0,0,0.55)',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  zIndex: 'var(--z-modal, 80)',
  padding: 'var(--space-6, 24px)',
}

const panelStyle: CSSProperties = {
  width: 'min(760px, 100%)',
  maxHeight: '84vh',
  overflow: 'auto',
  background: 'var(--float-bg, #191e22)',
  border: '1px solid var(--border-l2, #ffffff1c)',
  borderRadius: 'var(--radius-lg, 14px)',
  padding: 16,
  color: 'var(--text-primary, #f5f7fa)',
  boxShadow: '0 var(--space-6, 24px) 64px rgba(0,0,0,0.55)',
}

const chipStyle: CSSProperties = {
  background: 'transparent',
  border: '1px solid var(--border-l2, #ffffff1c)',
  borderRadius: 'var(--radius-chip, 6px)',
  padding: '5px 12px',
  color: 'var(--text-secondary, #b2bbc5)',
  fontSize: 12,
  cursor: 'pointer',
}

const linkButtonStyle: CSSProperties = {
  background: 'none',
  border: 'none',
  color: 'var(--text-tertiary, #89949f)',
  fontSize: 12,
  cursor: 'pointer',
  padding: 0,
}

const inputStyle: CSSProperties = {
  display: 'block',
  width: '100%',
  marginTop: 5,
  padding: '7px 9px',
  background: 'var(--canvas-node-bg, #171b1f)',
  border: '1px solid var(--border-l1, #ffffff12)',
  borderRadius: 'var(--radius-control, 10px)',
  color: 'var(--text-primary, #f5f7fa)',
  fontSize: 12,
  lineHeight: 1.5,
  outline: 'none',
  fontFamily: 'inherit',
}

const selectStyle: CSSProperties = {
  width: '100%',
  padding: '7px 9px',
  background: 'var(--canvas-node-bg, #171b1f)',
  border: '1px solid var(--border-l1, #ffffff12)',
  borderRadius: 'var(--radius-control, 10px)',
  color: 'var(--text-primary, #f5f7fa)',
  fontSize: 12,
}

const priceBoxStyle: CSSProperties = {
  border: '1px solid var(--border-l1, #ffffff12)',
  borderRadius: 'var(--radius-control, 10px)',
  padding: 10,
  background: 'var(--canvas-node-bg, #171b1f)',
}

const primaryButtonStyle: CSSProperties = {
  border: 'none',
  borderRadius: 'var(--radius-control, 10px)',
  padding: '8px 18px',
  background: 'var(--brand, #04caf6)',
  color: 'var(--on-brand, #000000)',
  fontSize: 12,
}
