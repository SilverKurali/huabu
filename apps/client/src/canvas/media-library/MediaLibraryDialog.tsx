import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'

import {
  LIBRARY_PAGE_SIZE,
  batchDeleteAssets,
  batchTagAssets,
  fetchLibraryCatalog,
  listAssetTags,
  listModels,
  uploadAudio,
  uploadImage,
  uploadVideo,
  validateAssets,
  type LibraryCatalogPage,
  type ModelDto,
  type OwnedAssetMeta,
} from '@/api/client'
import { SIZE_LIMIT_MB, classifyMedia } from '@/canvas/assetDrop'
import { FormDialog } from '@/components/FormDialog'
import { Select } from '@/components/Select'
import { canvasBinding, useCanvasStore, type CanvasBinding } from '@/store/canvas'
import { onStudioExportSaved } from '@/studios/sync'

import { LibraryCard } from './LibraryCard'
import { ManagePanel } from './ManagePanel'
import { MediaLightbox } from './MediaLightbox'
import { SelectionPanel } from './SelectionPanel'
import {
  KIND_FILTERS,
  MANAGE_MAX,
  MAX_SELECTION,
  SEARCH_MAX_LENGTH,
  formatBytes,
  isPicked,
  kindLabel,
  pageCount,
  rangeText,
  removeManaged,
  searchTooLong,
  toPicked,
  toggleManaged,
  togglePicked,
  type KindFilter,
  type PickedItem,
} from './catalog'
import { identitySignature, isLiveBinding, useLibraryPreview } from './useLibraryPreview'

import './MediaLibraryDialog.css'

/**
 * 「素材中心」：我现在拥有哪些图片/音频/视频，挑几项放进画布。
 *
 * 与旧 `LibraryPicker` 的分工：
 * - 旧选择器是**节点参数面板里的**单选小窗（图片/音频），上传即可用，行为和删除逻辑全部保持原样；
 * - 这里是顶栏的统一入口：三类素材一起看、按文件名搜索、分页、图片缩略图与单项展开预览、
 *   跨页勾选最多 12 项后**一次**加入画布。它不替代旧选择器，也不改它的接口。
 *
 * 四条边界（对应 spec）：
 * 1. **只看自己的**：列表来自 `/api/library/catalog`，服务端按 owner 过滤，管理员也一样；
 * 2. **大文件按需**：图片卡片自动拉缩略图，视频/音频点哪一项才拉哪一项；
 *    换项/关窗/卸载都要释放对应 URL；
 * 3. **写入一次完成**：勾选内容先经 `validate-assets` 复核归属与类型，再由 store 的一次动作
 *    原子插入（一次撤销即可整批移除）；任何缺项/类型变化/超限都零写入；
 * 4. **上下文强绑定**：切画布（含"导航已换、旧图还没卸载"的间隙）或换账号/换 token
 *    一律强制关闭，并让所有在飞的响应作废 —— 绝不把素材加进用户已经离开的那张图。
 */
export interface MediaLibraryDialogProps {
  onClose: () => void
}

/** 焦点环：包含画布弹窗里所有可聚焦控件，也包含原生媒体控件的宿主元素 */
const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), '
  + 'textarea:not([disabled]), audio[controls], video[controls], [tabindex]:not([tabindex="-1"])'

const ACCEPT = 'image/png,image/jpeg,image/webp,audio/mpeg,audio/wav,video/mp4,video/quicktime,video/webm'

const EMPTY_HINT = '这个筛选条件下还没有素材。换个类型或清空搜索，也可以直接上传一个本地文件。'

const BINDING_LOST = '画布或账号已变化，素材中心已关闭（没有向任何画布写入内容）'

type ListStatus = 'loading' | 'ready' | 'error'
type Notice = { tone: 'ok' | 'error'; text: string }

