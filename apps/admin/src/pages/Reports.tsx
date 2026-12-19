import { Button, Modal, Space, Table, Tag, message } from 'antd'
import { useCallback, useEffect, useRef, useState } from 'react'

import {
  getReportContent,
  listReports,
  reportAssetUrl,
  resolveReport,
  type ReportContent,
  type ReportContentItem,
  type ReportRow,
} from '../api'
import { EmptyState, ErrorState, PageHeader } from '../components/ui'
import { fmtTime } from '../format'

import './console-pages.css'

const STATUS: Record<string, { text: string; color: string }> = {
  pending: { text: '待处理', color: 'orange' },
  resolved: { text: '已处理', color: 'green' },
}

type LoadedPreview = { token: string; content: ReportContent; generation: number }

function isImageKind(kind: string) {
  return kind === 'image' || kind === 'character'
}

function canEmbedItem(item: ReportContentItem) {
  const kind = item.kind.trim().toLowerCase()
  return Boolean(item.asset_id) && (isImageKind(kind) || kind === 'video' || kind === 'audio')
}

function hasEmbeddableContent(content: ReportContent) {
  return content.canvases.some((canvas) => canvas.items.some(canEmbedItem))
}

function unsupportedKindMessage(kind: string) {
  if (kind === 'text') return '文本素材不支持内嵌预览'
  return kind ? `“${kind}”类型素材不支持内嵌预览` : '未知类型素材不支持内嵌预览'
}

