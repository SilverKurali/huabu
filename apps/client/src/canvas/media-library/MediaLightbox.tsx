import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'

import type { LibraryItem } from '@/api/client'
import { useDialogFocus } from '@/components/useDialogFocus'

import { displayName, formatBytes, formatWhen, isMediaKind, kindLabel } from './catalog'
import { useLibraryPreview } from './useLibraryPreview'

/**
 * 素材灯箱：点缩略图放大，Esc 关闭，←/→ 切上一张/下一张，标题处给文件名与尺寸。
 *
 * 焦点交给既有的 `useDialogFocus`：Tab 环、Esc、把背后内容设成 inert、
 * 关闭后把焦点还给原来的卡片，全部复用同一套已经过测试的实现。
 * 挂到 `document.body` 上（`createPortal`），这样"背后内容"就是整个应用，
 * 而不是素材中心面板里某个兄弟节点。
 */
export interface MediaLightboxProps {
  /** 左右切换的顺序 = 当前页列表顺序 */
  items: readonly LibraryItem[]
  /** 打开时定位到哪一项 */
  startId: string
  onClose: () => void
}

interface Dimensions {
  width: number
  height: number
}

export function MediaLightbox({ items, startId, onClose }: MediaLightboxProps) {
  const startIndex = Math.max(0, items.findIndex((entry) => entry.id === startId))
  const [index, setIndex] = useState(startIndex)
  const [dimensions, setDimensions] = useState<Dimensions | null>(null)
  const total = items.length
  const item = items[Math.min(index, Math.max(0, total - 1))] ?? null
  const preview = useLibraryPreview(item?.id)
  const kind = item && isMediaKind(item.kind) ? item.kind : null
  const name = item ? displayName(item) : '素材'
  const dialogFocus = useDialogFocus<HTMLDivElement>({ onClose, windowEscape: true })

  // 换项就把尺寸清掉：上一张的尺寸不能挂在这一张的名字旁边
  useEffect(() => {
    setDimensions(null)
  }, [item?.id])

  // 列表换页/筛选导致当前项消失时，把索引夹回范围内
  useEffect(() => {
    if (total === 0) return
    setIndex((current) => Math.min(current, total - 1))
  }, [total])

  const canPrev = index > 0
  const canNext = index < total - 1

  const goPrev = () => {
    if (!canPrev) return
    setIndex((current) => Math.max(0, current - 1))
  }
  const goNext = () => {
    if (!canNext) return
    setIndex((current) => Math.min(total - 1, current + 1))
  }

  /** ←/→ 只在灯箱是顶层、且焦点没落在输入控件上时才切换 */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
      const target = event.target
      if (target instanceof HTMLElement) {
        const tag = target.tagName
        if (tag === 'INPUT' || tag === 'TEXTAREA' || target.isContentEditable) return
      }
      event.preventDefault()
      if (event.key === 'ArrowLeft') goPrev()
      else goNext()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  })

  const meta = useMemo(() => {
    if (!item) return ''
    const parts = [
      kind ? kindLabel(kind) : '素材',
      formatBytes(item.bytes),
      dimensions ? `${dimensions.width}×${dimensions.height}` : '尺寸读取中…',
      formatWhen(item.created_at),
    ]
    return parts.join(' · ')
  }, [item, kind, dimensions])

  if (!item || total === 0) return null

  const media = (() => {
    if (preview.status === 'error') {
      return (
        <div className="ml-lightbox-fail" data-testid="ml-lightbox-error">
          <p>素材加载失败</p>
          <button type="button" className="ml-btn" onClick={preview.retry}>重试</button>
        </div>
      )
    }
    if (preview.status !== 'ready' || !preview.url) {
      return <div className="ml-lightbox-loading" data-testid="ml-lightbox-loading">加载中…</div>
    }
    if (kind === 'video') {
      return (
        <video
          className="ml-lightbox-video"
          src={preview.url}
          controls
          preload="metadata"
          data-testid="ml-lightbox-video"
          onLoadedMetadata={(event) => {
            const node = event.currentTarget
            if (node.videoWidth > 0) setDimensions({ width: node.videoWidth, height: node.videoHeight })
          }}
        />
      )
    }
    if (kind === 'audio') {
      return (
        <audio
          className="ml-lightbox-audio"
          src={preview.url}
          controls
          preload="metadata"
          data-testid="ml-lightbox-audio"
        />
      )
    }
    return (
      <img
        className="ml-lightbox-img"
        src={preview.url}
        alt={name}
        data-testid="ml-lightbox-img"
        onLoad={(event) => {
          const node = event.currentTarget
          if (node.naturalWidth > 0) setDimensions({ width: node.naturalWidth, height: node.naturalHeight })
        }}
      />
    )
  })()

  return createPortal(
    <div
      className="ml-lightbox-backdrop"
      onMouseDown={(event) => {
        // 点遮罩空白处只把焦点收回灯箱，不关窗（避免误触丢掉正在看的那一张）
        if (event.target === event.currentTarget) dialogFocus.ref.current?.focus()
      }}
    >
      <div
        {...dialogFocus}
        className="ml-lightbox"
        role="dialog"
        aria-modal="true"
        aria-label={`素材预览：${name}`}
        data-testid="ml-lightbox"
        tabIndex={-1}
      >
        <header className="ml-lightbox-head">
          <div className="ml-lightbox-titles">
            <h2 className="ml-lightbox-name" data-testid="ml-lightbox-name" title={name}>{name}</h2>
            <p className="ml-lightbox-meta" data-testid="ml-lightbox-meta">{meta}</p>
          </div>
          <button
            type="button"
            className="ml-link"
            data-testid="ml-lightbox-close"
            onClick={onClose}
            aria-label="关闭预览（Esc）"
          >
            关闭
          </button>
        </header>

        <div className="ml-lightbox-stage">
          <button
            type="button"
            className="ml-lightbox-nav"
            data-testid="ml-lightbox-prev"
            onClick={goPrev}
            disabled={!canPrev}
            aria-label="上一张"
            title="上一张（←）"
          >
            ‹
          </button>
          <div className="ml-lightbox-media">{media}</div>
          <button
            type="button"
            className="ml-lightbox-nav"
            data-testid="ml-lightbox-next"
            onClick={goNext}
            disabled={!canNext}
            aria-label="下一张"
            title="下一张（→）"
          >
            ›
          </button>
        </div>

        <footer className="ml-lightbox-foot">
          <span className="ml-lightbox-count" data-testid="ml-lightbox-count">
            第 {index + 1} / {total} 张
          </span>
          <span className="ml-lightbox-hint" data-testid="ml-lightbox-hint">← → 切换上一张/下一张，Esc 关闭</span>
        </footer>
      </div>
    </div>,
    document.body,
  )
}
