import { useEffect, useState } from 'react'

import { fetchCaseMediaBlob } from './client'

/**
 * 案例封面/成片的可显示地址。
 *
 * 两种来源混在同一个字段里（契约 §3.3）：外部构建产物给的是 https 绝对地址，本地案例给的是
 * `/api/cases/local:<id>/cover|final` 相对路径且需要登录。所以这里分两路：
 * 绝对地址原样返回（浏览器直连，服务端不转存）；相对路径用带鉴权的请求拉成 blob URL。
 *
 * 依赖数组用 `url` 而不是每次渲染重取：24 张卡片同时挂载时，只有本地案例会真的发请求。
 */
export function useCaseMediaUrl(url?: string): { src?: string; failed: boolean } {
  const isRemote = !!url && /^https?:\/\//i.test(url)
  const [src, setSrc] = useState<string | undefined>(isRemote ? url : undefined)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (!url) {
      setSrc(undefined)
      setFailed(false)
      return
    }
    if (isRemote) {
      setSrc(url)
      setFailed(false)
      return
    }
    let alive = true
    let created: string | undefined
    setFailed(false)
    fetchCaseMediaBlob(url)
      .then((blobUrl) => {
        created = blobUrl
        if (alive) setSrc(blobUrl)
        else URL.revokeObjectURL(blobUrl)
      })
      .catch(() => {
        // 封面/成片取不到时保持占位：案例文字信息仍然可读，不弹错误打断浏览
        if (alive) setFailed(true)
      })
    return () => {
      alive = false
      if (created) URL.revokeObjectURL(created)
    }
  }, [url, isRemote])

  return { src, failed }
}
