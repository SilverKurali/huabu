import { useEffect, useRef, useState } from 'react'

import { fetchAssetBlob } from '@/api/client'
import { useProjectStore } from '@/project/store'
import {
  canvasBinding,
  isSameStoryboardBinding,
  useCanvasStore,
  type CanvasBinding,
} from '@/store/canvas'
import { currentIdentity, sessionKey } from '@/store/identity'

/**
 * 分镜表的素材预览。
 *
 * 为什么不直接复用 `useAssetUrl`：它只按 assetId 判活，够用的前提是"页面里只有
 * 一份身份、一份画布、且切换素材时旧图消失得快"。分镜表里这三条都不成立 ——
 * 窗口会在切画布/换账号后被强制关闭，同一格还会因为重新生成而换 assetId，
 * 旧实现的 `useEffect` 清理 + `setUrl` 组合会有一帧把**上一张图**留在新素材的
 * 位置，迟到的响应也只是被丢弃、没有释放 URL。
 *
 * 这里补齐四件事：
 * 1. **当帧不闪旧图**：状态带着 assetId，不匹配就当"加载中"，绝不复用旧 url；
 * 2. **每次 await 都复核**：发起时的组件实例（seq）、画布绑定（含导航目标）、
 *    身份签名（server + userId + token 原文）任何一项变了就丢弃并 revoke；
 * 3. **URL 及时释放**：换素材、卸载、迟到的响应都 revoke；
 * 4. **失败有明确占位**：返回 'error'，调用方必须显示"素材加载失败"而不是空白；
 * 5. **世代也算上下文**：画布 id 与 token 都没变、只是同一张图被重新装载/重新登录时，
 *    原绑定（含 epoch）失效，这一帧同样不许再展示旧画面。
 */
export type PreviewStatus = 'idle' | 'loading' | 'ready' | 'error'

export interface PreviewState {
  status: PreviewStatus
  url?: string
}

/** 本机 token 原文：同 subject 重新登录时 sessionKey 不变，必须单独比对 */
function readToken(): string | null {
  try {
    return localStorage.getItem('huabu_token')
  } catch {
    return null
  }
}

/** 身份签名：服务地址 + 用户 + token 原文（只在内存里比，不落任何持久键） */
function identitySignature(): string {
  return `${sessionKey(currentIdentity())}|${readToken() ?? ''}`
}

interface Entry {
  assetId: string
  /**
   * 取这份 URL 时的完整画布绑定（会话 + 画布 + 保存世代 + 画布世代）。
   * 画布 id 与 token 都没变、只是"同一张图被重新装载"时，也只有它能识别出来。
   */
  binding: CanvasBinding
  /** 取这份 URL 时的上下文指纹（绑定 + 导航目标 + 身份签名）：对不上就绝不再展示 */
  context: string
  status: Exclude<PreviewStatus, 'idle'>
  url?: string
}

function bindingKey(bind: CanvasBinding | null): string {
  if (!bind) return 'none'
  return `${bind.session}|${bind.canvasId}|${bind.epoch}|${bind.canvasEpoch}`
}

export function usePreviewAsset(assetId?: string): PreviewState {
  // 订阅整张画布状态：世代刷新（重新装载/重新登录）伴随一次 store 更新，必须立刻重渲染，
  // 不能等下一次网络回来才换掉旧图；只订阅 canvasId 会漏掉"同一张图被重新装载"。
  const canvasState = useCanvasStore()
  const navCanvasId = useProjectStore((s) => s.canvasId)
  const binding = canvasBinding()
  const context = `${bindingKey(binding)}|${canvasState.canvasId ?? ''}|${navCanvasId ?? ''}|${identitySignature()}`
  const [entry, setEntry] = useState<Entry | null>(null)
  const seqRef = useRef(0)

  useEffect(() => {
    const seq = ++seqRef.current
    if (!assetId) {
      setEntry(null)
      return
    }

    const bind = canvasBinding()
    const signature = identitySignature()
    if (!bind || !isSameStoryboardBinding(bind)) {
      // 没有可信的画布/身份上下文：不发请求，如实给出失败占位
      setEntry({ assetId, binding: bind ?? { session: '', canvasId: '', epoch: -1, canvasEpoch: -1 }, context, status: 'error' })
      return
    }

    setEntry({ assetId, binding: bind, context, status: 'loading' })
    let created: string | undefined
    let alive = true

    fetchAssetBlob(assetId)
      .then((url) => {
        const stale = !alive
          || seq !== seqRef.current
          || !isSameStoryboardBinding(bind)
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
  }, [assetId, context])

  if (!assetId) return { status: 'idle' }
  // 换了素材，或上下文指纹变了：这一帧宁可显示加载中，也不能挂着上一张图
  if (!entry || entry.assetId !== assetId || entry.context !== context) return { status: 'loading' }
  // 只在"已经有 URL 可展示"时复核原绑定（同一画布重新装载也在此列）：
  // 已经失败/加载中的占位不需要因为世代刷新而改口，但旧画面一秒都不能留。
  if (entry.status === 'ready' && !isSameStoryboardBinding(entry.binding)) {
    return { status: 'loading' }
  }
  if (entry.status === 'ready') return { status: 'ready', url: entry.url }
  return { status: entry.status }
}
