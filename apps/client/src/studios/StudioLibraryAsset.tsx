import { useState } from 'react'

import type { LibraryItem } from '@/api/client'
import { useAsset } from '@/api/useAsset'

interface StudioLibraryAssetProps {
  item: LibraryItem
  label: string
  videoActive: boolean
  onToggleVideo: () => void
}

export function StudioLibraryAsset({
  item,
  label,
  videoActive,
  onToggleVideo,
}: StudioLibraryAssetProps) {
  if (item.kind === 'image') return <ImageAsset assetId={item.id} label={label} />
  if (item.kind === 'video') {
    return (
      <VideoAsset
        assetId={item.id}
        label={label}
        active={videoActive}
        onToggle={onToggleVideo}
      />
    )
  }
  return (
    <div className="slp-preview slp-preview-state">
      <span className="slp-file-icon" aria-hidden="true">FILE</span>
      <span>不可预览</span>
    </div>
  )
}

function ImageAsset({ assetId, label }: { assetId: string; label: string }) {
  const asset = useAsset(assetId)
  const [failedUrl, setFailedUrl] = useState<string>()
  const url = asset?.type === 'image' ? asset.url : undefined

  if (url && failedUrl !== url) {
    return (
      <img
        className="slp-preview slp-image"
        src={url}
        alt={label}
        loading="lazy"
        onError={() => setFailedUrl(url)}
      />
    )
  }
  if (asset?.error || (asset && !url) || (failedUrl !== undefined && failedUrl === url)) {
    return <div className="slp-preview slp-preview-state">暂不能预览</div>
  }
  return <div className="slp-preview slp-preview-state">正在加载预览</div>
}

function VideoAsset({
  assetId,
  label,
  active,
  onToggle,
}: {
  assetId: string
  label: string
  active: boolean
  onToggle: () => void
}) {
  const asset = useAsset(active ? assetId : undefined)
  const [failedUrl, setFailedUrl] = useState<string>()
  const url = asset?.type === 'video' ? asset.url : undefined
  const failed = active && (
    asset?.error || (asset && !url) || (failedUrl !== undefined && failedUrl === url)
  )

  return (
    <div className="slp-video-shell">
      {!active ? (
        <div className="slp-preview slp-preview-state">
          <span className="slp-play-badge" aria-hidden="true" />
          <span>视频</span>
        </div>
      ) : failed ? (
        <div className="slp-preview slp-preview-state">暂不能预览</div>
      ) : !asset ? (
        <div className="slp-preview slp-preview-state">正在加载预览</div>
      ) : url ? (
        <video
          className="slp-preview slp-video"
          src={url}
          controls
          preload="metadata"
          width={640}
          height={360}
          aria-label={`视频预览：${label}`}
          onError={() => setFailedUrl(url)}
        />
      ) : null}
      <button
        type="button"
        className="slp-video-toggle"
        aria-label={active ? `关闭视频预览：${label}` : `预览视频：${label}`}
        aria-expanded={active}
        onClick={onToggle}
      >
        {active ? '关闭预览' : '点击预览'}
      </button>
    </div>
  )
}
