import { useEffect, useState } from 'react'

import { fetchAssetBlob } from './client'

/** 用带鉴权的请求拉素材，转成 blob URL 给 <img> 用。 */
export function useAssetUrl(assetId?: string): string | undefined {
  const [url, setUrl] = useState<string>()

  useEffect(() => {
    if (!assetId) {
      setUrl(undefined)
      return
    }
    let alive = true
    let created: string | undefined
    fetchAssetBlob(assetId)
      .then((u) => {
        created = u
        if (alive) setUrl(u)
        else URL.revokeObjectURL(u)
      })
      .catch(() => {
        /* 素材拉取失败时保持占位 */
      })
    return () => {
      alive = false
      if (created) URL.revokeObjectURL(created)
    }
  }, [assetId])

  return url
}
