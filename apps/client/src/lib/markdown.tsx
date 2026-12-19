import { createElement, type ReactNode } from 'react'

import { getServerBase } from '@/api/client'

/**
 * 论坛正文的安全 Markdown 渲染（R80，无第三方依赖）。
 *
 * 安全模型：这里**不**产出 HTML 字符串，而是产出 React 元素。React 会把
 * 文本子节点自动转义，所以用户内容里的 `<script>`、`<img onerror>` 之类
 * 只会被当字面文本显示，绝不会被浏览器执行——不需要 DOMPurify。唯一要
 * 自己把关的是链接/图片的 URL：只放行 http(s) 与相对路径，拦截
 * `javascript:` / `data:` / `vbscript:`。
 *
 * 支持子集：标题、**粗体**、*斜体*、~~删除线~~、`行内代码`、围栏代码块、
 * `[链接](url)`、`![图片](url)`、引用、无序/有序列表、分隔线、段落（单换行
 * 保留为 <br>）。论坛图片 URL 是 `/api/forum-images/...`，相对路径会拼上
 * 服务器地址再交给 <img>（Electron 里 <img> 不共享 fetch 的 base）。
 */

/** 拦截危险 scheme 的 URL；非法返回 null（调用方回退成纯文本）。 */
function safeUrl(raw: string): string | null {
  const url = raw.trim()
  if (!url) return null
  const lower = url.toLowerCase()
  if (lower.startsWith('javascript:')) return null
  if (lower.startsWith('data:')) return null
  if (lower.startsWith('vbscript:')) return null
  return url
}

/** 相对路径解析到服务器地址；http(s) 等绝对地址原样返回。 */
function resolveUrl(url: string): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return url
  if (url.startsWith('/')) return `${getServerBase()}${url}`
  return url
}

function parseInline(text: string, keyBase: string): ReactNode[] {
  const out: ReactNode[] = []
  let i = 0
  let buf = ''
  const flush = () => {
    if (buf) {
      out.push(buf)
      buf = ''
    }
  }

  while (i < text.length) {
    // 图片 ![alt](url)
    if (text.startsWith('![', i)) {
      const close = text.indexOf('](', i + 2)
      if (close !== -1) {
        const end = text.indexOf(')', close + 2)
        if (end !== -1) {
          const alt = text.slice(i + 2, close)
          const url = safeUrl(text.slice(close + 2, end))
          flush()
          if (url) {
            out.push(
              <img key={`${keyBase}-img-${i}`} src={resolveUrl(url)} alt={alt} className="md-img" />,
            )
          } else {
            out.push(alt)
          }
          i = end + 1
          continue
        }
      }
    }

    // 链接 [text](url)
    if (text.startsWith('[', i)) {
      const close = text.indexOf('](', i + 1)
      if (close !== -1) {
        const end = text.indexOf(')', close + 2)
        if (end !== -1) {
          const label = text.slice(i + 1, close)
          const url = safeUrl(text.slice(close + 2, end))
          flush()
          if (url) {
            out.push(
              <a
                key={`${keyBase}-a-${i}`}
                href={resolveUrl(url)}
                target="_blank"
                rel="noreferrer noopener"
                className="md-a"
              >
                {parseInline(label, `${keyBase}-a-${i}`)}
              </a>,
            )
          } else {
            out.push(label)
          }
          i = end + 1
          continue
        }
      }
    }

    // 行内代码 `code`
    if (text[i] === '`') {
      const end = text.indexOf('`', i + 1)
      if (end !== -1) {
        flush()
        out.push(
          <code key={`${keyBase}-code-${i}`} className="md-code">
            {text.slice(i + 1, end)}
          </code>,
        )
        i = end + 1
        continue
      }
    }

    // 粗体 **x** 或 __x__
    if (text.startsWith('**', i) || text.startsWith('__', i)) {
      const marker = text[i]
      const end = text.indexOf(marker + marker, i + 2)
      if (end > i + 2) {
        const inner = text.slice(i + 2, end)
        flush()
        out.push(
          <strong key={`${keyBase}-b-${i}`}>{parseInline(inner, `${keyBase}-b-${i}`)}</strong>,
        )
        i = end + 2
        continue
      }
    }

    // 删除线 ~~x~~
    if (text.startsWith('~~', i)) {
      const end = text.indexOf('~~', i + 2)
      if (end > i + 2) {
        const inner = text.slice(i + 2, end)
        flush()
        out.push(<del key={`${keyBase}-s-${i}`}>{parseInline(inner, `${keyBase}-s-${i}`)}</del>)
        i = end + 2
        continue
      }
    }

    // 斜体 *x*（不认 _x_：避免 foo_bar 这类单词下划线误判）
    if (text[i] === '*' && !text.startsWith('**', i)) {
      const end = text.indexOf('*', i + 1)
      if (end > i + 1) {
        const inner = text.slice(i + 1, end)
        flush()
        out.push(<em key={`${keyBase}-i-${i}`}>{parseInline(inner, `${keyBase}-i-${i}`)}</em>)
        i = end + 1
        continue
      }
    }

    buf += text[i]
    i += 1
  }
  flush()
  return out
}

