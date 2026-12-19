import { useCallback, useEffect, useRef, useState } from 'react'

import {
  deleteLibraryItem,
  fetchAssetBlobData,
  rateAsset,
  renameAsset,
  updateAssetTags,
  type LibraryItem,
} from '@/api/client'
import { FormDialog } from '@/components/FormDialog'

import { displayName, formatBytes, formatWhen, isMediaKind, kindLabel } from './catalog'
import { useLibraryPreview, type LibraryPreviewState } from './useLibraryPreview'
import { useVideoCover } from './useVideoCover'

/**
 * 素材卡片。
 *
 * - 缩略图固定 4:5，点击进灯箱放大（灯箱在 MediaLibraryDialog 里，Esc/左右切换都由它管）。
 * - 图片在列表阶段加载真实缩略图；视频按需取首帧做封面（`useVideoCover`，进视口才取、
 *   超体积不取）；音频保持图标。三者都不自动播放。
 * - 评分是**可点的五颗星**，点一次就落库；原来的「评分」弹窗仍留在「⋯」菜单里，
 *   键盘用户和想精确打分的场景照旧可用。
 * - 卡片上原来散着的「评分 / 编辑标签 / 重命名」小按钮全部收进「⋯」更多菜单，
 *   并补上「就地预览 / 下载 / 删除」——只换入口，不砍能力。
 *
 * 预览区刻意不放在 `<button>` 里：原生 `controls` 自带可聚焦的子控件，
 * 嵌进按钮既不合规也会让 Tab 顺序乱掉；所以展开时整体换成一块普通容器，
 * 旁边给一个独立的「收起」按钮。
 */
export interface LibraryCardProps {
  item: LibraryItem
  picked: boolean
  /** 这一张正在预览（同一时刻全局只有一张） */
  previewing: boolean
  /** 视频/音频的全局唯一预览状态；图片使用卡片内部持有的预览状态 */
  preview: LibraryPreviewState
  /** 加入画布进行中：勾选与预览按钮一起冻结 */
  freeze: boolean
  /** 批量管理模式：勾选框从「加入画布」切换成「批量勾选」 */
  managing: boolean
  /** 这一张在批量勾选里是否已选中 */
  managePicked: boolean
  onTogglePick: () => void
  onTogglePreview: () => void
  /** 批量勾选/取消这一张 */
  onToggleManage: () => void
  /** 打开灯箱（放大、上一张/下一张在灯箱里） */
  onOpenLightbox: () => void
  /** 标签/评分保存后通知父组件刷新（重新拉列表） */
  onTagsChanged: () => void
  /** 重命名保存后通知父组件刷新 */
  onRename: () => void
  /** 删除成功后通知父组件刷新（这一张不会再出现在列表里） */
  onDeleted: () => void
}

type Busy = null | 'download'

