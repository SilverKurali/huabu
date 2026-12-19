/**
 * 画布 Agent 工具层的**唯一入口**。
 *
 * 模型输出的 `operations` 是一个混合数组，里面可能有五种东西：
 * 1. 原有 5 个 op（`add_node` / `connect` / `set_prompt` / `set_model` / `run`）
 *    —— 仍由 `store.applyOperations` 与 `useRunner` 执行，这里只挑出来交给调用方；
 * 2. 10 个画布 op（读 5 + 写 5）—— 前端执行，见 `canvasOps.ts`；
 * 3. `asset_operator` —— 前端执行（删除例外，见下）；
 * 4. `ask_user` —— 不执行，只产出提问卡；
 * 5. `web_fetch` —— 服务端执行，前端**不碰**（这里会明确拒绝，免得重复抓一遍）。
 *
 * 三件事必须在这一层做，做在别处都会漏：
 * - **`op_id` 去重**：模型多轮里很容易把同一个 `op_id` 再发一次（尤其工具轮回灌之后），
 *   而 `delete_nodes` 这种写操作重复执行是实打实的破坏。这里用调用方带进来的
 *   `seenOpIds`（跨轮保留）挡第二次。
 * - **删除只产确认卡**：`asset_operator` 的 delete 不在这里执行，也不允许被"顺手执行"。
 * - **回执要自带信息量**：回灌给模型的 `summary` 会拼进下一轮提示词，不能只写"成功"。
 */

import { CANVAS_OP_NAMES, executeCanvasOp, readCanvasView } from './canvasOps'
import { executeAssetOp } from './assetOps'
import { parseQuestions } from './askUser'
import type { AgentToolOp, AskQuestion, ExecOutcome, ToolResult } from './types'

export * from './types'
export { CANVAS_OP_NAMES, executeCanvasOp, readCanvasView } from './canvasOps'
export {
  ASSET_TIMEOUT_MS,
  AssetOpTimeout,
  deleteAgentAsset,
  executeAssetOp,
  restoreAgentAsset,
} from './assetOps'
export type { AssetDeleteReceipt } from './assetOps'
export {
  STALE_TURN_MS,
  beginTurn,
  endTurn,
  isTurnRunning,
  releaseTurn,
  resetTurnLocks,
  subscribeTurnLock,
  turnKeyOf,
} from './turnLock'
export type { TurnToken } from './turnLock'
export {
  ANSWER_PREFIX,
  MAX_QUESTIONS,
  buildAnswerMessage,
  missingRequired,
  parseQuestions,
} from './askUser'
export type { AskAnswer } from './askUser'
export { agentTurn, nextToolRound, serverToolResults } from './agentTurn'
export type { AgentTurnReply, AgentTurnRequest } from './agentTurn'

/** 原有 5 个 op：行为不变，交给 `store.applyOperations` / `useRunner` */
export const LEGACY_OP_NAMES = ['add_node', 'connect', 'set_prompt', 'set_model', 'run'] as const

/** 会真的改动画布的 op（用来算"已执行 N 个操作"） */
const WRITE_CANVAS_OPS = new Set(['move_nodes', 'rename_nodes', 'select_nodes', 'delete_nodes', 'delete_edges'])

/** 工具轮里由服务端执行的 op：前端必须放过，不能自己再跑一遍 */
const SERVER_OPS = new Set(['web_fetch'])

/** 一轮最多执行多少条 op（与服务端 `MAX_OPS_PER_TURN` 一致，超了只执行前 N 条） */
export const MAX_OPS_PER_TURN = 40

/** 工具轮上限（服务端 `op.tool_round` 的 0..2 与之对应） */
export const MAX_TOOL_ROUNDS = 2

/** 追问轮上限（服务端 `op.ask_round` 的 0..3 与之对应） */
export const MAX_ASK_ROUNDS = 3

/** 待用户确认的素材删除（前端渲染确认卡，点了才真删） */
export interface PendingAssetDelete {
  opId?: string
  assetId: string
}

