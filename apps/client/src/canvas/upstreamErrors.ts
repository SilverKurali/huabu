/**
 * 上游错误的人话层 + 下一步动作分类。
 *
 * 供应商回的错误常是英文技术串（"video queue is full, please retry later"），
 * 原样怼给用户等于没说。这里按模式翻译成可执行的中文；**认不出的也给中文兜底**，
 * 上游原文只进 `detail`（展开/详情层），且进之前先脱敏。
 *
 * 除了"这句话是什么意思"，界面还需要回答"用户下一步该干什么"。所以每条规则
 * 带一个 `kind`：
 * - `retry-later`：**什么都不用改**，等一会儿再提交一次就行（排队满、限流、超时、断网）。
 * - `fix-needed`：**改点东西再试**（Key 无效、额度不足、参数不被接受、模型下线）。
 * - `unknown`：认不出，别替用户猜；给一条"再试一次 / 找管理员"的中性建议。
 *
 * 这张表是**唯一**一张：`friendlyUpstreamError`（只要人心的那句话）、
 * `nodeFailure.ts`（节点上要显示原因 + 动作）与 `task/upstreamErrors.ts`
 * （任务中心 / 通知 / 详情抽屉）都从这里派生，谁都不许再写第二份正则或第二张码表。
 * 同一个错误码在任何界面上拿到的是**同一句话**，这是可以测的（见
 * `task/upstreamErrors.test.ts` 的"跨界面一致"用例）。
 *
 * ## 为什么码表要覆盖服务端的**全部**码（审计 5-1 / 5-3）
 *
 * 服务端 `apps/server/app/providers/errors.py` 的 `ALL_CODES` 是 33 个码的**闭集**，
 * 每一个都可能原样出现在 `error_code` 里。第二版只精确覆盖了 7 个，剩下的靠"认不出
 * 就保留原文"——真实库里 `content_rejected` 这类行 `error_message` 是一句英文原话，
 * 于是用户看到的就是 `content policy violation: your prompt was blocked`，
 * 既不知道该改提示词还是该找管理员。所以现在：**闭集里每个码都有确定落点**，
 * 同类共用规则但每一条都是自己写的文案。`src/canvas/upstreamErrors.codes.test.ts`
 * 直接读服务端源码文本逐码断言 —— 服务端以后加码，那条测试必红。
 *
 * ## 为什么 `detail` 要和 `reason` 分开
 *
 * 第一行必须是"用户该做什么"（中文、无英文术语、无 HTTP 状态码）；`error_code`
 * 与上游原文是给管理员排查用的，只允许出现在展开/详情层。所以分类结果多带一个
 * `detail`：里面是脱敏后的原文（密钥、Bearer、查询串、base64 正文都会被抹掉），
 * 认不出时也**不会**把它塞进第一行。
 *
 * 为什么 `action` 里一个按钮名都不写：同一条失败会在**五个**界面上出现，而它们的
 * 按钮文案各不相同 —— 节点参数面板是 `↑`（`aria-label="生成"`）、画布顶栏是
 * 「运行全部」、转文字面板是 `aria-label="识别语音"`、拍摄参数/局部重绘是弹窗内
 * 各自的确认位、分镜批次表是随批次类型变化的确认按钮。写死任何一个名字，另外四个
 * 界面的用户就会去找一个不存在的按钮。例外只有「任务中心」：它是全局唯一的入口
 * 文字（`TopBar` 入口与弹窗标题都这么写），点名它不会让人找错地方。
 */

/** 分类结果：决定界面上"下一步"该说什么 */
export type UpstreamErrorKind = 'retry-later' | 'fix-needed' | 'unknown'

/**
 * 分类输入。
 *
 * 为什么要 message + code 两个字段：真实库里同一件事有两种落法 ——
 * `error_message='video queue is full, please retry later (request id: …)'`
 * 与 `error_code='video_queue_full'`（message 可能为空），还有 `deadline_exceeded`
 * 配一句中文 message。只喂 message 会漏掉"只有 code"的行，只喂 code 会漏掉
 * 供应商新写的英文长句，所以两个都收，**先 code 后 message**（见分类函数注释）。
 */
