import { validateAssets } from '@/api/client'

/**
 * 素材归属的权威确认。
 *
 * 不能用 `GET /api/library` 代替：那个接口只返回**最近 100 条**、且只有
 * image/audio/video。拿它当"当前账号拥有的全部素材"去清洗导入引用，
 * 会把用户更早的合法图片（以及 text 产物）误判成"不属于你"而清空。
 *
 * 权威接口：`POST /api/library/validate-assets {asset_ids}`，
 * 单批最多 500，只返回**当前用户拥有且文件存在**的 id（含 text），
 * 非法/越权 id 直接被省略。
 */
export const ASSET_VALIDATE_BATCH = 500
/**
 * 单次导入最多校验多少个引用。
 * 一张画布最多 500 节点、每节点 1 个产物 + 3 个参考 ≈ 2000，超过这个数只能是
 * 畸形/恶意文件；此时按"无法确认"处理，避免对它发起几十次请求。
 */
export const ASSET_VALIDATE_LIMIT = 2000

/**
 * 按实际 id 分批校验，返回确认归属的 id 列表。
 * 返回 null 表示"无法确认"（网络失败、401/403、后端未就绪）：调用方必须按不可信处理，
 * 清空引用并明确提示，绝不能当成"全部属于自己"。
 */
export async function confirmOwnedAssetIds(candidateIds: string[]): Promise<string[] | null> {
  const unique = [...new Set(
    candidateIds.filter((id) => typeof id === 'string' && id.trim().length > 0),
  )]
  if (unique.length === 0) return []
  if (unique.length > ASSET_VALIDATE_LIMIT) return null

  const owned = new Set<string>()
  try {
    for (let index = 0; index < unique.length; index += ASSET_VALIDATE_BATCH) {
      const batch = unique.slice(index, index + ASSET_VALIDATE_BATCH)
      const assets = await validateAssets(batch)
      for (const asset of assets) {
        if (asset && typeof asset.id === 'string') owned.add(asset.id)
      }
    }
    return [...owned]
  } catch {
    return null
  }
}
