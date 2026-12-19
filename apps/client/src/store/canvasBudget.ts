import type { Edge } from '@xyflow/react'

import { nodeDataToDto } from '@/api/client'

import type { CanvasGroup, CanvasNode } from './canvas'

/**
 * 画布容量预算。
 *
 * 为什么要在这里拦：后端对 JSON 保存请求有 4MiB 硬上限（`app/body_limit.py`
 * 的 DEFAULT_LIMIT）。单个流程文件可能不到 8MB 就合法读入，但"追加到一张已经有
 * 200 个节点的画布"之后，保存请求会永久超限 —— 用户会陷入"能编辑、永远存不上"。
 * 所以在**原子插入之前**按"合并后的整张画布"预检，超量直接拒绝且零修改。
 */
export const MAX_CANVAS_NODES = 500
/**
 * 保存载荷安全上限：后端 4MiB，这里留 0.5MiB 余量给信封字段（viewport/groups/
 * 版本号）与 JSON 转义带来的膨胀，取 3.5MB。
 */
export const MAX_SAVE_BYTES = 3_500_000

export interface CanvasParts {
  nodes: CanvasNode[]
  edges: Edge[]
  groups: CanvasGroup[]
  viewport: { x: number; y: number; zoom: number }
}

/**
 * UTF-8 字节数：后端按请求体字节数限流，`String.length` 数的是 UTF-16 码元。
 *
 * 一个汉字在 `length` 里是 1、真正发出去的字节是 3。中文长提示词（统一设定 +
 * 镜头描述）正好是"码元没超、字节已超"的典型：按长度判预算会放行一份必然被
 * 后端 413/400 拒掉的保存请求，用户就会卡在"能编辑、永远存不上"。
 */
const encoder = new TextEncoder()

function utf8Bytes(text: string): number {
  // 纯 ASCII 直接按长度算，省掉一次全量编码（画布保存是高频路径）
  return /[^\u0000-\u007f]/.test(text) ? encoder.encode(text).byteLength : text.length
}

/** 与 store 真正发送的保存载荷同形，字节数才有意义 */
export function pendingSaveBytes(parts: CanvasParts): number {
  const payload = {
    viewport: parts.viewport,
    nodes: parts.nodes.map((node) => nodeDataToDto(node.id, node.position, node.data)),
    edges: parts.edges.map((edge) => ({ id: edge.id, source: edge.source, target: edge.target })),
    groups: parts.groups.map((group) => ({ ...group, member_ids: group.memberIds })),
  }
  return utf8Bytes(JSON.stringify(payload))
}

export type BudgetCheck =
  | { ok: true; bytes: number }
  | { ok: false; bytes: number; reason: string }

const mb = (bytes: number) => (bytes / 1024 / 1024).toFixed(1)

export function checkCanvasBudget(parts: CanvasParts): BudgetCheck {
  const bytes = pendingSaveBytes(parts)
  if (parts.nodes.length > MAX_CANVAS_NODES) {
    return {
      ok: false,
      bytes,
      reason: `合并后会有 ${parts.nodes.length} 个节点，超过单画布上限 ${MAX_CANVAS_NODES}。`
        + '请先删掉一些节点再导入（已取消，画布未改动）。',
    }
  }
  if (bytes > MAX_SAVE_BYTES) {
    return {
      ok: false,
      bytes,
      reason: `合并后画布约 ${mb(bytes)}MB，超过保存上限 ${mb(MAX_SAVE_BYTES)}MB。`
        + '请拆分到多张画布，或删减节点后再导入（已取消，画布未改动）。',
    }
  }
  return { ok: true, bytes }
}
