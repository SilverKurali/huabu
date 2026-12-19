import { useState } from 'react'

/** 产物下载：图片/视频/音频走 blob URL，文本直接导出 .txt */
export function DownloadButton({
  url,
  text,
  filename,
}: {
  url?: string
  text?: string
  filename: string
}) {
  const [hover, setHover] = useState(false)

  function save() {
    if (url) {
      const a = document.createElement('a')
      a.href = url
      a.download = filename
      document.body.appendChild(a)
      a.click()
      a.remove()
      return
    }
    if (text) {
      const blob = new Blob([text], { type: 'text/plain;charset=utf-8' })
      const href = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = href
      a.download = filename
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(href), 1000)
    }
  }

  return (
    <button
      onClick={(e) => {
        e.stopPropagation()
        save()
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      title="下载到本地"
      className="nodrag"
      style={{
        position: 'absolute',
        right: 8,
        top: 8,
        width: 26,
        height: 26,
        display: 'grid',
        placeItems: 'center',
        border: '1px solid var(--border-l2, #ffffff1c)',
        borderRadius: 'var(--radius-control, 10px)',
        background: hover ? 'var(--brand, #04caf6)' : 'color-mix(in srgb, var(--float-bg, #191e22) 85%, transparent)',
        color: hover ? 'var(--on-brand, #000000)' : 'var(--text-secondary, #b2bbc5)',
        cursor: 'pointer',
        backdropFilter: 'blur(6px)',
        zIndex: 'var(--z-node-actions, 20)',
      }}
    >
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 3v12M7 11l5 5 5-5M4 20h16" />
      </svg>
    </button>
  )
}
