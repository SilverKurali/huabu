import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import { isDialogFocusAlive, isDialogFocusCurrent, useDialogFocus } from '@/components/useDialogFocus'
import { useCanvasStore } from '@/store/canvas'

import {
  CELL_EDGE,
  MAX_SHEET_SOURCES,
  SHEET_BACKGROUNDS,
  SHEET_COLUMNS,
  SHEET_GAPS,
  orderSources,
  planSheet,
  type SheetColumns,
  type SheetFit,
} from './sheetLayout'
import { renderSheet, sheetToPngBlob } from './sheetRender'
import { loadSheet, SheetLoadError, type LoadedSheet } from './sheetSource'
import { isSheetSaveContextLive, readSheetSaveContext, saveSheetAsNode } from './saveSheet'

import './ContactSheetDialog.css'

/**
 * 「联系表」弹窗：把选中的 2–9 张图排成一张联系表（入口与标题统一叫联系表；
 * 新图片节点的默认名仍是「拼合 N 张」，因为那是这张图本身的名字）。
 *
 * 四条边界：
 * 1. **顺序不由用户拖**：拼合顺序 = 画布顺序（与分镜表同口径）。给一个能拖的列表，
 *    就得再回答"拖完存哪"，而画布顺序才是用户在图上看到的那个顺序。
 * 2. **预览是真渲染**：不是 CSS 摆九宫格，而是真的按 `planSheet` 画到 canvas 再缩放显示——
 *    否则预览和保存出来的图会不一样。
 * 3. **加载失败整批失败**：缺一张的拼合图看起来像"排版错了"，用户想不到是素材丢了。
 * 4. **保存前复核三次绑定**：由 `saveSheetAsNode` 负责，这里只负责在窗口里如实显示结果。
 */
export interface ContactSheetDialogProps {
  nodeIds: string[]
  onClose: () => void
  /**
   * 保存成功后回调（在 `onClose` 之前）。
   *
   * 为什么需要它：窗口一关，里面那句"已保存"就没人看得见了 —— 实测弹窗关掉后
   * 那条提示从未进入 DOM。拼合出的节点落在源图右下 80px，用户在视口里不一定能看到，
   * 所以"到底成没成"必须由**画布层**给一句反馈，而不是随窗口一起消失。
   */
  onSaved?: (nodeId: string) => void
}

type Phase = 'loading' | 'ready' | 'error' | 'saving'

