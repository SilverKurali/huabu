import { useRunner } from '@/canvas/runnerStore'

import {
  IMAGE_BATCH_LIMIT,
  buildImageBatchPlan,
  planImageBatch,
  validateImageBatchSelection,
  type ImageBatchItem,
  type ImageBatchPlan,
} from './imageBatch'
import { nodeStatusLabel } from './rows'
import { StoryboardBatchPanel, type BatchPanelConfig } from './StoryboardBatchPanel'

/**
 * 「批量生成图片」面板（R9 的对外入口）。
 *
 * 面板本体是 `StoryboardBatchPanel`（与视频批量共用同一份确认/生命周期）；
 * 这里只声明图片批量的那部分语义：候选是本镜图片节点、默认勾选"没有图片产物"、
 * 目标节点与快照都来自 `imageBatch`，提交给 `runStoryboardImages`。
 * 文案、testid、默认行为与 R9 完全一致（旧用例直接可回归）。
 */
export interface StoryboardImageBatchPanelProps {
  /** 返回分镜表（父级入口切换；不关闭整个窗口） */
  onBack: () => void
  /** 定位回画布节点 */
  onRevealNode: (nodeId: string) => void
}

const imagePanelConfig: BatchPanelConfig<ImageBatchItem, ImageBatchPlan> = {
  progressMode: 'images',
  testId: 'sbb',
  title: '批量生成图片',
  subtitle: '选 1–12 个镜头，确认后只串行生成选中的图片；'
    + '不会自动跑上游、视频或配音，也不会改动提示词、模型和引用。',
  emptyHint: '画布上还没有符合镜头形态的分组：先把 1 个图片节点'
    + '（可再带 1 个视频节点和可选配音）框进一个分组。',
  runningText: '正在批量出图…',
  limit: IMAGE_BATCH_LIMIT,
  confirmLabel: (count) => `确认生成 ${count} 镜`,
  plan: (context, kinds) => planImageBatch(context, kinds),
  groupId: (item) => item.groupId,
  revealNodeId: (item) => item.imageNodeId,
  references: (item) => item.referenceIds,
  selectable: (item) => item.selectable,
  view: (item) => ({
    name: item.name,
    order: item.order,
    wallet: item.wallet,
    statusText: [
      nodeStatusLabel(item.status, item.hasAsset),
      item.model ? item.model.displayName : '未选模型',
      item.priceLabel,
      item.wallet === 'paid' ? '（付费积分）' : item.wallet === 'free' ? '（免费额度）' : '',
    ].filter(Boolean).join(' · '),
    assetNote: item.hasAsset ? '已有图片：勾选会重新生成并再次扣费，旧图仍留在素材库' : '',
    blockedReason: item.blockedReason,
    referenceHint: item.referenceHint,
  }),
  validate: (items, selected) => validateImageBatchSelection(items, selected),
  build: (input) => buildImageBatchPlan({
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
  run: (plan) => { void useRunner.getState().runStoryboardImages(plan) },
}

export function StoryboardImageBatchPanel({ onBack, onRevealNode }: StoryboardImageBatchPanelProps) {
  // 配置是模块级常量，包装器本身不持有任何状态（状态与生命周期都在共享面板里）
  return <StoryboardBatchPanel onBack={onBack} onRevealNode={onRevealNode} config={imagePanelConfig} />
}
