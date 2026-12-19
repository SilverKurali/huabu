import type { ModelDto } from '@/api/client'
import { modelCreditLabel } from '@/canvas/balances'

/**
 * 分镜表配音的纯函数（无 React、无 store 写入）。
 *
 * 台词与声音参数的**权威来源永远是画布上的 audio 节点**（prompt / modelId / voice）：
 * 这里只做"用户这次输入能不能提交"的本地判断，以及把节点上的真实值渲染成人能看懂的字。
 * 所以：
 * - 上限按 Unicode 码点算（emoji 不算两个），保存层直接引用同一组常量；
 * - 没有音色列表的模型**不编造**音色，界面也不显示音色选择；
 * - 说话人只用于节点标题，绝不参与朗读文本；
 * - 焦点选择器把原生 `audio[controls]` 也算进窗口内，试听时 Tab 不会漏到背后的画布。
 */

/** 台词最多保留的 Unicode 码点数 */
export const STORYBOARD_DUBBING_TEXT_LIMIT = 2000
/** 可选说话人最多保留的 Unicode 码点数（只进节点标题） */
export const STORYBOARD_DUBBING_SPEAKER_LIMIT = 40

export const DUBBING_TEXT_LIMIT = STORYBOARD_DUBBING_TEXT_LIMIT
export const DUBBING_SPEAKER_LIMIT = STORYBOARD_DUBBING_SPEAKER_LIMIT

/** 按 Unicode 码点计数（`String.length` 数的是 UTF-16 码元，emoji 会算成 2） */
export function codePointLength(text: string): number {
  return Array.from(text).length
}

/** 台词能不能提交；返回中文原因，`null` 表示可用 */
export function dubbingTextProblem(text: string): string | null {
  if (!text.trim()) return '请先写这一镜的台词（必填）'
  const length = codePointLength(text)
  if (length > DUBBING_TEXT_LIMIT) {
    return `台词最多 ${DUBBING_TEXT_LIMIT} 个字符（当前 ${length}）`
  }
  return null
}

/** 说话人：去掉首尾空白后按码点裁剪到上限 */
export function clipSpeaker(speaker: string): string {
  return Array.from(speaker.trim()).slice(0, DUBBING_SPEAKER_LIMIT).join('')
}

/** 新配音节点的标题：有说话人就用它（只影响标题），否则用中性的「配音节点」 */
export function dubbingNodeTitle(speaker: string): string {
  const clean = clipSpeaker(speaker)
  return clean ? `${clean} · 配音` : '配音节点'
}

/** 与 PromptPanel 一致的模型标识（同一模型可在多个供应商下各有一条，优先 uid） */
export function modelKey(model: ModelDto): string {
  return String(model.uid ?? model.id)
}

/**
 * 可选配音模型：只列 audio，按价格升序、再按 id —— 与 PromptPanel 的
 * `usableModels` 排序完全一致，这样"默认第一个"不会和面板自己补的值打架。
 */
export function audioModelOptions(models: readonly ModelDto[]): ModelDto[] {
  return models
    .filter((model) => model.kind === 'audio')
    .sort((a, b) => a.credit_rate - b.credit_rate || a.id.localeCompare(b.id))
}

/** 模型选项文案：真实显示名 + 真实价格（不猜、不用固定价） */
export function dubbingModelLabel(model: ModelDto): string {
  return `${model.display_name} · ${modelCreditLabel(model)}`
}

/** 音色文案：目录里有就用真实标签，找不到就回退 id（不编造） */
export function voiceLabel(model: ModelDto | undefined, voiceId: string): string {
  return model?.voices?.find((voice) => voice.id === voiceId)?.label ?? voiceId
}

/**
 * 已有产物的说明：这是**以前**生成的音频，不保证对应现在的台词。
 * 没有产物时返回空串（调用方什么都不显示）。
 */
export function audioStatusHint(hasAsset: boolean): string {
  return hasAsset ? '已有音频 · 不保证对应当前台词' : ''
}

/** 窗口内的焦点循环范围：含原生音频播放控件（它是一个可聚焦的 tab 停靠点） */
export const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), '
  + 'select:not([disabled]), textarea:not([disabled]), audio[controls], '
  + '[tabindex]:not([tabindex="-1"])'
