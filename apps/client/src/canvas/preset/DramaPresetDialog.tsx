import { useCallback, useRef, useState } from 'react'

import { useDialogFocus } from '@/components/useDialogFocus'
import { useCanvasStore } from '@/store/canvas'

import { planDrama } from './planDrama'
import { DRAMA_PRESETS } from './presetSpecs'

import './DramaPresetDialog.css'

/**
 * 爆款题材预设（剧本设定器）：选一个题材 → 落 script 节点（分集大纲）+ 可选角色卡。
 *
 * 落节点复用 store 的 addFilledNode（画布已加载时打开），不新增节点类型、不调模型。
 * 观感遵循 docs/design/2026-12-01-dialog-pattern.md：选卡片 → 答一句 → 结果预览。
 */
export default function DramaPresetDialog({ onClose }: { onClose: () => void }) {
  const creatingRef = useRef(false)
  const requestClose = useCallback(() => {
    if (!creatingRef.current) onClose()
  }, [onClose])
  const dialogFocus = useDialogFocus<HTMLDivElement>({ onClose: requestClose })
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [withCharacter, setWithCharacter] = useState(true)
  const [creating, setCreating] = useState(false)

  const selected = DRAMA_PRESETS.find((p) => p.id === selectedId) ?? null

  const create = () => {
    if (!selected || creatingRef.current) return
    creatingRef.current = true
    setCreating(true)
    const plan = planDrama(selected, { withCharacter })
    const canvas = useCanvasStore.getState()
    canvas.addFilledNode('script', { x: 120, y: 120 }, {
      title: plan.scriptTitle,
      prompt: plan.scriptPrompt,
    })
    if (plan.character) {
      canvas.addFilledNode('character', { x: 120, y: 360 }, {
        title: plan.character.name,
        prompt: plan.character.setting,
      })
    }
    onClose()
  }

  const nodeCount = selected && withCharacter ? 2 : 1

  return (
    <div {...dialogFocus} className="dpr-modal" role="dialog" aria-modal="true" aria-label="爆款题材预设">
      <div className="dpr-card">
        <header className="dpr-head">
          <h2 className="dpr-title">从爆款题材开始</h2>
          <p className="dpr-sub">
            挑一个题材，画布上会落一个剧本节点（分集大纲），再拿去拆镜铺成分镜节点。
          </p>
        </header>

        {!selected ? (
          <div className="dpr-grid">
            {DRAMA_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className="dpr-preset"
                data-testid={`dpr-preset-${preset.id}`}
                onClick={() => setSelectedId(preset.id)}
              >
                <span className="dpr-preset-top">
                  <span className="dpr-genre">{preset.genre}</span>
                  <span className="dpr-ep">{preset.episodes.length} 集</span>
                </span>
                <span className="dpr-preset-name">{preset.name}</span>
                <span className="dpr-preset-desc">{preset.description}</span>
              </button>
            ))}
          </div>
        ) : (
          <div className="dpr-preview">
            <div className="dpr-preview-head">
              <span className="dpr-preview-name">{selected.name}</span>
              <span className="dpr-genre">{selected.genre}</span>
              <button
                type="button"
                className="dpr-back"
                onClick={() => setSelectedId(null)}
                disabled={creating}
              >
                换一个题材
              </button>
            </div>
            <p className="dpr-preview-desc">{selected.description}</p>

            <dl className="dpr-meta">
              <div><dt>给谁看</dt><dd>{selected.audience}</dd></div>
              <div><dt>什么时代</dt><dd>{selected.era}</dd></div>
              <div><dt>看什么</dt><dd>{selected.highlight}</dd></div>
              <div><dt>什么画风</dt><dd>{selected.artStyle}</dd></div>
            </dl>

            <section className="dpr-episodes">
              <h3 className="dpr-episodes-title">这 {selected.episodes.length} 集怎么走</h3>
              <ol>
                {selected.episodes.map((episode, i) => (
                  <li key={i}>
                    <span className="dpr-ep-no">第 {i + 1} 集</span>
                    <span className="dpr-ep-text">{episode}</span>
                  </li>
                ))}
              </ol>
            </section>

            <label className="dpr-check">
              <input
                type="checkbox"
                checked={withCharacter}
                onChange={(e) => setWithCharacter(e.target.checked)}
              />
              <span className="dpr-check-body">
                <span className="dpr-check-title">顺手放一张角色卡「{selected.character.name}」</span>
                <span className="dpr-check-hint">
                  人物设定跟这部剧配套，后面生成时能保持一致；不需要就取消勾选。
                </span>
              </span>
            </label>

            <div className="dpr-result">
              <div className="dpr-result-title">
                创建后画布上会出现 {nodeCount} 个节点
              </div>
              <div className="dpr-chain">
                <span className="dpr-chain-node">剧本节点</span>
                {withCharacter && (
                  <>
                    <span className="dpr-chain-arrow" aria-hidden="true">→</span>
                    <span className="dpr-chain-node dpr-chain-node--brand">角色卡 × 1</span>
                  </>
                )}
              </div>
              <p className="dpr-result-note">
                只是把节点摆到画布上：不调模型、不扣积分，随时可撤销。
              </p>
            </div>
          </div>
        )}

        <div className="dpr-actions">
          {selected ? (
            <>
              <button
                type="button"
                className="dpr-btn dpr-btn--quiet"
                onClick={requestClose}
                disabled={creating}
              >
                取消
              </button>
              <button
                type="button"
                className="dpr-btn dpr-btn--primary"
                data-testid="dpr-create"
                onClick={create}
                disabled={creating}
              >
                {creating ? '正在创建…' : '创建到画布'}
              </button>
            </>
          ) : (
            <button
              type="button"
              className="dpr-btn dpr-btn--quiet"
              onClick={requestClose}
              disabled={creating}
            >
              取消
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