/** 举报：内容治理。预览用户举报的公开作品并标记处理状态。 */
export default function Reports() {
  const [rows, setRows] = useState<ReportRow[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [busyId, setBusyId] = useState<string | null>(null)
  const [previewRow, setPreviewRow] = useState<ReportRow | null>(null)
  const [preview, setPreview] = useState<LoadedPreview | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState('')
  const [mediaFailures, setMediaFailures] = useState<Set<string>>(new Set())
  const [mediaValidating, setMediaValidating] = useState(false)
  const previewGeneration = useRef(0)
  const mediaValidation = useRef<number | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await listReports()
      setRows(res.items ?? [])
      setError('')
    } catch (e) {
      setError((e as Error).message)
      setRows([])
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    const token = previewRow?.share_token
    if (!token) return
    const generation = ++previewGeneration.current
    let alive = true
    setPreview(null)
    setPreviewError('')
    setPreviewLoading(true)
    getReportContent(token)
      .then((data) => {
        if (alive && previewGeneration.current === generation) {
          setPreview({ token, content: data, generation })
        }
      })
      .catch((e) => {
        if (alive && previewGeneration.current === generation) {
          setPreviewError((e as Error).message)
        }
      })
      .finally(() => {
        if (alive && previewGeneration.current === generation) setPreviewLoading(false)
      })
    return () => {
      alive = false
      if (previewGeneration.current === generation) previewGeneration.current += 1
    }
  }, [previewRow])

  const openPreview = (row: ReportRow) => {
    previewGeneration.current += 1
    mediaValidation.current = null
    setPreview(null)
    setPreviewError('')
    setPreviewLoading(true)
    setMediaFailures(new Set())
    setMediaValidating(false)
    setPreviewRow(row)
  }

  const closePreview = () => {
    previewGeneration.current += 1
    mediaValidation.current = null
    setPreviewRow(null)
    setPreview(null)
    setPreviewError('')
    setPreviewLoading(false)
    setMediaFailures(new Set())
    setMediaValidating(false)
  }

  const revalidateMedia = (failedPreview: LoadedPreview, failureKey: string) => {
    const { generation, token } = failedPreview
    if (previewGeneration.current !== generation) return
    setMediaFailures((current) => {
      if (current.has(failureKey)) return current
      const next = new Set(current)
      next.add(failureKey)
      return next
    })
    if (mediaValidation.current === generation) return
    mediaValidation.current = generation
    setMediaValidating(true)
    getReportContent(token)
      .then((data) => {
        if (previewGeneration.current === generation) {
          setPreview({ token, content: data, generation })
        }
      })
      .catch((e) => {
        if (previewGeneration.current === generation) {
          setPreview(null)
          setPreviewError(`媒体加载失败；分享复核失败：${(e as Error).message}`)
        }
      })
      .finally(() => {
        if (mediaValidation.current === generation) {
          mediaValidation.current = null
          setMediaValidating(false)
        }
      })
  }

  const resolve = async (id: string) => {
    setBusyId(id)
    try {
      await resolveReport(id)
      message.success('已标记为处理')
      await load()
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className="console-page cp-reports">
      <PageHeader
        title="举报"
        hint="用户对公开作品的举报。可预览仍有效的公开分享并标记处理状态；本页不提供下架操作。"
        extra={
          <Button size="small" onClick={() => void load()}>
            刷新
          </Button>
        }
      />

      {error ? (
        <ErrorState error={error} onRetry={() => void load()} />
      ) : (
        <div className="cp-table">
          <Table<ReportRow>
            rowKey="id"
            size="small"
            loading={loading}
            dataSource={rows}
            scroll={{ x: 900 }}
            locale={{ emptyText: <EmptyState text="没有举报记录" /> }}
            pagination={false}
            columns={[
              {
                title: '时间',
                dataIndex: 'created_at',
                width: 170,
                render: (v: string) => <span className="cp-num" style={{ fontSize: 13 }}>{fmtTime(v)}</span>,
              },
              { title: '作品', dataIndex: 'project_name', width: 220, ellipsis: true },
              {
                title: '被举报内容',
                key: 'content',
                width: 140,
                render: (_, row) =>
                  row.share_token ? (
                    <Button size="small" type="link" style={{ padding: 0 }} onClick={() => openPreview(row)}>
                      查看被举报作品
                    </Button>
                  ) : (
                    <span style={{ fontSize: 13 }}>公开分享不可用</span>
                  ),
              },
              { title: '举报人', dataIndex: 'reporter', width: 130, ellipsis: true },
              {
                title: '原因',
                dataIndex: 'reason',
                ellipsis: { showTitle: true },
                render: (v: string) => <span style={{ fontSize: 13 }}>{v}</span>,
              },
              {
                title: '状态',
                dataIndex: 'status',
                width: 100,
                render: (v: string) => {
                  const s = STATUS[v] ?? { text: v, color: 'default' }
                  return <Tag color={s.color}>{s.text}</Tag>
                },
              },
              {
                title: '操作',
                key: 'action',
                width: 120,
                render: (_, row) =>
                  row.status === 'pending' ? (
                    <Space size={4}>
                      <Button
                        size="small"
                        type="link"
                        onClick={() => void resolve(row.id)}
                        disabled={busyId === row.id}
                      >
                        {busyId === row.id ? '处理中…' : '标记已处理'}
                      </Button>
                    </Space>
                  ) : null,
              },
            ]}
          />
        </div>
      )}

      <Modal
        open={Boolean(previewRow)}
        title={`被举报作品：${previewRow?.project_name ?? ''}`}
        footer={null}
        width={860}
        destroyOnHidden
        focusTriggerAfterClose
        onCancel={closePreview}
      >
        {previewLoading ? (
          <span role="status">正在读取被举报作品…</span>
        ) : previewError ? (
          <ErrorState error={previewError} />
        ) : preview ? (
          preview.content.canvases.length === 0 ? (
            <EmptyState text="公开分享中没有可查看的素材" />
          ) : (
            <>
              {!hasEmbeddableContent(preview.content) && (
                <EmptyState text="没有可内嵌预览的素材；可查看下方说明或下载原文件" />
              )}
              {preview.content.canvases.map((canvas) => (
                <section key={canvas.canvas_id} style={{ marginBottom: 24 }}>
                  <h3>{canvas.name}</h3>
                  {canvas.items.length === 0 ? (
                    <p>这一集没有公开素材</p>
                  ) : (
                    <div style={{ display: 'grid', gap: 16 }}>
                      {canvas.items.map((item) => {
                        const title = item.title || '未命名素材'
                        const kind = item.kind.trim().toLowerCase()
                        const src = item.asset_id ? reportAssetUrl(preview.token, item.asset_id) : ''
                        const failureKey = `${preview.generation}:${item.node_id}:${item.asset_id}`
                        const failed = mediaFailures.has(failureKey)
                        return (
                          <div key={item.node_id}>
                            <div style={{ marginBottom: 8 }}>{title}</div>
                            {failed ? (
                              <span role="alert">
                                {mediaValidating
                                  ? '媒体加载失败，正在重新校验分享…'
                                  : '媒体无法加载，分享仍有效'}
                              </span>
                            ) : canEmbedItem(item) ? (
                              <>
                                {isImageKind(kind) && (
                                  <img
                                    src={src}
                                    alt={title}
                                    loading="lazy"
                                    onError={() => revalidateMedia(preview, failureKey)}
                                    style={{ display: 'block', maxWidth: '100%', maxHeight: 480 }}
                                  />
                                )}
                                {kind === 'video' && (
                                  <video
                                    src={src}
                                    controls
                                    preload="metadata"
                                    onError={() => revalidateMedia(preview, failureKey)}
                                    style={{ display: 'block', width: '100%', maxHeight: 480 }}
                                  />
                                )}
                                {kind === 'audio' && (
                                  <audio
                                    src={src}
                                    controls
                                    preload="metadata"
                                    onError={() => revalidateMedia(preview, failureKey)}
                                    style={{ width: '100%' }}
                                  />
                                )}
                              </>
                            ) : (
                              <div>
                                {src ? (
                                  <>
                                    <span>{unsupportedKindMessage(kind)}</span>
                                    <a href={src} download={title} style={{ marginLeft: 8 }}>
                                      下载原文件：{title}
                                    </a>
                                  </>
                                ) : (
                                  <span>没有可用文件地址，无法预览或下载</span>
                                )}
                              </div>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  )}
                </section>
              ))}
            </>
          )
        ) : null}
      </Modal>
    </div>
  )
}
