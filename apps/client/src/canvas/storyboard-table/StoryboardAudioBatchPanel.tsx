import { useRunner } from '@/canvas/runnerStore'

import {
  AUDIO_BATCH_LIMIT,
  buildAudioBatchPlan,
  planAudioBatch,
  validateAudioBatchSelection,
  type AudioBatchItem,
  type AudioBatchPlan,
} from './audioBatch'
import { audioStatusLabel } from './rows'
import { StoryboardBatchPanel, type BatchPanelConfig } from './StoryboardBatchPanel'

/**
 * 「批量生成配音」面板。
 *
 * 与原「批量生成图片 / 视频」并排：同一份确认/生命周期面板，只是把语义换成配音批次 ——
 * 候选是本镜**音频节点**、默认只勾"没有音频产物"的镜头、没有音频节点或台词带正文引用的
 * 镜头不可选；已有音频的镜头必须显式勾选并提示会再次扣费、旧音频留在素材中心
 * （且不保证对应当前台词）。确认后交给 `runStoryboardAudios`（与其它三种运行共用锁）。
 *
 * 每镜显示的都是**真实值**：台词是该音频节点已保存的 prompt（说话人只在节点标题里，
 * 不会拼进朗读正文）、模型/音色/价格来自当前真实目录。目录里没有音色就显示「无音色」，
 * 绝不编造、也绝不替用户自动选一个。
 */
export interface StoryboardAudioBatchPanelProps {
  /** 返回分镜表（父级入口切换；不关闭整个窗口） */
  onBack: () => void
  /** 定位回画布节点 */
  onRevealNode: (nodeId: string) => void
}

const audioPanelConfig: BatchPanelConfig<AudioBatchItem, AudioBatchPlan> = {
  progressMode: 'audios',
  testId: 'sba',
  title: '批量生成配音',
  subtitle: '选 1–12 个镜头，确认后只串行生成选中的配音（用本镜音频节点已保存的台词与音色）；'
    + '不会自动跑图片、视频或其它节点，也不会改动台词、模型、音色和引用。',
  emptyHint: '画布上还没有符合镜头形态的分组：先把 1 个图片节点'
    + '（可再带 1 个视频节点和可选配音）框进一个分组。',
  runningText: '正在批量生成配音…',
  limit: AUDIO_BATCH_LIMIT,
  confirmLabel: (count) => `确认生成 ${count} 镜配音`,
  plan: (context) => planAudioBatch(context),
  groupId: (item) => item.groupId,
  // 配音批量的"定位"指向这一镜的音频节点（提交的也是它）；没有音频节点时回落到图片
  revealNodeId: (item) => item.audioNodeId ?? item.imageNodeId,
  // 本轮只接"独立台词"：含正文引用的镜头不可选，批次提交的引用恒为空。
  // 所以这里不声明任何引用：面板不会为了配音批次去批查素材归属（省一次无用请求，
  // 也不会因为归属接口失败而弹一条与配音无关的提示）。
  references: () => [],
  selectable: (item) => item.selectable,
  view: (item) => ({
    name: item.name,
    order: item.order,
    wallet: item.wallet,
    statusText: [
      item.audioNodeId ? audioStatusLabel(item.status ?? 'idle', item.hasAsset) : '没有配音节点',
      item.model ? item.model.displayName : '未选模型',
      item.voiceText,
      item.priceLabel,
      item.wallet === 'paid' ? '（付费积分）' : item.wallet === 'free' ? '（免费额度）' : '',
    ].filter(Boolean).join(' · '),
    prompt: item.prompt,
    assetNote: item.hasAsset
      ? '已有音频：勾选会重新生成并再次扣费，旧音频仍留在素材中心，且不保证对应当前台词'
      : '',
    blockedReason: item.blockedReason,
    referenceHint: '',
  }),
  validate: (items, selected) => validateAudioBatchSelection(items, selected),
  build: (input) => buildAudioBatchPlan({
    context: input.context,
    items: input.items,
    binding: input.binding,
    token: input.token,
    navigation: input.navigation,
    freshModels: input.freshModels,
    ownedAssets: input.ownedAssets,
    balances: input.balances,
  }),
  itemCount: (plan) => plan.items.length,
  run: (plan) => { void useRunner.getState().runStoryboardAudios(plan) },
}

export function StoryboardAudioBatchPanel({ onBack, onRevealNode }: StoryboardAudioBatchPanelProps) {
  return <StoryboardBatchPanel onBack={onBack} onRevealNode={onRevealNode} config={audioPanelConfig} />
}
