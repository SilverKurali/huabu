/**
 * 内置创作工作台（图像编辑台 / 视频剪辑台）的对外类型契约。
 *
 * 设计红线：
 * 1. 工作台是本项目内嵌的真实上游应用（PhotoCraft / FilmCraft 官方 WebAssembly 静态发行包），
 *    不是假界面、不是第三方站点外链。
 * 2. 与工作台之间只搬运页面内 Blob/File，不搬运 URL、token、Cookie；素材由外层带 auth 取回后传入。
 * 3. 导出产物一律作为 **新素材** 回传，绝不覆盖原素材；落库失败时原件保持不变。
 */

/**
 * 工作台种类。
 * photo = 图像编辑台（PhotoCraft），film = 视频剪辑台（FilmCraft），
 * director3d = 3D 导演台（本仓库自建：three.js 在 iframe 内本地渲染，产物仍是普通图片素材）。
 */
export type StudioKind = 'photo' | 'film' | 'director3d'

/** 页面内媒体文件。blob 来自外层已授权的取素材流程或用户在编辑器内的导出。 */
export interface StudioFile {
  /** 展示/保存用文件名，已清洗（无路径分隔符、无控制字符） */
  name: string
  /** 完整 MIME，例如 image/png、video/mp4 */
  type: string
  blob: Blob
}

/** 送入工作台的初始素材。sourceAssetId 只用于回传与追溯，绝不拼进 iframe URL。 */
export interface StudioSeed {
  file: StudioFile
  sourceAssetId?: string
}

/** 从合法分镜行打开导演台时冻结的上下文；只含可序列化数据，不含 Blob、token 或函数。 */
export interface DirectorShotContext {
  shotId: string
  groupId: string
  title: string
  /** 分镜图片节点当前保存的完整 prompt，不截断、不改写。 */
  intent: string
  /** 分镜视频节点当前保存的完整 prompt；没有视频节点时为空串。 */
  videoPrompt: string
  imageAssetId?: string
  referenceAssetIds: string[]
}

/** 导演台一张参考帧的来源与运镜采样信息。 */
export interface StudioShotExportMetadata {
  shotId: string
  sourceGroupId: string
  intent: string
  motionPreset?: string
  timeSec?: number
  referenceAssetIds?: string[]
}

/**
 * 桥接能力。宿主 UI 只展示「真实可用」的能力，缺什么就明确写缺什么，
 * 不用空按钮掩盖上游限制。
 */
export type StudioCapability =
  /** 可以把 Blob 送进编辑器（合成 drag&drop 注入或 importFiles） */
  | 'import.files'
  /** 编辑器内的「导出/保存」动作产生的文件可被捕获回传 */
  | 'export.capture'
  /** 可以通过桥接触发渲染导出并取回字节（FilmCraft 的 file.exportMedia） */
  | 'export.render'
  /** 可以打开工程文件 */
  | 'project.open'
  /** 可以读取编辑器状态 */
  | 'inspect'
  /**
   * 可以按计划把配音对齐到镜头起点（R11）。
   *
   * 旧生成物（public/studios/filmcraft/studio-bridge.js 未重新构建）不会有这一项：
   * 宿主据此**拒绝**发送带配音整批，避免旧桥接把音频当视频接在片尾。
   */
  | 'dubbed.assembly'
  /**
   * 可以按计划把分镜字幕建成剪辑台里一条真实字幕轨（R15）。
   *
   * 旧生成物（public/studios/filmcraft/studio-bridge.js 未重新构建）没有这一项：
   * 宿主据此**拒绝**发送带字幕整批，避免字幕计划被旧桥接静默忽略。
   */
  | 'captions.assembly'
  /**
   * 导出时可以把字幕烧进画面（`file.exportMedia` 的 `burnCaptions`，R15）。
   *
   * 与 `captions.assembly` 独立：能建字幕轨不等于能把 burnCaptions 交给导出。
   * 旧桥接没有这一项时宿主不会展示烧录开关，也不会静默忽略用户的烧录意图。
   */
  | 'export.captions'

