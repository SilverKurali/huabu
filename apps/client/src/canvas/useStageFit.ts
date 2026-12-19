import { useCallback, useEffect, useRef, useState } from 'react'

import { fitViewport, overlayRect, type Size } from './stageBox'

export interface StageFit {
  /** 量可用宽度的容器：它必须是**不随图片缩放**的整宽元素，否则会量到自己缩窄后的宽度 */
  frameRef: React.RefObject<HTMLDivElement | null>
  /** 图片/舞台的渲染尺寸；未算出时为 null，由 CSS 兜底 */
  fit: Size | null
  stageStyle: React.CSSProperties | undefined
  imgStyle: React.CSSProperties | undefined
  /** 覆盖层盒子（相对舞台）。舞台已缩到图片盒子，所以这里恒为 0,0,宽,高 */
  overlayStyle: React.CSSProperties | undefined
  onImgLoad: (event: React.SyntheticEvent<HTMLImageElement>) => void
  syncFit: () => void
}

/**
 * 图片舞台的「等比装入」状态。
 *
 * 三个弹窗（裁剪 / 标注 / 涂抹）共用：`<img>` 的 CSS 盒子、覆盖层盒子、指针换算的
 * 分母都取同一组数字，位图宽高比与 CSS 盒子宽高比因此天然一致。
 * 换窗口尺寸要重算（图片会跟着变大），所以挂了 `resize` 监听。
 */
export function useStageFit(cap: number): StageFit {
  const frameRef = useRef<HTMLDivElement | null>(null)
  const naturalRef = useRef<Size>({ width: 0, height: 0 })
  const [fit, setFit] = useState<Size | null>(null)

  const syncFit = useCallback(() => {
    const natural = naturalRef.current
    const available = frameRef.current?.getBoundingClientRect().width ?? 0
    if (!natural.width || !natural.height || !available) return
    const next = fitViewport(natural, { width: available, height: cap }, cap)
    setFit(next.width > 0 && next.height > 0 ? next : null)
  }, [cap])

  useEffect(() => {
    const onResize = () => syncFit()
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [syncFit])

  const onImgLoad = useCallback(
    (event: React.SyntheticEvent<HTMLImageElement>) => {
      const img = event.currentTarget
      naturalRef.current = { width: img.naturalWidth || 0, height: img.naturalHeight || 0 }
      syncFit()
    },
    [syncFit],
  )

  const stageStyle = fit ? { width: fit.width, height: fit.height } : undefined
  const imgStyle = fit ? { width: fit.width, height: fit.height } : undefined
  // 舞台盒子被设成 fit 盒子，覆盖层自然落在 0,0；仍显式算一遍，好让这条不变量可断言
  const overlay = fit ? overlayRect({ width: fit.width, height: fit.height }, fit) : null
  const overlayStyle = overlay
    ? {
        left: overlay.left,
        top: overlay.top,
        width: overlay.width,
        height: overlay.height,
      }
    : undefined

  return { frameRef, fit, stageStyle, imgStyle, overlayStyle, onImgLoad, syncFit }
}