export interface UpstreamErrorInput {
  message?: string | null
  code?: string | null
}

/** 分类产物：第一行（reason）+ 动作（action）+ 详情层原文（detail，已脱敏） */
export interface ClassifiedUpstreamError {
  kind: UpstreamErrorKind
  /** 第一行：可行动的中文，**不含**英文术语 / HTTP 状态码 / 上游原文 */
  reason: string
  /** 一句具体动作（不含按钮名） */
  action: string
  /**
   * 详情层：`错误码：xxx` + `上游原文：…`（脱敏、截断）。
   * 界面只许把它放进展开/详情/`title`，不许当第一行。
   */
  detail?: string
}

interface Rule {
  pattern: RegExp
  kind: UpstreamErrorKind
  /** 人话版本（保持与历史文案完全一致，别改已有措辞） */
  text: string
  /**
   * 下一步动作。**刻意不写任何按钮名**：同一句话会出现在节点参数面板（↑ / aria-label「生成」）、
   * 画布「运行全部」、转文字面板（「识别语音」）、分镜批次表（确认按钮文案随批次不同）——
   * 写死"点生成"会让另外三个界面的人去找一个不存在的按钮。动作只描述"做什么"。
   */
  action: string
}

/**
 * 与码表共用的文案常量。
 *
 * 为什么共用而不是各写一份：`video_queue_full`（码）与 `video queue is full`（供应商原话）
 * 是同一件事，`deadline_exceeded` 同理。两处各写一句，就会在节点卡片和任务中心
 * 给出两种说法 —— 这正是上一版被合并掉的问题。
 */
const QUEUE_FULL_TEXT = '上游繁忙（排队已满），稍等几分钟再点一次生成即可'
const QUEUE_FULL_ACTION = '等几分钟后再提交一次，不用改参数。'
const DEADLINE_TEXT = '任务超过总截止时间已停止等待，请直接再提交一次。'
const DEADLINE_ACTION = '先直接再提交一次，长任务可缩短时长。'
const FFMPEG_TEXT = '服务端缺少音视频处理组件，请联系管理员安装后再试。'
const FFMPEG_ACTION = '先找管理员在服务器上装好音视频处理组件，重试不会变好。'
const CONTENT_REJECTED_TEXT = '内容未通过上游安全审核，请修改提示词或换一张参考图后重试。'
const CONTENT_REJECTED_ACTION = '改一下提示词或换一张参考图再提交。'
const CONTENT_REJECTED_KIND: UpstreamErrorKind = 'fix-needed'

