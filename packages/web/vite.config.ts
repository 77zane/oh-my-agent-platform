import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { resolve } from 'node:path'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@': resolve(__dirname, './src'),
    },
  },
  server: {
    port: 5173,
    proxy: {
      // API 端口经 API_PORT 覆盖（本机 4000 被 xray 代理占用，默认改 4100）
      '/api': `http://127.0.0.1:${process.env.API_PORT ?? '4100'}`,
    },
  },
})
