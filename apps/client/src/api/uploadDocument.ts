/**
 * 剧本文档上传：`POST /api/upload/document`。
 *
 * 为什么不写进 `api/client.ts`：那个文件按键值/接口集中管理、改动面大，这里只有
 * 一个端点，单独成文件更安全。请求头构造与它保持一致（token 存在 localStorage 里，
 * 见 `client.ts` 的 `authHeaders`）。
 */
import { ApiError, getServerBase } from './client'

/** 后端 `upload_document` 的响应体：正文只回 `head` 前缀，全文走 `GET /api/assets/{id}` */
export interface DocumentUploadResult {
  asset_id: string
  /** 固定 `text`：文档与语音转写产物存成同一种素材，节点正文与下游引用才认 */
  kind: 'text'
  mime: string
  bytes: number
  filename: string
  /** 正文字数（解码后、换行归一后） */
  chars: number
  /** 实际用到的编码（utf-8 / gb18030 / utf-16-le …），出错时用户能看懂一半 */
  encoding: string
  /** 正文前 4000 字：前端拿它填提示词，拿不到全文也够生成 */
  head: string
}

function authHeaders(): Record<string, string> {
  const token = localStorage.getItem('huabu_token')
  return token ? { Authorization: `Bearer ${token}` } : {}
}

export async function uploadDocument(file: File): Promise<DocumentUploadResult> {
  const body = new FormData()
  body.append('file', file)
  let response: Response
  try {
    response = await fetch(`${getServerBase()}/api/upload/document`, {
      method: 'POST',
      headers: authHeaders(),
      body,
    })
  } catch {
    throw new ApiError('network_error', '连不上服务器，文档没有上传', 0)
  }

  const payload: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    const error = (payload ?? {}) as { code?: unknown; message?: unknown }
    const code = typeof error.code === 'string' ? error.code : 'upload_failed'
    const message =
      typeof error.message === 'string' && error.message
        ? error.message
        : `上传失败（HTTP ${response.status}）`
    throw new ApiError(code, message, response.status)
  }
  return payload as DocumentUploadResult
}
