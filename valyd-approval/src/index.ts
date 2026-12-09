/**
 * Valyd face-scan approvals for dsh, default-deny.
 *
 * Two listeners, no changes to dsh itself:
 *  1. `tools/pre-execute`: the gate. Every tool call NOT on the safe list gets
 *     `{ kind: 'ask' }` (see policy.ts), and we remember its call id.
 *  2. `approval/request`: the answerer, placed FIRST in the chain. It sends the
 *     question to the user's phone and waits for the face scan.
 */
import type { Context } from '@deepseek-ai/cordis'
import { ConfigSchema, type Config as PluginConfig } from './config.ts'
import { ACCOUNT_COPY } from './account-copy.ts'
import { createDshMcpClient, type McpTool } from './dsh-mcp-client.ts'
import { gate, SAFE_TOOLS, summarize, type Gate } from './policy.ts'
import { checkToken } from './token.ts'
import { createValydClient, type ValydClient, type VerificationInput } from './valyd-client.ts'
import { waitForDecision } from './wait.ts'

export const name = 'valyd-approval'
/** npm name of this package: the Plugins page shows the Connect section on its bundle. */
export const PACKAGE_NAME = '@local/dsh-valyd-approval'

export type Config = PluginConfig
/** Validated by Cordis at load: a bad field stops the plugin with a clear message. */
export const Config = ConfigSchema

/** The dsh services this plugin uses, typed structurally (no import of dsh packages). */
interface DshServices {
  mcpManager: { register(name: string, entry: unknown): () => void }
  mcpAccounts: { register(account: unknown): () => void }
  tools: { get(name: string): McpTool | undefined }
}

/** Entry point dsh calls when the plugin is listed in a cordis patch. */
export function apply(ctx: Context, config: Config): void {
  const dsh = ctx as unknown as Context & Partial<DshServices> & {
    inject(deps: string[], callback: (scope: Context & DshServices) => void): void
    get(name: 'tools'): DshServices['tools'] | undefined
  }
  let client: ValydClient
  let isConnected: (() => boolean) | undefined
  if (config.source === 'dsh-mcp') {
    // Connected = dsh registered Valyd's tools (signed in and reachable).
    isConnected = () => dsh.get('tools')?.get(`mcp__${config.serverName}__verification_request`) !== undefined
    // dsh owns the login: register Valyd as an OAuth MCP server, and show its
    // Connect button on the Plugins page. Without these services (e.g. headless),
    // nothing is registered and every gated call is blocked as "not connected".
    dsh.inject(['mcpManager'], (scope) => {
      scope.effect(() => scope.mcpManager.register(config.serverName, {
        transport: 'streamable-http',
        url: config.endpoint,
        oauth: { credentialKey: config.credentialKey },
      }), 'valyd-approval: Valyd MCP server')
    })
    dsh.inject(['mcpAccounts'], (scope) => {
      scope.effect(() => scope.mcpAccounts.register({
        server: config.serverName,
        packageName: PACKAGE_NAME,
        copy: ACCOUNT_COPY,
      }), 'valyd-approval: Plugins page account')
    })
    client = createDshMcpClient({ serverName: config.serverName, getTool: name => dsh.get('tools')?.get(name) })
  } else {
    // Read the token on every call, so a refreshed env value is picked up and
    // a missing or expired token fails that one approval (closed), not startup.
    client = createValydClient({
      endpoint: config.endpoint,
      getToken: async () => checkToken(process.env[config.tokenEnv]),
    })
  }
  registerValydApproval(ctx, {
    client,
    intervalMs: config.pollIntervalMs,
    timeoutMs: config.timeoutMs,
    unmarked: config.unmarked,
    safeTools: config.safeTools,
    reservedToolPrefix: `mcp__${config.serverName}__`,
    ...isConnected ? { isConnected } : {},
  })
}

/** dsh's approval vocabulary (packages/interaction/user-approval/src/types.ts). */
export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

/** The parts of a dsh `ToolExecution` this plugin reads. */
interface ToolCall {
  readonly name: string
  readonly arguments: unknown
  readonly callId: string
}

/** dsh's `PreToolDecision` (packages/core/tools/src/contracts.ts). */
type PreToolDecision =
  | { kind: 'allow' }
  | { kind: 'deny'; reason: string }
  | { kind: 'cancel' }
  | { kind: 'ask'; reason?: string }

