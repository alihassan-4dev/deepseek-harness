/**
 * Plugin config, validated without dependencies.
 *
 * Cordis only needs `Config['~standard'].validate` (the Standard Schema
 * interface), so this plugin can be installed as a linked folder, which cannot
 * resolve dsh's own `@deepseek-ai/schemastery`. Bad config fails loudly at load.
 */
import { SAFE_TOOLS } from './policy.ts'

export interface Config {
  /**
   * Where the Valyd login comes from:
   *  - `dsh-mcp` (default): dsh's MCP manager connects to Valyd and runs the
   *    OAuth sign-in ("Connect" on the Plugins page); dsh stores and refreshes it.
   *  - `env`: a raw access token in an env var (quick tests only; lasts 15 min).
   */
  source: 'dsh-mcp' | 'env'
  /** Valyd's MCP endpoint. */
  endpoint: string
  /** `dsh-mcp`: the server name, so tools are `mcp__<serverName>__*`. */
  serverName: string
  /** `dsh-mcp`: where dsh stores the OAuth grant; must start with `mcp-client/`. */
  credentialKey: string
  /** `env`: the env var holding a user OAuth access token. */
  tokenEnv: string
  pollIntervalMs: number
  timeoutMs: number
  unmarked: 'valyd' | 'next'
  /** Tools that run WITHOUT a face scan. Everything else asks (default-deny). */
  safeTools: string[]
}

export const DEFAULTS: Config = {
  source: 'dsh-mcp',
  endpoint: 'https://mcp.valyd.work/verification/mcp',
  serverName: 'valyd',
  credentialKey: 'mcp-client/valyd-approval',
  tokenEnv: 'VALYD_TOKEN',
  pollIntervalMs: 2000,
  timeoutMs: 5 * 60_000,
  unmarked: 'valyd',
  safeTools: [...SAFE_TOOLS],
}

/** Merge `input` over the defaults; throw on any invalid field. */
export function parseConfig(input: unknown): Config {
  const raw = (input ?? {}) as Record<string, unknown>
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('config must be an object')
  const known = new Set(Object.keys(DEFAULTS))
  for (const key of Object.keys(raw)) if (!known.has(key)) throw new Error(`unknown config field "${key}"`)
  const config = { ...DEFAULTS, ...raw } as Config

  const oneOf = (key: keyof Config, values: readonly string[]) => {
    if (!values.includes(config[key] as string)) throw new Error(`${key} must be one of ${values.join(', ')}`)
  }
  const text = (key: keyof Config) => {
    if (typeof config[key] !== 'string' || (config[key] as string).trim() === '') throw new Error(`${key} must be a non-empty string`)
  }
  const atLeast = (key: keyof Config, min: number) => {
    const value = config[key]
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min) throw new Error(`${key} must be an integer >= ${min}`)
  }
  oneOf('source', ['dsh-mcp', 'env'])
  oneOf('unmarked', ['valyd', 'next'])
  text('endpoint'); text('serverName'); text('credentialKey'); text('tokenEnv')
  if (!/^https:\/\//.test(config.endpoint)) throw new Error('endpoint must be an https:// URL')
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(config.serverName)) throw new Error('serverName must match [A-Za-z0-9_-]{1,32}')
  if (!config.credentialKey.startsWith('mcp-client/')) throw new Error('credentialKey must start with mcp-client/')
  atLeast('pollIntervalMs', 500)
  atLeast('timeoutMs', 1000)
  if (!Array.isArray(config.safeTools) || config.safeTools.some(name => typeof name !== 'string' || name.trim() === '')) {
    throw new Error('safeTools must be a list of tool names')
  }
  // Never let a config line exempt Valyd's own tools: the AI must not call them.
  if (config.safeTools.some(name => name.startsWith(`mcp__${config.serverName}__`))) {
    throw new Error(`safeTools cannot contain mcp__${config.serverName}__* (Valyd's own tools)`)
  }
  return config
}

/** The Standard Schema object Cordis calls to validate this plugin's config. */
export const ConfigSchema = {
  '~standard': {
    version: 1 as const,
    vendor: 'dsh-valyd-approval',
    validate(value: unknown) {
      try {
        return { value: parseConfig(value) }
      } catch (error) {
        return { issues: [{ message: error instanceof Error ? error.message : String(error) }] }
      }
    },
  },
}
