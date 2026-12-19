/**
 * 一次「带工具回执的对话」到底层 `agentChat` 的薄封装。
 *
 * `agentChat` 的**实现**是 `JSON.stringify(body)`（整个 body 原样发出去），
 * 但签名里原先没有 `tool_results` / `tool_round` / `ask_round` —— 属于签名漏字段
 * 的真类型缺口，已给签名补上（只补字段、没动实现）。这里仍然包一层，是因为
 * **响应侧**还要按运行时校验处理：服务端 `AgentOut` 多出的 `tool_results` /
 * `dropped_ops` / `next_tool_round` 一律先当 `unknown` 验后用，旧服务端缺字段时
 * 调用方必须能安全兜底。
 *
 * 三个字段的语义（与服务端一致，改这里必须同步 `routers/agent.py`）：
 * - `tool_results`：上一轮前端执行的回执，服务端拼进提示词（每轮最多 8 条）；
 * - `tool_round`：已经用掉几轮工具，服务端超过 2 轮就不再给工具；
 * - `ask_round`：已经问过几轮，第 4 次直接丢弃（避免模型用提问逃避干活）。
 */

import { agentChat, type AgentReply } from '@/api/client'

import type { ToolResultPayload } from './index'

/** 「带工具回执的对话」request */
export interface AgentTurnRequest {
  message: string
  model_id: string
  history: { role: string; content: string }[]
  nodes: { id: string; kind: string; title: string; prompt?: string }[]
  referenced_ids?: string[]
  image_asset_ids?: string[]
  tool_results?: ToolResultPayload[]
  tool_round?: number
  ask_round?: number
}

/** 服务端 `AgentOut` 里比 `AgentReply` 多出来的几个字段（一律先当 unknown 验后用） */
export interface AgentTurnReply extends AgentReply {
  /** 服务端自己执行的回执（目前只有 web_fetch） */
  tool_results?: unknown
  /** 被服务端校验丢掉的 op（给用户看"模型想做的这些没做"） */
  dropped_ops?: unknown
  /** 下一轮该带的 tool_round；0 表示本轮没有工具 op，工具循环该结束 */
  next_tool_round?: number
}

/**
 * 发一次带工具回执的对话。
 *
 * 返回值做了类型放宽：`next_tool_round` / `tool_results` / `dropped_ops`
 * 只有服务端新版本才有，旧响应缺字段时调用方要能安全兜底，所以这里不假装它们一定存在。
 */
export async function agentTurn(body: AgentTurnRequest): Promise<AgentTurnReply> {
  // 入参已与 `agentChat` 的签名一致；响应侧多出来的字段靠上面的断言补类型
  const reply = await agentChat(body)
  return reply as AgentTurnReply
}

/** 从回执里安全取出服务端执行的工具结果（`[{tool, ok, summary}]`） */
export function serverToolResults(reply: AgentTurnReply): ToolResultPayload[] {
  const raw = reply.tool_results
  if (!Array.isArray(raw)) return []
  const out: ToolResultPayload[] = []
  for (const item of raw.slice(0, 8)) {
    if (item === null || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const tool = typeof record.tool === 'string' ? record.tool : ''
    const summary = typeof record.summary === 'string' ? record.summary : ''
    if (!tool || !summary) continue
    out.push({ tool, ok: record.ok !== false, summary })
  }
  return out
}

/** 下一轮该带的 `tool_round`；返回 0 表示不该继续（服务端已经到上限或本轮没有工具 op） */
export function nextToolRound(reply: AgentTurnReply): number {
  const value = reply.next_tool_round
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return Math.trunc(value)
}
