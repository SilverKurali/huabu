/**
 * 「分镜成片」弹窗：把当前画布上的分镜视频**按顺序**送进真实剪辑台。
 *
 * 职责边界（刻意的）：
 *  - 只读画布、只打开工作台：不建节点、不生成、不扣任何积分/余额；
 *  - 点击「送入剪辑台」时**冻结快照**，之后无论用户怎么改选择都不影响这一批；
 *  - 整批校验 + 逐项取 Blob 全部成功才 openFilmBatch；任一失败整批不打开；
 *  - 每个 await 之后重验 alive/op/绑定/raw token/源节点，迟到的结果绝不开工作台。
 *
 * 这里有两个**不同**的 guard，不能混：
 *  1. 本弹窗的加载 guard（alive + op + 绑定 + token + 源节点）——只保护"打开"这一跳；
 *  2. 交给 StudioSession 的导出 guard（会话实例 + 绑定 + token）——弹窗关闭后仍要有效，
 *     所以在 session.ts/StudioSessionHost 里构造，不由本组件持有。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'

import { fetchAssetBlobData, validateAssets } from '@/api/client'
import {
  canvasBinding,
  isSameStoryboardBinding,
  useCanvasStore,
  type CanvasBinding,
} from '@/store/canvas'
import {
  MAX_ASSEMBLY_SEGMENTS,
  collectVideoCandidates,
  isAssemblyUsable,
  loadAssemblySeeds,
  moveCandidate,
  preselectCandidates,
  removeCandidate,
  snapshotPicks,
  toggleCandidate,
  type AssemblyPick,
  type VideoCandidate,
} from '@/canvas/assembly/videoAssembly'
import {
  buildDubbedPlan,
  collectDubbedLinks,
  loadDubbedSeeds,
  type DubbedAssemblyPlan,
  type DubbedShotLink,
} from '@/canvas/assembly/dubbedAssembly'
import {
  MAX_CAPTION_CODEPOINTS,
  buildCaptionPlan,
  captionSegmentCount,
  codePointLength,
  collectCaptionSources,
  mergeCaptionDrafts,
  normalizeCaptionText,
  previewCaptionSegments,
  type CaptionDrafts,
  type CaptionShotSource,
} from '@/canvas/assembly/captionDrafts'
import { openFilmBatch, readStudioToken } from '@/studios/session'
import type { CaptionImportPlan } from '@/studios/types'

import './VideoAssemblyDialog.css'

export interface VideoAssemblyDialogProps {
  onClose: () => void
}

const NO_BINDING = '当前没有可用的画布或登录身份：先回到画布再试'
const BINDING_LOST = '画布或账号已变化：这次没有打开剪辑台，请重新打开本窗口再试'
const TOKEN_LOST = '登录状态已变化：这次没有打开剪辑台，请重新打开本窗口再试'
const ALREADY_OPEN = '已经打开了一个工作台：先关掉它再送这一批（本次没有覆盖，也没有改动任何节点）'

export function VideoAssemblyDialog({ onClose }: VideoAssemblyDialogProps) {
  const nodes = useCanvasStore((s) => s.nodes)
  const edges = useCanvasStore((s) => s.edges)
  const groups = useCanvasStore((s) => s.groups)
  const candidates = useMemo(() => collectVideoCandidates(nodes), [nodes])
  const [selection, setSelection] = useState<string[]>(() => preselectCandidates(candidates))
  /** R11：可选带入分镜配音。默认关闭 = 完全沿原 video-only 合同。 */
  const [withDubbing, setWithDubbing] = useState(false)
  /** R15：可选带入分镜字幕。与配音相互独立，默认关闭 = 与原路径逐字节一致。 */
  const [withCaptions, setWithCaptions] = useState(false)
  /** 逐镜字幕草稿（按 video 节点 id 保存：重排不减、移除再勾回来还在）。 */
  const [captionDrafts, setCaptionDrafts] = useState<CaptionDrafts>({})
  /** 用户亲手改过的镜（自动派生不再覆盖；关闭时给确认）。 */
  const [dirtyCaptionIds, setDirtyCaptionIds] = useState<string[]>([])
  const dirtyCaptionsRef = useRef(new Set<string>())
  const [confirmDirtyClose, setConfirmDirtyClose] = useState(false)
  /**
   * 提交前确认：有改过但这次不会被送出的字幕草稿（关掉字幕开关 / 移除了那一镜）。
   * 确认之前**不打开工作台**，避免"先开了再弹隐藏确认"。
   */
  const [confirmDropDrafts, setConfirmDropDrafts] = useState(false)
  /** 这次确认里"用户已同意丢弃"的那一组（按节点 id 冻结；新增的会被重新确认）。 */
  const [confirmedDropIds, setConfirmedDropIds] = useState<string[]>([])
  const [pendingDropIds, setPendingDropIds] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [note, setNote] = useState('')

  /** 弹窗实例存活标记：关闭/卸载时置 false，所有在飞请求作废 */
  const aliveRef = useRef(true)
  /** 操作序号：关闭/卸载/重新提交都会 +1 */
  const opRef = useRef(0)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const bindRef = useRef<CanvasBinding | null>(null)

  /** 打开本弹窗的那个入口（关闭后要把焦点还回去，别让人和键盘用户找不到位置） */
  const returnFocusRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    aliveRef.current = true
    bindRef.current = canvasBinding()
    const active = document.activeElement
    returnFocusRef.current = active instanceof HTMLElement && active !== document.body ? active : null
    return () => {
      aliveRef.current = false
      opRef.current += 1
      const back = returnFocusRef.current
      if (back && back.isConnected) back.focus()
    }
  }, [])

  // 焦点兜底：无论初始、忙态冻结把按钮禁用、还是移除正在聚焦的那一行，
  // 焦点都必须留在弹窗里（绝不能掉到背后的画布/Dock）。
  useEffect(() => {
    const active = document.activeElement
    if (active && panelRef.current?.contains(active)) return
    panelRef.current?.focus()
  }, [selection, busy])

  const closeNow = useCallback(() => {
    aliveRef.current = false
    opRef.current += 1
    onClose()
  }, [onClose])

  /**
   * 关闭前：有用户亲手改过的字幕草稿就先确认（Esc 与按钮行为一致）。
   * 只派生出来的草稿（没动过）不算"编辑"，直接关。
   */
  const requestClose = useCallback(() => {
    // 草稿一旦被用户改过就一直在（关掉字幕开关也不清），关闭确认只看"有没有改过"
    if (dirtyCaptionsRef.current.size > 0) {
      setConfirmDirtyClose(true)
      return
    }
    closeNow()
  }, [closeNow])

  function discardAndClose() {
    setConfirmDirtyClose(false)
    closeNow()
  }

  // Esc 关闭 + 焦点落在面板里（不注册全局快捷键，只作用于本弹窗）
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') requestClose()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
    }
  }, [requestClose])

  /** Tab 焦点圈在面板内（aria-modal 的必备行为，别让焦点跑到画布后面） */
  function onPanelKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'Tab') return
    const panel = panelRef.current
    if (!panel) return
    const focusable = [
      ...panel.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    ]
    if (focusable.length === 0) {
      // 面板里没有可聚焦元素时也不能让 Tab 把焦点漏到背后
      event.preventDefault()
      return
    }
    const first = focusable[0]!
    const last = focusable[focusable.length - 1]!
    const active = document.activeElement
    // 打开瞬间焦点就在 panel(tabindex=-1) 自己身上；也可能因为 DOM 变动落到面板外。
    // 这两种边界都要收进圈里，否则 Shift+Tab 会退到背后的 Dock / 画布。
    const insidePanel = active instanceof HTMLElement && panel.contains(active)
    const atPanelBoundary = active === panel || !insidePanel
    if (event.shiftKey) {
      if (atPanelBoundary || active === first) {
        event.preventDefault()
        last.focus()
      }
    } else if (atPanelBoundary || active === last) {
      event.preventDefault()
      first.focus()
    }
  }

  const usable = candidates.filter((candidate) => candidate.usable)
  const selectedCandidates: VideoCandidate[] = selection
    .map((nodeId) => candidates.find((candidate) => candidate.nodeId === nodeId))
    .filter((candidate): candidate is VideoCandidate => Boolean(candidate))

  /** 逐镜配音关系：顺序跟选择一致，关系来自显式分组舱位（不猜）。 */
  const dubbedLinks = useMemo(
    () => (withDubbing ? collectDubbedLinks(selection, { nodes, edges, groups }) : []),
    [withDubbing, selection, nodes, edges, groups],
  )
  const dubbedByVideo = useMemo(
    () => new Map(dubbedLinks.map((link) => [link.videoNodeId, link])),
    [dubbedLinks],
  )
  const dubbedReady = dubbedLinks.filter((link) => link.relation.state === 'ready')
  const dubbedNone = dubbedLinks.filter((link) => link.relation.state === 'none')
  const dubbedBlocked = dubbedLinks.filter((link) => link.relation.state === 'blocked')

  /** 逐镜字幕来源：顺序跟选择一致；有台词预填、无台词留空、说不清 blocked。 */
  const captionSources = useMemo(
    () => (withCaptions ? collectCaptionSources(selection, { nodes, edges, groups }) : []),
    [withCaptions, selection, nodes, edges, groups],
  )
  const captionPreview = useMemo(
    () => previewCaptionSegments(captionSources, captionDrafts),
    [captionSources, captionDrafts],
  )
  const captionBlocked = captionSources.filter((source) => source.relation.state === 'blocked')
  const captionSignatureOf = (sources: readonly CaptionShotSource[]): string =>
    sources.map((source) => source.signature).join('||')
  const captionSignature = captionSignatureOf(captionSources)

  /**
   * 派生草稿：只在来源签名变化时合并；用户改过的镜不被覆盖。
   * （签名稳定 => 不 setState，避免每次渲染都写 state。）
   */
  useEffect(() => {
    if (!withCaptions) return
    setCaptionDrafts((previous) => mergeCaptionDrafts(captionSources, previous, dirtyCaptionsRef.current))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [withCaptions, captionSignature])

  /** 关系快照：每条 link 自带完整身份签名（分组/成员/连线/音频节点），这里只按选择顺序拼起来。 */
  function relationSignatureOf(links: readonly DubbedShotLink[]): string {
    return links.map((link) => link.signature).join('||')
  }

  function toggleDubbing() {
    if (busy) return
    setError('')
    setNote('')
    resetDropConfirmation()
    setWithDubbing((current) => !current)
  }

  function toggleCaptions() {
    if (busy) return
    setError('')
    setNote('')
    resetDropConfirmation()
    setWithCaptions((current) => !current)
  }

  /** 选择/草稿/开关一变，之前那次"丢弃确认"就作废：新出现的项必须重新确认。 */
  function resetDropConfirmation() {
    setConfirmDropDrafts(false)
    setConfirmedDropIds([])
    setPendingDropIds([])
  }

  /** 用户手改草稿：标记 dirty（自动派生从此不再覆盖这一镜）。 */
  function updateCaptionDraft(nodeId: string, text: string) {
    if (busy) return
    dirtyCaptionsRef.current.add(nodeId)
    setDirtyCaptionIds([...dirtyCaptionsRef.current])
    setCaptionDrafts((previous) => ({ ...previous, [nodeId]: text }))
    resetDropConfirmation()
    setError('')
  }

  function audioLabelOf(link: DubbedShotLink | undefined): string {
    if (!link) return '未登记'
    if (link.relation.state === 'ready') return `配音：${link.relation.audioTitle}`
    if (link.relation.state === 'none') return '无配音'
    return `配音不可用：${link.relation.reason}`
  }

  function update(next: string[]) {
    if (busy) return
    setSelection(next)
    setError('')
    resetDropConfirmation()
    setNote(next.length >= MAX_ASSEMBLY_SEGMENTS ? `一次最多 ${MAX_ASSEMBLY_SEGMENTS} 段` : '')
  }

  function toggle(nodeId: string) {
    if (busy) return
    resetDropConfirmation()
    if (!selection.includes(nodeId) && selection.length >= MAX_ASSEMBLY_SEGMENTS) {
      setNote(`一次最多 ${MAX_ASSEMBLY_SEGMENTS} 段：先移除一段再勾新的`)
      return
    }
    setNote('')
    setError('')
    setSelection(toggleCandidate(selection, nodeId))
  }

  /**
   * 每次 await 之后的存活检查：返回 null 表示仍然可以打开。
   * 这里同时覆盖「弹窗还开着 / 这一批还是这一批 / 绑定没变 / token 没变 / 源节点仍是同一个产物」。
   */
  function makeCheckAlive(
    openedOp: number,
    picks: readonly AssemblyPick[],
    token: string | null,
    audioPicks: readonly AssemblyPick[] = [],
    relationSignature: string | null = null,
    captionRelation: string | null = null,
  ) {
    const bind = bindRef.current
    return (): string | null => {
      if (!aliveRef.current || opRef.current !== openedOp) return '窗口已关闭：这次没有打开剪辑台'
      // 复用分镜表那条**导航感知**的绑定：切图时 projectStore.canvasId 先变、
      // 画布 store 还是旧图，只比 isSameBinding 会以为一切正常，把会话开在已经离开的图上
      if (!bind || !isSameStoryboardBinding(bind)) return BINDING_LOST
      if (readStudioToken() !== token) return TOKEN_LOST
      const current = new Map(useCanvasStore.getState().nodes.map((node) => [node.id, node]))
      for (const pick of picks) {
        const node = current.get(pick.nodeId)
        const data = node?.data
        if (!node || data?.kind !== 'video') {
          return `「${pick.title}」已经不在画布上：这次没有打开剪辑台`
        }
        // 与候选可用性**同一条规则**：回读的 idle+assetId 素材也算可用，
        // 但一旦变成 queued/running/failed 或换了 assetId 就作废。
        if (!isAssemblyUsable(data.status, data.assetId, data.taskId) || data.assetId !== pick.assetId) {
          return `「${pick.title}」的素材或状态已经变化：这次没有打开剪辑台`
        }
      }
      // 带配音时，"哪一段声音属于哪一镜"本身也是来源：组的成员/连线被改就要作废
      if (relationSignature !== null) {
        const currentLinks = collectDubbedLinks(
          picks.map((pick) => pick.nodeId),
          {
            nodes: useCanvasStore.getState().nodes,
            edges: useCanvasStore.getState().edges,
            groups: useCanvasStore.getState().groups,
          },
        )
        if (relationSignatureOf(currentLinks) !== relationSignature) {
          return '分镜与配音的关系已经变化：这次没有打开剪辑台'
        }
      }
      // 字幕来源（组成员/音频节点/台词原文）也是来源：变化了就不打开，别把旧文本带进新关系
      if (captionRelation !== null) {
        const currentCaptions = collectCaptionSources(
          picks.map((pick) => pick.nodeId),
          {
            nodes: useCanvasStore.getState().nodes,
            edges: useCanvasStore.getState().edges,
            groups: useCanvasStore.getState().groups,
          },
        )
        if (captionSignatureOf(currentCaptions) !== captionRelation) {
          return '分镜与台词的关系已经变化：这次没有打开剪辑台'
        }
      }
      // 配音是另一批来源：同组换产物、又开始跑任务、素材掉了都要当场作废
      for (const audio of audioPicks) {
        const node = current.get(audio.nodeId)
        const data = node?.data
        if (!node || data?.kind !== 'audio') {
          return `「${audio.title}」的配音已经不在画布上：这次没有打开剪辑台`
        }
        if (data.taskId) {
          return `「${audio.title}」的配音又开始执行任务了：这次没有打开剪辑台`
        }
        if (!isAssemblyUsable(data.status, data.assetId, data.taskId) || data.assetId !== audio.assetId) {
          return `「${audio.title}」的配音或状态已经变化：这次没有打开剪辑台`
        }
      }
      return null
    }
  }

  async function submit(confirmed: string[] = confirmedDropIds) {
    if (busy) return
    setError('')

    const bind = bindRef.current ?? canvasBinding()
    bindRef.current = bind
    if (!bind) {
      setError(NO_BINDING)
      return
    }
    if (selection.length === 0) {
      setError('先选中至少 1 段已就绪的视频镜头')
      return
    }

    // 点击那一刻的冻结快照：候选按当前 store 重算，绝不用渲染期的旧 candidates
    const fresh = collectVideoCandidates(useCanvasStore.getState().nodes)
    const picks = snapshotPicks(fresh, selection)
    if (picks.length !== selection.length) {
      // 有选中项在点击瞬间已经不可用：整批拦下，绝不"悄悄只送剩下的"
      const keptIds = new Set(picks.map((pick) => pick.nodeId))
      const lost = fresh.filter((candidate) => selection.includes(candidate.nodeId) && !keptIds.has(candidate.nodeId))
      const titles = lost.map((candidate) => `「${candidate.title}」`).join('、')
      setError(`${titles || '有选中镜头'}已经不可用（未就绪或没有产物）：整批没有送出，请取消勾选后重试`)
      return
    }

    // 带配音：关系在点击这一刻按**当前 store** 重算一遍再冻结，不接受渲染期的旧 links
    const freshLinks = withDubbing
      ? collectDubbedLinks(selection, {
          nodes: useCanvasStore.getState().nodes,
          edges: useCanvasStore.getState().edges,
          groups: useCanvasStore.getState().groups,
        })
      : []
    let dubbedPlan: DubbedAssemblyPlan | null = null
    if (withDubbing) {
      const blocked = freshLinks.filter((link) => link.relation.state === 'blocked')
      if (blocked.length > 0) {
        const reasons = blocked
          .map((link) => (link.relation.state === 'blocked' ? link.relation.reason : ''))
          .join('；')
        setError(`${reasons}。整批没有送出：处理这些配音，或关掉「同时带入分镜配音」再试`)
        return
      }
      const built = buildDubbedPlan(picks, freshLinks)
      if (!built.ok) {
        setError(built.message)
        return
      }
      dubbedPlan = built.value
    }

    // 带字幕：来源与草稿在点击这一刻按**当前 store** 再冻结一次，不受渲染期旧值影响
    let captionImport: CaptionImportPlan | null = null
    let freshCaptionSources: CaptionShotSource[] = []
    if (withCaptions) {
      freshCaptionSources = collectCaptionSources(selection, {
        nodes: useCanvasStore.getState().nodes,
        edges: useCanvasStore.getState().edges,
        groups: useCanvasStore.getState().groups,
      })
      const blockedCaptions = freshCaptionSources.filter((source) => source.relation.state === 'blocked')
      if (blockedCaptions.length > 0) {
        const reasons = blockedCaptions
          .map((source) => (source.relation.state === 'blocked' ? source.relation.reason : ''))
          .join('；')
        setError(`${reasons}。整批没有送出：处理这些字幕来源，或关掉「同时带入分镜字幕」再试`)
        return
      }
      const builtCaptions = buildCaptionPlan(freshCaptionSources, captionDrafts)
      if (!builtCaptions.ok) {
        setError(builtCaptions.message)
        return
      }
      captionImport = builtCaptions.plan
    }

    // 只对**这次确实没被送出**的 dirty 草稿要确认；已经带上的不重复问。
    // 确认按"固定的一组 id"生效：确认之后又新增的丢弃项必须重新确认。
    const submittedCaptionIds = new Set(captionImport ? freshCaptionSources.map((source) => source.videoNodeId) : [])
    const dropped = [...dirtyCaptionsRef.current].filter((id) => !submittedCaptionIds.has(id))
    const unconfirmed = dropped.filter((id) => !confirmed.includes(id))
    if (unconfirmed.length > 0) {
      setPendingDropIds(dropped)
      setConfirmDropDrafts(true)
      return
    }

    const openedOp = opRef.current
    // 点击那一刻的 token 与守卫闭包都冻在这里：helper 的最后一次 fullcheck 与
    // 父续体之间仍可能插进排队微任务（换 token / 换产物），所以父 await 之后
    // 要拿**同一个**闭包再整批复核一次，并且传给会话的 token 也只是这份捕获值，
    // 绝不现读一个新 token 顶进去。
    const tokenAtSubmit = readStudioToken()
    const checkAlive = makeCheckAlive(
      openedOp,
      picks,
      tokenAtSubmit,
      dubbedPlan?.audios ?? [],
      withDubbing ? relationSignatureOf(freshLinks) : null,
      withCaptions ? captionSignatureOf(freshCaptionSources) : null,
    )
    setBusy(true)
    try {
      const plan = dubbedPlan
      const result = plan
        ? await loadDubbedSeeds(plan, { validateAssets, fetchAssetBlobData, checkAlive })
        : await loadAssemblySeeds(picks, { validateAssets, fetchAssetBlobData, checkAlive })
      if (!aliveRef.current || opRef.current !== openedOp) return
      if (!result.ok) {
        setError(result.message)
        return
      }
      const staleAfterLoad = checkAlive()
      if (staleAfterLoad) {
        setError(staleAfterLoad)
        return
      }
      const opened = openFilmBatch(result.seeds, {
        binding: bind,
        token: tokenAtSubmit,
        dubbed: plan ? plan.plan : undefined,
        captions: captionImport ?? undefined,
      })
      if (!opened) {
        setError(ALREADY_OPEN)
        return
      }
      // 打开成功：本弹窗的加载 guard 到此结束；导出 guard 由会话自己持有
      aliveRef.current = false
      opRef.current += 1
      onClose()
    } finally {
      if (aliveRef.current && opRef.current === openedOp) setBusy(false)
    }
  }

  return (
    <div className="assembly-backdrop" data-testid="assembly-backdrop">
      <div
        className="assembly-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="assembly-title"
        data-testid="assembly-dialog"
        tabIndex={-1}
        ref={panelRef}
        onKeyDown={onPanelKeyDown}
      >
        <div className="assembly-head">
          <div>
            <div className="assembly-title" id="assembly-title">
              分镜成片
            </div>
            <div className="assembly-sub">
              挑 1 到 {MAX_ASSEMBLY_SEGMENTS} 段已经就绪的镜头，排个顺序就能送去剪辑台成片——这里不生成、不扣费。
            </div>
          </div>
          <button
            type="button"
            className="assembly-chip"
            data-testid="assembly-close"
            onClick={requestClose}
            aria-label="关闭分镜成片"
          >
            关闭
          </button>
        </div>

        <div className="assembly-body">
          <section className="assembly-section">
            {/* 问句代替"区块标题 + 计数"：先回答"用哪几段"，而不是先面对一张表 */}
            <div className="assembly-ask">
              <span className="assembly-ask-q">想用哪几段镜头？</span>
              <span className="assembly-dim">
                共 {candidates.length} 个，其中 {usable.length} 个已就绪
              </span>
            </div>

            {candidates.length === 0 ? (
              <div className="assembly-empty" data-testid="assembly-empty">
                当前画布还没有视频节点：先生成或上传至少一段视频，再回来成片。
              </div>
            ) : usable.length === 0 ? (
              <div className="assembly-empty" data-testid="assembly-empty">
                还没有已就绪的视频：等生成完成或先上传视频，再回来成片。
              </div>
            ) : null}

            {/* 镜头＝卡片：勾选框、标题、状态、已排第几位，一眼一张 */}
            <div className="assembly-candidates">
              {candidates.map((candidate) => {
                const checked = selection.includes(candidate.nodeId)
                return (
                  <label
                    key={candidate.nodeId}
                    className="assembly-candidate"
                    data-testid={`assembly-candidate-${candidate.nodeId}`}
                    data-checked={checked}
                    data-usable={candidate.usable}
                  >
                    <input
                      className="assembly-candidate-box"
                      type="checkbox"
                      checked={checked}
                      disabled={!candidate.usable || busy}
                      onChange={() => toggle(candidate.nodeId)}
                      aria-label={`选择 ${candidate.title}`}
                    />
                    <span className="assembly-candidate-title">{candidate.title}</span>
                    <span
                      className="assembly-status"
                      data-status={candidate.usable ? 'ready' : candidate.readiness}
                    >
                      {candidate.statusLabel}
                    </span>
                    {checked && (
                      <span className="assembly-index" aria-hidden="true">
                        #{selection.indexOf(candidate.nodeId) + 1}
                      </span>
                    )}
                  </label>
                )
              })}
            </div>
          </section>

          {/* 顺序＝一条横向胶片链：编号 + 标题 + 三个小动作，不再是一行行表单 */}
          <section className="assembly-section">
            <div className="assembly-ask">
              <span className="assembly-ask-q">想让它们怎么排？</span>
              <span className="assembly-dim">
                已选 <span data-testid="assembly-count">{selection.length}</span> 段
              </span>
            </div>
            {selectedCandidates.length === 0 ? (
              <div className="assembly-empty" data-testid="assembly-order">
                还没有选中任何镜头
              </div>
            ) : (
              <ol className="assembly-order" data-testid="assembly-order">
                {selectedCandidates.map((candidate, index) => (
                  <li
                    key={candidate.nodeId}
                    className="assembly-order-item"
                    data-testid={`assembly-order-item-${index}`}
                    data-node-id={candidate.nodeId}
                  >
                    <span className="assembly-order-index">{String(index + 1).padStart(2, '0')}</span>
                    <span className="assembly-order-title">{candidate.title}</span>
                    {withDubbing && (
                      <span
                        className="assembly-audio"
                        data-testid={`assembly-audio-${candidate.nodeId}`}
                        data-audio-state={dubbedByVideo.get(candidate.nodeId)?.relation.state ?? 'unknown'}
                      >
                        {audioLabelOf(dubbedByVideo.get(candidate.nodeId))}
                      </span>
                    )}
                    <span className="assembly-order-actions">
                      <button
                        type="button"
                        className="assembly-icon-btn"
                        data-testid={`assembly-move-up-${candidate.nodeId}`}
                        disabled={busy || index === 0}
                        onClick={() => update(moveCandidate(selection, candidate.nodeId, -1))}
                        aria-label={`上移 ${candidate.title}`}
                        title="上移"
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className="assembly-icon-btn"
                        data-testid={`assembly-move-down-${candidate.nodeId}`}
                        disabled={busy || index === selectedCandidates.length - 1}
                        onClick={() => update(moveCandidate(selection, candidate.nodeId, 1))}
                        aria-label={`下移 ${candidate.title}`}
                        title="下移"
                      >
                        ↓
                      </button>
                      <button
                        type="button"
                        className="assembly-icon-btn"
                        data-testid={`assembly-remove-${candidate.nodeId}`}
                        disabled={busy}
                        onClick={() => update(removeCandidate(selection, candidate.nodeId))}
                        aria-label={`移除 ${candidate.title}`}
                        title="移除"
                      >
                        ✕
                      </button>
                    </span>
                  </li>
                ))}
              </ol>
            )}
            <details className="assembly-more">
              <summary>关于顺序的几条说明</summary>
              <div className="assembly-hint" data-testid="assembly-preselect-note">
                已按画布从上到下、同排从左到右预选前 {MAX_ASSEMBLY_SEGMENTS} 个可用视频；
                这是**初始建议**，可以勾选、移除、上下移动，画布节点本身不会移动。
                相同素材被多个节点引用时按镜头算，重复次数保留。
              </div>
            </details>
          </section>

          {/* 附带的配音／字幕＝两张并列选项卡，选中才在下面展开细节 */}
          <section className="assembly-section">
            <div className="assembly-ask">
              <span className="assembly-ask-q">还想顺带带点什么？</span>
              <span className="assembly-dim">两样都不带也能直接成片</span>
            </div>
            <div className="assembly-options">
              <label
                className="assembly-option"
                data-testid="assembly-dubbed-toggle"
                data-on={withDubbing}
              >
                <input
                  type="checkbox"
                  checked={withDubbing}
                  disabled={busy}
                  onChange={toggleDubbing}
                  aria-label="同时带入分镜配音"
                />
                <span className="assembly-option-title">同时带入分镜配音（默认关闭）</span>
                <span className="assembly-option-desc">每镜的配音跟着镜头走，进剪辑台仍可调整</span>
              </label>
              <label
                className="assembly-option"
                data-testid="assembly-captions-toggle"
                data-on={withCaptions}
              >
                <input
                  type="checkbox"
                  checked={withCaptions}
                  disabled={busy}
                  onChange={toggleCaptions}
                  aria-label="同时带入分镜字幕"
                />
                <span className="assembly-option-title">同时带入分镜字幕（默认关闭）</span>
                <span className="assembly-option-desc">用当前台词排字幕，下面可以逐镜改字</span>
              </label>
            </div>
            {withDubbing && (
              <div className="assembly-detail">
                <div className="assembly-option-title">配音的摆放规则</div>
                <div className="assembly-hint" data-testid="assembly-dubbed-hint">
                  每镜的配音从该镜头开头播放；短于镜头留空，长于镜头裁到镜头结束；
                  视频原声保留并与之叠加，进剪辑台后仍可调整。只搬已有素材，不生成、不扣积分。
                </div>
                <div className="assembly-hint" data-testid="assembly-dubbed-summary">
                  {dubbedBlocked.length > 0
                    ? `${dubbedBlocked.length} 段配音不可用（见下方原因）`
                    : dubbedReady.length === 0
                      ? '本次仅视频：所选镜头都没有配音（仍会按顺序成片）'
                      : `将带入 ${dubbedReady.length} 段配音；${dubbedNone.length} 段仅视频`}
                </div>
              </div>
            )}
            {withCaptions && (
              <div className="assembly-detail">
                <div className="assembly-option-title">字幕的来源与分段</div>
                <div className="assembly-hint" data-testid="assembly-captions-hint">
                  使用当前台词，可在下方修改。字幕按镜头时长分段显示，不做语音识别；可能与已生成配音不同。
                  修改仅用于本次成片，可进剪辑台继续调整。
                </div>
                <div className="assembly-hint" data-testid="assembly-captions-summary">
                  {captionBlocked.length > 0
                    ? `${captionBlocked.length} 镜字幕来源说不清（见下方原因）`
                    : captionPreview.nonEmptyShots === 0
                      ? '还没有任何一镜有字幕文本：至少一镜要写字幕，或关掉本开关'
                      : `共 ${captionPreview.total} 段；${captionPreview.nonEmptyShots} 镜有字幕、${
                          captionSources.length - captionPreview.nonEmptyShots
                        } 镜无字幕`}
                </div>
                <ol className="assembly-captions" data-testid="assembly-caption-list">
                  {captionSources.map((source) => {
                    const value = captionDrafts[source.videoNodeId] ?? ''
                    const length = codePointLength(normalizeCaptionText(value))
                    return (
                      <li
                        key={source.videoNodeId}
                        className="assembly-caption-item"
                        data-testid={`assembly-caption-${source.videoNodeId}`}
                        data-caption-state={source.relation.state}
                        data-dirty={dirtyCaptionIds.includes(source.videoNodeId)}
                      >
                        <div className="assembly-caption-head">
                          <span className="assembly-caption-title" title={source.title}>
                            {source.title}
                          </span>
                          <span
                            className="assembly-caption-meta"
                            data-testid={`assembly-caption-count-${source.videoNodeId}`}
                          >
                            {length}/{MAX_CAPTION_CODEPOINTS} 字 · {captionSegmentCount(value)} 段
                          </span>
                        </div>
                        <textarea
                          className="assembly-caption-input"
                          value={value}
                          disabled={busy}
                          rows={3}
                          placeholder={
                            source.relation.state === 'blocked'
                              ? '这一镜的字幕来源说不清：先处理分镜关系'
                              : '这一镜没有台词，可手填字幕'
                          }
                          aria-label={`${source.title} 的字幕`}
                          data-testid={`assembly-caption-input-${source.videoNodeId}`}
                          onChange={(event) => updateCaptionDraft(source.videoNodeId, event.target.value)}
                        />
                        {source.relation.state === 'blocked' && (
                          <span className="assembly-caption-note">{source.relation.reason}</span>
                        )}
                      </li>
                    )
                  })}
                </ol>
              </div>
            )}
          </section>

          {/* 结果预览：一条链路，替代「价格/明细表」带来的填表压迫感 */}
          <section className="assembly-preview">
            <div className="assembly-preview-head">
              <span className="assembly-preview-title">送出后剪辑台里会有</span>
              <span className="assembly-preview-count">
                {selection.length} 段片段
                {withDubbing && dubbedReady.length > 0 ? ` · 配音 ${dubbedReady.length} 段` : ''}
                {withCaptions && captionPreview.total > 0 ? ` · 字幕 ${captionPreview.total} 段` : ''}
              </span>
            </div>
            <div className="assembly-chain">
              <span className="assembly-chain-node">{selection.length} 段镜头</span>
              {withDubbing && dubbedReady.length > 0 && (
                <span className="assembly-chain-node">配音 {dubbedReady.length}</span>
              )}
              {withCaptions && captionPreview.total > 0 && (
                <span className="assembly-chain-node">字幕 {captionPreview.total}</span>
              )}
              <span className="assembly-chain-arrow" aria-hidden="true">
                →
              </span>
              <span className="assembly-chain-node assembly-chain-node--brand">剪辑台 · 成片</span>
            </div>
            <div className="assembly-hint">
              按上面的顺序首尾相接；插入不提交任务、不扣费，素材原样搬过去，之后在剪辑台里继续调。
            </div>
          </section>


          {error && (
            <div role="alert" className="assembly-error" data-testid="assembly-error">
              {error}
            </div>
          )}
          {note && !error && (
            <div className="assembly-hint" data-testid="assembly-note">
              {note}
            </div>
          )}
        </div>

        <div className="assembly-foot">
          {confirmDropDrafts ? (
            <>
              <span className="assembly-hint" data-testid="assembly-drop-drafts-hint">
                {`这些镜的草稿改过，但本次不会带入：${pendingDropIds
                  .map((id) => {
                    const node = nodes.find((candidate) => candidate.id === id)
                    return node ? node.data.title || node.id : id
                  })
                  .join('、')}。继续送出会在关闭后丢掉这些输入。`}
              </span>
              <button
                type="button"
                className="assembly-chip"
                data-testid="assembly-drop-drafts-cancel"
                onClick={() => setConfirmDropDrafts(false)}
              >
                继续编辑
              </button>
              <button
                type="button"
                className="assembly-chip is-brand"
                data-testid="assembly-drop-drafts-confirm"
                onClick={() => {
                  setConfirmedDropIds(pendingDropIds)
                  setConfirmDropDrafts(false)
                  void submit(pendingDropIds)
                }}
              >
                仍然送出（丢弃这些草稿）
              </button>
            </>
          ) : confirmDirtyClose ? (
            <>
              <span className="assembly-hint" data-testid="assembly-caption-discard-hint">
                有还没送出的字幕草稿改动：关闭后这次输入就没了（画布与素材不受影响）。
              </span>
              <button
                type="button"
                className="assembly-chip"
                data-testid="assembly-caption-keep-editing"
                onClick={() => setConfirmDirtyClose(false)}
              >
                继续编辑
              </button>
              <button
                type="button"
                className="assembly-chip is-brand"
                data-testid="assembly-caption-discard"
                onClick={discardAndClose}
              >
                放弃草稿并关闭
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="assembly-chip"
                data-testid="assembly-clear"
                disabled={busy || selection.length === 0}
                onClick={() => update([])}
              >
                全不选
              </button>
              <button
                type="button"
                className="assembly-chip is-brand"
                data-testid="assembly-submit"
                disabled={busy || selection.length === 0}
                onClick={() => void submit()}
              >
                {busy ? '正在送入剪辑台…' : `送入剪辑台（${selection.length} 段）`}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
