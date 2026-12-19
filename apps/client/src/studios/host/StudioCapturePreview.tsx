import { useEffect, useState } from 'react'

import { formatOf, isAudioMime, mediaKindOf } from '@/studios/media/files'
import type { StudioFile } from '@/studios/types'

import './StudioCapturePreview.css'

export function StudioCapturePreview({ file, compact = false }: { file: StudioFile; compact?: boolean }) {
  const mediaKind = mediaKindOf(file.type)
  const kind = mediaKind === 'other' && isAudioMime(file.type) ? 'audio' : mediaKind
  const [preview, setPreview] = useState<{ url: string; failed: boolean }>()

  useEffect(() => {
    if (kind === 'other') return
    if (typeof URL.createObjectURL !== 'function') {
      setPreview({ url: '', failed: true })
      return
    }
    const url = URL.createObjectURL(file.blob)
    setPreview({ url, failed: false })
    return () => {
      if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url)
      setPreview(undefined)
    }
  }, [file.blob, kind])

  if (kind === 'other') {
    return (
      <div className={`studio-capture-file${compact ? ' is-compact' : ''}`}>
        <span aria-hidden="true">文件</span>
        <span>{formatOf(file).toUpperCase()} · 不可预览</span>
      </div>
    )
  }
  if (!preview) return <div className="studio-capture-loading">正在准备预览…</div>
  if (preview.failed) {
    return <div className="studio-capture-file">暂不能预览，文件仍可回存</div>
  }
  if (kind === 'image') {
    return (
      <img
        className={`studio-capture-media${compact ? ' is-compact' : ''}`}
        src={preview.url}
        alt={`${file.name} 预览`}
        onError={() => setPreview((current) => current ? { ...current, failed: true } : current)}
      />
    )
  }
  if (kind === 'video') {
    return (
      <video
        className={`studio-capture-media${compact ? ' is-compact' : ''}`}
        src={preview.url}
        aria-label={`${file.name} 视频预览`}
        controls
        playsInline
        preload="metadata"
        onError={() => setPreview((current) => current ? { ...current, failed: true } : current)}
      />
    )
  }
  return (
    <audio
      className="studio-capture-audio"
      src={preview.url}
      aria-label={`${file.name} 音频预览`}
      controls
      preload="metadata"
      onError={() => setPreview((current) => current ? { ...current, failed: true } : current)}
    />
  )
}