/** 子页面握手返回的能力清单。methods 之外的桥接方法宿主不会调用。 */
export interface StudioHello {
  studio: StudioKind
  /** 上游发行版本号，例如 0.17.0 */
  version: string
  /** 应用是否真的启动完成（PhotoCraft 以「上游移除 loading」为判据） */
  appReady?: boolean
  capabilities: StudioCapability[]
  /** 子页面真实实现了的桥接方法名 */
  methods: string[]
  /** 上游 Web 版的已知限制，原样展示给用户，避免"以为能点" */
  limitations: string[]
}

/** 一次导出回存请求。 */
export interface StudioExportArtifact {
  file: StudioFile
  studio: StudioKind
  /** 归一化后的格式标签：png / jpeg / webp / mp4 / mov / webm / bin */
  format: string
  /** 产生该产物的原始素材 id（可空）；用于外层做「派生关系」而不是覆盖 */
  sourceAssetIds: string[]
  /** 来源说明，例如 "photocraft:export-captured" */
  note?: string
  /** 仅导演台参考帧携带；Photo/Film 缺省时保持原有回存字段。 */
  shot?: StudioShotExportMetadata
}

/** 外层落库结果。失败时 message 会原样展示，原素材不受影响。 */
export interface StudioPersistOutcome {
  ok: boolean
  /** 新建素材的 asset id */
  assetId?: string
  /** 上传成功后实际新建的独立画布节点 id；失败时不保证存在。 */
  nodeId?: string
  /** 失败原因（中文，可直接展示） */
  message?: string
}

/** 宿主发给子页面的素材注入请求体。 */
export interface StudioImportRequest {
  /** 有序素材；图像台只用第一张，视频台全部导入 */
  files: StudioFile[]
  /** 分镜成片带配音的可选计划（只有索引与展示名，见 DubbedImportPlan） */
  plan?: DubbedImportPlan
  /** 分镜成片带字幕的可选计划（只有索引与切好的文本段，见 CaptionImportPlan） */
  captions?: CaptionImportPlan
}

/**
 * 「分镜成片 + 配音」的一段镜头在整批 files 里的位置。
 *
 * 刻意只放索引和展示名：这份计划要穿过 session → Host → iframe，
 * 因此不能带 token、serverURL 或任何函数，并且必须由桥接侧重新校验。
 */
export interface DubbedClipRef {
  /** 视频文件在 files 里的下标 */
  video: number
  /** 该镜配音在 files 里的下标；没有配音的镜头不填 */
  audio?: number
  /** 展示用镜头名（桥接只用于失败文案，不参与任何判断） */
  label: string
}

/** 可选计划：clips 的顺序就是时间线上的镜头顺序。 */
export interface DubbedImportPlan {
  clips: DubbedClipRef[]
}

/**
 * 「分镜成片 + 字幕」的一段镜头：视频位 + 该镜**已经切好**的字幕段。
 *
 * 切句/分段在宿主侧完成（纯函数、可测），桥接只按真实序列帧数把段落到时间线上，
 * 并重新校验每一段的类型、长度、段数与索引——这份计划同样要穿过 session → Host → iframe。
 */
export interface CaptionClipRef {
  /** 视频文件在 files 里的下标（与 DubbedClipRef.video 同一索引空间） */
  video: number
  /** 该镜的字幕段（按显示顺序）；空数组 = 本镜无字幕 */
  segments: string[]
}

/** 可选计划：clips.length 必须等于视频段数，顺序与视频一致。 */
export interface CaptionImportPlan {
  clips: CaptionClipRef[]
}

/**
 * 桥接对「带字幕整批」的真实结果。
 *
 * `segments` 是 **captions.list 最终校验过的**段数（文本、起点、终点都对上），
 * 不是"发出了几条命令"。
 */
export interface CaptionImportOutcome {
  /** 最终校验通过的字幕段数 */
  segments: number
  /** 计划里要求带入的段数 */
  segmentsExpected: number
  /** 新建的字幕轨 id（没建出来就是 null） */
  trackId: number | null
  /** 失败阶段（有失败才有）：plan / commands / import / sequence / inspect / track / add / verify */
  stage?: string
  /** 逐条失败原因（中文，可直接展示） */
  failures: string[]
}