export function MediaLibraryDialog({ onClose }: MediaLibraryDialogProps) {
  const storeCanvasId = useCanvasStore((s) => s.canvasId)
  // 整张画布状态：重新装载/重新登录会伴随一次 store 更新，必须复核原绑定
  const canvasState = useCanvasStore()

  const [kind, setKind] = useState<KindFilter>('all')
  const [searchDraft, setSearchDraft] = useState('')
  const [query, setQuery] = useState('')
  const [tagFilter, setTagFilter] = useState('')
  const [tagOptions, setTagOptions] = useState<string[]>([])
  const [page, setPage] = useState(1)
  const [reloadKey, setReloadKey] = useState(0)

  const [listStatus, setListStatus] = useState<ListStatus>('loading')
  const [listError, setListError] = useState('')
  const [data, setData] = useState<LibraryCatalogPage | null>(null)

  const [picked, setPicked] = useState<PickedItem[]>([])
  const [managing, setManaging] = useState(false)
  const [managePicked, setManagePicked] = useState<PickedItem[]>([])
  const [managingBusy, setManagingBusy] = useState(false)
  const [batchTagEditorOpen, setBatchTagEditorOpen] = useState(false)
  const [previewId, setPreviewId] = useState<string | null>(null)
  /** 灯箱：null = 关闭；有值 = 正在放大那一项（左右切换顺序 = 当前页顺序） */
  const [lightboxId, setLightboxId] = useState<string | null>(null)
  const [uploading, setUploading] = useState(false)
  const [inserting, setInserting] = useState(false)
  const [notice, setNotice] = useState<Notice | null>(null)
  const [closed, setClosed] = useState(false)

  const panelRef = useRef<HTMLDivElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const restoreFocusRef = useRef<HTMLElement | null>(null)
  const bindRef = useRef<CanvasBinding | null>(null)
  const signatureRef = useRef(identitySignature())
  /** 强制关闭只发生一次；也是"所有在飞续体作废"的总闸 */
  const closedRef = useRef(false)
  /** 异步操作代号：晚到的上传/校验结果凭它判断自己是否还属于这个窗口 */
  const opToken = useRef(0)
  /** 列表请求序号：早发晚到的响应不许覆盖新的筛选结果 */
  const loadSeq = useRef(0)
  /** 冻结标记的同步副本：事件处理里不必等 re-render */
  const insertingRef = useRef(false)

  const items = data?.items ?? []
  const previewed = useMemo(
    () => (previewId ? items.find((item) => item.id === previewId) ?? null : null),
    [items, previewId],
  )

  // 视频/音频保持全局单实例；图片由各卡片自行加载，展开时复用缩略图 URL
  const preview = useLibraryPreview(previewed && previewed.kind !== 'image' ? previewed.id : undefined)

  /**
   * 父组件每次渲染都可能传进来一个新的 `onClose`（CanvasPage 里就是内联箭头函数），
   * 而父组件会因为 nodes / saveStatus / draftStatus 这些轮询态频繁重渲染。
   *
   * 所以这里用 ref 存"最新的那个回调"，`close` / `forceClose` 自身保持稳定：
   * - 父组件重渲染**不会**重跑下面的挂载效果，也就不会把 opToken 加一（那会把正在飞的
   *   归属校验判成过期，还会把"加入中"的冻结状态卡死）；
   * - 也不会把已经收好的焦点目标覆盖成面板自己，或把绑定重绑到新的世代上。
   */
  const onCloseRef = useRef(onClose)
  useEffect(() => {
    onCloseRef.current = onClose
  }, [onClose])

  const close = useCallback(() => {
    if (closedRef.current) return
    closedRef.current = true
    opToken.current++
    // 关窗即释放预览：清掉 previewId 让预览 hook 走清理路径 revoke 掉 blob URL
    setPreviewId(null)
    setLightboxId(null)
    setClosed(true)
    onCloseRef.current()
  }, [])

  /** 上下文失效（切画布/换身份/没准备好）：不提示确认，直接关掉，零写入 */
  const forceClose = useCallback((message: string) => {
    if (closedRef.current) return
    closedRef.current = true
    opToken.current++
    setPreviewId(null)
    setLightboxId(null)
    setNotice({ tone: 'error', text: message })
    setClosed(true)
    onCloseRef.current()
  }, [])

  /** 现读现比：完整绑定（会话/画布/两个世代）+ 导航目标 + 身份签名 */
  const contextLost = useCallback((): boolean => {
    if (closedRef.current) return true
    if (identitySignature() !== signatureRef.current) return true
    return !isLiveBinding(bindRef.current)
  }, [])

  function guardContext(): boolean {
    if (!contextLost()) return false
    forceClose(BINDING_LOST)
    return true
  }

  // 打开时绑定一次上下文，并把初始焦点收进窗口；关闭/卸载后把焦点还给入口。
  // 依赖只有稳定的 `forceClose`：父组件重渲染（节点/保存状态/草稿状态轮询）不会重跑这里，
  // 因此绑定、身份签名、焦点目标都稳稳是"打开那一刻"的那一份。
  useEffect(() => {
    bindRef.current = canvasBinding()
    signatureRef.current = identitySignature()
    restoreFocusRef.current = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null
    panelRef.current?.focus()
    if (!isLiveBinding(bindRef.current)) forceClose(BINDING_LOST)
    return () => {
      // 卸载即作废：晚到的上传/校验/预览响应一律不再写任何状态
      opToken.current++
      const restore = restoreFocusRef.current
      restoreFocusRef.current = null
      if (restore && document.contains(restore)) restore.focus()
    }
  }, [forceClose])

  // 切画布（导航目标先变、旧图还没卸载的间隙也算）就必须关：素材不能加到别的图上
  useEffect(() => {
    if (closedRef.current) return
    if (!isLiveBinding(bindRef.current)) forceClose(BINDING_LOST)
  }, [storeCanvasId, canvasState, forceClose])

  // 换身份（同 subject 重新登录 token 变了也算）同样强制关闭
  useEffect(() => {
    if (closedRef.current) return
    if (identitySignature() === signatureRef.current) return
    forceClose('登录身份已变化，素材中心已关闭（素材仍在你自己的素材库里）')
  })

  // 焦点守卫：某个按钮点完就消失时，焦点会掉到 body，下一次 Tab 会跑到背后画布上
  useEffect(() => {
    if (closed) return
    const panel = panelRef.current
    if (!panel) return
    const active = document.activeElement
    if (active?.closest('[data-form-dialog]')) return
    if (!active || active === document.body || !panel.contains(active)) panel.focus()
  })

  // 标签云：筛选下拉用；加载失败不阻塞列表
  useEffect(() => {
    if (closed) return
    listAssetTags()
      .then(setTagOptions)
      .catch(() => setTagOptions([]))
  }, [reloadKey, closed])

  // 列表：每一次请求都带序号，晚到的旧响应直接丢弃
  useEffect(() => {
    if (closed) return
    const seq = ++loadSeq.current
    const bind = bindRef.current
    const signature = identitySignature()
    setListStatus('loading')
    setListError('')
    fetchLibraryCatalog({
      kind: kind === 'all' ? undefined : kind,
      // 空搜索词等于不过滤：不往查询串里塞 q
      q: query || undefined,
      // 空标签等于不过滤
      tag: tagFilter || undefined,
      page,
      page_size: LIBRARY_PAGE_SIZE,
    })
      .then((next) => {
        if (seq !== loadSeq.current || closedRef.current) return
        if (!isLiveBinding(bind) || identitySignature() !== signature) return
        setData(next)
        setListStatus('ready')
      })
      .catch((error: unknown) => {
        if (seq !== loadSeq.current || closedRef.current) return
        if (!isLiveBinding(bind) || identitySignature() !== signature) return
        setData(null)
        setListStatus('error')
        setListError(error instanceof Error ? error.message : '素材列表加载失败')
      })
  }, [kind, query, tagFilter, page, reloadKey, closed])

  // 工作台导出回存成功 → 素材库自动刷新（新素材立刻可见，不必手动刷新）
  useEffect(() => {
    return onStudioExportSaved(() => {
      setReloadKey((key) => key + 1)
    })
  }, [])

  const total = data?.total ?? 0
  const pageSize = data?.page_size && data.page_size > 0 ? data.page_size : LIBRARY_PAGE_SIZE
  const pages = pageCount(total, pageSize)
  const freeze = inserting

  /** 加入画布进行中时，除了"关闭"和滚动，其它交互都停住，避免半路改筛选导致写入错位 */
  function frozen(): boolean {
    return insertingRef.current
  }

  /**
   * 换筛选/翻页/刷新前先收起预览。
   *
   * 不这么做的话，离开这一页的那一项还挂在预览状态上：它的 blob URL 不会释放，
   * 视频/音频甚至在背后继续下载，切回同一分类时还会"复活"成正在播放的旧素材。
   */
  function dropPreview() {
    setPreviewId(null)
    // 换筛选/翻页/刷新时灯箱里的那一张已经不是这一页的了，必须一起收
    setLightboxId(null)
  }

  function chooseKind(next: KindFilter) {
    if (frozen() || next === kind) return
    dropPreview()
    setKind(next)
    setPage(1)
  }

  function submitSearch() {
    if (frozen()) return
    const keyword = searchDraft.trim()
    if (searchTooLong(keyword)) {
      setNotice({ tone: 'error', text: `搜索词最多 ${SEARCH_MAX_LENGTH} 个字，请缩短后再搜` })
      return
    }
    setNotice(null)
    dropPreview()
    setQuery(keyword)
    setPage(1)
  }

  function clearSearch() {
    if (frozen()) return
    dropPreview()
    setSearchDraft('')
    setQuery('')
    setPage(1)
  }

  const hasActiveFilters = kind !== 'all' || Boolean(query) || Boolean(searchDraft) || Boolean(tagFilter)

  function clearFilters() {
    if (frozen()) return
    dropPreview()
    setKind('all')
    setSearchDraft('')
    setQuery('')
    setTagFilter('')
    setPage(1)
  }

  function retryList() {
    if (frozen()) return
    dropPreview()
    setReloadKey((key) => key + 1)
  }

  function goPage(next: number) {
    if (frozen()) return
    const target = Math.min(Math.max(1, next), pages)
    if (target === page) return
    dropPreview()
    setPage(target)
  }

  function togglePreview(assetId: string) {
    setPreviewId((current) => (current === assetId ? null : assetId))
  }

  /** 点缩略图进灯箱放大：同一时刻只留一条媒体流，就地预览随之收起 */
  function openLightbox(assetId: string) {
    if (frozen()) return
    setPreviewId(null)
    setLightboxId(assetId)
  }

  function togglePick(item: PickedItem) {
    if (frozen()) return
    const result = togglePicked(picked, item)
    if (result.rejected === 'limit') {
      setNotice({ tone: 'error', text: `一次最多带 ${MAX_SELECTION} 个素材回画布，先移除一个再选` })
      return
    }
    setNotice(null)
    setPicked(result.picked)
  }

  function removePicked(assetId: string) {
    if (frozen()) return
    setPicked((current) => current.filter((entry) => entry.assetId !== assetId))
  }

  function clearPicked() {
    if (frozen()) return
    setPicked([])
  }

  // ---- 批量管理（R84）----

  function toggleManaging() {
    if (frozen()) return
    dropPreview()
    setManaging((current) => !current)
    setManagePicked([])
  }

  function toggleManage(item: PickedItem) {
    if (frozen()) return
    const result = toggleManaged(managePicked, item)
    if (result.rejected === 'limit') {
      setNotice({ tone: 'error', text: `一次最多批量管理 ${MANAGE_MAX} 项，请分批操作` })
      return
    }
    setNotice(null)
    setManagePicked(result.managed)
  }

  function removeManageItem(assetId: string) {
    if (frozen()) return
    setManagePicked((current) => removeManaged(current, assetId))
  }

  function clearManage() {
    if (frozen()) return
    setManagePicked([])
  }

  async function batchDelete() {
    if (frozen() || managePicked.length === 0) return
    if (guardContext()) return
    const ids = managePicked.map((entry) => entry.assetId)
    const token = opToken.current
    const bind = bindRef.current
    const signature = identitySignature()
    const lost = () => token !== opToken.current
      || closedRef.current
      || !isLiveBinding(bind)
      || identitySignature() !== signature

    setManagingBusy(true)
    setNotice(null)
    try {
      const result = await batchDeleteAssets(ids)
      if (lost()) return
      const parts: string[] = []
      if (result.deleted > 0) parts.push(`已删除 ${result.deleted} 个素材`)
      if (result.blocked.length > 0) parts.push(`${result.blocked.length} 个被画布/任务占用，未删除`)
      if (result.skipped > 0) parts.push(`${result.skipped} 个已不在素材库`)
      setNotice({ tone: 'ok', text: parts.join('；') || '没有可删除的素材' })
      setManagePicked([])
      dropPreview()
      setReloadKey((key) => key + 1)
    } catch (error) {
      if (lost()) return
      setNotice({ tone: 'error', text: error instanceof Error ? error.message : '批量删除失败' })
    } finally {
      if (token === opToken.current) setManagingBusy(false)
    }
  }

  function batchTag() {
    if (frozen() || managePicked.length === 0) return
    if (guardContext()) return
    setBatchTagEditorOpen(true)
  }

  async function submitBatchTags(input: string) {
    if (guardContext()) return
    const tags = input.split(/[,，]/).map((t) => t.trim()).filter(Boolean)
    const ids = managePicked.map((entry) => entry.assetId)
    const token = opToken.current
    const bind = bindRef.current
    const signature = identitySignature()
    const lost = () => token !== opToken.current
      || closedRef.current
      || !isLiveBinding(bind)
      || identitySignature() !== signature

    setManagingBusy(true)
    setNotice(null)
    try {
      const result = await batchTagAssets(ids, tags)
      if (lost()) return
      setNotice({ tone: 'ok', text: `已给 ${result.updated} 个素材设置标签` })
      setManagePicked([])
      dropPreview()
      setReloadKey((key) => key + 1)
    } catch (error) {
      if (lost()) return
      throw error
    } finally {
      if (token === opToken.current) setManagingBusy(false)
    }
  }

  async function onPickFile(file: File | undefined) {
    if (!file || frozen()) return
    setNotice(null)
    const classified = classifyMedia(file)
    if (!classified.ok) {
      setNotice({ tone: 'error', text: classified.reason })
      return
    }
    const { kind: mediaKind, file: upload } = classified.decision
    const limit = SIZE_LIMIT_MB[mediaKind] * 1024 * 1024
    if (file.size > limit) {
      setNotice({
        tone: 'error',
        text: `这个文件 ${formatBytes(file.size)}，超过${kindLabel(mediaKind)} ${SIZE_LIMIT_MB[mediaKind]}MB 的上传上限`,
      })
      return
    }
    if (guardContext()) return

    const token = opToken.current
    const bind = bindRef.current
    const signature = identitySignature()
    /** 每个 await 之后都要问一次：窗口实例、身份、绑定、导航全都还得是同一个 */
    const lost = () => token !== opToken.current
      || closedRef.current
      || !isLiveBinding(bind)
      || identitySignature() !== signature

    setUploading(true)
    try {
      const result = mediaKind === 'image'
        ? await uploadImage(upload)
        : mediaKind === 'audio'
          ? await uploadAudio(upload)
          : await uploadVideo(upload)
      if (lost()) return
      setNotice({
        tone: 'ok',
        text: `已上传到素材库：${result.filename || upload.name || '新素材'}。勾选后可以加入画布。`,
      })
      // 只刷新列表，不自动建节点
      dropPreview()
      setPage(1)
      setReloadKey((key) => key + 1)
    } catch (error) {
      if (lost()) return
      setNotice({ tone: 'error', text: error instanceof Error ? error.message : '上传失败' })
    } finally {
      if (token === opToken.current) setUploading(false)
    }
  }

  /**
   * 加入画布：一次完整流程，任何一步不过就整批零写。
   *
   * 顺序刻意如此 —— 先用 `validate-assets` 让服务端复核这几个 id 仍归我、仍是同一类型，
   * 再取一份**新鲜的模型目录**交给 store：新节点要在同一个事务里预填默认模型与合法音色，
   * 否则节点卡上的面板一挂载就会补默认值，把"一次加入"拆成好几条撤销记录。
   * 最后由 store 做绑定复核 + 预算预检 + 一次 edit 插入；校验结果作为证据传进去，
   * store 会再核一遍"精确覆盖同 id/kind"，不靠"上一次校验过"的旧结论。
   */
  async function insert() {
    if (frozen()) return
    if (picked.length === 0) return
    if (guardContext()) return

    const items = picked
    const token = opToken.current
    const bind = bindRef.current
    const signature = identitySignature()
    const lost = () => token !== opToken.current
      || closedRef.current
      || !isLiveBinding(bind)
      || identitySignature() !== signature

    insertingRef.current = true
    setInserting(true)
    setNotice(null)

    try {
      let validated: OwnedAssetMeta[]
      try {
        validated = await validateAssets(items.map((item) => item.assetId))
      } catch (error) {
        if (lost()) return
        setNotice({
          tone: 'error',
          text: error instanceof Error
            ? `没能确认素材归属：${error.message}。画布未改动`
            : '没能确认素材归属，画布未改动',
        })
        return
      }
      // 校验之后的第一次复核：晚到的结果不能写进已经离开的画布
      if (lost()) return

      const missing = items.filter((item) => !validated.some(
        (asset) => asset.id === item.assetId && asset.kind === item.kind,
      ))
      if (missing.length > 0) {
        setNotice({
          tone: 'error',
          text: `有 ${missing.length} 个素材已不在你的素材库或类型已变化，本次没有加入任何节点`,
        })
        return
      }

      // 模型目录：新节点预填默认模型/音色的依据。这里同样是"每 await 一次就复核一次"。
      let models: ModelDto[]
      try {
        models = await listModels()
      } catch (error) {
        if (lost()) return
        setNotice({
          tone: 'error',
          text: error instanceof Error
            ? `没能读取模型目录：${error.message}。画布未改动`
            : '没能读取模型目录，画布未改动',
        })
        return
      }
      if (lost()) return

      const result = useCanvasStore.getState().insertLibraryAssets(items, bind!, validated, models)
      // 调用后的父续体仍要完整复核：最后一段微任务里换身份/换图同样不许落笔
      if (lost()) return
      if (!result.ok) {
        setNotice({ tone: 'error', text: result.message ?? '没能加入画布，画布未改动' })
        return
      }

      const text = result.message ?? `已加入 ${result.added} 个素材到画布`
      setPicked([])
      setNotice({ tone: 'ok', text })
      useCanvasStore.getState().setConnectionNotice(text)
    } finally {
      // 无条件解冻：即使这一轮已经被判过期（关窗/切图/换号），也必须把冻结状态清掉，
      // 否则窗口会永久卡在"正在加入…"，用户再也点不动任何东西。
      insertingRef.current = false
      setInserting(false)
    }
  }

  /** 窗口内键盘语义：Esc 关窗；Tab / Shift+Tab 在窗口内循环（含原生媒体控件） */
  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    // 灯箱是独立的一层：Esc 只关灯箱，不连带关掉素材中心
    if (lightboxId) return
    if (event.key === 'Escape') {
      event.stopPropagation()
      event.preventDefault()
      close()
      return
    }
    if (event.key !== 'Tab') return
    const panel = panelRef.current
    const focusables = panel?.querySelectorAll<HTMLElement>(FOCUSABLE)
    if (!focusables || focusables.length === 0) return
    const list = Array.from(focusables)
    const first = list[0]
    const last = list[list.length - 1]
    // 初始焦点在 panel 上：Shift+Tab 必须绕到最后一个，不能漏到背后的画布
    if (event.shiftKey && (document.activeElement === first || document.activeElement === panel)) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first.focus()
    }
  }

  if (closed) return null

  return (
    <div
      className="ml-backdrop"
      onMouseDown={(event) => { if (event.target === event.currentTarget) close() }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="素材中心"
        data-testid="media-library"
        className="ml-panel"
        ref={panelRef}
        tabIndex={-1}
        onKeyDown={handleKeyDown}
      >
        <header className="ml-head">
          <div className="ml-head-main">
            <div className="ml-title">素材中心</div>
            <div className="ml-sub">这里只有你自己的素材。挑最多 {MAX_SELECTION} 项，一次加入画布。</div>
          </div>
          <button type="button" className="ml-link" data-testid="ml-close" onClick={close}>
            关闭
          </button>
        </header>

        <div className="ml-toolbar">
          <div className="ml-tabs" role="group" aria-label="素材类型">
            {KIND_FILTERS.map((entry) => (
              <button
                key={entry.value}
                type="button"
                className="ml-tab"
                aria-pressed={kind === entry.value}
                data-testid={`ml-kind-${entry.value}`}
                onClick={() => chooseKind(entry.value)}
                disabled={freeze}
              >
                {entry.label}
              </button>
            ))}
          </div>

          <form
            className="ml-search"
            onSubmit={(event) => {
              event.preventDefault()
              submitSearch()
            }}
          >
            <input
              className="ml-search-input"
              type="text"
              value={searchDraft}
              placeholder="按文件名搜索"
              aria-label="按文件名搜索"
              data-testid="ml-search"
              maxLength={SEARCH_MAX_LENGTH * 4}
              disabled={freeze}
              onChange={(event) => setSearchDraft(event.target.value)}
            />
            <button type="submit" className="ml-btn" data-testid="ml-search-submit" disabled={freeze}>
              搜索
            </button>
            {(searchDraft || query) && (
              <button
                type="button"
                className="ml-btn"
                data-testid="ml-search-clear"
                onClick={clearSearch}
                disabled={freeze}
              >
                清空搜索
              </button>
            )}
          </form>

          {tagOptions.length > 0 && (
            <Select
              ariaLabel="按标签筛选"
              testId="ml-tag-filter"
              value={tagFilter}
              disabled={freeze}
              onChange={(next) => {
                setTagFilter(next)
                setPage(1)
              }}
              style={{
                flex: '1 1 auto',
                minWidth: 140,
                height: 'var(--control-h-compact, 32px)',
                padding: '0 var(--space-3, 12px)',
                borderRadius: 'var(--radius-control, 10px)',
                border: '1px solid var(--border-l2, #ffffff1c)',
                background: 'transparent',
                color: 'var(--text-primary, #f5f7fa)',
                fontSize: 'var(--fs-meta, 12px)',
              }}
              options={[
                { value: '', label: '全部标签' },
                ...tagOptions.map((tag) => ({ value: tag, label: tag })),
              ]}
            />
          )}

          <button
            type="button"
            className={managing ? 'ml-btn ml-btn--primary' : 'ml-btn'}
            data-testid="ml-manage-toggle"
            aria-pressed={managing}
            onClick={toggleManaging}
            disabled={freeze}
          >
            {managing ? '退出管理' : '批量管理'}
          </button>

          <div className="ml-upload">
            <input
              ref={fileInputRef}
              type="file"
              accept={ACCEPT}
              tabIndex={-1}
              hidden
              data-testid="ml-file"
              onChange={(event) => {
                const file = event.target.files?.[0]
                // 允许重复选择同一个文件：先清空 value
                event.target.value = ''
                void onPickFile(file)
              }}
            />
            <button
              type="button"
              className={listStatus === 'ready' && items.length === 0 ? 'ml-btn' : 'ml-btn ml-btn--primary'}
              data-testid="ml-upload"
              onClick={() => fileInputRef.current?.click()}
              disabled={freeze || uploading}
            >
              {uploading ? '上传中…' : '上传素材'}
            </button>
          </div>
        </div>

        {notice && (
          <div
            className="ml-notice"
            data-tone={notice.tone}
            data-testid={notice.tone === 'error' ? 'ml-error' : 'ml-notice'}
            role={notice.tone === 'error' ? 'alert' : 'status'}
          >
            {notice.text}
          </div>
        )}

        <div className="ml-body">
          <section className="ml-list" aria-label="素材列表">
            {listStatus === 'loading' && (
              <div className="ml-state" data-testid="ml-loading">正在读取素材…</div>
            )}

            {listStatus === 'error' && (
              <div className="ml-state ml-state--error" data-testid="ml-list-error" role="alert">
                <div>{listError || '素材列表加载失败'}</div>
                <button type="button" className="ml-btn" data-testid="ml-list-retry" onClick={retryList}>
                  重试
                </button>
              </div>
            )}

            {listStatus === 'ready' && items.length === 0 && (
              <div className="ml-state" data-testid="ml-empty">
                <div>{hasActiveFilters ? EMPTY_HINT : '素材库里还没有素材，先上传一个本地文件吧。'}</div>
                <div className="ml-state-actions">
                  <button
                    type="button"
                    className="ml-btn ml-btn--primary"
                    data-testid="ml-empty-upload"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={freeze || uploading}
                  >
                    {uploading ? '上传中…' : '上传素材'}
                  </button>
                  {hasActiveFilters && (
                    <button
                      type="button"
                      className="ml-btn"
                      data-testid="ml-empty-clear-filters"
                      onClick={clearFilters}
                      disabled={freeze}
                    >
                      清空筛选
                    </button>
                  )}
                </div>
              </div>
            )}

            {listStatus === 'ready' && items.length > 0 && (
              <ul className="ml-grid" data-testid="ml-grid">
                {items.map((item) => {
                  const pick = toPicked(item)
                  return (
                    <LibraryCard
                      key={item.id}
                      item={item}
                      picked={isPicked(picked, item.id)}
                      previewing={previewId === item.id}
                      preview={previewId === item.id ? preview : { status: 'idle', retry: preview.retry }}
                      freeze={freeze}
                      managing={managing}
                      managePicked={isPicked(managePicked, item.id)}
                      onTogglePick={() => { if (pick) togglePick(pick) }}
                      onTogglePreview={() => togglePreview(item.id)}
                      onToggleManage={() => { if (pick) toggleManage(pick) }}
                      onOpenLightbox={() => openLightbox(item.id)}
                      onTagsChanged={() => setReloadKey((k) => k + 1)}
                      onRename={() => setReloadKey((k) => k + 1)}
                      onDeleted={() => {
                        setPreviewId(null)
                        setLightboxId(null)
                        setReloadKey((k) => k + 1)
                      }}
                    />
                  )
                })}
              </ul>
            )}

            {listStatus === 'ready' && (items.length > 0 || page > 1) && (
            <div className="ml-pager">
              <button
                type="button"
                className="ml-btn"
                data-testid="ml-prev"
                onClick={() => goPage(page - 1)}
                disabled={freeze || page <= 1 || listStatus !== 'ready'}
              >
                上一页
              </button>
              <span className="ml-pager-text" data-testid="ml-page-text">
                {rangeText(page, pageSize, total)}
                {pages > 1 ? ` · 第 ${page}/${pages} 页` : ''}
              </span>
              <button
                type="button"
                className="ml-btn"
                data-testid="ml-next"
                onClick={() => goPage(page + 1)}
                disabled={freeze || page >= pages || listStatus !== 'ready'}
              >
                下一页
              </button>
            </div>
            )}
          </section>

          {managing ? (
            <ManagePanel
              items={managePicked}
              busy={managingBusy}
              onRemove={removeManageItem}
              onClear={clearManage}
              onDelete={() => void batchDelete()}
              onTag={() => void batchTag()}
            />
          ) : picked.length > 0 ? (
            <SelectionPanel
              picked={picked}
              freeze={freeze}
              onRemove={removePicked}
              onClear={clearPicked}
              onInsert={() => void insert()}
            />
          ) : null}
        </div>

        {previewed && (
          <div className="ml-preview-note" data-testid="ml-preview-note">
            正在预览：{previewed.label}
          </div>
        )}
      </div>
      {lightboxId && (
        <MediaLightbox
          items={items}
          startId={lightboxId}
          onClose={() => setLightboxId(null)}
        />
      )}
      {batchTagEditorOpen && (
        <FormDialog
          mode="text"
          title="批量打标签"
          description="给选中的素材设置标签（逗号分隔，最多 10 个；留空清空标签）"
          label="素材标签"
          confirmLabel="保存"
          busyLabel="保存中…"
          errorFallback="批量打标签失败"
          onSubmit={submitBatchTags}
          onClose={() => setBatchTagEditorOpen(false)}
        />
      )}
    </div>
  )
}
