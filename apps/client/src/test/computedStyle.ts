import { vi } from 'vitest'

const SEMANTIC_VALUES: Record<string, (root: CSSStyleDeclaration) => string> = {
  '--field-bg': (root) => root.getPropertyValue('--body-bg').trim() || '#0d1114',
  '--dialog-bg': (root) => root.getPropertyValue('--float-bg').trim() || '#191e22',
  '--z-overlay': () => '90',
  '--z-modal': () => '80',
  '--z-toast': () => '100',
  '--fs-dialog-title': () => '18px',
}

export function installComputedStyleVariables() {
  const nativeGetComputedStyle = window.getComputedStyle.bind(window)

  function resolve(value: string): string {
    const match = /^var\(\s*(--[\w-]+)\s*(?:,\s*(.+))?\)$/.exec(value.trim())
    if (!match) return value
    const [, name, fallback] = match
    const root = nativeGetComputedStyle(document.documentElement)
    const runtime = root.getPropertyValue(name).trim()
    if (runtime) return resolve(runtime)
    if (SEMANTIC_VALUES[name]) return SEMANTIC_VALUES[name](root)
    return fallback ? resolve(fallback) : value
  }

  vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => {
    const styles = nativeGetComputedStyle(element, pseudo)
    return new Proxy(styles, {
      get(target, property) {
        const value = Reflect.get(target, property, target)
        if (typeof value === 'function') return value.bind(target)
        if (typeof value !== 'string') return value
        if (property === 'backgroundColor') {
          const declared = (element as HTMLElement).style.getPropertyValue('background')
          return resolve(declared || value)
        }
        return resolve(value)
      },
    })
  })
}
