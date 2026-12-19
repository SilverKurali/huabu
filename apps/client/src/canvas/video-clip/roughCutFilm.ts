import type { AssemblyLoadDeps, AssemblyPick } from '@/canvas/assembly/videoAssembly'
import { isAssemblyUsable, loadAssemblySeeds } from '@/canvas/assembly/videoAssembly'
import type { CanvasBinding, CanvasNode } from '@/store/canvas'
import type { StudioSeed } from '@/studios/types'

import {
  confirmedRoughCutItems,
  roughCutFilmBlockReason,
  type SrtRoughCutItem,
} from './srtRoughCut'

export type RoughCutPicksResult =
  | { ok: true; picks: AssemblyPick[] }
  | { ok: false; message: string }

export function snapshotRoughCutPicks(
  items: readonly SrtRoughCutItem[],
  nodes: readonly CanvasNode[],
): RoughCutPicksResult {
  const blocked = roughCutFilmBlockReason(items)
  if (blocked) return { ok: false, message: blocked }
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const picks: AssemblyPick[] = []
  for (const item of confirmedRoughCutItems(items)) {
    const save = item.save!
    const node = byId.get(save.nodeId!)
    const title = node?.data.title || item.segment.note || item.id
    if (
      !node
      || node.data.kind !== 'video'
      || node.data.assetId !== save.assetId
      || !isAssemblyUsable(node.data.status, node.data.assetId, node.data.taskId)
    ) {
      return { ok: false, message: `「${title}」的新节点或素材已经变化，不能送入 FilmCraft` }
    }
    picks.push({ nodeId: node.id, assetId: save.assetId!, title })
  }
  return { ok: true, picks }
}

export interface RoughCutFilmDeps {
  readNodes: () => readonly CanvasNode[]
  binding: CanvasBinding
  token: string | null
  validateAssets: AssemblyLoadDeps['validateAssets']
  fetchAssetBlobData: AssemblyLoadDeps['fetchAssetBlobData']
  checkAlive: () => string | null
  openFilmBatch: (
    seeds: StudioSeed[],
    options: { binding: CanvasBinding; token: string | null },
  ) => boolean
}

export type RoughCutFilmResult = { ok: true } | { ok: false; message: string }

export async function sendRoughCutToFilm(
  items: readonly SrtRoughCutItem[],
  deps: RoughCutFilmDeps,
): Promise<RoughCutFilmResult> {
  const built = snapshotRoughCutPicks(items, deps.readNodes())
  if (!built.ok) return built
  const frozen = JSON.stringify(built.picks)
  const checkAlive = (): string | null => {
    const stale = deps.checkAlive()
    if (stale) return stale
    const current = snapshotRoughCutPicks(items, deps.readNodes())
    if (!current.ok) return current.message
    return JSON.stringify(current.picks) === frozen
      ? null
      : '粗剪新节点或确认顺序已经变化：这次没有打开 FilmCraft'
  }

  const staleBeforeLoad = checkAlive()
  if (staleBeforeLoad) return { ok: false, message: staleBeforeLoad }
  const loaded = await loadAssemblySeeds(built.picks, {
    validateAssets: deps.validateAssets,
    fetchAssetBlobData: deps.fetchAssetBlobData,
    checkAlive,
  })
  if (!loaded.ok) return loaded
  const staleAfterLoad = checkAlive()
  if (staleAfterLoad) return { ok: false, message: staleAfterLoad }
  const opened = deps.openFilmBatch(loaded.seeds, { binding: deps.binding, token: deps.token })
  return opened
    ? { ok: true }
    : { ok: false, message: '已有打开的工作台会话，请先关闭后再送入 FilmCraft' }
}
