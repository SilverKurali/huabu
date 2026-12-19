/**
 * StudioLauncher：把「画布上的素材」变成「工作台会话」的胶水组件。
 *
 * 外层只提供两个能力，不依赖任何具体 API 模块：
 *   - loadAssetBlob(assetId)：用外层已有的带 auth 的取素材流程拿到 Blob
 *     （不要在这里拼 URL、不要把 token 传给 iframe）；
 *   - onExported(artifact)：把产物当作 **新素材** 落库，绝不覆盖原素材。
 *
 * 这样接线方（CanvasPage / 素材库 / 顶栏）只需要一行 JSX，并且不会因为
 * api/client.ts 的签名变化而牵动本模块。
 */
import { useEffect, useRef, useState } from 'react'

import { formatOf, normalizeMime, sanitizeFileName, toStudioFile } from '@/studios/media/files'
import { Director3DStudio } from '@/studios/director3d/Director3DStudio'
import { FilmStudio } from '@/studios/filmcraft/FilmStudio'
import { PhotoStudio } from '@/studios/photocraft/PhotoStudio'
import type {
  StudioExportArtifact,
  StudioKind,
  StudioPersistOutcome,
  StudioSeed,
  StudioSendToStudioHandler,
} from '@/studios/types'

export interface StudioAssetSource {
  /** 素材库/画布里的 asset id */
  assetId: string
  /** 可选：已知文件名，用于保留扩展名 */
  name?: string
  /** 可选：已知 MIME；不给时用 Blob 自带 type */
  mime?: string
}

export interface StudioLauncherProps {
  kind: StudioKind
  asset: StudioAssetSource
  /** 外层带 auth 取素材，返回页面内 Blob（禁止返回带 token 的 URL） */
  loadAssetBlob: (assetId: string) => Promise<Blob | { blob: Blob; mime?: string; name?: string }>
  /** 产物落库：新素材，不覆盖原件 */
  onExported: (artifact: StudioExportArtifact) => Promise<StudioPersistOutcome>
  onClose: () => void
  /** 跨工作台联动（图片台↔视频台） */
  onSendToStudio?: StudioSendToStudioHandler
  /** 直接注入的额外素材（例如视频台一次带多段） */
  extraSeeds?: StudioSeed[]
}

export function StudioLauncher({
  kind,
  asset,
  loadAssetBlob,
  onExported,
  onClose,
  onSendToStudio,
  extraSeeds,
}: StudioLauncherProps) {
  const [seeds, setSeeds] = useState<StudioSeed[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    setSeeds(null)
    setError(null)
    ;(async () => {
      try {
        const loaded = await loadAssetBlob(asset.assetId)
        const blob = loaded instanceof Blob ? loaded : loaded.blob
        const mime = normalizeMime(
          (loaded instanceof Blob ? asset.mime : loaded.mime ?? asset.mime) ?? blob.type,
        )
        const fallbackName = `${asset.assetId}.${formatOf({ type: mime, name: asset.name })}`
        const file = toStudioFile({
          blob,
          name: sanitizeFileName(asset.name ?? fallbackName, fallbackName),
          type: mime || blob.type,
          studio: kind,
        })
        if (!alive.current) return
        setSeeds([{ file, sourceAssetId: asset.assetId }, ...(extraSeeds ?? [])])
      } catch (err) {
        if (!alive.current) return
        setError(
          err instanceof Error ? `素材加载失败：${err.message}` : '素材加载失败，请刷新画布重试',
        )
      }
    })()
    return () => {
      alive.current = false
    }
    // extraSeeds 由调用方保持稳定引用；变化时重新装配
  }, [asset.assetId, asset.mime, asset.name, extraSeeds, kind, loadAssetBlob])

  if (error) {
    return (
      <div
        role="alert"
        style={{
          position: 'fixed',
          inset: 0,
          zIndex: 'var(--z-modal, 80)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: 'var(--body-bg, #0d1114)',
          color: 'var(--text-primary, #f5f7fa)',
          fontSize: 13,
        }}
      >
        <div style={{ maxWidth: 520, lineHeight: 1.8 }}>
          <div style={{ fontWeight: 600, marginBottom: 8 }}>打不开工作台</div>
          <div style={{ color: 'var(--text-secondary, #b2bbc5)' }}>{error}</div>
          <button
            type="button"
            onClick={onClose}
            style={{
              marginTop: 16,
              fontSize: 12,
              padding: '4px 12px',
              borderRadius: 'var(--radius-button, 10px)',
              border: '1px solid var(--border-l2, #ffffff1c)',
              background: 'transparent',
              color: 'var(--text-primary, #f5f7fa)',
              cursor: 'pointer',
            }}
          >
            返回画布
          </button>
        </div>
      </div>
    )
  }

  if (!seeds) {
    return (
      <div
        data-testid="studio-launcher-loading"
        style={{
          position: 'fixed',
          inset: 0,
          zIndex: 'var(--z-modal, 80)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: 'var(--body-bg, #0d1114)',
          color: 'var(--text-secondary, #b2bbc5)',
          fontSize: 13,
        }}
      >
        正在取回素材…
      </div>
    )
  }

  if (kind === 'director3d') {
    return (
      <Director3DStudio
        seeds={seeds}
        onExported={onExported}
        onClose={onClose}
        onSendToStudio={onSendToStudio}
      />
    )
  }

  return kind === 'photo' ? (
    <PhotoStudio seeds={seeds} onExported={onExported} onClose={onClose} onSendToStudio={onSendToStudio} />
  ) : (
    <FilmStudio seeds={seeds} onExported={onExported} onClose={onClose} onSendToStudio={onSendToStudio} />
  )
}
