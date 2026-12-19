import type { Config } from 'tailwindcss'

export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        brand: 'var(--brand)',
        'brand-hover': 'var(--brand-hover)',
        'canvas-bg': 'var(--canvas-bg)',
        'node-bg': 'var(--canvas-node-bg)',
        'node-border': 'var(--canvas-node-border)',
        edge: 'var(--edge)',
        'controls-bg': 'var(--controls-bg)',
        'float-bg': 'var(--float-bg)',
        'body-bg': 'var(--body-bg)',
        't-primary': 'var(--text-primary)',
        't-secondary': 'var(--text-secondary)',
        't-tertiary': 'var(--text-tertiary)',
      },
      borderRadius: {
        node: 'var(--radius-node)',
        toolbar: 'var(--radius-toolbar)',
        btn: 'var(--radius-button)',
      },
      fontSize: { base: 'var(--base-size)' },
    },
  },
  plugins: [],
} satisfies Config
