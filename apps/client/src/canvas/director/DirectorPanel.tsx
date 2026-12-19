import type { CanvasNodeData } from '@huabu/shared'
import { useEffect, useMemo, useRef, useState } from 'react'

import { LibraryPicker } from '@/components/LibraryPicker'
import { Select } from '@/components/Select'
import { useCanvasStore, type CanvasGroup, type CanvasNode } from '@/store/canvas'
import { PARAM_PROMPT_MAX, PARAM_REFS_MAX } from '@/store/graphCodec'

import { planFixes, type FixChange, type FixKind, type FixRequest } from './fixes'
import { inspectCanvas, isContinuityFinding, type DirectorFinding } from './inspect'
import { locateInCanvas } from './locate'

import './DirectorPanel.css'

/**
 * 导演台节点的参数区：先体检整张画布，再把"能归一的地方"批量归一。
 *
 * 四条边界（契约 §0 / §6）：
 * 1. **只读派生**：报告由 `inspectCanvas(nodes, edges, groups)` 现算，面板不自己派生镜头，
 *    也不缓存副本 —— store 一变（包括刚应用完修复）报告就跟着变，不存在"手动刷新"这种中间态。
 * 2. **两步确认**：点动作按钮只调 `planFixes` 算出计划并显示在面板里，**画布零写入**；
 *    用户点「应用」才调 `applyFixes`。一次动作一次撤销。
 * 3. **不覆盖用户内容**：这是修复层（`planFixes`）的规矩，面板只如实展示 `note` 与跳过原因，
 *    不在这里放宽或二次拼装。
 * 4. 不生成、不扣费、不发请求：整块面板只有同步的纯函数调用与一次 store 写入。
 */
const KIND_LABEL: Record<FixKind, string> = {
  fill_motion: '补运动描述',
  fill_context: '补统一设定',
  unify_voice: '统一音色',
  unify_refs: '统一参考图',
}

type Notice = { tone: 'ok' | 'error'; text: string }

/** 动作按钮算出来的计划：点在「应用」之前它只活在面板里，画布上一个字节都没动 */
interface FixPreview {
  kind: FixKind
  changes: FixChange[]
  skipped: { nodeId: string; title: string; reason: string }[]
}

/** 正文字数按 Unicode 码点计，与解析层/服务端同一口径（emoji 算 1 不算 2） */
function codePointLength(text: string): number {
  return Array.from(text).length
}

/**
 * 目录里所有 audio 模型的音色合并去重（与 `CharacterPanel` 同一写法）。
 *
 * 音色跟着供应商走：两个音频模型可能各挂一份同 id 的同名音色，候选里只该出现一次，
 * 否则用户会以为自己选了两个不同的东西。
 */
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

/**
 * 一次最多列出多少条发现。
 *
 * 取 12 是因为节点卡面板的可用高度：再多就要在卡片内部滚动，
 * 而"在卡片里再套一层滚动区"在画布上很难用（滚轮会被画布抢走）。
 */
const MAX_VISIBLE_FINDINGS = 12

/**
 * 连续性提醒的独立上限。
 *
 * 和上面那个 12 分开算，不是"再给 12 条"：连续性提醒是"生成前值得看一眼"，
 * 读它要同时对照前后两镜的文字，一次给六条已经是这份卡片的阅读极限。
 * 关键是它有**自己的额度** —— 正因为共用一个上限，150 条"缺提示词"才会把它挤到看不见。
 */
const MAX_VISIBLE_REMINDERS = 6

/** 定位按钮的说明：单节点是"带过去"，成对发现是"一起框住"（两者做的事不一样，文案不能一样） */
function locateTitle(count: number): string {
  if (count >= 3) return '在画布上选中这几个节点，并把它们一起框进视野'
  if (count === 2) return '在画布上选中这两个节点，并把它们一起框进视野'
  return '在画布上选中这个节点，并把它移到视野中央'
}

