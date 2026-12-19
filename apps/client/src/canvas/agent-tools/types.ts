/**
 * 画布 Agent 的「工具执行层」类型。
 *
 * 协议仍然是**模型输出严格 JSON**（不是 function calling），所以这里描述的是
 * "operations 数组里某一条长什么样"以及"执行完要回灌什么"。回灌的内容会以纯文本
 * 拼进下一轮提示词（服务端 `_tool_results_note`），因此 `summary` 必须自带信息量，
 * 不能只写"成功"两个字。
 */

/** 一条待执行的 Agent 操作（字段是外部输入，一律先验后用） */
export interface AgentToolOp {
  op: string
  /** 幂等键：同一个 op_id 只执行一次 */
  op_id?: string
  [key: string]: unknown
}

/** 一条工具执行结果 */
export interface ToolResult {
  /** 工具名：get_canvas / get_nodes / move_nodes / asset_operator … */
  tool: string
  op_id?: string
  ok: boolean
  /** 回灌给模型的文本（服务端会截到 2000 字符） */
  summary: string
  /** 给界面用的结构化附加信息，不参与提示词 */
  data?: Record<string, unknown>
}

/** 结构化追问的一项 */
export interface AskQuestion {
  field: string
  title: string
  type: 'input' | 'textarea' | 'radio' | 'checkbox' | 'select' | 'inputNumber' | 'switch'
  options?: string[]
  required?: boolean
}

/** 一轮执行的整体结果 */
export interface ExecOutcome {
  results: ToolResult[]
  /** 实际生效的写操作条数（用于消息上的"已执行 N 个操作"） */
  applied: number
  /** 本轮收集到的追问（有值就说明该弹提问卡了） */
  questions: AskQuestion[]
  /** 需要展示给用户的拒绝原因（模型想做但越界） */
  blocked: string[]
}

/** 只读工具用得到的画布快照（从 store 现取，保证读到的是最新状态） */
export interface CanvasView {
  nodes: {
    id: string
    kind: string
    title: string
    prompt?: string
    modelId?: string
    status: string
    assetId?: string
    taskId?: string
    selected: boolean
    x: number
    y: number
    data: Record<string, unknown>
  }[]
  edges: { id: string; source: string; target: string }[]
}

/** 单条回灌摘要的字符上限：一次工具轮最多 8 条，别把上下文吃光 */
export const MAX_SUMMARY_CHARS = 1800

/** 截断并标注，避免模型以为内容完整 */
export function clip(text: string, limit = MAX_SUMMARY_CHARS): string {
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}…（已截断，共 ${text.length} 字符）`
}
