/**
 * 工作台 ↔ 客户端的全局联动事件总线。
 *
 * 用一个 window CustomEvent 而非 zustand store，理由：
 *   - 零依赖，不引入 store 循环依赖（integration → canvas store 已经很长）；
 *   - 任意组件（素材库 / 画布 / 顶栏）都能独立订阅，不必把回调层层传下去；
 *   - 事件是"已发生的事实"广播，订阅方各自决定要不要刷新，互不阻塞。
 *
 * 目前只有一个事件：工作台导出回存成功。订阅方（素材库）据此自动刷新列表。
 */
import type { StudioKind } from '@/studios/types'

/** 工作台导出回存成功：素材库应刷新、画布已聚焦新节点。 */
export const STUDIO_EXPORT_SAVED_EVENT = 'huabu:studio-export-saved'

export interface StudioExportSavedDetail {
  /** 新建素材 id */
  assetId: string
  /** 新建画布节点 id */
  nodeId: string
  /** 导出格式（png/jpg/mp4/mov/webm/gif） */
  format: string
  /** 来源工作台 */
  studio: StudioKind
}

/** 广播"导出已回存"（回存成功、节点已建之后才调用）。 */
export function emitStudioExportSaved(detail: StudioExportSavedDetail): void {
  window.dispatchEvent(new CustomEvent<StudioExportSavedDetail>(STUDIO_EXPORT_SAVED_EVENT, { detail }))
}

/** 订阅"导出已回存"；返回取消订阅函数（务必在组件卸载时调用）。 */
export function onStudioExportSaved(handler: (detail: StudioExportSavedDetail) => void): () => void {
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<StudioExportSavedDetail>).detail
    if (detail && typeof detail === 'object') handler(detail)
  }
  window.addEventListener(STUDIO_EXPORT_SAVED_EVENT, listener)
  return () => window.removeEventListener(STUDIO_EXPORT_SAVED_EVENT, listener)
}