const RULES: Rule[] = [
  {
    // `queue is full` 是供应商原话（HEAD 里的正则只认这一种）；`video_queue_full` /
    // `audio_queue_full` 是它的**错误码形态**，真实库里撞上的恰是后者（message 为空）。
    // 两种都得认，所以中间允许 `queue` 与 `full` 之间夹一个 `is`
    // （第一版写成 `/queue[\s_-]?full/i`，把我自己那条英文长句用例打红了 —— 见
    // `upstreamErrors.test.ts` 里"供应商长句"那条）。
    pattern: /queue[\s_-]*(?:is[\s_-]+)?full/i,
    kind: 'retry-later',
    text: QUEUE_FULL_TEXT,
    action: QUEUE_FULL_ACTION,
  },
  {
    pattern: /rate.?limit|too many requests/i,
    kind: 'retry-later',
    text: '请求太频繁，稍等片刻再试',
    action: '等十几秒再提交一次。',
  },
  {
    // `deadline_exceeded`：服务端等太久主动停止等待，任务不会再回来，但重提是安全的。
    pattern: /deadline[_\s-]?exceeded/i,
    kind: 'retry-later',
    text: DEADLINE_TEXT,
    action: DEADLINE_ACTION,
  },
  {
    pattern: /timeout|timed out/i,
    kind: 'retry-later',
    text: '上游响应超时，稍后再试一次',
    action: '直接再提交一次。',
  },
  {
    pattern: /balance|credit|quota|insufficient/i,
    kind: 'fix-needed',
    text: '上游账户额度不足，请联系管理员',
    action: '先联系管理员充值上游额度，重试不会变好。',
  },
  {
    pattern: /unauthorized|invalid api key|api key|forbidden/i,
    kind: 'fix-needed',
    text: '上游密钥无效或过期，请联系管理员检查供应商密钥',
    action: '先找管理员检查供应商密钥，重试不会变好。',
  },
  {
    pattern: /model.*(?:not found|not exist|unavailable)/i,
    kind: 'fix-needed',
    text: '上游没有这个模型或已下线，请联系管理员',
    action: '换一个模型，或找管理员确认这个模型是否下线。',
  },
  {
    // `unsupported parameter` / `unsupported value` 是供应商对"参数不被接受"的
    // 另外两种说法（审计 5-4 的样本），与 `invalid parameter` 同一落点。
    pattern: /param(?:eter)? incorrect|invalid (?:parameter|value)|unsupported (?:parameter|value)|bad request/i,
    kind: 'fix-needed',
    text: '上游不接受这次生成的参数，试试换模型或调整参数',
    action: '换一个模型或调一下参数再提交。',
  },
  {
    // 内容审核：供应商原话是 `content policy violation` / `moderation blocked` /
    // `safety system`，这些不带上面任何关键词，早先会被判成 unknown 直出英文。
    pattern: /content[\s_-]*polic|moderation|safety[\s_-]*system|content[\s_-]*filter|risk[\s_-]*control|审核/i,
    kind: CONTENT_REJECTED_KIND,
    text: CONTENT_REJECTED_TEXT,
    action: CONTENT_REJECTED_ACTION,
  },
  {
    // 服务端缺 ffmpeg 时 `error_message` 常带 `ffmpeg not found: /usr/bin/ffmpeg`，
    // 路径不是给人看的，统一说"缺组件、找管理员"。
    pattern: /ffmpeg/i,
    kind: 'fix-needed',
    text: FFMPEG_TEXT,
    action: FFMPEG_ACTION,
  },
  {
    pattern: /network|connection|econnrefused|dns/i,
    kind: 'retry-later',
    text: '连不上上游服务，请稍后再试或联系管理员',
    action: '检查网络后再提交一次。',
  },
]

/**
 * 我们自己写的**稳定错误码** → 文案 + 动作。
 *
 * 为什么和 `RULES` 分开：`provider_not_configured`、`server_restarted` 这类码是
 * `apps/server/app/generate.py`、`settlement.py` 里写死的，`error_message` 常常为空，
 * 正则也匹配不到任何供应商措辞 —— 只有按码精确覆盖才译得出来。
 *
 * **覆盖范围 = 服务端 `providers/errors.py` 的 `ALL_CODES` 全量闭集**（33 个码，
 * 逐码一条），外加 4 个客户端历史码（`server_restarted` / `model_unavailable` /
 * `insufficient_credits` / `provider_async_unsupported`）。护栏测试
 * `upstreamErrors.codes.test.ts` 读服务端源码逐码断言，加码必红。
 *
 * 为什么 `insufficient_credits` / `insufficient_user_quota` 也必须精确覆盖：它们能撞上
 * `/credit|quota|insufficient/` 那条通用规则，但那条说的是**上游账户**额度；
 * 这两个码指的是**用户自己的钱包**，说成"上游账户额度不足"会把人指到管理员那边去查错东西。
 *
 * 自查过：文案里**不写"积分已退回"**。真实退款只看账本行（任务中心的费用与结算），
 * 翻译表不认识钱包，任何在这层承诺退款的句子都是在替服务端下结论。
 *
 * 文案自查（护栏测试也会查）：第一行只用中文，不出现 `Key` / `API` / `ID` 等拉丁字母，
 * 不出现 HTTP 状态码，并带一个用户能做的动作（改提示词 / 重试 / 换模型 / 找管理员）。
 */
