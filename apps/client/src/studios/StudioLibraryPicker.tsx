/**
 * StudioLibraryPicker：工作台内的「从素材库导入」反向联动选择器。
 *
 * 与画布顶栏「素材中心」（MediaLibraryDialog）是两回事：
 * - 素材中心是"挑素材进画布"，写入画布节点，还带上传；
 * - 这里只做一件事：从库内挑已有素材，取回 Blob 直接**续送进当前工作台**，
 *   不写画布、不上传、不建节点。点「导入工作台」就把 Blob 交给宿主壳去投递。
 *
 * 类型约束：图片台只列图片；视频台列图片 + 视频（不吃音频）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { fetchAssetBlobData, fetchLibraryCatalog, type LibraryItem } from '@/api/client'
import {
  MAX_SELECTION,
  formatBytes,
  isPicked,
  kindLabel,
  pageCount,
  toPicked,
  togglePicked,
  type PickedItem,
} from '@/canvas/media-library/catalog'
import { toStudioFile } from '@/studios/media/files'
import { StudioLibraryAsset } from '@/studios/StudioLibraryAsset'
import type { StudioFile, StudioKind } from '@/studios/types'

import './StudioLibraryPicker.css'

export interface StudioLibraryPickerProps {
  kind: StudioKind
  /** 用户确认后，把取回并校验过的文件交给宿主壳投递（宿主负责关掉本弹窗） */
  onConfirm: (files: StudioFile[]) => void
  onClose: () => void
}

type ListStatus = 'loading' | 'ready' | 'error'

const FETCH_PAGE_SIZE = 48
const SEARCH_DEBOUNCE_MS = 300

