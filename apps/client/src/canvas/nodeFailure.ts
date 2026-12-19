import { useSyncExternalStore } from 'react'

import { classifyUpstreamError, type UpstreamErrorInput, type UpstreamErrorKind } from './upstreamErrors'

/**
 * 节点失败原因（内存态）。
 *
 * 为什么不在 `CanvasNodeData` 里加字段：执行态（`task_id` / `status` / `billing`）
 * 是**故意不落库**的 —— 复制/导入的节点带着上一次的任务会去轮询别人的结果，
 * 往保存格式里加一个 error 字段是另一个需要单独拍板的决定（见 `graphCodec.ts`
 * 里"为什么要剥离执行态"的说明）。所以这里用模块级 map：谁都能写、组件能订阅，
 * 不碰 `store/canvas.ts` 的读写形状，也不碰 `graphCodec`。
 *
 * 与 `turnLock.ts` / `taskPollLease.ts` 同一种形态（模块级状态 + subscribe），
 * 一个仓库里"谁在负责这件事"只该有一套说法。
 *
 * 三条实现约束，都是为 `useSyncExternalStore` 服务的：
 * 1. **快照必须稳定**：派生结果缓存在 map 里，`getSnapshot` 返回同一个引用，
 *    否则每次渲染都现算一个新对象 → 无限重渲染。
 * 2. **同值不 notify**：重复写同一句失败原因（对账一拍一拍地打）不该引起重渲染。
 * 3. **调用方不翻译**：传进来的是**上游原文**（message / code），人话与动作在
 *    `classifyUpstreamError` 里统一生成，界面上不可能出现第二套文案。
 */

/**
 * `action` 只在**极少数非上游错误**上才显式给定（例如"任务在服务端查不到了"——
 * 那是服务端的查询结果，不是供应商的报错，规则表里没有对应条目）。其余一律由
 * `classifyUpstreamError` 从规则表里取，调用方不许自己编动作。
 */
export interface NodeFailureInput extends UpstreamErrorInput {
  action?: string
  /**
   * 认不出时用的**中文第一行**（只给"非上游错误"用，例如"任务在服务端查不到了"：
   * 规则表里没有这种情形，直出原文是英文/技术串，兜底句又太笼统）。
   * 传了它，`message` 就只进详情层。
   */
  fallback?: string
}

export interface NodeFailure {
  /** 决定"下一步该做什么"：等会儿再试 / 先改配置 / 认不出 */
  kind: UpstreamErrorKind
  /** 上游原因的人话版本（`friendlyUpstreamError` 的产物） */
  reason: string
  /** 一句具体动作（不含按钮名，理由见 `upstreamErrors.ts` 文件头） */
  action: string
  /**
   * 详情层：错误码 + 脱敏后的上游原文。
   * 卡片第一行只放 `reason`，原文只能挂在 `title`（悬停）里，见 `NodeBody`。
   */
  detail?: string
}

const failures = new Map<string, NodeFailure>()
const listeners = new Set<() => void>()

function notify(): void {
  for (const listener of listeners) listener()
}

function sameFailure(a: NodeFailure, b: NodeFailure): boolean {
  return (
    a.kind === b.kind
    && a.reason === b.reason
    && a.action === b.action
    && a.detail === b.detail
  )
}

/**
 * 记下某个节点的失败原因。
 *
 * `input` 必须带**上游原文**：`message`（供应商长句）与 `code`（如 `video_queue_full`）
 * 都要给，缺哪个都会让"只有另一种形态"的失败归类成 unknown。`fallback` 只在两者
 * 都为空时用（默认与 `friendlyUpstreamError` 一致：`生成失败，请稍后重试`）。
 */
export function setNodeFailure(nodeId: string, input: NodeFailureInput, fallback?: string): void {
  if (!nodeId) return
  const classified = classifyUpstreamError(input, input.fallback ?? fallback)
  const next: NodeFailure = {
    kind: classified.kind,
    reason: classified.reason,
    action: input.action ?? classified.action,
    detail: classified.detail,
  }
  const prev = failures.get(nodeId)
  if (prev && sameFailure(prev, next)) return
  failures.set(nodeId, next)
  notify()
}

/**
 * 节点重新跑起来（`queued` / `running`）或成功时清掉失败原因。
 *
 * 不清的后果比"没有原因"更糟：一个健康节点上挂着一句旧的失败理由，等于骗人。
 * 所以所有"写回非失败态"的地方都必须调它。
 */
export function clearNodeFailure(nodeId: string): void {
  if (!nodeId) return
  if (!failures.delete(nodeId)) return
  notify()
}

export function getNodeFailure(nodeId: string): NodeFailure | undefined {
  return failures.get(nodeId)
}

export function subscribeNodeFailures(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 节点上的订阅入口（`NodeBody` 用）；没有记录时返回 undefined，渲染保持原样 */
export function useNodeFailure(nodeId?: string): NodeFailure | undefined {
  return useSyncExternalStore(
    subscribeNodeFailures,
    () => (nodeId ? failures.get(nodeId) : undefined),
    () => (nodeId ? failures.get(nodeId) : undefined),
  )
}

/**
 * 给"上游素材不可用"这类**连线级**提示用的短句（`inputs.ts` 用）。
 *
 * 以前这里是无条件一句「上游失败，请先重新生成」，可真实失败里最常见的是
 * "排队满了，等几分钟再点一次就好"，让用户去重新生成属于误导。这里按分类给建议，
 * 认不出时也不指使他去改配置。
 */
export function sourceFailureHint(nodeId: string): string {
  const failure = failures.get(nodeId)
  if (!failure) return '上游失败，可以再试一次；反复失败请找管理员'
  if (failure.kind === 'retry-later') return '上游失败，等一会再点一次即可'
  if (failure.kind === 'fix-needed') return '上游失败，先改配置或换模型'
  return '上游失败，可以再试一次；反复失败请找管理员'
}

/** 仅测试用：清空整张表。**不清订阅者**（挂着的组件要能继续收到后续变化） */
export function resetNodeFailures(): void {
  if (failures.size === 0) return
  failures.clear()
  notify()
}