export const CODE_RULES: Record<string, { kind: UpstreamErrorKind; text: string; action: string }> = {
  // ---- 服务端闭集：音视频组件 ----
  // 两个码是同一件事（缺 ffmpeg / 装失败），共用文案常量
  ffmpeg_required: { kind: 'fix-needed', text: FFMPEG_TEXT, action: FFMPEG_ACTION },
  ffmpeg_unavailable: { kind: 'fix-needed', text: FFMPEG_TEXT, action: FFMPEG_ACTION },

  // ---- 服务端闭集：供应商侧 ----
  provider_busy: {
    kind: 'retry-later',
    text: '上游模型服务当前繁忙（限流），稍等片刻重试通常就能成功。',
    action: '等一会儿再提交一次，不用改参数。',
  },
  provider_insufficient_balance: {
    kind: 'fix-needed',
    text: '上游账户余额不足，请联系管理员充值后再试。',
    action: '先联系管理员给供应商账户充值，重试不会变好。',
  },
  param_unsupported: {
    kind: 'fix-needed',
    text: '该模型不支持当前参数组合，请调整参数或换模型再试。',
    action: '换一个模型或调一下参数再提交。',
  },
  content_rejected: {
    kind: CONTENT_REJECTED_KIND,
    text: CONTENT_REJECTED_TEXT,
    action: CONTENT_REJECTED_ACTION,
  },
  media_task_failed: {
    kind: 'retry-later',
    text: '远端任务已失败，重新提交一次通常就能出结果。',
    action: '直接重新提交一次，不用改参数。',
  },
  provider_not_configured: {
    kind: 'fix-needed',
    text: '服务端还没有填写供应商密钥，请联系管理员在后台配置。',
    action: '先找管理员在后台填好供应商密钥，重试不会变好。',
  },
  provider_unavailable: {
    kind: 'fix-needed',
    text: '生成通道当前不可用，请联系管理员检查配置。',
    action: '先找管理员确认该通道是否已停用，重试不会变好。',
  },
  provider_unreachable: {
    kind: 'fix-needed',
    text: '服务器无法连接到模型供应商，检查服务器网络或供应商地址配置。',
    action: '先找管理员检查服务器出网与供应商地址，重试不会变好。',
  },
  provider_timeout: {
    kind: 'retry-later',
    text: '模型生成超时。这类请求有时只是慢，重试一次往往能出结果。',
    action: '直接再提交一次，长任务可以缩短时长。',
  },
  provider_credentials_changed: {
    kind: 'fix-needed',
    text: '供应商密钥刚刚被修改过，请联系管理员确认配置后再试。',
    action: '先找管理员确认新密钥已生效，重试不会变好。',
  },
  provider_error: {
    kind: 'retry-later',
    text: '生成没能完成，稍等片刻重试一次。',
    action: '等一会儿再提交一次；反复失败请把任务编号发给管理员。',
  },
  provider_bad_response: {
    kind: 'retry-later',
    text: '供应商返回的数据格式异常，可能该模型暂时不可用，请过一会儿重试一次。',
    action: '过一会儿再试一次；反复异常就让管理员确认这个模型是否还可用。',
  },
  provider_empty: {
    kind: 'retry-later',
    text: '上游没有返回任何结果，稍后重试一次。',
    action: '等一会儿再提交一次，不用改参数。',
  },
  provider_fetch_failed: {
    kind: 'fix-needed',
    text: '生成结果文件下载失败，请联系管理员检查存储配置。',
    action: '先找管理员检查结果存储与出网，重试不会变好。',
  },
  provider_no_image: {
    kind: 'fix-needed',
    text: '模型没有返回图片，请换一个出图模型或稍后重试。',
    action: '换一个出图模型再提交，或稍等几分钟再试一次。',
  },
  provider_video_failed: {
    kind: 'retry-later',
    text: '视频生成失败，稍后重新提交一次。',
    action: '直接重新提交一次；反复失败可以换一个视频模型。',
  },
  provider_task_failed: {
    kind: 'retry-later',
    text: '远端任务失败或查不到结果，稍后重新提交一次。',
    action: '直接重新提交一次；反复失败请把任务编号发给管理员。',
  },
  provider_unsupported: {
    kind: 'fix-needed',
    text: '当前生成通道不支持这种类型，请换一个模型再试。',
    action: '换一个模型再提交，或找管理员确认通道能力。',
  },
  provider_need_file_api: {
    kind: 'fix-needed',
    text: '该通道不支持当前文件提交方式，请联系管理员检查接入配置。',
    action: '先找管理员确认该通道是否需要文件接口，重试不会变好。',
  },
  provider_resume_unsupported: {
    kind: 'retry-later',
    text: '该任务无法在服务端恢复，请重新提交一次。',
    action: '直接重新提交一次，不用改参数。',
  },
  provider_submit_uncertain: {
    kind: 'fix-needed',
    text: '任务是否已提交到上游还不确定，请不要立刻重复提交，等几分钟再试。',
    action: '先等几分钟再提交一次，避免重复扣费。',
  },

  // ---- 服务端闭集：排队 / 时长 ----
  video_queue_full: { kind: 'retry-later', text: QUEUE_FULL_TEXT, action: QUEUE_FULL_ACTION },
  deadline_exceeded: { kind: 'retry-later', text: DEADLINE_TEXT, action: DEADLINE_ACTION },

  // ---- 服务端闭集：钱包 / 任务 / 请求 ----
  insufficient_user_quota: {
    kind: 'fix-needed',
    text: '平台账户余额不足以预扣本次费用，请换免费模型或联系管理员充值。',
    action: '换免费模型，或找管理员给平台账户充值。',
  },
  unsupported_kind: {
    kind: 'fix-needed',
    text: '当前版本不支持该生成类型，请换一个节点类型再试。',
    action: '换一个节点类型再提交，或找管理员确认版本。',
  },
  unsupported_format: {
    kind: 'fix-needed',
    text: '当前版本不支持该文件格式，请换一种格式再试。',
    action: '换一种文件格式（如常见图片/音频格式）再提交。',
  },
  unsupported_operation: {
    kind: 'fix-needed',
    text: '当前版本不支持该操作，请换一种方式再试。',
    action: '换一种操作方式再试，或找管理员确认该功能是否开放。',
  },
  invalid_reference: {
    kind: 'fix-needed',
    text: '输入素材不满足该模型要求，请检查上游节点。',
    action: '检查上游节点是否已生成成功，或换一个模型再试。',
  },
  no_audio_input: {
    kind: 'fix-needed',
    text: '语音识别需要上游音频节点或上传音频文件，请先接一个音频节点再试。',
    action: '先接一个音频节点或上传音频文件再提交。',
  },
  settlement_error: {
    kind: 'retry-later',
    text: '结果已生成，但保存或结算时出错，重试一次通常就能成功。',
    action: '直接再提交一次；结果是否扣费以任务中心的结算记录为准。',
  },
  worker_error: {
    kind: 'fix-needed',
    text: '任务执行进程出现异常，请联系管理员检查服务日志。',
    action: '先找管理员看服务端日志，重试不会变好。',
  },

  // ---- 客户端历史码（不在服务端闭集内，但历史任务行里会出现） ----
  insufficient_credits: {
    kind: 'fix-needed',
    text: '账户积分不足，请联系管理员充值后再试。',
    action: '先充值或找管理员加积分，重试不会变好。',
  },
  server_restarted: {
    kind: 'retry-later',
    text: '服务重启导致任务中断，重试通常就能成功。',
    action: '直接再提交一次。',
  },
  model_unavailable: {
    kind: 'fix-needed',
    text: '所选模型已下架或被禁用，请换一个模型再试。',
    action: '换一个模型再提交。',
  },
  provider_async_unsupported: {
    kind: 'fix-needed',
    text: '视频任务已提交到平台，但本系统还没接它的轮询接口，请换一个同步出片的视频模型。',
    action: '换一个同步出片的视频模型，或找管理员确认该通道是否已接入。',
  },
}

