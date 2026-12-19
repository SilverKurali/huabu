import fs from 'node:fs'
import path from 'node:path'

import react from '@vitejs/plugin-react'
import { defineConfig } from 'vitest/config'

import {
  buildInfoPlugin,
  collectBuildInfo,
  serializeBuildInfo,
} from '../../scripts/build-info.mjs'

// 构建期算一次并注入 bundle：后台被旧构建顶替时，页面上这行就是证据。
// 无 .git（客户包、镜像构建上下文）时 revision/dirty 为 null —— 显示"未知"，
// 不拿后端 /api/health 的 revision 冒充后台自己的。
const buildInfo = collectBuildInfo({
  root: path.resolve(__dirname, '../..'),
  version: (JSON.parse(fs.readFileSync(path.resolve(__dirname, 'package.json'), 'utf8')) as {
    version: string
  }).version,
})

// 生产环境下由后端在 /admin 路径托管，开发时仍走独立 dev server。
// tsconfig 声明了 @/* 别名，这里必须补上 resolve.alias，否则构建时才报错（附录 A29）。
export default defineConfig(({ command }) => ({
  define: {
    __BUILD_INFO__: serializeBuildInfo(buildInfo),
  },
  base: command === 'build' ? '/admin/' : './',
  plugins: [react(), buildInfoPlugin(buildInfo)],
  resolve: { alias: { '@': path.resolve(__dirname, 'src') } },
  server: { port: 5174, strictPort: true },
  build: { outDir: 'dist' },
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    css: false,
    // 页面测试会渲染 antd 表格与抽屉，默认 5s 偶尔不够
    testTimeout: 15000,
  },
}))
