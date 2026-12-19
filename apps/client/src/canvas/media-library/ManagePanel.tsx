import { MANAGE_MAX, kindLabel, type PickedItem } from './catalog'

/**
 * 批量管理侧栏：勾选素材后在这里做「批量删除 / 批量打标签」。
 *
 * 与 SelectionPanel（加入画布）并列、互斥：进管理模式时这里接管右栏，
 * 出管理模式才恢复原来的「已选素材」侧栏。
 */
export interface ManagePanelProps {
  items: readonly PickedItem[]
  /** 批量操作进行中：全部冻结 */
  busy: boolean
  onRemove: (assetId: string) => void
  onClear: () => void
  onDelete: () => void
  onTag: () => void
}

export function ManagePanel({
  items, busy, onRemove, onClear, onDelete, onTag,
}: ManagePanelProps) {
  const count = items.length

  return (
    <aside className="ml-selection" aria-label="批量管理" data-testid="ml-manage-panel">
      <div className="ml-selection-head">
        <span className="ml-selection-title">批量管理</span>
        <span className="ml-selection-count" data-testid="ml-manage-count">
          {count} / {MANAGE_MAX}
        </span>
      </div>

      {count === 0 ? (
        <div className="ml-selection-empty" data-testid="ml-manage-empty">
          勾选要批量操作的素材，可跨页累计，最多 {MANAGE_MAX} 项。
        </div>
      ) : (
        <ul className="ml-selection-list" data-testid="ml-manage-list">
          {items.map((item, index) => (
            <li className="ml-selection-item" key={item.assetId} data-testid={`ml-managed-${item.assetId}`}>
              <span className="ml-selection-index">{index + 1}</span>
              <span className="ml-selection-name" title={item.label}>{item.label}</span>
              <span className="ml-selection-kind">{kindLabel(item.kind)}</span>
              <button
                type="button"
                className="ml-selection-remove"
                aria-label={`取消勾选 ${item.label}`}
                data-testid={`ml-managed-remove-${item.assetId}`}
                onClick={() => onRemove(item.assetId)}
                disabled={busy}
              >
                移除
              </button>
            </li>
          ))}
        </ul>
      )}

      <div className="ml-selection-foot">
        <div className="ml-selection-hint">
          批量打标签会整体替换所选素材的标签；被画布或运行中任务引用的素材删除时会被挡下。
        </div>
        <div className="ml-selection-actions">
          <button
            type="button"
            className="ml-btn"
            data-testid="ml-manage-clear"
            onClick={onClear}
            disabled={busy || count === 0}
          >
            清空
          </button>
          <button
            type="button"
            className="ml-btn"
            data-testid="ml-manage-tag"
            onClick={onTag}
            disabled={busy || count === 0}
          >
            批量打标签
          </button>
          <button
            type="button"
            className="ml-btn ml-btn--danger"
            data-testid="ml-manage-delete"
            onClick={onDelete}
            disabled={busy || count === 0}
          >
            批量删除（{count}）
          </button>
        </div>
      </div>
    </aside>
  )
}