export function StudioLibraryPicker({ kind, onConfirm, onClose }: StudioLibraryPickerProps) {
  const [items, setItems] = useState<LibraryItem[]>([])
  const [status, setStatus] = useState<ListStatus>('loading')
  const [error, setError] = useState('')
  const [draft, setDraft] = useState('')
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(1)
  const [total, setTotal] = useState(0)
  const [pageSize, setPageSize] = useState(FETCH_PAGE_SIZE)
  const [picked, setPicked] = useState<PickedItem[]>([])
  const [activeVideoId, setActiveVideoId] = useState<string | null>(null)
  const [importing, setImporting] = useState(false)
  const [notice, setNotice] = useState('')

  const loadSeq = useRef(0)
  const panelRef = useRef<HTMLDivElement>(null)
  const restoreFocusRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    restoreFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    panelRef.current?.focus()
    return () => restoreFocusRef.current?.focus?.()
  }, [])

  function onKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.stopPropagation()
      event.preventDefault()
      onClose()
      return
    }
    if (event.key !== 'Tab') return
    const focusables = panelRef.current?.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    )
    if (!focusables) return
    const list = Array.from(focusables).filter((el) => el.tabIndex >= 0)
    if (list.length === 0) return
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

  useEffect(() => {
    const keyword = draft.trim()
    if (keyword === query) return
    const timer = window.setTimeout(() => {
      setQuery(keyword)
      setPage(1)
    }, SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [draft, query])

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    setStatus('loading')
    setError('')
    try {
      const result = await fetchLibraryCatalog({
        kind: kind === 'film' ? undefined : 'image',
        q: query || undefined,
        page,
        page_size: FETCH_PAGE_SIZE,
      })
      if (seq !== loadSeq.current) return
      const resultPageSize = result.page_size > 0 ? result.page_size : FETCH_PAGE_SIZE
      const resultPages = pageCount(result.total, resultPageSize)
      const receivedPage = Number.isFinite(result.page) ? Math.trunc(result.page) : page
      const resultPage = Math.min(resultPages, Math.max(1, receivedPage))
      if (resultPage !== page) {
        setPage(resultPage)
        return
      }
      setItems(result.items)
      setTotal(result.total)
      setPageSize(resultPageSize)
      setStatus('ready')
    } catch (err) {
      if (seq !== loadSeq.current) return
      setError(err instanceof Error ? err.message : '素材列表加载失败')
      setStatus('error')
    }
  }, [kind, page, query])

  useEffect(() => {
    void load()
    return () => {
      loadSeq.current += 1
    }
  }, [load])

  useEffect(() => {
    setActiveVideoId(null)
  }, [kind, page, query])

  /** 视频台不吃音频；文件名搜索由服务端完成 */
  const visibleItems = useMemo(
    () => items.filter((item) => {
      if (kind !== 'film' && item.kind !== 'image') return false
      if (kind === 'film' && item.kind === 'audio') return false
      return true
    }),
    [items, kind],
  )
  const pages = pageCount(total, pageSize)

  const goPage = useCallback((next: number) => {
    if (status !== 'ready') return
    const target = Math.min(pages, Math.max(1, next))
    if (target !== page) setPage(target)
  }, [page, pages, status])

  const toggle = useCallback(
    (item: LibraryItem) => {
      const pickedItem = toPicked(item)
      if (!pickedItem) return
      const result = togglePicked(picked, pickedItem)
      setPicked(result.picked)
      setNotice(result.rejected === 'limit' ? `一次最多导入 ${MAX_SELECTION} 个素材` : '')
    },
    [picked],
  )

  const confirm = useCallback(async () => {
    if (picked.length === 0 || importing) return
    setImporting(true)
    setNotice('')
    const files: StudioFile[] = []
    const failed: string[] = []
    for (const entry of picked) {
      try {
        const { blob, mime } = await fetchAssetBlobData(entry.assetId)
        const file = toStudioFile({
          blob,
          name: entry.label || entry.assetId,
          type: mime,
          studio: kind,
        })
        files.push(file)
      } catch {
        failed.push(entry.label || entry.assetId)
      }
    }
    setImporting(false)
    if (failed.length > 0) {
      setNotice(`有 ${failed.length} 个素材无法导入（类型或体积不符合工作台要求），已跳过`)
    }
    if (files.length > 0) {
      onConfirm(files)
    } else if (failed.length === 0) {
      setNotice('没有可导入的素材')
    }
  }, [importing, kind, onConfirm, picked])

  const title =
    kind === 'photo'
      ? '从素材库导入到图片台'
      : kind === 'director3d'
        ? '从素材库导入到 3D 导演台'
        : '从素材库导入到视频台'

  return (
    <div className="studio-library-picker">
      <div
        ref={panelRef}
        className="slp-panel"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        <div className="slp-header">
          <div className="slp-title">{title}</div>
          <button type="button" className="slp-close" onClick={onClose} aria-label="关闭">
            ×
          </button>
        </div>

        <div className="slp-toolbar">
          <label className="slp-search-label" htmlFor="slp-search">文件名</label>
          <input
            id="slp-search"
            className="slp-search"
            type="search"
            name="q"
            autoComplete="off"
            placeholder="按文件名搜索"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
          <span className="slp-count">已选 {picked.length}/{MAX_SELECTION}</span>
        </div>

        <div className="slp-list">
          {status === 'loading' && <div className="slp-empty">正在加载素材…</div>}
          {status === 'error' && (
            <div className="slp-empty slp-error">
              <div>{error}</div>
              <button type="button" className="slp-btn" onClick={() => void load()}>重试</button>
            </div>
          )}
          {status === 'ready' && visibleItems.length === 0 && (
            <div className="slp-empty">没有符合条件、且能被该工作台接受的素材。</div>
          )}
          {status === 'ready' && visibleItems.length > 0 && (
            <div className="slp-grid">
              {visibleItems.map((item) => {
                const pickedItem = toPicked(item)
                const selected = isPicked(picked, item.id)
                const label = (item.label ?? '').trim() || item.id
                return (
                  <article
                    key={item.id}
                    className={`slp-card${selected ? ' is-selected' : ''}`}
                  >
                    <StudioLibraryAsset
                      item={item}
                      label={label}
                      videoActive={activeVideoId === item.id}
                      onToggleVideo={() => {
                        setActiveVideoId((current) => current === item.id ? null : item.id)
                      }}
                    />
                    <div className="slp-card-info">
                      <span className="slp-name" title={label}>{label}</span>
                      <div className="slp-card-meta">
                        <span className="slp-kind">
                          {pickedItem ? kindLabel(pickedItem.kind) : '文件'}
                        </span>
                        <span className="slp-size">{formatBytes(item.bytes)}</span>
                      </div>
                    </div>
                    <button
                      type="button"
                      className="slp-select"
                      disabled={!pickedItem}
                      aria-pressed={selected}
                      aria-label={selected ? `取消选择：${label}` : `选择素材：${label}`}
                      onClick={() => toggle(item)}
                    >
                      <span className="slp-check" aria-hidden="true">{selected ? '✓' : ''}</span>
                      <span>{selected ? '已选' : '选择'}</span>
                    </button>
                  </article>
                )
              })}
            </div>
          )}
        </div>

        <nav className="slp-pager" aria-label="素材分页">
          <button
            type="button"
            className="slp-btn slp-page-btn"
            disabled={status !== 'ready' || page <= 1}
            onClick={() => goPage(page - 1)}
          >
            上一页
          </button>
          <span className="slp-pager-text" aria-current="page" aria-live="polite">
            第 {page}/{pages} 页 · 共 {total} 项
          </span>
          <button
            type="button"
            className="slp-btn slp-page-btn"
            disabled={status !== 'ready' || page >= pages}
            onClick={() => goPage(page + 1)}
          >
            下一页
          </button>
        </nav>

        <div className="slp-footer">
          <span className="slp-notice" role="status">
            {notice}
          </span>
          <div className="slp-actions">
            <button type="button" className="slp-btn" onClick={onClose}>
              取消
            </button>
            <button
              type="button"
              className="slp-btn slp-btn-primary"
              disabled={picked.length === 0 || importing}
              onClick={() => void confirm()}
            >
              {importing ? '取回中…' : `导入工作台（${picked.length}）`}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