/**
 * "容器码"：服务端 `normalize_code` 会把**认不出的供应商码**降级成 `provider_error`，
 * 所以这个码底下的 message 才是唯一线索（可能是 `insufficient balance`、`timeout`…）。
 * 只有这类码允许被 message 正则细化；其余的码是我们自己写的结论，message 是供应商噪音，
 * 冲突时以码为准（否则 `provider_timeout` + 一句 `invalid api key` 会被翻成密钥问题）。
 */
const CONTAINER_CODES = new Set(['provider_error'])

/** 服务端"安全文案"的形态：整句中文、没有拉丁字母（`SAFE_ERROR_MESSAGES` 的产物） */
const SAFE_SENTENCE = /^[^A-Za-z]*[\u4e00-\u9fff][^A-Za-z]*$/

/** 详情层抑制：这些码的 message 是**模型正文**而不是错误原因，不能进详情层 */
const DETAIL_MESSAGE_SUPPRESSED = new Set(['provider_no_image'])

/** 认不出时给的中性建议：不替用户猜原因，也不把他堵死在这 */
const UNKNOWN_ACTION = '可以再试一次；如果反复失败，把这条原因发给管理员。'

/**
 * 什么都不知道时的兜底（中文）。
 *
 * 以前这里是原文直出（`generate.py` 的兜底是「生成失败，积分已退回」，翻译层也抄了这句）：
 * 前者让用户看到一串英文，后者替钱包下了结论。现在兜底只说"失败了、可以重试"，
 * 具体原因只进详情层。
 */
