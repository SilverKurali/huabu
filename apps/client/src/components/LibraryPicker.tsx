import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import {
  deleteLibraryItem,
  fetchAssetBlob,
  listLibrary,
  uploadAudio,
  uploadImage,
  type LibraryItem,
} from '@/api/client'
import { openStudio } from '@/studios/session'

import './LibraryPicker.css'

/**
 * 素材库选择器：上传新文件，或复用以前上传过的素材。
 * 只显示当前用户自己上传的内容 —— 不冒充全站作品、角色库或社区。
 *
 * 异步只有一处来源：`loadSeq` 每次重新读取 +1，旧请求回来的结果一律丢弃；
 * 因此"读取中 / 读取失败 / 确实没有素材"三种状态能分开表达，
 * 不会在请求还没回来时先说"还没有上传过"。
 */
export function LibraryPicker({
  kind,
  onPick,
  onClose,
}: {
  kind: 'image' | 'audio'
  onPick: (assetId: string, label: string) => void
  onClose: () => void
}) {
  const [items, setItems] = useState<LibraryItem[]>([])
  const [thumbs, setThumbs] = useState<Record<string, string>>({})
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading')
  const [loadError, setLoadError] = useState('')
  const [actionError, setActionError] = useState('')
  const [uploading, setUploading] = useState(false)
  const [deleting, setDeleting] = useState<string | null>(null)
  const [reloadKey, setReloadKey] = useState(0)

  const aliveRef = useRef(true)
  const loadSeq = useRef(0)
  const panelRef = useRef<HTMLDivElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  /** 打开前的焦点：关闭后还回去，键盘用户不会掉到页面顶部 */
  const restoreFocusRef = useRef<HTMLElement | null>(null)
  const kindLabel = kind === 'audio' ? '音频' : '图片'

  useEffect(() => {
    restoreFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    panelRef.current?.focus()
    return () => restoreFocusRef.current?.focus?.()
  }, [])

  /**
   * Esc 关闭。弹窗经 portal 渲染到 body，但 React 事件仍沿组件树冒泡，
   * 不 stopPropagation 会把 Esc 递给节点卡（那里的 Esc 是"收起参数"）。
   */
  function onKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.stopPropagation()
      event.preventDefault()
      onClose()
      return
    }
    if (event.key !== 'Tab') return
    /*
     * aria-modal="true" 就该把焦点关在弹窗里：Tab / Shift+Tab 在可见且启用的
     * 控件之间循环，不能跑到背后的画布上。tabIndex >= 0 同时排除了
     * 隐藏的 file input（tabIndex=-1）与禁用按钮。
     */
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
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      loadSeq.current += 1
    }
  }, [])

  useEffect(() => {
    const seq = ++loadSeq.current
    setPhase('loading')
    setLoadError('')
    const stale = () => !aliveRef.current || seq !== loadSeq.current

    listLibrary(kind)
      .then((list) => {
        if (stale()) return
        setItems(list)
        setPhase('ready')
        if (kind !== 'image') return
        // 缩略图逐张补：先让列表可用，单张失败只影响那一格（显示"预览不可用"）
        list.forEach((it) => {
          void fetchAssetBlob(it.id)
            .then((url) => {
              if (stale()) return
              setThumbs((prev) => ({ ...prev, [it.id]: url }))
            })
            .catch(() => {
              /* 单张失败不报错，也不伪造图片 */
            })
        })
      })
      .catch((e) => {
        if (stale()) return
        setPhase('error')
        setLoadError(e instanceof Error && e.message ? e.message : '素材库加载失败')
      })
  }, [kind, reloadKey])

  async function upload(file: File) {
    if (uploading) return
    setUploading(true)
    setActionError('')
    try {
      const r = kind === 'audio' ? await uploadAudio(file) : await uploadImage(file)
      if (!aliveRef.current) return
      onPick(r.asset_id, r.filename || file.name)
      onClose()
    } catch (e) {
      if (!aliveRef.current) return
      setActionError(e instanceof Error && e.message ? e.message : '上传失败')
    } finally {
      if (aliveRef.current) setUploading(false)
    }
  }

  async function remove(item: LibraryItem) {
    if (deleting) return
    setDeleting(item.id)
    setActionError('')
    try {
      await deleteLibraryItem(item.id)
      if (!aliveRef.current) return
      // 删除成功后只从本地列表移除，不额外再拉一次列表
      setItems((prev) => prev.filter((it) => it.id !== item.id))
      setThumbs((prev) => {
        const next = { ...prev }
        delete next[item.id]
        return next
      })
    } catch (e) {
      if (!aliveRef.current) return
      setActionError(e instanceof Error && e.message ? e.message : '删除失败')
    } finally {
      if (aliveRef.current) setDeleting(null)
    }
  }

  const accept = kind === 'audio' ? 'audio/mpeg,audio/wav,.mp3,.wav' : 'image/png,image/jpeg,image/webp'
  const count = phase === 'ready' ? items.length : null

  return createPortal(
    <div className="lp-backdrop" onClick={onClose}>
      <div
        ref={panelRef}
        className="lp-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="lp-title"
        tabIndex={-1}
        onKeyDown={onKeyDown}
        onClick={(e) => e.stopPropagation()}
      >
        <header className="lp-head">
          <div className="lp-head-main">
            <h3 className="lp-title" id="lp-title">选择{kindLabel}</h3>
            <p className="lp-sub">
              只显示你自己上传的{kindLabel}素材{count === null ? '' : `，共 ${count} 个`}
            </p>
          </div>
          <button type="button" className="lp-close" aria-label="关闭素材选择" onClick={onClose}>
            ×
          </button>
        </header>

        {/* 上传是真实按钮：Tab 可达，Enter / Space 原生即可触发文件选择 */}
        <button
          type="button"
          className={`lp-upload${uploading ? ' lp-upload--busy' : ''}`}
          disabled={uploading}
          onClick={() => fileInputRef.current?.click()}
        >
          {uploading
            ? '上传中…'
            : `上传新${kind === 'audio' ? '音频（mp3 / wav）' : '图片'}`}
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept={accept}
          disabled={uploading}
          tabIndex={-1}
          aria-hidden="true"
          style={{ display: 'none' }}
          onChange={(e) => {
            const f = e.target.files?.[0]
            if (f) void upload(f)
            e.target.value = ''
          }}
        />

        {actionError && (
          <div className="lp-error" role="alert">{actionError}</div>
        )}

        <div className="lp-body">
          {phase === 'loading' && (
            <div className="lp-state" role="status">正在读取素材…</div>
          )}

          {phase === 'error' && (
            <div className="lp-state lp-state--error" role="alert">
              <div>{loadError}</div>
              <button
                type="button"
                className="lp-btn"
                onClick={() => setReloadKey((key) => key + 1)}
              >
                重试
              </button>
            </div>
          )}

          {phase === 'ready' && items.length === 0 && (
            <div className="lp-state">还没有上传过{kindLabel}</div>
          )}

          {phase === 'ready' && items.length > 0 && (
            <ul className="lp-grid" role="list">
              {items.map((it) => (
                <li key={it.id} className="lp-card">
                  <button
                    type="button"
                    className="lp-pick"
                    aria-label={`使用素材 ${it.label}`}
                    onClick={() => {
                      onPick(it.id, it.label)
                      onClose()
                    }}
                  >
                    {kind === 'image' ? (
                      thumbs[it.id] ? (
                        <img className="lp-thumb" src={thumbs[it.id]} alt="" />
                      ) : (
                        <span className="lp-thumb lp-thumb--missing">预览不可用</span>
                      )
                    ) : (
                      <span className="lp-audio">{it.label}</span>
                    )}
                  </button>
                  <div className="lp-meta">
                    <span className="lp-name" title={it.label}>{it.label}</span>
                    <div className="lp-actions">
                      {kind === 'image' && (
                        <button
                          type="button"
                          className="lp-btn lp-btn--quiet"
                          data-testid="library-open-studio"
                          onClick={(e) => {
                            e.stopPropagation()
                            onClose()
                            openStudio('photo', it.id, it.label)
                          }}
                        >
                          编辑
                        </button>
                      )}
                      <button
                        type="button"
                        className="lp-btn lp-btn--danger"
                        aria-label={`删除素材 ${it.label}`}
                        onClick={(e) => {
                          e.stopPropagation()
                          void remove(it)
                        }}
                        disabled={deleting === it.id}
                      >
                        {deleting === it.id ? '删除中…' : '删除'}
                      </button>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>,
    document.body,
  )
}
