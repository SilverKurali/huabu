import type { CanvasNodeData } from '@huabu/shared'
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { createPortal } from 'react-dom'

import { useAsset } from '@/api/useAsset'
import { Select } from '@/components/Select'
import { useCanvasStore } from '@/store/canvas'

import './ImageResultVersions.css'

export function ImageResultVersions({
  nodeId,
  data,
}: {
  nodeId: string
  data: CanvasNodeData
}) {
  const updateNodeData = useCanvasStore((state) => state.updateNodeData)
  const [compareOpen, setCompareOpen] = useState(false)
  const compareButtonRef = useRef<HTMLButtonElement>(null)
  const versions = data.resultVersions ?? []
  const generating = Boolean(data.taskId) || data.status === 'queued' || data.status === 'running'
  if (versions.length < 2) return null

  const currentIndex = Math.max(0, versions.findIndex((version) => version.assetId === data.assetId))

  function closeCompare() {
    setCompareOpen(false)
    compareButtonRef.current?.focus()
  }

  return (
    <>
      <div className="nc-versions nodrag nopan">
        <div className="nc-version-list" role="group" aria-label="选择结果版本">
          {versions.map((version, index) => (
            <button
              key={version.assetId}
              type="button"
              className="nc-version"
              aria-pressed={currentIndex === index}
              disabled={generating}
              title={generating ? '本次生成结束后可切换历史版本' : `使用版本 ${index + 1} 作为当前结果和下游输入`}
              onClick={() => updateNodeData(nodeId, { assetId: version.assetId })}
            >
              V{index + 1}
            </button>
          ))}
        </div>
        <button
          ref={compareButtonRef}
          type="button"
          className="nc-version-compare"
          onClick={() => setCompareOpen(true)}
        >
          对比
        </button>
      </div>
      {compareOpen && (
        <ImageVersionCompareDialog
          title={data.title}
          versions={versions}
          initialLeft={currentIndex === 0 ? 1 : currentIndex - 1}
          initialRight={currentIndex}
          onClose={closeCompare}
        />
      )}
    </>
  )
}

function ImageVersionCompareDialog({
  title,
  versions,
  initialLeft,
  initialRight,
  onClose,
}: {
  title: string
  versions: NonNullable<CanvasNodeData['resultVersions']>
  initialLeft: number
  initialRight: number
  onClose: () => void
}) {
  const [left, setLeft] = useState(initialLeft)
  const [right, setRight] = useState(initialRight)
  const panelRef = useRef<HTMLDivElement>(null)
  const options = versions.map((_, index) => ({ value: String(index), label: `版本 ${index + 1}` }))

  useEffect(() => {
    panelRef.current?.focus()
  }, [])

  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      if (event.defaultPrevented) return
      const target = event.target
      if (target instanceof HTMLElement && target.closest('[role="combobox"][aria-expanded="true"]')) return
      event.preventDefault()
      event.stopPropagation()
      onClose()
      return
    }
    if (event.key !== 'Tab') return
    const panel = panelRef.current
    if (!panel) return
    const active = document.activeElement
    // Select 的选项 portal 到 body，由它自己先把焦点还给触发按钮。
    if (active && !panel.contains(active)) return
    const focusables = Array.from(panel.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), '
        + 'textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    )).filter((element) => element.tabIndex >= 0)
    if (focusables.length === 0) return
    const first = focusables[0]
    const last = focusables[focusables.length - 1]
    if (event.shiftKey && (active === first || active === panel)) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && (active === last || active === panel)) {
      event.preventDefault()
      first.focus()
    }
  }

  return createPortal(
    <div
      className="ivc-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        ref={panelRef}
        className="ivc-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={`${title}：结果版本对比`}
        tabIndex={-1}
        onKeyDown={handleKeyDown}
      >
        <header className="ivc-head">
          <div>
            <span className="ivc-eyebrow">RESULT VERSIONS</span>
            <h2 className="ivc-title">{title}</h2>
            <p className="ivc-subtitle">比较不同结果，不会改变当前版本或下游输入。</p>
          </div>
          <button type="button" className="ivc-close" aria-label="关闭版本对比" onClick={onClose}>×</button>
        </header>

        <div className="ivc-controls">
          <Select ariaLabel="左侧版本" value={String(left)} onChange={(value) => setLeft(Number(value))} options={options} />
          <button
            type="button"
            className="ivc-swap"
            aria-label="交换左右版本"
            title="交换左右版本"
            onClick={() => {
              setLeft(right)
              setRight(left)
            }}
          >
            ⇄
          </button>
          <Select ariaLabel="右侧版本" value={String(right)} onChange={(value) => setRight(Number(value))} options={options} />
        </div>

        <div className="ivc-grid">
          <CompareAsset label={`左侧 版本 ${left + 1}`} assetId={versions[left]?.assetId} />
          <CompareAsset label={`右侧 版本 ${right + 1}`} assetId={versions[right]?.assetId} />
        </div>
      </div>
    </div>,
    document.body,
  )
}

function CompareAsset({ label, assetId }: { label: string; assetId?: string }) {
  const asset = useAsset(assetId)
  return (
    <figure className="ivc-figure">
      <figcaption className="ivc-caption">{label}</figcaption>
      <div className="ivc-image-wrap">
        {asset?.url ? (
          <img className="ivc-image" src={asset.url} alt={label} />
        ) : (
          <span className="ivc-state">{asset?.error ?? '正在加载…'}</span>
        )}
      </div>
    </figure>
  )
}
