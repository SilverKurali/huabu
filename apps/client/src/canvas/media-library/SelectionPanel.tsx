import { MAX_SELECTION, kindLabel, type PickedItem } from './catalog'

/**
 * 已选区：勾选跨页保留，这里始终能看到"到底选了哪几个、几个"。
 * 移除单项与清空只改选择，不动画布。
 */
export interface SelectionPanelProps {
  picked: readonly PickedItem[]
  /** 加入画布进行中：全部冻结（窗口仍可关闭） */
  freeze: boolean
  onRemove: (assetId: string) => void
  onClear: () => void
  onInsert: () => void
}

export function SelectionPanel({
  picked, freeze, onRemove, onClear, onInsert,
}: SelectionPanelProps) {
  const full = picked.length >= MAX_SELECTION

  return (
    <aside className="ml-selection" aria-label="已选素材" data-testid="ml-selection-panel">
      <div className="ml-selection-head">
        <span className="ml-selection-title">已选素材</span>
        <span className="ml-selection-count" data-testid="ml-selected-count">
          {picked.length} / {MAX_SELECTION}
        </span>
      </div>

      {picked.length === 0 ? (
        <div className="ml-selection-empty" data-testid="ml-selection-empty">
          还没有选中素材。在左侧勾选，最多 {MAX_SELECTION} 项，可跨页累计。
        </div>
      ) : (
        <ul className="ml-selection-list" data-testid="ml-selection-list">
          {picked.map((item, index) => (
            <li className="ml-selection-item" key={item.assetId} data-testid={`ml-selected-${item.assetId}`}>
              <span className="ml-selection-index">{index + 1}</span>
              <span className="ml-selection-name" title={item.label}>{item.label}</span>
              <span className="ml-selection-kind">{kindLabel(item.kind)}</span>
              <button
                type="button"
                className="ml-selection-remove"
                aria-label={`移除 ${item.label}`}
                data-testid={`ml-selected-remove-${item.assetId}`}
                onClick={() => onRemove(item.assetId)}
                disabled={freeze}
              >
                移除
              </button>
            </li>
          ))}
        </ul>
      )}

      <div className="ml-selection-foot">
        <div className="ml-selection-hint">
          {full ? `已经选满 ${MAX_SELECTION} 项，再加请先移除一个。` : '不同页、不同类型可以一起选，顺序就是加入画布的顺序。'}
        </div>
        <div className="ml-selection-actions">
          <button
            type="button"
            className="ml-btn"
            data-testid="ml-clear"
            onClick={onClear}
            disabled={freeze || picked.length === 0}
          >
            清空
          </button>
          <button
            type="button"
            className="ml-btn ml-btn--primary"
            data-testid="ml-insert"
            onClick={onInsert}
            disabled={freeze || picked.length === 0}
          >
            {freeze ? '正在加入…' : `加入画布（${picked.length}）`}
          </button>
        </div>
      </div>
    </aside>
  )
}