/** The parts of a dsh `ApprovalRequest` this plugin reads. */
interface ApprovalRequest {
  readonly toolName: string
  readonly callId?: string
  readonly reason?: string
  readonly signal?: AbortSignal
}

export interface ValydApprovalOptions {
  client: ValydClient
  /** Pause between two status checks. */
  intervalMs: number
  /** Stop waiting for the face scan after this long. */
  timeoutMs: number
  /** Tools that run without a face scan. Everything else asks. Default: {@link SAFE_TOOLS}. */
  safeTools?: readonly string[]
  /**
   * Approval requests we did not raise ourselves (sandbox escalations, other
   * policies): `'valyd'` sends them to Valyd too (safe default); `'next'` hands
   * them to the next answerer.
   */
  unmarked?: 'valyd' | 'next'
  /**
   * Tools only this plugin may use (Valyd's own MCP tools). The AI is refused,
   * so it cannot send approval prompts to the phone by itself.
   */
  reservedToolPrefix?: string
  /**
   * Whether Valyd can be asked right now. When it says no, a gated call is
   * blocked with "Connect Valyd" instructions instead of a vague "unavailable".
   */
  isConnected?: () => boolean
}

const NOT_CONNECTED = 'Blocked: this action needs a Valyd face scan, but Valyd is not connected. '
  + 'Ask the user to open Plugins → Valyd approval → Connect Valyd, then try again. Do not work around this.'
const RESERVED = 'Valyd tools are only for the approval plugin: actions ask for a Valyd face scan automatically. Do not call them directly.'

/** Register both listeners on `ctx`. Exported so tests can pass a fake Valyd. */
export function registerValydApproval(ctx: Context, options: ValydApprovalOptions): void {
  const { client, intervalMs, timeoutMs, unmarked = 'valyd', reservedToolPrefix = 'mcp__valyd__', isConnected } = options
  const safeTools = new Set(options.safeTools ?? SAFE_TOOLS)
  /** Call ids our gate sent to approval, waiting for the answerer. */
  const gated = new Map<string, Gate>()

  ctx.on('tools/pre-execute' as any, async (call: ToolCall, next: () => Promise<PreToolDecision>) => {
    const decision = await next()
    if (decision.kind !== 'allow') return decision
    // Our own code calls Valyd's tools directly, never through this pipeline,
    // so anything arriving here came from the AI.
    if (call.name.startsWith(reservedToolPrefix)) return { kind: 'deny', reason: RESERVED }
    const needsScan = gate(call.name, call.arguments, safeTools)
    if (needsScan === undefined) return decision
    if (isConnected !== undefined && !isConnected()) return { kind: 'deny', reason: NOT_CONNECTED }
    gated.set(call.callId, needsScan)
    return { kind: 'ask', reason: `needs a Valyd face scan: ${needsScan.summary}` }
  })

  ctx.on('approval/request' as any, async (request: ApprovalRequest, next: () => Promise<ApprovalOutcome>) => {
    const mine = request.callId === undefined ? undefined : gated.get(request.callId)
    if (request.callId !== undefined) gated.delete(request.callId)
    if (mine === undefined && unmarked === 'next') return next()
    return askValyd(client, {
      actionType: mine?.actionType ?? 'escalation',
      title: `dsh wants to run ${request.toolName}`,
      description: mine?.summary ?? summarize(request.reason ?? `approve the ${request.toolName} tool call`),
    }, { intervalMs, timeoutMs, ...request.signal ? { signal: request.signal } : {} })
  }, { prepend: true })

  // Forget pending calls when the plugin is unloaded.
  ctx.effect(() => () => gated.clear())
}

/**
 * Send one prompt to the phone and wait for the answer. Fail closed: only
 * APPROVED grants; any error is `unavailable`, never a silent yes.
 */
async function askValyd(
  client: ValydClient,
  prompt: VerificationInput,
  wait: { intervalMs: number; timeoutMs: number; signal?: AbortSignal },
): Promise<ApprovalOutcome> {
  try {
    const { sessionId } = await client.request(prompt, wait.signal)
    const decision = await waitForDecision({ ...wait, check: () => client.status(sessionId, wait.signal) })
    switch (decision.kind) {
      case 'cancelled': return 'cancelled'
      case 'timeout': return 'rejected'
      case 'decided': return decision.status === 'APPROVED' ? 'allowed-once' : 'rejected'
    }
  } catch {
    // A fetch aborted by the stop button throws too — report it as the stop it was.
    return wait.signal?.aborted ? 'cancelled' : 'unavailable'
  }
}
