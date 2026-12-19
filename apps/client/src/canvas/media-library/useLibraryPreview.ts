import { useCallback, useEffect, useRef, useState } from 'react'

import { fetchAssetBlob } from '@/api/client'
import { useProjectStore } from '@/project/store'
import { canvasBinding, isSameBinding, useCanvasStore, type CanvasBinding } from '@/store/canvas'
import { currentIdentity, sessionKey } from '@/store/identity'

/**
 * 素材中心的单项预览。
 *
 * 三条硬要求（对应 spec 的"预览"段）：
 * 1. **大媒体按需**：每个 hook 实例只拉调用方指定的那一项；视频/音频仅在点击后创建实例，
 *    绝不为列表缩略图批量下载完整大文件。图片卡片各自持有一份缩略图预览；
 * 2. **不闪旧图**：状态带着 assetId，换了素材但新 URL 还没回来时一律当"加载中"，
 *    绝不复用上一条的 url；
 * 3. **彻底释放**：换项、关窗、卸载、响应迟到，四种情况都要 revoke 掉 blob URL。
 *
 * 另外每一次 await 之后都复核上下文：组件实例（seq）、完整画布绑定（会话 + 画布 +
 * 保存世代 + 画布世代）、导航目标、以及身份签名（服务器 + 用户 + token 原文）。
 * 同一张图重新装载、同账号在别的标签页重新登录，都会让旧预览立刻作废。
 */
export type LibraryPreviewStatus = 'idle' | 'loading' | 'ready' | 'error'

export interface LibraryPreviewState {
  status: LibraryPreviewStatus
  url?: string
  /** 失败后重试：只重拉这一项，不动列表/勾选 */
  retry: () => void
}

/** 本机 token 原文：同 subject 重新登录时 sessionKey 不变，必须单独比对 */
export function readToken(): string | null {
  try {
    return localStorage.getItem('huabu_token')
  } catch {
    return null
  }
}

/** 身份签名：服务地址 + 用户 + token 原文（只在内存里比，不落任何持久键） */
export function identitySignature(): string {
  return `${sessionKey(currentIdentity())}|${readToken() ?? ''}`
}

/**
 * 现在还站在同一张画布上吗？
 *
 * `canvasBinding()` 只反映"已装载"的画布；切画布时导航目标先变、旧图随后才卸载，
 * 所以还要问一次导航目标就是绑定的那张图 —— 否则这中间的一帧会把旧图的预览
 * 当成新窗口的内容继续展示。
 */
export function isLiveBinding(bind: CanvasBinding | null): boolean {
  if (!bind || !isSameBinding(bind)) return false
  return useProjectStore.getState().canvasId === bind.canvasId
}

function bindingKey(bind: CanvasBinding | null): string {
  if (!bind) return 'none'
  return `${bind.session}|${bind.canvasId}|${bind.epoch}|${bind.canvasEpoch}`
}

interface Entry {
  assetId: string
  /** 取这份 URL 时的完整绑定与上下文指纹：对不上就绝不再展示 */
  binding: CanvasBinding | null
  context: string
  status: Exclude<LibraryPreviewStatus, 'idle'>
  url?: string
}

export function useLibraryPreview(assetId?: string): LibraryPreviewState {
  // 订阅整张画布状态：世代刷新（重新装载/重新登录）伴随一次 store 更新，
  // 必须立刻重渲染把旧画面换掉，不能等下一次网络回来。
  const canvasState = useCanvasStore()
  const navCanvasId = useProjectStore((s) => s.canvasId)
  const binding = canvasBinding()
  const context = `${bindingKey(binding)}|${canvasState.canvasId ?? ''}|${navCanvasId ?? ''}|${identitySignature()}`
  const [entry, setEntry] = useState<Entry | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  const seqRef = useRef(0)

  const retry = useCallback(() => {
    setReloadKey((key) => key + 1)
  }, [])

  useEffect(() => {
    const seq = ++seqRef.current
    if (!assetId) {
      setEntry(null)
      return
    }

    const bind = canvasBinding()
    const signature = identitySignature()
    if (!isLiveBinding(bind)) {
      // 没有可信的画布/身份上下文：不发请求，如实给失败占位
      setEntry({ assetId, binding: null, context, status: 'error' })
      return
    }

    setEntry({ assetId, binding: bind, context, status: 'loading' })
    let created: string | undefined
    let alive = true

    fetchAssetBlob(assetId)
      .then((url) => {
        const stale = !alive
          || seq !== seqRef.current
          || !isLiveBinding(bind)
          || identitySignature() !== signature
        if (stale) {
          URL.revokeObjectURL(url)
          if (alive && seq === seqRef.current) setEntry({ assetId, binding: bind, context, status: 'error' })
          return
        }
        created = url
        setEntry({ assetId, binding: bind, context, status: 'ready', url })
      })
      .catch(() => {
        if (!alive || seq !== seqRef.current) return
        setEntry({ assetId, binding: bind, context, status: 'error' })
      })

    return () => {
      alive = false
      // 让所有还在飞的响应必然过期（即使这个 effect 之后不会再跑）
      seqRef.current++
      if (created) URL.revokeObjectURL(created)
    }
  }, [assetId, context, reloadKey])

  if (!assetId) return { status: 'idle', retry }
  // 换了素材、上下文变了、或正在重试：这一帧宁可显示加载中，也不能挂着上一条的 URL
  if (!entry || entry.assetId !== assetId || entry.context !== context) return { status: 'loading', retry }
  if (entry.status === 'ready' && !isLiveBinding(entry.binding)) return { status: 'loading', retry }
  if (entry.status === 'ready') return { status: 'ready', url: entry.url, retry }
  return { status: entry.status, retry }
}
