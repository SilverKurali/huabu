import { create } from 'zustand'

/**
 * 节点图解弹窗的全局开关。
 *
 * 为什么放全局 store 而不是一路传 props：入口有三处且埋得很深（Dock 的添加
 * 菜单、侧边 AI 面板的欢迎区、引导末步提示），而弹窗只在 CanvasPage 挂载
 * 一次。模块级 zustand 让三处入口都 `useNodeGuide.getState().show()`，
 * 不惊动任何中间组件的渲染。
 */
export const useNodeGuide = create<{
  open: boolean
  show: () => void
  close: () => void
}>((set) => ({
  open: false,
  show: () => set({ open: true }),
  close: () => set({ open: false }),
}))
