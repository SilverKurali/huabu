import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import {
  fetchCaseCatalog,
  publishCaseSubmission,
  type CaseSubmission,
  type CaseTag,
} from '@/api/client'
import { FormDialog } from '@/components/FormDialog'
import { isDialogFocusCurrent, useDialogFocus } from '@/components/useDialogFocus'
import { useCanvasStore } from '@/store/canvas'

import {
  COVER_HINT,
  DESCRIPTION_MAX,
  PUBLISH_PENDING_NOTICE,
  PUBLISH_SUBMITTED_TITLE,
  TAGS_MAX,
  TAGS_TOO_MANY_HINT,
  TITLE_MAX,
  describePublishError,
  submittedDetail,
  validatePublishForm,
} from './publishCase'

import './PublishCaseDialog.css'

export interface PublishCaseDialogProps {
  /** 当前项目 id */
  projectId: string
  /** 当前画布 id */
  canvasId: string
  /** 当前画布名，作为标题预填 */
  canvasName: string
  onClose: () => void
}

/**
 * 「把这张画布发布为案例」窗口（答一句 → 选标签 → 流程预览）。
 *
 * 三条边界（契约 `docs/specs/2026-12-02-case-publish.md` §4.1）：
 * 1. **提交 ≠ 上架**：成功后只说「已提交，等待审核通过后才会出现在案例库」，
 *    绝不写成"已发布/已上架"（真值由 `GET /api/cases/submissions/mine` 的 status 说话）。
 * 2. **封面不由前端选**：界面只摆一句「封面默认用画布上第一张图」的说明，
 *    请求体固定 `cover_asset_id: null`，让服务端按契约 §3.2 自己挑。
 * 3. **错误按码分支**：`invalid_title` / `workflow_too_small` 等各有中文"怎么改"，
 *    未知码保留原始码不吞掉，方便用户报问题时给线索。
 *
 * 弹窗按仓库唯一实现走：`useDialogFocus` 管焦点与 Esc，成功提示用 `FormDialog mode="alert"`。
 * 标签候选取自 `GET /api/cases` 的 `tags`（同一份标签表，不自己造词）。
 */
