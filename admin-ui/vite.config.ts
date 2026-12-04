import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import path from 'node:path'

const adminApi = process.env.ADMIN_API_URL || 'http://localhost:8080'

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: { '@': path.resolve(__dirname, './src') },
  },
  server: {
    port: Number(process.env.PORT || 8443),
    strictPort: true,
    // In Docker, Caddy serves the dashboard and the API on one origin; in dev, proxy to admin-api.
    proxy: { '/api': adminApi, '/auth': adminApi },
  },
})