/** 这行是否会开启一个"新块"（段落累积时要在这里停下）。 */
function isBlockStart(line: string): boolean {
  const t = line.trim()
  if (t === '') return true
  if (/^ {0,3}(```|~~~)/.test(line)) return true
  if (/^#{1,6}\s+/.test(t)) return true
  if (/^(-{3,}|\*{3,}|_{3,})$/.test(t)) return true
  if (t.startsWith('>')) return true
  if (/^[-*+]\s+/.test(line)) return true
  if (/^\d+[.)]\s+/.test(line)) return true
  return false
}

/** 渲染论坛 Markdown 正文为 React 节点（见文件头注释的安全模型）。 */
export function renderMarkdown(source: string): ReactNode {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const blocks: ReactNode[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]

    // 围栏代码块
    const fence = line.match(/^ {0,3}(```+|~~~+)/)
    if (fence) {
      const marker = fence[1][0]
      const len = fence[1].length
      let j = i + 1
      const code: string[] = []
      while (j < lines.length && !lines[j].trim().startsWith(marker.repeat(len))) {
        code.push(lines[j])
        j += 1
      }
      blocks.push(
        <pre key={`b-${i}`} className="md-pre">
          <code>{code.join('\n')}</code>
        </pre>,
      )
      i = j + 1
      continue
    }

    const trimmed = line.trim()
    if (trimmed === '') {
      i += 1
      continue
    }

    // 标题
    const heading = trimmed.match(/^(#{1,6})\s+(.*)$/)
    if (heading) {
      const level = heading[1].length
      blocks.push(
        createElement(`h${level}`, { key: `h-${i}`, className: 'md-h' }, parseInline(heading[2], `h-${i}`)),
      )
      i += 1
      continue
    }

    // 分隔线
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push(<hr key={`hr-${i}`} className="md-hr" />)
      i += 1
      continue
    }

    // 引用（连续 > 行合并）
    if (trimmed.startsWith('>')) {
      const q: string[] = []
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        q.push(lines[i].trim().replace(/^>\s?/, ''))
        i += 1
      }
      blocks.push(
        <blockquote key={`bq-${i}`} className="md-bq">
          {renderMarkdown(q.join('\n'))}
        </blockquote>,
      )
      continue
    }

    // 无序列表
    if (/^[-*+]\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^[-*+]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^[-*+]\s+/, ''))
        i += 1
      }
      blocks.push(
        <ul key={`ul-${i}`} className="md-ul">
          {items.map((it, k) => (
            <li key={k} className="md-li">
              {parseInline(it, `ul-${i}-${k}`)}
            </li>
          ))}
        </ul>,
      )
      continue
    }

    // 有序列表
    if (/^\d+[.)]\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\d+[.)]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\d+[.)]\s+/, ''))
        i += 1
      }
      blocks.push(
        <ol key={`ol-${i}`} className="md-ol">
          {items.map((it, k) => (
            <li key={k} className="md-li">
              {parseInline(it, `ol-${i}-${k}`)}
            </li>
          ))}
        </ol>,
      )
      continue
    }

    // 段落（累积到空行 / 下一个块起始）
    const para: string[] = [line]
    i += 1
    while (i < lines.length && !isBlockStart(lines[i])) {
      para.push(lines[i])
      i += 1
    }
    blocks.push(
      <p key={`p-${i}`} className="md-p">
        {para.map((ln, k) => (
          <span key={k}>
            {k > 0 && <br />}
            {parseInline(ln, `p-${i}-${k}`)}
          </span>
        ))}
      </p>,
    )
  }

  return <div className="md">{blocks}</div>
}
