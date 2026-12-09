import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

// This folder is NOT a pnpm workspace package, so tests borrow dsh's own copies.
// The plugin itself imports nothing from dsh at runtime (only `import type`).
const repo = (path: string): string => fileURLToPath(new URL(`../${path}`, import.meta.url))

// The real-dsh integration test uses dsh's tool pipeline and approval service.
// Resolve them the way dsh's own core/tools tests do, from that package.
const fromDshTools = createRequire(repo('packages/core/tools/package.json'))
const fromCli = createRequire(repo('apps/cli/package.json'))
const DSH_PACKAGES = [
  'dsh-tools', 'dsh-tool-testkit', 'dsh-tool-registry-native', 'dsh-brand', 'dsh-llm', 'dsh-session',
  'dsh-session-store', 'dsh-session-data-persisted', 'dsh-agent-loop-testkit',
  'dsh-session-projection', 'dsh-system-prompt', 'dsh-agent', 'dsh-agent-loop', 'dsh-user-approval',
]
// Exact matches only: `@deepseek-ai/dsh-tools/pipeline` etc. must keep resolving
// normally from inside dsh's own packages.
const dshAliases = DSH_PACKAGES.map((name) => {
  const id = `@deepseek-ai/${name}`
  let path: string
  try { path = fromDshTools.resolve(id) } catch { path = fromCli.resolve(id) }
  return { find: new RegExp(`^${id.replace('/', '\\/')}$`), replacement: path }
})

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@deepseek-ai\/cordis$/, replacement: repo('vendor/cordis/lib/index.js') },
      ...dshAliases,
    ],
  },
  test: {
    include: ['tests/**/*.spec.ts'],
  },
})
