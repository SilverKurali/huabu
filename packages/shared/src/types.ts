/** 节点种类。V0.1 只渲染空壳，V0.2 起逐步接真链路。 */
export type NodeKind =
  | 'image'
  | 'video'
  | 'audio'
  | 'text'
  | 'transcribe'
  | 'edit'
  | 'script'
  | 'director'
  // 角色卡：只承载角色名/设定正文/参考图/音色，不引入新参数字段（见 R19 契约 §0）
  | 'character'

/** 节点生成状态。 */
export type NodeStatus = 'idle' | 'queued' | 'running' | 'succeeded' | 'failed'

export type NodeResultVersion = {
  assetId: string
  taskId?: string
  createdAt?: number
}

/** 画布节点上渲染所需的业务数据（用 type 而非 interface，才能满足 React Flow 的 Record 约束）。 */
export type CanvasNodeData = {
  kind: NodeKind
  title: string
  status: NodeStatus
  /** 当前选中的服务端 asset；客户端据此拉图显示，下游也使用这个版本 */
  assetId?: string
  /** 按生成顺序保存的完整结果版本；assetId 是其中当前选中的版本 */
  resultVersions?: NodeResultVersion[]
  /** 生成中的任务 id，用于轮询 */
  taskId?: string
  prompt?: string
  /** 选中的模型 uid。必须持久化，否则「批量运行」不知道每个节点该用哪个模型 */
  modelId?: string
  /** 音频节点的音色 */
  voice?: string
  /** 生成参数（R90）：画面比例，如 "16:9"；图片/视频节点用 */
  ratio?: string
  /** 生成参数（R90）：分辨率。图片=长边像素，视频=高度（720 = 720P） */
  resolution?: string
  /** 生成参数（R90）：视频时长（秒） */
  duration?: string
  /** 手动挑选的参考图（素材库），与上游连线合并使用 */
  refAssetIds?: string[]
  /**
   * 结算警告（例如"差额未收取"）。只用于展示：
   * 服务端会在画布回读时给出权威版本，客户端不会把它写进保存参数。
   */
  billingWarning?: string
}