const DEFAULT_FALLBACK = '生成失败，请稍后重试'

/** 详情层原文长度上限（比第一行宽松，但仍要防止把整段 HTML 塞进抽屉） */
const DETAIL_LIMIT = 200

/** base64 正文抹掉内容、保留类型，方便管理员看出"供应商回了一张图" */
const DATA_URL_BODY = /(data:[a-z]+\/[a-z0-9.+-]+;base64,)[A-Za-z0-9+/=\s]+/gi

/** 查询串整体抹掉（`?api_key=…&sign=…` 这类签名参数不能进界面） */
const URL_QUERY = /(https?:\/\/[^\s?#]+)\?[^\s#]*/gi

/**
 * 密钥 / 令牌 / 头部的形态。**顺序有意义**：先长前缀（sk-/AKIA/JWT），
 * 再通用 `key=value`，否则通用规则会把前缀吃掉一半，剩下的残片仍然像密钥。
 */
const SECRET_PATTERNS: Array<{ pattern: RegExp; replacement: string }> = [
  { pattern: /\b(?:sk|rk|pk)-[A-Za-z0-9_-]{6,}/g, replacement: '••••' },
  { pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{12,}/g, replacement: '••••' },
  { pattern: /\bAIza[0-9A-Za-z_-]{20,}/g, replacement: '••••' },
  { pattern: /\b[Bb]earer\s+[A-Za-z0-9._\-+/=]{8,}/g, replacement: 'Bearer ••••' },
  { pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, replacement: '••••' },
  {
    pattern:
      /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|authorization|cookie|signature|sig)(["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,&;]+)/gi,
    replacement: '$1$2••••',
  },
  {
    // 高熵串：≥32 位且同时含大小写与数字（签名 / 哈希 / 临时票据）。
    // 纯小写长串（错误里常见的长 ID / 重复字符）不匹配，免得把排查线索抹成星号。
    pattern: /\b(?=[A-Za-z0-9_-]{32,}\b)(?=[^\s]*[A-Z])(?=[^\s]*[a-z])(?=[^\s]*[0-9])[A-Za-z0-9_-]{32,}/g,
    replacement: '••••',
  },
]

/**
 * 详情层脱敏：抹密钥、抹查询串、抹 base64 正文，压成一行并截断。
 *
 * 只用于 `detail`。第一行（`reason`）永远是表里的中文，不经过这里 —— 所以即使
 * 脱敏漏了某种形态，也不会漏到用户第一眼看到的那句话上。
 */
export function redactErrorDetail(text: string): string {
  let safe = text.replace(DATA_URL_BODY, '$1••••')
  safe = safe.replace(URL_QUERY, '$1?••••')
  for (const { pattern, replacement } of SECRET_PATTERNS) {
    safe = safe.replace(pattern, replacement)
  }
  safe = safe.replace(/\s+/g, ' ').trim()
  if (safe.length > DETAIL_LIMIT) safe = `${safe.slice(0, DETAIL_LIMIT)}…`
  return safe
}

/** 详情层：错误码 + 脱敏原文；两者都没有时返回 undefined（界面显示"未返回详细信息"） */
function buildDetail(code: string, message: string): string | undefined {
  const lines: string[] = []
  if (code) lines.push(`错误码：${code}`)
  if (message && !DETAIL_MESSAGE_SUPPRESSED.has(code)) {
    const safe = redactErrorDetail(message)
    if (safe) lines.push(`上游原文：${safe}`)
  }
  return lines.length ? lines.join('\n') : undefined
}

function matchRule(text: string): Rule | undefined {
  for (const rule of RULES) {
    if (rule.pattern.test(text)) return rule
  }
  return undefined
}

/**
 * 把上游错误分成"等会儿再试" / "先改配置" / "认不出"三类。
 *
 * 顺序：**先精确码表**（`CODE_RULES`，我们自己写的稳定码，`message` 常为空），
 * 再拿 `message` 过正则表（供应商原话信息量最大），没过再拿 `code` 过同一张正则表；
 * 都没有对应规则时给**中文兜底**，原文进 `detail`，绝不直出。
 *
 * 码优先于 message 的理由：码是我们自己写的结论，message 是供应商噪音；两者冲突时
 * 以码为准。唯一例外是"容器码"（`provider_error`，见 `CONTAINER_CODES`）。
 */
export function classifyUpstreamError(
  input: UpstreamErrorInput,
  fallback: string = DEFAULT_FALLBACK,
): ClassifiedUpstreamError {
  const message = (input.message ?? '').trim()
  const code = (input.code ?? '').trim()
  const detail = buildDetail(code, message)
  const codeRule = code ? CODE_RULES[code] : undefined
  // 没有认识的码、而 message 本身是一句纯中文人话（服务端安全文案、我们自己写的中文提示）：
  // 直接用它当第一行。中文不存在"直出英文原文"的问题，而且它比笼统兜底更具体；
  // 也不必拿英文关键词正则去猜一句中文（`内容审核未通过` 会被误判成规则命中而改口）。
  if (!codeRule && message.length <= 120 && SAFE_SENTENCE.test(message)) {
    return { kind: 'unknown', reason: message, action: UNKNOWN_ACTION, detail }
  }
  const container = codeRule && CONTAINER_CODES.has(code) && message.length > 0
  if (codeRule && !container) {
    return { kind: codeRule.kind, reason: codeRule.text, action: codeRule.action, detail }
  }
  if (codeRule && container && message.length <= 120 && SAFE_SENTENCE.test(message)) {
    // 容器码 + 服务端安全文案（如「生成服务未能完成该任务，请稍后重试」）：
    // 服务端那句比我们的通用容器文案更具体，直接当第一行；动作仍用我们的（服务端不给动作）
    return { kind: codeRule.kind, reason: message, action: codeRule.action, detail }
  }
  const rule = (message ? matchRule(message) : undefined) ?? (code ? matchRule(code) : undefined)
  if (rule) return { kind: rule.kind, reason: rule.text, action: rule.action, detail }
  // 容器码没有更细的线索：退回它自己的通用文案
  if (codeRule) {
    return { kind: codeRule.kind, reason: codeRule.text, action: codeRule.action, detail }
  }
  // 既没有码、规则也没命中：如果 message 本身已经是一句中文人话（服务端安全文案、
  // 我们自己写的中文提示），直接用它当第一行 —— 中文不存在"直出英文原文"的问题，
  // 而且它比笼统兜底更具体，信息不该被兜底句吃掉。英文/技术串一律只进 `detail`。
  if (message.length <= 120 && SAFE_SENTENCE.test(message)) {
    return { kind: 'unknown', reason: message, action: UNKNOWN_ACTION, detail }
  }
  return { kind: 'unknown', reason: fallback, action: UNKNOWN_ACTION, detail }
}

/**
 * 认得出的翻成人话；认不出的给兜底中文（原文只在 `classifyUpstreamError().detail` 里）。
 *
 * 历史行为是"认不出就返回原文（截断 120 字）"，那正是审计 5-1 的症状：
 * `friendlyUpstreamError` 被节点卡片、提示词面板、批量条、重绘面板共用，
 * 于是英文原句在五个界面上同时出现。
 */
export function friendlyUpstreamError(raw?: string | null, fallback = DEFAULT_FALLBACK): string {
  return classifyUpstreamError({ message: raw }, fallback).reason
}