export function LibraryCard({
  item, picked, previewing, preview, freeze, managing, managePicked,
  onTogglePick, onTogglePreview, onToggleManage, onOpenLightbox,
  onTagsChanged, onRename, onDeleted,
}: LibraryCardProps) {
  const kind = isMediaKind(item.kind) ? item.kind : null
  const displayed = displayName(item)
  const rawLabel = (item.label ?? '').trim()
  const sub = kind
    ? `${kindLabel(kind)} · ${formatBytes(item.bytes)} · ${formatWhen(item.created_at)}`
    : '类型不可用于画布'
  const [editor, setEditor] = useState<'rename' | 'tags' | 'rating' | 'delete' | null>(null)
  const [editingTags, setEditingTags] = useState(false)
  const [ratingBusy, setRatingBusy] = useState(false)
  const [pendingRating, setPendingRating] = useState(0)
  const [renaming, setRenaming] = useState(false)
  const [busy, setBusy] = useState<Busy>(null)
  const [notice, setNotice] = useState('')
  const [menuOpen, setMenuOpen] = useState(false)
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(null)
  const [visible, setVisible] = useState(false)
  const cardRef = useRef<HTMLLIElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const moreRef = useRef<HTMLButtonElement>(null)
  const imagePreview = useLibraryPreview(kind === 'image' ? item.id : undefined)
  // 视频封面：卡片进视口才取，超体积/非视频自动跳过
  const cover = useVideoCover(item, visible && !previewing && !managing)

  /** 视口门控：一屏 24 张，不要为看不见的卡片解视频 */
  useEffect(() => {
    const node = cardRef.current
    if (!node) return
    if (typeof IntersectionObserver !== 'function') {
      setVisible(true)
      return
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setVisible(true)
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  /** 「⋯」菜单：点外面/按 Esc 收起，收起后焦点回到触发按钮 */
  useEffect(() => {
    if (!menuOpen) return
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null
      if (!target) return
      if (menuRef.current?.contains(target) || moreRef.current?.contains(target)) return
      setMenuOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setMenuOpen(false)
      moreRef.current?.focus()
    }
    const onScroll = () => setMenuOpen(false)
    const onResize = () => setMenuOpen(false)
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    // 网格自己会滚动、窗口也会变：坐标一旦失效就收起，别让菜单飘在别处
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onResize)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onResize)
    }
  }, [menuOpen])

  /** 打开菜单：菜单是 fixed 定位，坐标按触发按钮算，靠近底边时向上翻 */
  function toggleMenu() {
    setMenuOpen((open) => {
      if (open) return false
      const rect = moreRef.current?.getBoundingClientRect()
      if (!rect) return true
      const estimated = 244 // 7 项 × 32px + 内距
      const below = window.innerHeight - rect.bottom - 8
      const top = below >= estimated ? rect.bottom + 4 : Math.max(8, rect.top - estimated - 4)
      const left = Math.min(rect.left, Math.max(8, window.innerWidth - 168))
      setMenuPos({ top, left })
      return true
    })
  }

  /** 打开菜单后把焦点交给第一个菜单项（键盘直接可用） */
  useEffect(() => {
    if (!menuOpen) return
    const first = menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not([disabled])')
    first?.focus()
  }, [menuOpen])

  const closeMenu = useCallback(() => setMenuOpen(false), [])

  const saveRename = async (input: string) => {
    setRenaming(true)
    try {
      await renameAsset(item.id, input.trim())
      onRename()
    } finally {
      setRenaming(false)
    }
  }

  const saveTags = async (input: string) => {
    const tags = input.split(/[,，]/).map((t) => t.trim()).filter(Boolean)
    setEditingTags(true)
    try {
      await updateAssetTags(item.id, tags)
      onTagsChanged()
    } finally {
      setEditingTags(false)
    }
  }

  /** 真正提交评分；失败时向上抛，交给 FormDialog 显示原因 */
  const saveRating = async (score: number) => {
    setRatingBusy(true)
    setPendingRating(score)
    try {
      await rateAsset(item.id, score)
      onTagsChanged() // 复用刷新回调，让列表拿到新评分
    } finally {
      setRatingBusy(false)
      setPendingRating(0)
    }
  }

  /** 卡片上直接点星星：错误写在卡片上，星级由 finally 回滚 */
  const rateFromStars = async (score: number) => {
    setNotice('')
    try {
      await saveRating(score)
    } catch (error) {
      setNotice(error instanceof Error && error.message ? error.message : '评分失败')
    }
  }

  /** 下载：拿原始 Blob 自己触发 <a download>（服务端没有 download 端点，也不给带 token 的直链） */
  const download = async () => {
    closeMenu()
    setBusy('download')
    setNotice('')
    try {
      const { blob, name } = await fetchAssetBlobData(item.id)
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = (name || '').trim() || rawLabel || item.id
      anchor.rel = 'noopener'
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 0)
    } catch (error) {
      setNotice(error instanceof Error && error.message ? error.message : '下载失败')
    } finally {
      setBusy(null)
    }
  }

  async function remove() {
    await deleteLibraryItem(item.id)
    onDeleted()
  }

  const shownStars = pendingRating || Math.round(item.rating)

  return (
    <li
      ref={cardRef}
      className="ml-card"
      data-testid={`ml-card-${item.id}`}
      data-picked={picked ? 'true' : undefined}
      data-preview={previewing ? 'true' : undefined}
    >
      <div className="ml-card-thumb">
        {previewing && kind ? (
          <>
            <PreviewArea
              item={item}
              kind={kind}
              label={displayed}
              preview={kind === 'image' ? imagePreview : preview}
            />
            <button
              type="button"
              className="ml-card-collapse"
              data-testid={`ml-collapse-${item.id}`}
              onClick={onTogglePreview}
            >
              收起
            </button>
          </>
        ) : (
          <button
            type="button"
            className="ml-card-open"
            aria-label={`放大预览 ${displayed}`}
            data-testid={`ml-lightbox-open-${item.id}`}
            onClick={onOpenLightbox}
            disabled={!kind || freeze}
          >
            {cover.status === 'ready' && cover.url ? (
              <img
                className="ml-card-img ml-card-thumb-img ml-card-cover"
                src={cover.url}
                alt={displayed}
                data-testid={`ml-cover-img-${item.id}`}
              />
            ) : kind === 'image' && imagePreview.status === 'ready' && imagePreview.url ? (
              <img
                className="ml-card-img ml-card-thumb-img"
                src={imagePreview.url}
                alt={displayed}
                data-testid={`ml-thumb-img-${item.id}`}
              />
            ) : (
              <KindIcon kind={kind} />
            )}
          </button>
        )}
      </div>

      <div className="ml-card-meta">
        <div className="ml-card-name-row">
          <div className="ml-card-name" title={rawLabel || displayed} data-testid={`ml-name-${item.id}`}>
            {displayed}
          </div>
          <button
            ref={moreRef}
            type="button"
            className="ml-card-more"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-label={`更多操作 ${displayed}`}
            title="更多操作"
            data-testid={`ml-more-${item.id}`}
            onClick={toggleMenu}
            disabled={!kind || freeze}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
              <circle cx="3.2" cy="8" r="1.4" />
              <circle cx="8" cy="8" r="1.4" />
              <circle cx="12.8" cy="8" r="1.4" />
            </svg>
          </button>
          {menuOpen && (
            <div
              ref={menuRef}
              className="ml-card-menu"
              role="menu"
              aria-label={`${displayed} 的操作`}
              data-testid={`ml-menu-${item.id}`}
              style={menuPos ? { top: menuPos.top, left: menuPos.left, maxHeight: 'calc(100vh - 16px)' } : undefined}
            >
              <button
                type="button"
                role="menuitem"
                className="ml-card-menu-item"
                data-testid={`ml-preview-${item.id}`}
                onClick={() => { closeMenu(); onTogglePreview() }}
              >
                就地预览
              </button>
              <button
                type="button"
                role="menuitem"
                className="ml-card-menu-item"
                data-testid={`ml-menu-pick-${item.id}`}
                onClick={() => { closeMenu(); onTogglePick() }}
              >
                {picked ? '移出已选' : '加入已选'}
              </button>
              <button
                type="button"
                role="menuitem"
                className="ml-card-menu-item"
                data-testid={`ml-download-${item.id}`}
                onClick={() => void download()}
                disabled={busy === 'download'}
              >
                {busy === 'download' ? '下载中…' : '下载'}
              </button>
              <button
                type="button"
                role="menuitem"
                className="ml-card-menu-item"
                data-testid={`ml-rate-${item.id}`}
                onClick={() => { closeMenu(); setEditor('rating') }}
              >
                评分…
              </button>
              <button
                type="button"
                role="menuitem"
                className="ml-card-menu-item"
                data-testid={`ml-tag-edit-${item.id}`}
                onClick={() => { closeMenu(); setEditor('tags') }}
                disabled={editingTags}
              >
                {item.tags.length > 0 ? '编辑标签…' : '加标签…'}
              </button>
              <button
                type="button"
                role="menuitem"
                className="ml-card-menu-item"
                data-testid={`ml-rename-${item.id}`}
                onClick={() => { closeMenu(); setEditor('rename') }}
                disabled={renaming}
              >
                {renaming ? '重命名中…' : '重命名…'}
              </button>
              <button
                type="button"
                role="menuitem"
                className="ml-card-menu-item ml-card-menu-item--danger"
                data-testid={`ml-delete-${item.id}`}
                onClick={() => { closeMenu(); setEditor('delete') }}
              >
                删除…
              </button>
            </div>
          )}
        </div>
        <div className="ml-card-sub">{sub}</div>
        <div className="ml-card-rating">
          <div className="ml-rating-stars" role="group" aria-label={`给 ${displayed} 评分`}>
            {[1, 2, 3, 4, 5].map((score) => (
              <button
                key={score}
                type="button"
                className="ml-star"
                data-testid={`ml-star-${item.id}-${score}`}
                aria-label={`${score} 星`}
                aria-pressed={score <= shownStars}
                title={`${score} 星`}
                disabled={!kind || freeze || ratingBusy}
                onClick={() => { void rateFromStars(score) }}
              >
                {score <= shownStars ? '★' : '☆'}
              </button>
            ))}
            <span className="ml-rating-num" data-testid={`ml-rating-${item.id}`}>
              {item.rating > 0
                ? `${item.rating.toFixed(1)}（${item.rating_count}）`
                : (ratingBusy ? '评分中…' : '未评分')}
            </span>
          </div>
        </div>
        <div className="ml-card-tags">
          {item.tags.map((tag) => (
            <span key={tag} className="ml-tag-chip" data-testid={`ml-tag-${item.id}-${tag}`}>{tag}</span>
          ))}
        </div>
        {notice && (
          <p className="ml-card-notice" role="status" data-testid={`ml-card-notice-${item.id}`}>{notice}</p>
        )}
      </div>

      <label className="ml-card-pick">
        <input
          type="checkbox"
          checked={managing ? managePicked : picked}
          disabled={freeze || !kind}
          aria-label={managing ? `勾选管理 ${displayed}` : `选择 ${displayed}`}
          data-testid={managing ? `ml-manage-${item.id}` : `ml-pick-${item.id}`}
          onChange={managing ? onToggleManage : onTogglePick}
        />
        <span>
          {managing ? (managePicked ? '已勾选' : '勾选') : (picked ? '已选' : '选择')}
        </span>
      </label>

      {editor === 'rename' && (
        <FormDialog
          mode="text"
          title="重命名素材"
          description="只修改显示名，原文件不变"
          label="素材名"
          initialValue={rawLabel}
          confirmLabel="保存"
          busyLabel="重命名中…"
          errorFallback="重命名失败"
          validate={(value) => value.trim() ? null : '素材名不能为空'}
          onSubmit={saveRename}
          onClose={() => setEditor(null)}
        />
      )}
      {editor === 'tags' && (
        <FormDialog
          mode="text"
          title="编辑素材标签"
          description="逗号分隔，最多 10 个；留空清空标签"
          label="素材标签"
          initialValue={item.tags.join(', ')}
          confirmLabel="保存"
          busyLabel="保存中…"
          errorFallback="标签保存失败"
          onSubmit={saveTags}
          onClose={() => setEditor(null)}
        />
      )}
      {editor === 'rating' && (
        <FormDialog
          mode="rating"
          title="给这个产物打分"
          description="选择 1–5 星，提交后更新评分"
          label="产物评分"
          initialValue={item.rating ? Math.round(item.rating) : 0}
          busyLabel="评分中…"
          errorFallback="评分失败"
          onSubmit={saveRating}
          onClose={() => setEditor(null)}
        />
      )}
      {editor === 'delete' && (
        <FormDialog
          mode="confirm"
          title="删除这个素材？"
          description={`「${displayed}」会从素材库移除，画布和任务里正在用它时服务端会拦下并说明原因。`}
          confirmLabel="删除"
          busyLabel="删除中…"
          errorFallback="删除失败"
          onSubmit={remove}
          onClose={() => setEditor(null)}
        />
      )}
    </li>
  )
}

