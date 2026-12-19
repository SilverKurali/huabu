import { useRunner } from '@/canvas/runnerStore'

import { nodeStatusLabel } from './rows'
import { StoryboardBatchPanel, type BatchPanelConfig } from './StoryboardBatchPanel'
import {
  VIDEO_BATCH_LIMIT,
  buildVideoBatchPlan,
  planVideoBatch,
  validateVideoBatchSelection,
  type VideoBatchItem,
  type VideoBatchPlan,
} from './videoBatch'

/**
 * 「批量生成视频」面板。
 *
 * 与原「批量生成图片」并排：同一份确认/生命周期面板，只是把语义换成视频批次 ——
 * 候选是本镜**视频节点**、默认只勾"没有视频产物"的镜头、源图未就绪的镜头不可选，
 * 已有视频的镜头必须显式勾选并提示会再次扣费；没有视频节点的镜头照样列出，
 * 但明确说明不会自动创建。确认后交给 `runStoryboardVideos`（与图片批次共用锁）。
 */
export interface StoryboardVideoBatchPanelProps {
  /** 返回分镜表（父级入口切换；不关闭整个窗口） */
  onBack: () => void
  /** 定位回画布节点 */
  onRevealNode: (nodeId: string) => void
}

const videoPanelConfig: BatchPanelConfig<VideoBatchItem, VideoBatchPlan> = {
  progressMode: 'videos',
  testId: 'sbv',
  title: '批量生成视频',
  subtitle: '选 1–12 个镜头，确认后只串行生成选中的视频（用本镜已就绪的图片当输入）；'
    + '不会自动跑图片、配音或其它节点，也不会改动提示词、模型和引用。',
  emptyHint: '画布上还没有符合镜头形态的分组：先把 1 个图片节点'
    + '（可再带 1 个视频节点和可选配音）框进一个分组。',
  runningText: '正在批量出视频…',
  limit: VIDEO_BATCH_LIMIT,
  confirmLabel: (count) => `确认生成 ${count} 镜视频`,
  plan: (context, kinds) => planVideoBatch(context, kinds),
  groupId: (item) => item.groupId,
  // 视频批量的"定位"指向这一镜的视频节点（提交的也是它）
  revealNodeId: (item) => item.videoNodeId ?? item.imageNodeId,
  references: (item) => item.referenceIds,
  selectable: (item) => item.selectable,
  view: (item) => ({
    name: item.name,
    order: item.order,
    wallet: item.wallet,
    statusText: [
      item.videoNodeId ? nodeStatusLabel(item.status, item.hasVideo) : '没有视频节点',
      item.model ? item.model.displayName : '未选模型',
      item.priceLabel,
      item.wallet === 'paid' ? '（付费积分）' : item.wallet === 'free' ? '（免费额度）' : '',
    ].filter(Boolean).join(' · '),
    assetNote: item.hasVideo
      ? '已有视频：勾选会重新生成并再次扣费，旧视频仍留在素材库'
      : '',
    blockedReason: item.blockedReason,
    referenceHint: item.referenceHint,
  }),
  validate: (items, selected) => validateVideoBatchSelection(items, selected),
  build: (input) => buildVideoBatchPlan({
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
  run: (plan) => { void useRunner.getState().runStoryboardVideos(plan) },
}

export function StoryboardVideoBatchPanel({ onBack, onRevealNode }: StoryboardVideoBatchPanelProps) {
  return <StoryboardBatchPanel onBack={onBack} onRevealNode={onRevealNode} config={videoPanelConfig} />
}