/** 一轮执行的完整结果 */
export interface AgentTurnOutcome extends ExecOutcome {
  /** 交给 `store.applyOperations` 的原有 op */
  legacy: AgentToolOp[]
  /** 该回灌给模型的工具回执（不含 ask_user，不含 web_fetch） */
  toolResults: ToolResult[]
  /** 需要用户点确认的删除 */
  pendingDeletes: PendingAssetDelete[]
}

/** 执行器的可选参数 */
export interface ExecuteOptions {
  /**
   * 已执行过的 `op_id` 集合。**由调用方持有并跨轮复用**（写操作去重靠它）。
   * 不传就只在本轮内去重 —— 那样跨轮重复发送会真的被执行第二次。
   */
  seenOpIds?: Set<string>
}

/** 服务端 `tool_results` 的单项形态（`routers/agent.py` 的 `_tool_results_note` 读这几个字段） */
export interface ToolResultPayload {
  tool: string
  op_id?: string
  ok: boolean
  summary: string
}

/** 回灌条数上限：服务端只读前 8 条，多发的会被丢掉，这里先截 */
export const MAX_TOOL_RESULTS = 8

/** 把回执转成发给服务端的 `tool_results` */
export function toToolResultsPayload(results: ToolResult[]): ToolResultPayload[] {
  return results.slice(0, MAX_TOOL_RESULTS).map((result) => ({
    tool: result.tool,
    op_id: result.op_id,
    ok: result.ok,
    summary: result.summary,
  }))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/**
 * 执行一批 op。
 *
 * 顺序是按模型给的顺序**串行**跑的：读操作之间没有依赖，但写操作有
 * （先建节点再连线、先改名再读回来），并发跑会让回执与画布状态对不上。
 *
 * 单条失败不影响后面的：把失败原因写进 `blocked` 展示给用户，回执里也带上
 * `ok:false`，模型下一轮能看到"这条被拒了，换个做法"。
 */
export async function executeAgentOps(
  rawOps: unknown,
  options: ExecuteOptions = {},
): Promise<AgentTurnOutcome> {
  const list = Array.isArray(rawOps) ? rawOps : []
  const seen = options.seenOpIds ?? new Set<string>()
  const outcome: AgentTurnOutcome = {
    results: [],
    toolResults: [],
    legacy: [],
    pendingDeletes: [],
    applied: 0,
    questions: [],
    blocked: [],
  }
  const askedFields = new Set<string>()

  for (const raw of list.slice(0, MAX_OPS_PER_TURN)) {
    if (!isRecord(raw)) {
      outcome.blocked.push('有一条操作不是对象，已跳过')
      continue
    }
    const op = raw as AgentToolOp
    const name = asString(op.op)?.trim() ?? ''
    const opId = asString(op.op_id)?.trim() || undefined
    if (!name) {
      outcome.blocked.push('有一条操作没有 op 字段，已跳过')
      continue
    }
    if (opId) {
      if (seen.has(opId)) {
        // 幂等：同一个 op_id 只执行一次（跨轮由调用方维护 seenOpIds）
        outcome.blocked.push(`op_id=${opId} 已经执行过，本轮跳过（幂等保护）`)
        continue
      }
      seen.add(opId)
    }

    // 1) 原有 5 个 op
    if ((LEGACY_OP_NAMES as readonly string[]).includes(name)) {
      outcome.legacy.push(op)
      continue
    }

    // 2) 服务端执行的 op：前端不碰
    if (SERVER_OPS.has(name)) {
      outcome.blocked.push('web_fetch 由服务端执行，前端不重复抓取')
      continue
    }

    // 3) ask_user：只产出提问卡
    if (name === 'ask_user') {
      const questions = parseQuestions(op.questions).filter((question) => {
        if (askedFields.has(question.field)) return false
        askedFields.add(question.field)
        return true
      })
      if (questions.length === 0) {
        outcome.blocked.push('ask_user 没有可用的提问项（缺 field/title/type 或选项为空）')
        continue
      }
      outcome.questions.push(...questions)
      continue
    }

    // 4) asset_operator：删除只产确认卡，其余直接执行
    if (name === 'asset_operator') {
      const action = asString(op.action)
      if (action === 'delete') {
        const assetId = asString(op.asset_id)?.trim()
        if (!assetId) {
          outcome.blocked.push('action=delete 需要 asset_id')
          continue
        }
        const marker: ToolResult = {
          tool: 'asset_operator',
          op_id: opId,
          ok: false,
          // 让模型知道"没删，是在等用户"，否则它下一轮会反复发同一条
          summary: `已向用户请求确认删除素材 ${assetId}，还没有执行；用户点确认后才会真删，`
            + '不要重复发送这条操作。',
          data: { pending_delete: true, asset_id: assetId },
        }
        outcome.pendingDeletes.push({ opId, assetId })
        outcome.results.push(marker)
        outcome.toolResults.push(marker)
        continue
      }
      const result = await executeAssetOp(op)
      const marked = { ...result, op_id: opId }
      outcome.results.push(marked)
      outcome.toolResults.push(marked)
      if (!result.ok) outcome.blocked.push(result.summary)
      continue
    }

    // 5) 画布 op
    const result = executeCanvasOp(op)
    if (!result) {
      outcome.blocked.push(`不认识的操作：${name}`)
      continue
    }
    const marked = { ...result, op_id: opId }
    outcome.results.push(marked)
    outcome.toolResults.push(marked)
    if (result.ok && WRITE_CANVAS_OPS.has(name)) outcome.applied += 1
    if (!result.ok) outcome.blocked.push(result.summary)
  }

  return outcome
}

/** 本轮有没有需要再跑一次模型的理由（有工具回执就该继续，纯追问则等用户回答） */
export function shouldContinueWithTools(outcome: AgentTurnOutcome): boolean {
  if (outcome.questions.length > 0) return false
  return outcome.toolResults.length > 0
}

/** 提问卡上的费用提示：回答会作为新消息重发，等于再调用一次模型 */
export function answerCostHint(creditPerCall: number | undefined): string {
  if (!creditPerCall || creditPerCall <= 0) return '回答后将再调用一次模型（这次用免费额度，不扣积分）'
  const rounded = Math.max(1, Math.round(creditPerCall * 10) / 10)
  return `回答后将再调用一次模型（约 ${rounded} 积分）`
}

/**
 * 新建节点撞名提醒（回执 + 回灌给模型）。
 *
 * 实测（`docs/plans/r2-agent-report-2026-11-15.md` §5）：qwen3.8-27b 在第 1 轮建了
 * 「封面」之后，第 2 轮又建了一个同样叫「封面」的节点。`add_node` 的 id 由 store
 * 重新分配，模型看不出"这个我已经建过了"，所以只能由回执告诉它。
 *
 * @param ops 本轮交给 `store.applyOperations` 的原有 op
 * @param existingTitles 执行**前**画布上已有的节点标题
 * @returns 每条撞名的提示文案（空数组表示没撞）
 */
export function duplicateTitleWarnings(
  ops: readonly { op: string; title?: unknown }[],
  existingTitles: readonly string[],
): string[] {
  const seen = new Set(existingTitles)
  const warnings: string[] = []
  for (const op of ops) {
    if (op.op !== 'add_node') continue
    const title = typeof op.title === 'string' ? op.title.trim() : ''
    if (!title) continue
    if (!seen.has(title)) {
      // 同一轮里自己重复建同名节点也算撞名
      seen.add(title)
      continue
    }
    warnings.push(
      `已有一个同名节点「${title}」：这次又新建了一个。如果本意是改它，` +
        `请改用 set_prompt / rename_nodes 引用已有节点，不要重复新建。`,
    )
  }
  return warnings
}

/** 供测试与调试：画布 op 名单（只读 + 写） */
export function isCanvasOp(name: string): boolean {
  return (CANVAS_OP_NAMES as readonly string[]).includes(name)
}

export type { AgentToolOp, AskQuestion, ExecOutcome, ToolResult }