export function ContactSheetDialog({ nodeIds, onClose, onSaved }: ContactSheetDialogProps) {
  const nodes = useCanvasStore((s) => s.nodes)

  const [phase, setPhase] = useState<Phase>('loading')
  const [loadError, setLoadError] = useState('')
  const [loaded, setLoaded] = useState<LoadedSheet | null>(null)
  const [columns, setColumns] = useState<SheetColumns>(2)
  const [gap, setGap] = useState<number>(8)
  const [background, setBackground] = useState<string>(SHEET_BACKGROUNDS[2])
  const [fit, setFit] = useState<SheetFit>('cover')
  const [title, setTitle] = useState('')
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null)
  const [reloadKey, setReloadKey] = useState(0)

  const previewRef = useRef<HTMLDivElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const savingRef = useRef(false)
  const requestClose = useCallback(() => {
    if (!savingRef.current) onClose()
  }, [onClose])
  const dialogFocus = useDialogFocus<HTMLDivElement>({ onClose: requestClose, initialFocusRef: closeRef, windowEscape: true })
  const aliveRef = useRef(true)

  useEffect(() => {
    aliveRef.current = true
    return () => { aliveRef.current = false }
  }, [])

  /** 源节点按画布顺序固定下来：加载、预览、保存都用同一份顺序 */
  const orderedNodes = useMemo(() => {
    const picked = nodes.filter((node) => nodeIds.includes(node.id))
    return orderSources(picked)
  }, [nodes, nodeIds])

  /**
   * 载入用的**稳定签名**：只有"哪些节点、各自哪张产物"变了才重新取图。
   *
   * 为什么不能直接把 `orderedNodes` 当依赖：它是从 `nodes` 数组重新 filter 出来的，
   * 而 store 每次 `updateNodeData`（例如任意节点轮询到终态写 `status`）都会换掉整个
   * `nodes` 数组的身份 —— 于是别的节点跑完一次生成，这个窗口就**把所有源图重新下载
   * 并重解码一遍**（最多 9 张）：预览闪回加载中、保存按钮短暂禁用、还可能因为一次
   * 无关的网络失败把已经就绪的预览打成错误态。
   * 签名只用「节点 id + 产物 id + 标题」，与重载无关的字段变化一律不触发。
   */
  const loadSignature = useMemo(
    () => orderedNodes.map((node) => `${node.id}:${node.data.assetId ?? ''}:${node.data.title}`).join('|'),
    [orderedNodes],
  )

  const context = useMemo(
    () => readSheetSaveContext(orderedNodes.map((node) => node.id)),
    // 只在打开、重试、源集合变化时重读：中途切画布由 saveSheetAsNode 的三次复核兜住。
    // 依赖`loadSignature` 而不是 `orderedNodes`，理由同上：无关的 status 变化不该重建上下文。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [reloadKey, loadSignature],
  )

  // 载入源图：每次重试都重新解码，旧的一批必须先释放
  useEffect(() => {
    let cancelled = false
    let current: LoadedSheet | null = null
    setPhase('loading')
    setLoadError('')

    const request = orderedNodes
      .filter((node) => node.data.assetId)
      .map((node) => ({
        id: node.id,
        title: node.data.title,
        assetId: node.data.assetId as string,
      }))

    void loadSheet(request, () => cancelled)
      .then((result) => {
        if (cancelled || !aliveRef.current) {
          result.release()
          return
        }
        current = result
        setLoaded(result)
        setPhase('ready')
      })
      .catch((error: unknown) => {
        if (cancelled || !aliveRef.current) return
        const message = error instanceof SheetLoadError
          ? error.message
          : '图片加载失败，请重试'
        setLoadError(message)
        setPhase('error')
      })

    return () => {
      cancelled = true
      current?.release()
      setLoaded(null)
    }
    // 依赖签名而不是 orderedNodes：见上面 loadSignature 的注释
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadSignature, reloadKey])

  const planned = useMemo(() => {
    if (!loaded) return null
    return planSheet(loaded.sources, { columns, gap, fit })
  }, [loaded, columns, gap, fit])

  // 版式一变就重画预览：预览必须是真渲染结果，不能是 CSS 摆位
  useEffect(() => {
    if (!loaded || !planned?.ok) return
    const host = previewRef.current
    if (!host) return
    const rendered = renderSheet(planned.layout, loaded.images, background)
    host.replaceChildren(rendered.canvas)
    rendered.canvas.className = 'cs-preview-canvas'
    rendered.canvas.setAttribute('role', 'img')
    rendered.canvas.setAttribute('aria-label', '拼合预览')
  }, [loaded, planned, background])

  const canSave = phase === 'ready' && planned?.ok === true && Boolean(context)

  async function save() {
    if (!planned?.ok || !context || savingRef.current) return
    savingRef.current = true
    setPhase('saving')
    setNotice(null)
    try {
      if (!isSheetSaveContextLive(context)) {
        setNotice({ tone: 'error', text: '画布或账号已变化，未保存任何节点' })
        setPhase('ready')
        return
      }
      const rendered = renderSheet(planned.layout, loaded?.images ?? [], background)
      const png = await sheetToPngBlob(rendered.canvas)
      const result = await saveSheetAsNode({
        png,
        width: rendered.width,
        height: rendered.height,
        title,
        context,
      })
      if (!isDialogFocusAlive(dialogFocus.ref)) return
      if (!result.ok) {
        setNotice({ tone: 'error', text: result.reason })
        setPhase('ready')
        return
      }
      // 先回调再关窗：提示要留在画布上，跟着窗口一起消失等于没提示
      onSaved?.(result.nodeId)
      setPhase('ready')
      if (isDialogFocusCurrent(dialogFocus.ref)) onClose()
    } catch (error) {
      if (!isDialogFocusAlive(dialogFocus.ref)) return
      setNotice({
        tone: 'error',
        text: error instanceof Error ? error.message : '拼合失败，请重试',
      })
      setPhase('ready')
    } finally {
      savingRef.current = false
    }
  }

  const blockedReason = !context
    ? '画布或账号已变化，请关闭窗口后重开'
    : loaded && loaded.sources.length < 2
      ? '至少需要 2 张有产物的图片'
      : planned && !planned.ok
        ? planned.message
        : ''

  return createPortal(
    <div className="cs-backdrop" data-testid="cs-backdrop" onMouseDown={requestClose}>
      <div
        {...dialogFocus}
        className="cs-dialog"
        data-testid="contact-sheet-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="联系表"
        onMouseDown={(event) => event.stopPropagation()}
      >
        {/* 第一层：一句话说清"这个窗口会给你什么"，标题不再孤零零挂着 */}
        <header className="cs-head">
          <div className="cs-head-main">
            <span className="cs-title">联系表</span>
            <p className="cs-sub">
              把 {orderedNodes.length} 张图排成一张联系表：一眼看完这组镜头，顺序按画布位置。
            </p>
          </div>
          <button
            ref={closeRef}
            type="button"
            className="cs-link"
            data-testid="cs-close"
            onClick={requestClose}
            disabled={phase === 'saving'}
          >
            关闭
          </button>
        </header>

        <div className="cs-body">
          <section className="cs-stage">
            <div className="cs-preview" data-testid="cs-preview" ref={previewRef}>
              {phase === 'loading' && <div className="cs-state">正在读取图片…</div>}
              {phase === 'error' && (
                <div className="cs-state cs-state--error" role="alert" data-testid="cs-load-error">
                  <div>{loadError}</div>
                  <button
                    type="button"
                    className="cs-btn"
                    data-testid="cs-retry"
                    onClick={() => setReloadKey((value) => value + 1)}
                  >
                    重试
                  </button>
                </div>
              )}
              {phase !== 'loading' && phase !== 'error' && !planned?.ok && planned && (
                <div className="cs-state cs-state--error" role="alert" data-testid="cs-plan-error">
                  {planned.message}
                </div>
              )}
            </div>

            {/* 素材那一片：一条横排卡片，而不是"第 1 条 / 第 2 条"的清单行。
                顺序依旧只读（不允许拖动重排），所以卡片只做展示，不做交互。 */}
            <div className="cs-sources">
              <div className="cs-ask-top">
                <span className="cs-ask-q">拼进这张表的 {orderedNodes.length} 张图</span>
                <span className="cs-ask-limit">按画布位置排好，不用你拖</span>
              </div>
              <ol className="cs-order" data-testid="cs-order">
                {orderedNodes.map((node, index) => {
                  const size = loaded?.sources[index]
                  return (
                    <li key={node.id} className="cs-source" title={node.data.title}>
                      <span className="cs-source-no">{index + 1}</span>
                      <span className="cs-source-name">{node.data.title}</span>
                      {size && (
                        <span className="cs-source-meta">
                          {size.width} × {size.height}
                        </span>
                      )}
                    </li>
                  )
                })}
              </ol>
            </div>
          </section>

          <aside className="cs-side">
            {/* 第二层：只把真正影响结果的两件事摆在台面上，其余收进折叠 */}
            <div className="cs-ask">
              <div className="cs-ask-top">
                <span className="cs-ask-q">排成几列？</span>
                <span className="cs-ask-limit">决定这张表的宽高</span>
              </div>
              <div className="cs-row">
                {SHEET_COLUMNS.map((value) => (
                  <button
                    key={value}
                    type="button"
                    className={value === columns ? 'cs-chip cs-chip--on' : 'cs-chip'}
                    data-testid={`cs-columns-${value}`}
                    aria-pressed={value === columns}
                    onClick={() => setColumns(value)}
                  >
                    {value} 列
                  </button>
                ))}
              </div>
            </div>

            <div className="cs-ask">
              <div className="cs-ask-top">
                <span className="cs-ask-q">这张新图叫什么？</span>
                <span className="cs-ask-limit">可以留空</span>
              </div>
              <input
                className="cs-input"
                data-testid="cs-title"
                aria-label="新节点标题"
                value={title}
                placeholder={`拼合 ${orderedNodes.length} 张`}
                onChange={(event) => setTitle(event.target.value)}
              />
            </div>

            <details className="cs-more">
              <summary>还有 3 项细节，可以不管（都有默认）</summary>
              <div className="cs-more-body">
                <div className="cs-field">
                  <div className="cs-ask-top">
                    <span className="cs-ask-q cs-ask-q--quiet">图之间要不要留空？</span>
                    <span className="cs-ask-limit">默认 8px</span>
                  </div>
                  <div className="cs-row">
                    {SHEET_GAPS.map((value) => (
                      <button
                        key={value}
                        type="button"
                        className={value === gap ? 'cs-chip cs-chip--on' : 'cs-chip'}
                        data-testid={`cs-gap-${value}`}
                        aria-pressed={value === gap}
                        onClick={() => setGap(value)}
                      >
                        {value === 0 ? '不留缝' : `${value}px`}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="cs-field">
                  <div className="cs-ask-top">
                    <span className="cs-ask-q cs-ask-q--quiet">空出来的地方填什么色？</span>
                    <span className="cs-ask-limit">默认深灰</span>
                  </div>
                  <div className="cs-row">
                    {SHEET_BACKGROUNDS.map((value) => (
                      <button
                        key={value}
                        type="button"
                        className={value === background ? 'cs-swatch cs-swatch--on' : 'cs-swatch'}
                        data-testid={`cs-bg-${value}`}
                        aria-pressed={value === background}
                        aria-label={`底色 ${value}`}
                        style={{ background: value }}
                        onClick={() => setBackground(value)}
                      />
                    ))}
                  </div>
                </div>

                <div className="cs-field">
                  <div className="cs-ask-top">
                    <span className="cs-ask-q cs-ask-q--quiet">整张图放进去，还是裁满格子？</span>
                    <span className="cs-ask-limit">默认裁满</span>
                  </div>
                  <div className="cs-row">
                    <button
                      type="button"
                      className={fit === 'cover' ? 'cs-chip cs-chip--on' : 'cs-chip'}
                      data-testid="cs-fit-cover"
                      aria-pressed={fit === 'cover'}
                      onClick={() => setFit('cover')}
                    >
                      铺满裁切
                    </button>
                    <button
                      type="button"
                      className={fit === 'contain' ? 'cs-chip cs-chip--on' : 'cs-chip'}
                      data-testid="cs-fit-contain"
                      aria-pressed={fit === 'contain'}
                      onClick={() => setFit('contain')}
                    >
                      完整留边
                    </button>
                  </div>
                </div>
              </div>
            </details>

            {/* 第三层：结果预览 —— 一条链路替代"参数汇总"，说清会发生什么 */}
            <div className="cs-result">
              <div className="cs-result-head">
                <span className="cs-result-title">插入后画布上会出现</span>
                <span className="cs-result-count">1 个节点</span>
              </div>
              <div className="cs-chain">
                <span className="cs-chain-node">{orderedNodes.length} 张图</span>
                <span className="cs-chain-arrow" aria-hidden="true">→</span>
                <span className="cs-chain-node cs-chain-node--brand">联系表 × 1</span>
              </div>
              {planned?.ok && (
                <div className="cs-meta" data-testid="cs-meta">
                  输出 {planned.layout.width} × {planned.layout.height}px · 单格 {CELL_EDGE}px
                </div>
              )}
              <div className="cs-result-note">
                插入只是把这张表摆到画布上：不提交任务、不扣费，随时可撤销。
              </div>
            </div>
          </aside>
        </div>

        <footer className="cs-foot">
          <div className="cs-foot-left">
            {notice && (
              <span
                className={notice.tone === 'ok' ? 'cs-notice' : 'cs-notice cs-notice--error'}
                data-testid="cs-notice"
                role={notice.tone === 'ok' ? 'status' : 'alert'}
              >
                {notice.text}
              </span>
            )}
            {!notice && blockedReason && (
              <span className="cs-reason" data-testid="cs-reason">{blockedReason}</span>
            )}
          </div>
          <button
            type="button"
            className="cs-btn cs-btn--primary"
            data-testid="cs-save"
            disabled={!canSave}
            onClick={() => void save()}
          >
            {phase === 'saving' ? '保存中…' : '保存为新图片节点'}
          </button>
        </footer>

        <p className="cs-foot-note">
          一次最多 {MAX_SHEET_SOURCES} 张；顺序按画布位置（上到下、左到右），不支持拖动重排。
        </p>
      </div>
    </div>,
    document.body,
  )
}
