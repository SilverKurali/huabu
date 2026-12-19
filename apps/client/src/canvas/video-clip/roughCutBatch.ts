import { NetworkError, RequestTimeoutError } from '@/api/client'

import type { ClipContext, ClipSaveResult } from './clipVideo'
import { confirmedRoughCutItems, type SrtRoughCutItem } from './srtRoughCut'

export interface RoughCutAdoptDeps {
  save: (context: ClipContext, start: number, end: number) => Promise<ClipSaveResult>
  isLive: () => boolean
  /** 窗口已经关闭：不再开始新的段。在飞的那一段拦不住（也没有取消接口），让它在服务端跑完。 */
  cancelled?: () => boolean
  /**
   * 每一步之后的进度通知。每次都是**新数组**、被更新的那一项也是**新对象**：
   * 传回同一个引用会让 React 认为状态没变、跳过刷新，后面的段就不显示进度了。
   */
  onChange?: (items: SrtRoughCutItem[]) => void
}

const BINDING_LOST = '画布或账号已变化，停止保存剩余段，请重新打开剪辑窗口'
const WINDOW_CLOSED = '剪辑窗口已关闭，后面的段没有开始；请重新打开剪辑窗口后再采用'
const UNKNOWN_FROM_SAVE = '这段剪辑请求已发出，但没收到服务器的回应：结果未知。请先对账，不要直接重复采用'

export async function adoptRoughCutDraft(
  context: ClipContext,
  items: readonly SrtRoughCutItem[],
  deps: RoughCutAdoptDeps,
): Promise<SrtRoughCutItem[]> {
  let next = items.slice()
  for (const item of confirmedRoughCutItems(items)) {
    // 已保存的不重复保存；结果未知的不许再发 —— 再发一次就可能重复建段，只能先对账
    if (item.save?.status === 'saved' || item.save?.status === 'unknown') continue
    const index = next.findIndex((candidate) => candidate.id === item.id)
    if (index < 0) continue
    if (!deps.isLive() || deps.cancelled?.()) {
      next = withSave(next, index, { status: 'aborted', message: deps.isLive() ? WINDOW_CLOSED : BINDING_LOST })
      deps.onChange?.(next)
      break
    }

    let result: ClipSaveResult
    try {
      result = await deps.save(context, item.segment.start, item.segment.end)
    } catch (error) {
      // 这一层是给自定义 save 兜底的：只有网络类异常才说明"请求可能已发出"。
      // 别的异常（请求都没发出去的编程错误）是确定失败，照常记 rejected 并继续。
      result = error instanceof NetworkError || error instanceof RequestTimeoutError
        ? { status: 'unknown', message: UNKNOWN_FROM_SAVE }
        : deps.isLive()
          ? {
              status: 'rejected',
              message: error instanceof Error && error.message ? error.message : '剪辑失败',
            }
          : { status: 'aborted', message: BINDING_LOST }
    }
    next = withSave(next, index, result)
    deps.onChange?.(next)
    // 结果未知：后面还可能撞上同样的网络问题，而重试会重复建段 —— 立即停，交给对账
    if (result.status === 'aborted' || result.status === 'unknown') break
  }
  return next
}

function withSave(
  items: readonly SrtRoughCutItem[],
  index: number,
  save: ClipSaveResult,
): SrtRoughCutItem[] {
  return items.map((item, at) => (at === index ? { ...item, save } : item))
}
