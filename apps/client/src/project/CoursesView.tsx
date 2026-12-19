import { useCallback, useEffect, useRef, useState } from 'react'

import { fetchCourse, fetchCourses, type CourseDetail, type CourseItem } from '@/api/client'
import { FormDialog } from '@/components/FormDialog'
import { useDialogFocus } from '@/components/useDialogFocus'
import { useProjectStore } from '@/project/store'

import './CoursesView.css'

const CATEGORY_LABEL: Record<string, string> = {
  tutorial: '教程',
  academy: '学院',
  masterclass: '大师课',
}

/** 课程正文：Markdown 文本做简单按段换行，不引入 markdown 解析库 */
function renderBody(body: string) {
  return body
    .split(/\n+/)
    .filter((line) => line.trim())
    .map((line, i) => {
      if (line.startsWith('## ')) return <h3 key={i} className="cv-body-h3">{line.slice(3)}</h3>
      if (line.startsWith('# ')) return <h2 key={i} className="cv-body-h2">{line.slice(2)}</h2>
      return <p key={i} className="cv-body-p">{line}</p>
    })
}

/** 课程 / 学院：图文教程列表 + 详情。 */
export default function CoursesView() {
  const backToProjects = useProjectStore((s) => s.backToProjects)

  const [category, setCategory] = useState('')
  const [items, setItems] = useState<CourseItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  /** 详情加载失败的原文：用 FormDialog 展示，列表本身没有被换掉 */
  const [detailError, setDetailError] = useState('')
  const [detail, setDetail] = useState<CourseDetail | null>(null)
  const detailSequence = useRef(0)
  const currentDetailId = useRef<string | null>(null)
  const closeDetail = useCallback(() => {
    detailSequence.current += 1
    currentDetailId.current = null
    setDetail(null)
  }, [])
  const dialogFocus = useDialogFocus<HTMLDivElement>({
    onClose: closeDetail,
    open: detail !== null,
  })

  const load = useCallback(async (cat: string) => {
    setLoading(true)
    setError('')
    try {
      setItems(await fetchCourses(cat || undefined))
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载失败')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load(category)
  }, [category, load])

  const openDetail = useCallback(async (id: string) => {
    const sequence = ++detailSequence.current
    currentDetailId.current = id
    try {
      const next = await fetchCourse(id)
      if (detailSequence.current === sequence && currentDetailId.current === id) setDetail(next)
    } catch (err) {
      if (detailSequence.current === sequence && currentDetailId.current === id) {
        setDetailError(err instanceof Error && err.message ? err.message : '详情加载失败')
      }
    }
  }, [])

  return (
    <div className="cv-shell">
      <header className="cv-head">
        <button type="button" className="cv-back" aria-label="返回项目" onClick={backToProjects}>
          ← 返回
        </button>
        <h1 className="cv-title">课程 / 学院</h1>
      </header>

      <main className="cv-main">
        <div className="cv-tabs" role="group" aria-label="课程分类">
          {[
            { value: '', label: '全部' },
            { value: 'tutorial', label: '教程' },
            { value: 'academy', label: '学院' },
            { value: 'masterclass', label: '大师课' },
          ].map((tab) => (
            <button
              key={tab.value}
              type="button"
              className={`cv-tab${category === tab.value ? ' cv-tab--active' : ''}`}
              aria-pressed={category === tab.value}
              onClick={() => setCategory(tab.value)}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {error && (
          <div className="cv-banner" role="alert">
            <span>{error}</span>
            <button type="button" className="cv-btn cv-btn--quiet" onClick={() => void load(category)}>
              重试
            </button>
          </div>
        )}

        {loading && items.length === 0 && <div className="cv-state">正在读取课程…</div>}
        {!loading && !error && items.length === 0 && (
          <div className="cv-state">
            <span className="cv-state-title">这个分类还没有课程</span>
            <span>你可以切换其他分类查看教程，或返回工作台直接动手创作。</span>
            <button type="button" className="cv-btn cv-btn--quiet" onClick={backToProjects}>
              返回全部项目
            </button>
          </div>
        )}

        <ul className="cv-list" role="list" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
          {items.map((item) => (
            <li key={item.id} className="cv-card">
              <button type="button" className="cv-card-main" onClick={() => void openDetail(item.id)}>
                <span className="cv-card-cat">{CATEGORY_LABEL[item.category] ?? item.category}</span>
                <span className="cv-card-title">{item.title}</span>
                <span className="cv-card-desc">{item.description}</span>
              </button>
            </li>
          ))}
        </ul>
      </main>

      {detail && (
        <div {...dialogFocus} className="cv-modal" role="dialog" aria-modal="true" aria-label={detail.title}>
          <div className="cv-detail">
            <h2 className="cv-detail-title">{detail.title}</h2>
            <span className="cv-card-cat">{CATEGORY_LABEL[detail.category] ?? detail.category}</span>
            <p className="cv-detail-desc">{detail.description}</p>
            <div className="cv-detail-body">{renderBody(detail.body)}</div>
            <div className="cv-detail-actions">
              <button type="button" className="cv-btn cv-btn--quiet" onClick={closeDetail}>
                关闭
              </button>
            </div>
          </div>
        </div>
      )}
      {detailError && (
        <FormDialog
          mode="alert"
          title="课程详情加载失败"
          description={detailError}
          onClose={() => setDetailError('')}
        />
      )}
    </div>
  )
}
