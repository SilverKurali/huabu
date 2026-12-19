import { useEffect, useRef } from 'react'
import { renderAvatarSvg } from '@/vendor/grok-bot-avatar-engine/index.mjs'

/** MIT 社区头像引擎；隐藏页面/减少动态效果时停止，避免抢占画布渲染。 */
export function BotAvatar() {
  const host = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const element = host.current
    if (!element) return
    const media = window.matchMedia('(prefers-reduced-motion: reduce)')
    let frame: number | undefined
    let intersecting = true
    const origin = performance.now()
    let last = 0
    const draw = (time: number) => {
      element.innerHTML = renderAvatarSvg({ shape: 'cloud', ink: 'var(--brand, #04caf6)', size: 88, state: 'idle',
        theme: 'dark', time: (time - origin) / 1000, reducedMotion: media.matches, id: 'huabu-assistant' })
    }
    const animate = (time: number) => {
      if (time - last >= 1000 / 30) { draw(time); last = time }
      frame = requestAnimationFrame(animate)
    }
    const sync = () => {
      if (frame !== undefined) cancelAnimationFrame(frame)
      frame = undefined
      draw(performance.now())
      if (!media.matches && !document.hidden && intersecting) frame = requestAnimationFrame(animate)
    }
    const observer = typeof IntersectionObserver === 'undefined' ? undefined : new IntersectionObserver((entries) => {
      intersecting = entries[0]?.isIntersecting ?? false
      sync()
    })
    observer?.observe(element)
    sync()
    document.addEventListener('visibilitychange', sync)
    media.addEventListener('change', sync)
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame)
      document.removeEventListener('visibilitychange', sync)
      media.removeEventListener('change', sync)
      observer?.disconnect()
    }
  }, [])
  return <div ref={host} role="img" aria-label="创作助手" style={{ width: 88, height: 88 }} />
}