function PreviewArea({
  item, kind, label, preview,
}: {
  item: LibraryItem
  kind: 'image' | 'audio' | 'video'
  label: string
  preview: LibraryPreviewState
}) {
  if (preview.status === 'error') {
    return (
      <div className="ml-card-fail" data-testid={`ml-preview-error-${item.id}`}>
        <span>素材加载失败</span>
        <button
          type="button"
          className="ml-card-retry"
          data-testid={`ml-preview-retry-${item.id}`}
          onClick={preview.retry}
        >
          重试
        </button>
      </div>
    )
  }
  if (preview.status !== 'ready' || !preview.url) {
    return <div className="ml-card-loading" data-testid={`ml-preview-loading-${item.id}`}>加载中…</div>
  }
  if (kind === 'image') {
    return (
      <img
        className="ml-card-img"
        src={preview.url}
        alt={label}
        data-testid={`ml-preview-img-${item.id}`}
      />
    )
  }
  if (kind === 'video') {
    return (
      <video
        className="ml-card-video"
        src={preview.url}
        controls
        preload="metadata"
        data-testid={`ml-preview-video-${item.id}`}
      />
    )
  }
  return (
    <audio
      className="ml-card-audio"
      src={preview.url}
      controls
      preload="metadata"
      data-testid={`ml-preview-audio-${item.id}`}
    />
  )
}

/** 视频/音频未展开，以及图片加载中或失败时的类型图标 */
function KindIcon({ kind }: { kind: 'image' | 'audio' | 'video' | null }) {
  if (kind === 'video') {
    return (
      <svg className="ml-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <rect x="3" y="5" width="18" height="14" rx="3" stroke="currentColor" strokeWidth="1.6" />
        <path d="M10 9.5l5 2.5-5 2.5v-5z" fill="currentColor" />
      </svg>
    )
  }
  if (kind === 'audio') {
    return (
      <svg className="ml-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path d="M5 14v-3M9 17V7M13 15V9M17 19V5M21 13v-2" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
      </svg>
    )
  }
  if (kind === 'image') {
    return (
      <svg className="ml-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <rect x="3" y="4" width="18" height="16" rx="3" stroke="currentColor" strokeWidth="1.6" />
        <circle cx="8.5" cy="9.5" r="1.6" fill="currentColor" />
        <path d="M4.5 17l4.8-4.4 3.4 3 2.6-2.3L19.5 17" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      </svg>
    )
  }
  return (
    <svg className="ml-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="4" y="4" width="16" height="16" rx="3" stroke="currentColor" strokeWidth="1.6" />
      <path d="M8 9h8M8 13h5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  )
}