/**
 * 桥接对「带配音整批」的真实结果。
 *
 * `clips`/`audio` 都是**最终 inspect 校验过**的数量，不是"发出了几条命令"；
 * 任何一步失败都必须留在 `stage` + `failures` 里，界面据此如实说明。
 */
export interface DubbedImportOutcome {
  /** 最终校验通过的视频镜头数 */
  clips: number
  /** 最终校验通过、已按镜头起点对齐到独立音轨的配音段数 */
  audio: number
  /** 计划里要求对齐的配音段数 */
  audioExpected: number
  /** 失败阶段（有失败才有）：plan / commands / import / sequence / inspect / tracks / place / verify */
  stage?: string
  /** 逐条失败原因（中文，可直接展示） */
  failures: string[]
}


/** 子页面 import 的真实结果。"dispatched" 表示已投递，但仍需用户确认编辑器是否接收。 */
export interface StudioImportResult {
  accepted: number
  method: string
  warnings: string[]
  /** 视频台：是否已用刚导入的素材建好一条序列（编辑目标就绪） */
  sequenceCreated?: boolean
  /** 视频台：没能自动建序列时，给用户看的手动下一步 */
  nextStep?: string
  /** 视频台：带配音整批的真实结果（没有计划时不出现） */
  dubbed?: DubbedImportOutcome
  /** 视频台：带字幕整批的真实结果（没有字幕计划时不出现） */
  captions?: CaptionImportOutcome
}

/** 宿主可直接渲染的通知。 */
export interface StudioNotice {
  level: 'info' | 'warn' | 'error'
  message: string
}

/** 宿主组件属性。 */
/** 跨工作台联动回调：把导出产物送进另一台，返回 ok=false 时宿主显示失败原因。 */
export type StudioSendToStudioHandler = (
  artifact: StudioExportArtifact,
  target: StudioKind,
) => void | Promise<{ ok: boolean; message?: string }>

export interface StudioHostProps {
  kind: StudioKind
  /** 打开时预置的素材（外层已带 auth 取好 blob） */
  seeds?: StudioSeed[]
  /** 从合法分镜行进入导演台时的镜头上下文；与 seeds 分离，不能伪造空文件。 */
  shotContext?: DirectorShotContext
  /** 是否在握手后自动注入 seeds，默认 true */
  autoImportSeeds?: boolean
  /** 导出产物回存回调；不传则该工作台只提供「下载」，不显示回存按钮 */
  onExported?: (artifact: StudioExportArtifact) => Promise<StudioPersistOutcome>
  /**
   * 跨工作台联动：把当前导出产物送进另一台（图片台 → 视频台 / 视频台 → 图片台）。
   * 不传则不显示「送进{另一台}」按钮。返回 ok=false 时宿主显示失败原因（不切台）。
   */
  onSendToStudio?: StudioSendToStudioHandler
  /** 关闭工作台 */
  onClose: () => void
  /** 透传通知（可选） */
  onNotice?: (notice: StudioNotice) => void
  /** 覆盖默认标题 */
  title?: string
  /** 启动多久没就绪就亮出兼容渲染重试（默认 25s，测试可缩短） */
  slowBootAfterMs?: number
  /**
   * 分镜成片「同时带入配音」的计划（可选）。
   *
   * 不传 = 原 video-only 路径；传了就必须按镜头起点把配音放到独立音轨，
   * 并把真实结果（不是命令是否发出）回报给调用方。
   */
  dubbed?: DubbedImportPlan
  /**
   * 分镜成片「同时带入字幕」的计划（可选，与配音计划相互独立）。
   *
   * 传了就必须在新建序列里建一条真实字幕轨，并把 captions.list 校验过的段数
   * 回报给调用方；旧桥接没有 `captions.assembly` 能力时宿主不会发送。
   */
  captions?: CaptionImportPlan
}
