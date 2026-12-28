import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

/**
 * Cloudflare Web Analytics, if the build has a site's token: only https://geniq.021forge.com has, whose action sets it
 * (docs/design/browser-generator.md, "Visits"). The token is no secret, it is in the page.
 */
const countVisits = {
  name: 'count-visits',
  transformIndexHtml: () => {
    const token = process.env.VITE_WEB_ANALYTICS_TOKEN
    if (!token) return []
    const attrs = { type: 'module', src: 'https://static.cloudflareinsights.com/beacon.min.js', 'data-cf-beacon': JSON.stringify({ token }) }
    return [{ tag: 'script', attrs, injectTo: 'body' as const }]
  },
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), countVisits],
  test: {
    include: ['src/**/*.test.ts', 'scripts/**/*.test.mjs'],
    environment: 'node',
  },
})
