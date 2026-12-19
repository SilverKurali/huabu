import { useEffect, useState } from 'react'

import { useCanvasStore } from '@/store/canvas'
import { getServerBase } from './client'

export interface AssetContent {
  type: 'image' | 'video' | 'audio' | 'text'
  url?: string
  text?: string
  error?: string
}

interface AssetEntry {
  content?: AssetContent
  url?: string
  subscribers: number
  listeners: Set<(content: AssetContent) => void>
  expiry?: ReturnType<typeof setTimeout>
}

const RETAIN_AFTER_RELEASE_MS = 30_000
const entries = new Map<string, AssetEntry>()

function clearExpiry(entry: AssetEntry) {
  if (entry.expiry === undefined) return
  clearTimeout(entry.expiry)
  entry.expiry = undefined
}

function revokeEntryUrl(entry: AssetEntry) {
  if (!entry.url) return
  URL.revokeObjectURL(entry.url)
  entry.url = undefined
}

function expireWhenUnused(key: string, entry: AssetEntry) {
  clearExpiry(entry)
  if (entry.subscribers > 0 || entries.get(key) !== entry) return
  entry.expiry = setTimeout(() => {
    if (entry.subscribers > 0 || entries.get(key) !== entry) return
    entries.delete(key)
    revokeEntryUrl(entry)
    entry.listeners.clear()
  }, RETAIN_AFTER_RELEASE_MS)
}

async function loadAsset(
  key: string,
  server: string,
  token: string | null,
  assetId: string,
  entry: AssetEntry,
) {
  let content: AssetContent
  let url: string | undefined
  try {
    const res = await fetch(`${server}/api/assets/${assetId}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    })
    if (!res.ok) throw new Error('asset failed')
    const type = res.headers.get('content-type') ?? ''
    if (type.startsWith('text/')) {
      content = { type: 'text', text: await res.text() }
    } else {
      const blob = await res.blob()
      url = URL.createObjectURL(blob)
      const kind = type.startsWith('audio/')
        ? 'audio'
        : type.startsWith('video/')
          ? 'video'
          : 'image'
      content = { type: kind, url }
    }
  } catch {
    clearExpiry(entry)
    if (entries.get(key) === entry) entries.delete(key)
    entry.content = { type: 'text', error: '素材加载失败，请刷新画布重试' }
    entry.listeners.forEach((listener) => listener(entry.content!))
    return
  }

  entry.content = content
  entry.url = url
  if (entries.get(key) !== entry && entry.subscribers === 0) {
    revokeEntryUrl(entry)
    return
  }
  entry.listeners.forEach((listener) => listener(content))
  expireWhenUnused(key, entry)
}

function subscribe(
  key: string,
  server: string,
  token: string | null,
  assetId: string,
  listener: (content: AssetContent) => void,
): () => void {
  let entry = entries.get(key)
  if (!entry) {
    entry = { subscribers: 0, listeners: new Set() }
    entries.set(key, entry)
    void loadAsset(key, server, token, assetId, entry)
  }

  clearExpiry(entry)
  entry.subscribers += 1
  entry.listeners.add(listener)
  if (entry.content) listener(entry.content)

  let subscribed = true
  return () => {
    if (!subscribed) return
    subscribed = false
    entry.listeners.delete(listener)
    entry.subscribers -= 1
    if (entry.subscribers > 0) return
    if (entries.get(key) !== entry) {
      revokeEntryUrl(entry)
      return
    }
    expireWhenUnused(key, entry)
  }
}

/** 拉取产物：图片/视频转 blob URL，文本直接读成字符串。 */
export function useAsset(assetId?: string): AssetContent | undefined {
  const reloadToken = useCanvasStore((s) => s.reloadToken)
  const server = getServerBase()
  const token = localStorage.getItem('huabu_token')
  const key = JSON.stringify([server, token ?? '', assetId ?? '', reloadToken])
  const [snapshot, setSnapshot] = useState<{ key: string; content: AssetContent }>()

  useEffect(() => {
    if (!assetId) {
      setSnapshot(undefined)
      return
    }
    setSnapshot(undefined)
    return subscribe(key, server, token, assetId, (content) => {
      setSnapshot({ key, content })
    })
  }, [assetId, key, server, token])

  return snapshot?.key === key ? snapshot.content : undefined
}
