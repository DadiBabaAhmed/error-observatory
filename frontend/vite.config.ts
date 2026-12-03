import { defineConfig } from 'vite';

export default defineConfig({
  // Relative asset URLs: the same build works at / and under /app/ behind Caddy.
  base: './',
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://localhost:3000',
      '/debug': 'http://localhost:3000',
      // Alloy faro.receiver, published on loopback by docker-compose.override.yml
      '/collect': 'http://localhost:12347',
    },
  },
});
