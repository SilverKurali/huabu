import type { CanvasNodeData } from '@huabu/shared'
import { useEffect, useRef, useState } from 'react'

import { useCanvasStore } from '@/store/canvas'

import { ContactSheetDialog } from './ContactSheetDialog'
import { MAX_SHEET_SOURCES, MIN_SHEET_SOURCES } from './sheetLayout'

/**
 * 顶栏上的「联系表」入口。
 *
 * 只有真的能拼时才出现：选中 ≥2 个**有产物的图片节点**、且不超过 9 个。
 * 不摆一个禁用按钮假装有这个功能 —— 用户点不动又不知道为什么，比没有更差。
 */
export interface ContactSheetActionProps {
  /** 当前选中的节点（由 Toolbar 从 React Flow store 取，保持单一来源） */
  selected: { id: string; data: CanvasNodeData }[]
}

export function ContactSheetAction({ selected }: ContactSheetActionProps) {
  const [open, setOpen] = useState(false)
  const buttonRef = useRef<HTMLButtonElement>(null)

  const images = selected.filter(
    (node) => node.data.kind === 'image' && Boolean(node.data.assetId),
  )
  const eligible = images.length >= MIN_SHEET_SOURCES && images.length <= MAX_SHEET_SOURCES

  // 选中集合一变就不该继续开窗：否则窗口里还是上一批图，保存出去是错的组合
  const signature = images.map((node) => node.id).join(',')
  useEffect(() => {
    if (open && !eligible) setOpen(false)
  }, [open, eligible, signature])

  if (!eligible) return null

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        data-testid="contact-sheet-action"
        className="nodrag"
        title={`把这 ${images.length} 张图拼成一张联系表（不生成、不扣费）`}
        onClick={(event) => {
          event.stopPropagation()
          setOpen(true)
        }}
        style={{
          height: 28,
          padding: '0 10px',
          borderRadius: 'var(--radius-control, 10px)',
          border: '1px solid var(--border-l2, #ffffff1c)',
          background: 'transparent',
          color: 'var(--text-secondary, #b2bbc5)',
          fontSize: 12,
          fontFamily: 'inherit',
          cursor: 'pointer',
        }}
      >
        联系表 {images.length}
      </button>
      {open && (
        <ContactSheetDialog
          nodeIds={images.map((node) => node.id)}
          onSaved={() => {
            // 结果反馈留在画布上（窗口一关，里面的提示就看不见了）
            useCanvasStore.getState().setConnectionNotice('已拼合为一张新图片节点（可撤销）')
          }}
          onClose={() => {
            setOpen(false)
            // 关窗后焦点回到入口，键盘用户不会掉到画布顶上
            if (buttonRef.current && document.contains(buttonRef.current)) buttonRef.current.focus()
          }}
        />
      )}
    </>
  )
}

/** 供 Toolbar 直接读取当前选中（避免它自己也维护一份选中逻辑） */
export function useSelectedNodes() {
  return useCanvasStore((s) => s.nodes.filter((node) => node.selected))
}