export function PublishCaseDialog({ projectId, canvasId, canvasName, onClose }: PublishCaseDialogProps) {
  const nodeCount = useCanvasStore((s) => s.nodes.length)
  const edgeCount = useCanvasStore((s) => s.edges.length)

  const [title, setTitle] = useState(() => canvasName.trim().slice(0, TITLE_MAX))
  const [description, setDescription] = useState('')
  const [selectedTags, setSelectedTags] = useState<string[]>([])
  const [tagOptions, setTagOptions] = useState<CaseTag[]>([])
  const [tagsState, setTagsState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [tagsReload, setTagsReload] = useState(0)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  /** 拿到了服务端返回的提交记录才切提示态：没有返回值就不许显示"已提交" */
  const [submitted, setSubmitted] = useState<CaseSubmission | null>(null)

  const titleRef = useRef<HTMLInputElement>(null)
  const busyRef = useRef(false)
  const closedRef = useRef(false)
  const loadSeq = useRef(0)
  const onCloseRef = useRef(onClose)

  useEffect(() => {
    onCloseRef.current = onClose
  }, [onClose])

  const requestClose = useCallback(() => {
    if (closedRef.current || busyRef.current) return
    closedRef.current = true
    loadSeq.current++
    onCloseRef.current()
  }, [])

  const dialogFocus = useDialogFocus<HTMLDivElement>({
    onClose: requestClose,
    initialFocusRef: titleRef,
    // 提示态交给 FormDialog 自己管焦点，这里先退出焦点栈，避免两层抢 Esc
    open: submitted === null,
    windowEscape: true,
    canEscape: () => !busyRef.current,
  })

  // 标签候选：与案例库同一个接口，只要第一页的 tags（page_size=1 不多取案例）
  useEffect(() => {
    const seq = ++loadSeq.current
    setTagsState('loading')
    fetchCaseCatalog({ page: 1, page_size: 1 })
      .then((page) => {
        if (closedRef.current || seq !== loadSeq.current) return
        setTagOptions(page.tags ?? [])
        setTagsState('ready')
      })
      .catch(() => {
        if (closedRef.current || seq !== loadSeq.current) return
        setTagOptions([])
        setTagsState('error')
      })
    return () => {
      loadSeq.current++
    }
  }, [tagsReload])

  function toggleTag(label: string) {
    if (selectedTags.includes(label)) {
      setSelectedTags(selectedTags.filter((tag) => tag !== label))
      setError('')
      return
    }
    if (selectedTags.length >= TAGS_MAX) {
      setError(TAGS_TOO_MANY_HINT)
      return
    }
    setSelectedTags([...selectedTags, label])
    setError('')
  }

  async function submit() {
    if (busyRef.current) return
    const hint = validatePublishForm({ title, description, tags: selectedTags })
    if (hint) {
      setError(hint)
      return
    }
    busyRef.current = true
    setBusy(true)
    setError('')
    try {
      const result = await publishCaseSubmission({
        project_id: projectId,
        canvas_id: canvasId,
        title: title.trim(),
        description: description.trim(),
        tags: selectedTags,
        cover_asset_id: null,
      })
      busyRef.current = false
      setBusy(false)
      if (!isDialogFocusCurrent(dialogFocus.ref)) return
      setSubmitted(result)
    } catch (err) {
      busyRef.current = false
      setBusy(false)
      setError(describePublishError(err))
    }
  }

  if (submitted !== null) {
    return (
      <FormDialog
        mode="alert"
        title={PUBLISH_SUBMITTED_TITLE}
        description={submittedDetail(submitted)}
        onClose={onClose}
      />
    )
  }

  const workflowSummary =
    nodeCount > 0 ? `${nodeCount} 个节点 · ${edgeCount} 条连线` : '按当前画布结构自动抽取'

  const panel = (
    <div
      {...dialogFocus}
      className="pc-modal"
      role="dialog"
      aria-modal="true"
      aria-label="把这张画布发布为案例"
      data-testid="publish-case-dialog"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) requestClose()
      }}
    >
      <div className="pc-card">
        <div className="pc-head">
          <h2 className="pc-title">把这张画布发布为案例</h2>
          <p className="pc-sub">只抽取节点标题、连线与提示词，不会带走你的私人图片或视频素材。</p>
        </div>

        <div className="pc-field">
          <div className="pc-field-head">
            <label className="pc-label" htmlFor="pc-title">
              给这段流程起个名字
            </label>
            <span className="pc-limit" id="pc-title-hint">
              2–64 字 · 默认用画布名
            </span>
          </div>
          <input
            id="pc-title"
            ref={titleRef}
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            maxLength={TITLE_MAX}
            placeholder="例如：古风短剧分镜一键出图"
            aria-label="标题"
            aria-describedby="pc-title-hint"
            className="pc-input"
          />
        </div>

        <div className="pc-field">
          <div className="pc-field-head">
            <label className="pc-label" htmlFor="pc-description">
              一句话说说它能做出什么
            </label>
            <span className="pc-limit" id="pc-description-hint">
              选填 · {description.length}/{DESCRIPTION_MAX} 字
            </span>
          </div>
          <textarea
            id="pc-description"
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            maxLength={DESCRIPTION_MAX}
            rows={2}
            placeholder="例如：输入一段剧情，自动拆出角色定妆与分镜画面"
            aria-describedby="pc-description-hint"
            className="pc-textarea"
          />
        </div>

        <div className="pc-field">
          <div className="pc-field-head">
            <span className="pc-label" id="pc-tags-label">
              它适合归到哪类案例？
            </span>
            <span className="pc-limit">
              选 1–{TAGS_MAX} 个{selectedTags.length > 0 ? `（已选 ${selectedTags.length}）` : ''}
            </span>
          </div>
          <div role="group" aria-labelledby="pc-tags-label" className="pc-tags">
            {tagsState === 'loading' && <span className="pc-hint">正在读取案例标签…</span>}
            {tagsState === 'error' && (
              <span className="pc-hint">
                标签没加载出来：
                <button type="button" className="pc-link" onClick={() => setTagsReload((n) => n + 1)}>
                  重试
                </button>
              </span>
            )}
            {tagsState === 'ready' &&
              tagOptions.map((tag) => {
                const on = selectedTags.includes(tag.label)
                return (
                  <button
                    key={tag.key}
                    type="button"
                    className={`pc-tag${on ? ' pc-tag--on' : ''}`}
                    aria-pressed={on}
                    onClick={() => toggleTag(tag.label)}
                  >
                    {tag.label}
                  </button>
                )
              })}
          </div>
        </div>

        <div className="pc-preview">
          <div className="pc-preview-head">
            <span className="pc-preview-title">提交后进入审核流程</span>
            <span className="pc-preview-count">{workflowSummary}</span>
          </div>
          <div className="pc-chain">
            <span className="pc-chain-node">当前画布结构</span>
            <span className="pc-chain-sep" aria-hidden="true">→</span>
            <span className="pc-chain-node">仅带标题与提示词</span>
            <span className="pc-chain-sep" aria-hidden="true">→</span>
            <span className="pc-chain-node pc-chain-node--out">审核通过后进入案例库</span>
          </div>
          <p className="pc-hint">{COVER_HINT}</p>
        </div>

        {error && (
          <div className="pc-error" role="alert">
            {error}
          </div>
        )}

        <div className="pc-actions">
          <span className="pc-notice">{PUBLISH_PENDING_NOTICE}</span>
          <button type="button" className="pc-btn pc-btn--quiet" onClick={requestClose} disabled={busy}>
            取消
          </button>
          <button
            type="button"
            className="pc-btn pc-btn--primary"
            onClick={() => void submit()}
            disabled={busy}
            aria-busy={busy}
          >
            {busy ? '正在提交…' : '提交审核'}
          </button>
        </div>
      </div>
    </div>
  )

  if (typeof document === 'undefined') return null
  // 与 FormDialog 同一条路径：挂到 body 上，免得被顶栏（z-chrome 30）的层叠上下文困住
  return createPortal(panel, document.body)
}

export default PublishCaseDialog