/**
 * 提醒块的阅读顺序：按画布上的纵向位置，不按体检给的那个序。
 *
 * `sortFindings` 里"groupId 升序"是体检契约明文的确定性规则，一个字都不动；
 * 但那是**字符串**序（`g-10` 会排在 `g-2` 前面），而用户读连续性提醒时是按画布从上往下读的 ——
 * 前两镜的提醒夹在后两镜中间，只能靠来回找。所以这里只对提醒做一次本地重排：
 * 有分组的看组的 `y`，没分组的看第一个节点的 `y`。
 *
 * 拿不到位置（组已不在画布上、节点已删）的排到最后，彼此保持体检给出的相对顺序（排序稳定）。
 */
function reminderAnchor(
  finding: DirectorFinding,
  groupY: ReadonlyMap<string, number>,
  nodeY: ReadonlyMap<string, number>,
): number {
  if (finding.groupId) {
    const y = groupY.get(finding.groupId)
    if (y !== undefined) return y
  }
  for (const id of finding.nodeIds) {
    const y = nodeY.get(id)
    if (y !== undefined) return y
  }
  return Number.POSITIVE_INFINITY
}

export function DirectorPanel({ nodeId, data }: { nodeId: string; data: CanvasNodeData }) {
  const nodes = useCanvasStore((s) => s.nodes)
  const edges = useCanvasStore((s) => s.edges)
  const groups = useCanvasStore((s) => s.groups)
  const models = useCanvasStore((s) => s.models)
  const modelsLoaded = useCanvasStore((s) => s.modelsLoaded)
  const loadModels = useCanvasStore((s) => s.loadModels)

  /** 统一设定的草稿：只在面板里，写完才进 `planFixes`（绝不直接写某个节点的提示词） */
  const [context, setContext] = useState('')
  const [voice, setVoice] = useState('')
  const [refIds, setRefIds] = useState<string[]>([])
  /** 素材库返回的显示名：只用于列表展示，真正传给修复层的是 id */
  const [refLabels, setRefLabels] = useState<Record<string, string>>({})
  const [pickerOpen, setPickerOpen] = useState(false)
  const [preview, setPreview] = useState<FixPreview | null>(null)
  const [notice, setNotice] = useState<Notice | null>(null)

  /** 组件是否还挂着：卸载后迟到的回调不许再写状态 */
  const aliveRef = useRef(true)
  useEffect(() => {
    // StrictMode 下 effect 会 setup → cleanup → setup 走两遍，必须重新挂上
    aliveRef.current = true
    return () => { aliveRef.current = false }
  }, [])

  /**
   * 音色候选来自模型目录。`modelsLoaded` 为真就不再重读，免得每挂一个导演台节点都打一次接口；
   * 目录读不到只是下拉空着，体检与另外三个动作照常可用。
   */
  useEffect(() => {
    if (modelsLoaded) return
    void loadModels().catch(() => {
      // 目录只决定音色候选：失败时下拉为空即可，不该把整个体检台判死
    })
  }, [modelsLoaded, loadModels])

  /**
   * 报告完全由画布派生（不存副本）：应用修复后 store 一变，这里自动重新体检，
   * 概览数字与发现列表立刻反映新状态。
   */
  const report = useMemo(
    () => inspectCanvas({ nodes, edges, groups }),
    [nodes, edges, groups],
  )

  /**
   * 严重度分组固定为 blocker 在前。体检层已经排过序，这里再排一次是因为
   * "blocker 在前"是界面承诺，不该依赖上游实现细节；同组内保持原有相对顺序（sort 稳定）。
   */
  const findings = useMemo(() => {
    const rank = (finding: DirectorFinding) => (finding.severity === 'blocker' ? 0 : 1)
    return [...report.findings].sort((left, right) => rank(left) - rank(right))
  }, [report])

  /**
   * 列表上限：一次体检很容易产出上百条（50 个空镜 × 「缺提示词 + 缺统一设定 + 没有视频」
   * 就是 150 条），全渲染出来只会把节点卡撑成一堵墙，用户反而找不到"先修这三个"。
   * 这里只截断**显示**，`summary` 仍是全量真实数字；被截掉的条数如实写出来。
   */
  /**
   * 两类发现分开呈现（走查 §1.5）。
   *
   * 连续性五条说的是"这里需要一个交代"，blocker 说的是"现在生成一定出问题"。
   * 混在一个列表里共用 12 条上限，结果就是 150 条"缺提示词"把 5 条连续性提醒顶出可视区 ——
   * 而恰恰是后者最容易被漏掉：它不挡生成，用户不会因为跑不起来回头找它。
   * 所以各给各的上限、各写各的"还有 N 条"，谁也不占谁的额度。
   */
  const structureFindings = useMemo(
    () => findings.filter((finding) => !isContinuityFinding(finding)),
    [findings],
  )
  const reminderFindings = useMemo(() => {
    const groupY = new Map<string, number>(groups.map((group: CanvasGroup) => [group.id, group.y]))
    const nodeY = new Map<string, number>(nodes.map((node: CanvasNode) => [node.id, node.position.y]))
    return findings
      .filter((finding) => isContinuityFinding(finding))
      .map((finding) => ({ finding, anchor: reminderAnchor(finding, groupY, nodeY) }))
      .sort((left, right) => left.anchor - right.anchor)
      .map((item) => item.finding)
  }, [findings, groups, nodes])

  const shown = structureFindings.slice(0, MAX_VISIBLE_FINDINGS)
  const hidden = structureFindings.length - shown.length
  const shownReminders = reminderFindings.slice(0, MAX_VISIBLE_REMINDERS)
  const hiddenReminders = reminderFindings.length - shownReminders.length

  const voices = useMemo(() => mergeVoices(models), [models])
  const used = codePointLength(context)
  const overLimit = used > PARAM_PROMPT_MAX
  const trimmedContext = context.trim()
  const refsFull = refIds.length >= PARAM_REFS_MAX

  /** 面板作用在整张画布上，自身节点数据只用来给这块区域一个准确的可读名称 */
  const selfNode = nodes.find((node) => node.id === nodeId)
  const selfTitle = selfNode?.data.title ?? data.title ?? '导演台'

  const summary = report.summary
  const overview = `${summary.shots} 个镜头 · ${summary.blockers} 个必须先修 · `
    + `${summary.warnings} 个提醒`

  /**
   * 「定位」= 选中这条发现的节点，并把视口挪过去。
   *
   * 只选中不移视口等于没定位（走查 §1.4）：发现往往来自几十个镜头之外，
   * 用户看到的仍然是原来那一屏。视口计算在 `locate.ts`（纯函数 + 适配层），
   * 走的是 store 上现成的 `setViewport` —— 面板不做任何 store 之外的写入。
   *
   * 成对发现（跨镜连续性那类）会**同时**把两个节点框进视野：
   * 这类发现的语义是"前一镜和后一镜对不上"，必须同时看到两边才能判断该改哪一镜。
   */
  function locate(nodeIds: readonly string[]) {
    locateInCanvas(nodeIds)
  }

  /** 点动作按钮：只算计划、只显示，画布零写入（两步确认的第一步） */
  function plan(kind: FixKind, extra: Partial<FixRequest> = {}) {
    const result = planFixes({ nodes, edges, groups }, { kind, ...extra })
    if (!aliveRef.current) return
    if (!result.ok) {
      // 整体不可用时不留下半份旧预览：那会让人以为还能应用
      setPreview(null)
      setNotice({ tone: 'error', text: result.reason })
      return
    }
    setNotice(null)
    setPreview({ kind, changes: result.changes, skipped: result.skipped })
  }

  /** 第二步：用户确认后才写画布，整批一次 undo */
  function apply() {
    if (!preview || preview.changes.length === 0) return
    const result = useCanvasStore.getState().applyFixes(preview.changes)
    if (!aliveRef.current) return
    setPreview(null)
    if (result.applied === 0) {
      setNotice({ tone: 'error', text: result.message ?? '没有需要修改的节点' })
      return
    }
    const skipped = preview.skipped.length
    setNotice({
      tone: 'ok',
      text: skipped > 0
        ? `已修改 ${result.applied} 个节点（可撤销）；跳过 ${skipped} 个`
        : `已修改 ${result.applied} 个节点（可撤销）`,
    })
  }

  function addRef(assetId: string, label: string) {
    setPickerOpen(false)
    if (refsFull || refIds.includes(assetId)) return
    setRefIds([...refIds, assetId])
    setRefLabels({ ...refLabels, [assetId]: label || assetId })
    setPreview(null)
  }

  function removeRef(assetId: string) {
    setRefIds(refIds.filter((id) => id !== assetId))
    setPreview(null)
  }

  return (
    <div
      className="dp-panel nodrag nopan"
      data-node-id={nodeId}
      aria-label={`${selfTitle}体检面板`}
    >
      <div className="dp-head">
        <div className="dp-overview" data-testid="dp-overview">{overview}</div>
        <div className="dp-meta">
          <span data-testid="dp-images">体检 {summary.images} 张图片</span>
          {summary.skipped > 0 && (
            <span data-testid="dp-skipped-groups">跳过 {summary.skipped} 个分组</span>
          )}
        </div>
      </div>

      {structureFindings.length === 0 && reminderFindings.length === 0 && (
        <div className="dp-empty" data-testid="dp-findings-empty">
          没有发现问题，可以直接生成
        </div>
      )}

      {/* 结构层没问题、但有连续性提醒：不能借上面那句"没有发现问题"糊过去 */}
      {structureFindings.length === 0 && reminderFindings.length > 0 && (
        <div className="dp-empty" data-testid="dp-findings-empty">
          结构上没发现问题，下面 {reminderFindings.length} 条连续性提醒值得生成前看一眼
        </div>
      )}

      {structureFindings.length > 0 && (
        <ul className="dp-findings" data-testid="dp-findings">
          {shown.map((finding, index) => (
            <li
              key={`${finding.code}-${finding.groupId ?? 'none'}-${index}`}
              className={finding.severity === 'blocker'
                ? 'dp-finding dp-finding--blocker'
                : 'dp-finding'}
              data-testid={`dp-finding-${index}`}
              data-severity={finding.severity}
            >
              <span className="dp-sev">{finding.severity === 'blocker' ? '必须先修' : '提醒'}</span>
              <span className="dp-msg">{finding.message}</span>
              {finding.nodeIds.length > 0 && (
                <button
                  type="button"
                  className="dp-locate"
                  data-testid={`dp-locate-${index}`}
                  title={locateTitle(finding.nodeIds.length)}
                  onClick={() => locate(finding.nodeIds)}
                >
                  定位
                </button>
              )}
            </li>
          ))}
        </ul>
      )}

      {hidden > 0 && (
        <div className="dp-hidden" data-testid="dp-findings-hidden">
          还有 {hidden} 条没有列出。先把上面这些处理掉，剩下的会随画布更新自动重算。
        </div>
      )}

      {/*
        连续性提醒单独成块：它不挡生成，所以排在结构问题之后、修复动作之前 ——
        用户读完"必须先修"的清单，顺手能看见"还有这些地方值得交代一句"，再去改。
      */}
      {reminderFindings.length > 0 && (
        <section className="dp-reminders" data-testid="dp-reminders">
          <div className="dp-reminders-head" data-testid="dp-reminders-head">
            连续性提醒 · {reminderFindings.length} 条 · 不挡生成，生成前值得看一眼
          </div>
          <ul className="dp-reminder-list">
            {shownReminders.map((finding, index) => (
              <li
                key={`${finding.code}-${finding.groupId ?? 'none'}-${index}`}
                className="dp-reminder"
                data-testid={`dp-reminder-${index}`}
                data-code={finding.code}
              >
                <span className="dp-sev dp-sev--soft">提醒</span>
                <span className="dp-msg">{finding.message}</span>
                {finding.nodeIds.length > 0 && (
                  <button
                    type="button"
                    className="dp-locate"
                    data-testid={`dp-reminder-locate-${index}`}
                    title={locateTitle(finding.nodeIds.length)}
                    onClick={() => locate(finding.nodeIds)}
                  >
                    定位
                  </button>
                )}
              </li>
            ))}
          </ul>
          {hiddenReminders > 0 && (
            <div className="dp-hidden" data-testid="dp-reminders-hidden">
              还有 {hiddenReminders} 条连续性提醒没有列出（它们不挡生成，改完上面这些会自动重算）
            </div>
          )}
        </section>
      )}

      <div className="dp-fixes">
        <section className="dp-fix">
          <div className="dp-fix-head">
            <span className="dp-fix-name">补运动描述</span>
            <span className="dp-dim">只补空的视频提示词</span>
          </div>
          <button
            type="button"
            className="dp-btn"
            data-testid="dp-action-motion"
            title="给还没有运动描述的视频节点补一句默认运镜（不生成、不扣费）"
            onClick={() => plan('fill_motion')}
          >
            补运动描述
          </button>
        </section>

        <section className="dp-fix">
          <div className="dp-fix-head">
            <span className="dp-fix-name">补统一设定</span>
            <span className={overLimit ? 'dp-count dp-count--over' : 'dp-count'}
              data-testid="dp-context-count">
              已用 {used} / {PARAM_PROMPT_MAX}
            </span>
          </div>
          <textarea
            className="dp-input"
            data-testid="dp-context"
            aria-label="统一设定正文"
            rows={3}
            value={context}
            placeholder={'全片统一的画风、色调、光线……\n只追加到还没有统一设定的图片提示词里'}
            onChange={(event) => {
              setContext(event.target.value)
              setPreview(null)
            }}
          />
          {overLimit && (
            <div className="dp-hint dp-hint--warn" role="alert" data-testid="dp-context-over">
              统一设定已超过 {PARAM_PROMPT_MAX} 字，追加后会超出提示词上限，请先删减
            </div>
          )}
          <button
            type="button"
            className="dp-btn"
            data-testid="dp-action-context"
            disabled={overLimit || trimmedContext.length === 0}
            title={trimmedContext.length === 0
              ? '先写一句统一设定，再点统一'
              : '只追加到还没有统一设定的图片提示词里（不生成、不扣费）'}
            onClick={() => plan('fill_context', { context })}
          >
            补统一设定
          </button>
        </section>

        <section className="dp-fix">
          <div className="dp-fix-head">
            <span className="dp-fix-name">统一音色</span>
            <span className="dp-dim">只改镜头内的音频节点</span>
          </div>
          <Select
            className="dp-input"
            testId="dp-voice"
            ariaLabel="统一音色"
            value={voice}
            onChange={(next) => {
              setVoice(next)
              setPreview(null)
            }}
            options={[
              { value: '', label: '选一个音色' },
              ...voices.map((item) => ({ value: item.id, label: item.label })),
            ]}
          />
          {voices.length === 0 && (
            <span className="dp-dim" data-testid="dp-voice-empty">
              后台还没有启用带音色的音频模型
            </span>
          )}
          <button
            type="button"
            className="dp-btn"
            data-testid="dp-action-voice"
            disabled={!voice}
            title={voice ? '把镜头内的音频节点统一到该音色（不生成、不扣费）' : '先选一个音色'}
            onClick={() => plan('unify_voice', { voice })}
          >
            统一音色
          </button>
        </section>

        <section className="dp-fix">
          <div className="dp-fix-head">
            <span className="dp-fix-name">统一参考图</span>
            <span className="dp-dim" data-testid="dp-ref-count">
              {refIds.length} / {PARAM_REFS_MAX}
            </span>
          </div>
          {refIds.length > 0 && (
            <ul className="dp-refs" data-testid="dp-refs">
              {refIds.map((id) => (
                <li key={id} className="dp-ref">
                  <span className="dp-ref-label" title={refLabels[id] ?? id}>
                    {refLabels[id] ?? id}
                  </span>
                  <button
                    type="button"
                    className="dp-ref-remove"
                    data-testid={`dp-ref-remove-${id}`}
                    aria-label="移除这张参考图"
                    onClick={() => removeRef(id)}
                  >
                    ×
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className="dp-row">
            <button
              type="button"
              className="dp-btn"
              data-testid="dp-add-ref"
              disabled={refsFull}
              title={refsFull ? `最多 ${PARAM_REFS_MAX} 张参考图` : '从素材库选一张图'}
              onClick={() => setPickerOpen(true)}
            >
              {refsFull ? `已达 ${PARAM_REFS_MAX} 张上限` : '从素材库选'}
            </button>
            <button
              type="button"
              className="dp-btn"
              data-testid="dp-action-refs"
              disabled={refIds.length === 0}
              title={refIds.length === 0
                ? '先选 1–3 张参考图'
                : '把镜头内的图片节点统一到这几张参考图（不生成、不扣费）'}
              onClick={() => plan('unify_refs', { refAssetIds: refIds })}
            >
              统一参考图
            </button>
          </div>
        </section>
      </div>

      {preview && (
        <div className="dp-preview" data-testid="dp-preview">
          <div className="dp-preview-head">
            将按「{KIND_LABEL[preview.kind]}」修改 {preview.changes.length} 个节点
          </div>
          {preview.changes.length > 0 && (
            <ul className="dp-changes" data-testid="dp-changes">
              {preview.changes.map((change) => (
                <li
                  key={change.nodeId}
                  className="dp-change"
                  data-testid={`dp-change-${change.nodeId}`}
                >
                  <span className="dp-change-title" title={change.title}>{change.title}</span>
                  <span className="dp-change-note">{change.note}</span>
                </li>
              ))}
            </ul>
          )}
          {preview.skipped.length > 0 && (
            <ul className="dp-skips" data-testid="dp-skips">
              {preview.skipped.map((item) => (
                <li key={item.nodeId} className="dp-skip" data-testid={`dp-skip-${item.nodeId}`}>
                  {item.title}：{item.reason}
                </li>
              ))}
            </ul>
          )}
          <div className="dp-row">
            <button
              type="button"
              className="dp-btn dp-btn--primary"
              data-testid="dp-apply"
              disabled={preview.changes.length === 0}
              title="确认后才写画布，整批一次撤销"
              onClick={apply}
            >
              应用
            </button>
            <button
              type="button"
              className="dp-btn"
              data-testid="dp-cancel"
              onClick={() => setPreview(null)}
            >
              取消
            </button>
          </div>
        </div>
      )}

      {notice && (
        <div
          className={notice.tone === 'ok' ? 'dp-notice' : 'dp-notice dp-notice--error'}
          data-testid="dp-notice"
          role={notice.tone === 'ok' ? 'status' : 'alert'}
        >
          {notice.text}
        </div>
      )}

      <p className="dp-foot">
        体检与归一<strong>不生成、不扣费</strong>；只补空内容，<strong>不覆盖</strong>用户已经写好的文字。
        连续性提醒（衣着/伤势、方向、持物手、声音、素材核对）<strong>只指出问题，没有一键修复</strong>
        ——哪一句该改只有你知道，面板不替你编。
      </p>

      {pickerOpen && (
        <LibraryPicker
          kind="image"
          onPick={(assetId, label) => addRef(assetId, label)}
          onClose={() => setPickerOpen(false)}
        />
      )}
    </div>
  )
}
