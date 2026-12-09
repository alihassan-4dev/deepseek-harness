import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import * as plugin from '../src/index.ts'
import { registerValydApproval, type ValydApprovalOptions } from '../src/index.ts'
import type { ValydClient, ValydStatus, VerificationInput } from '../src/valyd-client.ts'

/** A fake Valyd: records every prompt it would send to the phone, answers status from a script. */
function fakeValyd(...statuses: ValydStatus[]) {
  const prompts: VerificationInput[] = []
  const client: ValydClient = {
    async request(input) {
      prompts.push(input)
      return { sessionId: `vs-${prompts.length}` }
    },
    async status() {
      return statuses.length > 1 ? statuses.shift()! : statuses[0]!
    },
  }
  return { client, prompts }
}

async function mount(client: ValydClient, overrides: Partial<ValydApprovalOptions> = {}) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin({
    apply: (c: Context) => registerValydApproval(c, { client, intervalMs: 1, timeoutMs: 1000, ...overrides }),
  })
  return ctx
}

/** What dsh's tool pipeline does before running a tool: the `tools/pre-execute` waterfall. */
function preExecute(ctx: Context, name: string, args: unknown, callId = 'call-1') {
  const exec = { name, arguments: args, callId, signal: new AbortController().signal }
  return (ctx as any).waterfall('tools/pre-execute', exec, () => Promise.resolve({ kind: 'allow' }))
}

/** What `ctx.approval.request()` does: the `approval/request` waterfall. `'ui-card'` = the normal answerer. */
function askApproval(ctx: Context, request: { toolName: string; callId?: string; reason?: string; signal?: AbortSignal }) {
  return (ctx as any).waterfall('approval/request', request, () => Promise.resolve('ui-card'))
}

describe('valyd-approval plugin', () => {
  it('sends a dangerous shell command to Valyd and allows it once when the user approves', async () => {
    const valyd = fakeValyd('PENDING', 'APPROVED')
    const ctx = await mount(valyd.client)

    const gate = await preExecute(ctx, 'pwsh', { command: 'Remove-Item -Recurse -Force C:\\prod' })
    expect(gate).toMatchObject({ kind: 'ask' })

    const outcome = await askApproval(ctx, { toolName: 'pwsh', callId: 'call-1', reason: gate.reason })

    expect(outcome).toBe('allowed-once')
    expect(valyd.prompts).toEqual([{
      actionType: 'update',
      title: 'dsh wants to run pwsh',
      description: expect.stringContaining('Remove-Item -Recurse -Force C:\\prod'),
    }])
  })

  it('leaves non-command tools alone: no ask, no Valyd prompt', async () => {
    const valyd = fakeValyd('APPROVED')
    const ctx = await mount(valyd.client)

    expect(await preExecute(ctx, 'read', { path: String.raw`C:\prod\a.txt` })).toEqual({ kind: 'allow' })
    expect(await preExecute(ctx, 'glob', { pattern: '*.md' })).toEqual({ kind: 'allow' })
    expect(valyd.prompts).toHaveLength(0)
  })

  it.each([
    ['DECLINED', 'rejected'],
    ['DENIED', 'rejected'],
    ['EXPIRED', 'rejected'],
  ] as const)('maps Valyd %s to %s', async (status, outcome) => {
    const ctx = await mount(fakeValyd('PENDING', status).client)
    await preExecute(ctx, 'bash', { command: 'git push --force origin main' })

    expect(await askApproval(ctx, { toolName: 'bash', callId: 'call-1' })).toBe(outcome)
  })

  it('fails closed to unavailable when Valyd cannot be reached', async () => {
    const broken: ValydClient = {
      request: async () => { throw new Error('network down') },
      status: async () => 'APPROVED',
    }
    const ctx = await mount(broken)
    await preExecute(ctx, 'pwsh', { command: 'Remove-Item -Recurse x' })

    expect(await askApproval(ctx, { toolName: 'pwsh', callId: 'call-1' })).toBe('unavailable')
  })

  it('fails closed to unavailable when a status check breaks mid-wait', async () => {
    const flaky: ValydClient = {
      request: async () => ({ sessionId: 'vs-1' }),
      status: async () => { throw new Error('HTTP 500') },
    }
    const ctx = await mount(flaky)

    expect(await askApproval(ctx, { toolName: 'pwsh' })).toBe('unavailable')
  })

  it('rejects when nobody scans before our own timeout', async () => {
    const ctx = await mount(fakeValyd('PENDING').client, { timeoutMs: 5 })

    expect(await askApproval(ctx, { toolName: 'pwsh' })).toBe('rejected')
  })

  it('returns cancelled when the user stops the turn while waiting', async () => {
    const stop = new AbortController()
    const valyd: ValydClient = {
      request: async () => ({ sessionId: 'vs-1' }),
      status: async () => { stop.abort(); return 'PENDING' },
    }
    const ctx = await mount(valyd, { intervalMs: 60_000 })

    expect(await askApproval(ctx, { toolName: 'pwsh', signal: stop.signal })).toBe('cancelled')
  })

  it('sends unmarked approvals (e.g. sandbox escalations) to Valyd by default, using their reason', async () => {
    const valyd = fakeValyd('APPROVED')
    const ctx = await mount(valyd.client)

    const outcome = await askApproval(ctx, { toolName: 'pwsh', callId: 'call-9', reason: 'escalate sandbox to danger-full-access: needs C:\\Windows' })

    expect(outcome).toBe('allowed-once')
    expect(valyd.prompts[0]).toMatchObject({ actionType: 'escalation', description: expect.stringContaining('escalate sandbox') })
  })

  it("passes unmarked approvals to the normal answerer when unmarked is 'next'", async () => {
    const valyd = fakeValyd('APPROVED')
    const ctx = await mount(valyd.client, { unmarked: 'next' })

    expect(await askApproval(ctx, { toolName: 'pwsh', callId: 'call-9', reason: 'escalate sandbox' })).toBe('ui-card')
    expect(valyd.prompts).toHaveLength(0)
  })

  it('respects an earlier deny from another policy and does not ask Valyd', async () => {
    const valyd = fakeValyd('APPROVED')
    const ctx = await mount(valyd.client)
    ;(ctx as any).on('tools/pre-execute', async () => ({ kind: 'deny', reason: 'blocked by company policy' }))

    expect(await preExecute(ctx, 'pwsh', { command: 'Remove-Item -Recurse x' })).toEqual({ kind: 'deny', reason: 'blocked by company policy' })
    expect(valyd.prompts).toHaveLength(0)
  })

  it('masks secrets and shortens the command before it leaves the machine', async () => {
    const valyd = fakeValyd('APPROVED')
    const ctx = await mount(valyd.client)
    const secret = 'ghp_' + 'a'.repeat(40)
    await preExecute(ctx, 'bash', { command: `git push https://${secret}@github.com/x/y.git --force && echo ${'z '.repeat(400)}` })

    await askApproval(ctx, { toolName: 'bash', callId: 'call-1' })

    const description = valyd.prompts[0]!.description
    expect(description).not.toContain(secret)
    expect(description).toContain('***')
    expect(description.length).toBeLessThanOrEqual(300)
  })
})

/** A JWT-shaped token with the given claims (unsigned: Valyd checks the signature, not us). */
function jwt(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${part({ alg: 'RS256' })}.${part(claims)}.${'s'.repeat(43)}`
}

const GOOD = { iss: 'https://idp.valyd.work', aud: 'https://mcp.valyd.work', scope: 'openid mcp', exp: Date.now() / 1000 + 3600 }

describe('the plugin as dsh loads it (apply + Config)', () => {
  async function load(token: string | undefined) {
    const env = `VALYD_TEST_TOKEN_${Math.random().toString(36).slice(2)}`
    if (token !== undefined) vi.stubEnv(env, token)
    const fetch = vi.fn(async () => new Response(null, { status: 500 }))
    vi.stubGlobal('fetch', fetch)
    onTestFinished(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(plugin as any, { source: 'env', tokenEnv: env })
    return { ctx, fetch }
  }

  it.each([
    ['no token at all', undefined],
    ['a token that is not a JWT', 'not-a-jwt-but-long-enough-to-look-like-one'],
    ['an expired token', jwt({ ...GOOD, exp: Date.now() / 1000 - 60 })],
    ['a token for another audience', jwt({ ...GOOD, aud: 'https://evil.example' })],
    ['a token without the mcp scope', jwt({ ...GOOD, scope: 'openid' })],
  ])('fails closed with %s, before any network call', async (_name, token) => {
    const { ctx, fetch } = await load(token)

    expect(await askApproval(ctx, { toolName: 'pwsh', reason: 'escalate' })).toBe('unavailable')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('calls Valyd with a good token', async () => {
    const { ctx, fetch } = await load(jwt(GOOD))

    // The fake network answers HTTP 500, so the outcome is still a closed `unavailable` —
    // what matters here is that a valid token reaches the Valyd endpoint.
    expect(await askApproval(ctx, { toolName: 'pwsh', reason: 'escalate' })).toBe('unavailable')
    expect(fetch).toHaveBeenCalledWith('https://mcp.valyd.work/verification/mcp', expect.anything())
  })

  it('rejects bad config loudly at load time', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())

    await expect(Promise.resolve(ctx.plugin(plugin as any, { unmarked: 'sometimes' }))).rejects.toThrow()
  })
})

describe("default mode: Valyd through dsh's own MCP sign-in (source: 'dsh-mcp')", () => {
  /** Fakes of the three dsh services the plugin uses, as real Cordis services. */
  function fakeDsh(tools: Record<string, (args: any) => unknown> = {}) {
    const servers: Array<{ name: string; entry: any }> = []
    const accounts: any[] = []
    class FakeMcpManager extends Service {
      constructor(ctx: Context) { super(ctx, 'mcpManager') }
      register(name: string, entry: unknown) { servers.push({ name, entry }); return () => {} }
    }
    class FakeMcpAccounts extends Service {
      constructor(ctx: Context) { super(ctx, 'mcpAccounts') }
      register(account: unknown) { accounts.push(account); return () => {} }
    }
    class FakeTools extends Service {
      constructor(ctx: Context) { super(ctx, 'tools') }
      get(name: string) {
        const run = tools[name]
        return run && { execute: async (args: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(run(args)) }] }) }
      }
    }
    return { servers, accounts, services: [FakeMcpManager, FakeMcpAccounts, FakeTools] }
  }

  async function load(dsh: ReturnType<typeof fakeDsh>, config: Record<string, unknown> = {}) {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    for (const service of dsh.services) await ctx.plugin(service)
    await ctx.plugin(plugin as any, { pollIntervalMs: 500, ...config })
    return ctx
  }

  it('registers Valyd with the MCP manager, with OAuth sign-in handled by dsh', async () => {
    const dsh = fakeDsh()
    await load(dsh)

    expect(dsh.servers).toEqual([{
      name: 'valyd',
      entry: {
        transport: 'streamable-http',
        url: 'https://mcp.valyd.work/verification/mcp',
        oauth: { credentialKey: 'mcp-client/valyd-approval' },
      },
    }])
  })

  it('adds a Connect account on the Plugins page for this package', async () => {
    const dsh = fakeDsh()
    await load(dsh)

    expect(dsh.accounts).toEqual([expect.objectContaining({
      server: 'valyd',
      packageName: '@local/dsh-valyd-approval',
      copy: expect.objectContaining({ connect: expect.anything(), title: expect.anything() }),
    })])
  })

  it("asks Valyd through dsh's MCP tools and allows once when approved", async () => {
    const prompts: unknown[] = []
    const dsh = fakeDsh({
      mcp__valyd__verification_request: (args) => { prompts.push(args); return { valyd_session_id: 'vs-1', status: 'PENDING' } },
      mcp__valyd__verification_status: () => ({ status: 'APPROVED' }),
    })
    const ctx = await load(dsh)

    expect(await askApproval(ctx, { toolName: 'pwsh', reason: 'escalate sandbox' })).toBe('allowed-once')
    expect(prompts).toEqual([expect.objectContaining({ action_type: 'escalation', title: 'dsh wants to run pwsh' })])
  })

  it('fails closed to unavailable when Valyd is not connected yet (no MCP tools)', async () => {
    const ctx = await load(fakeDsh())

    expect(await askApproval(ctx, { toolName: 'pwsh', reason: 'escalate sandbox' })).toBe('unavailable')
  })
})

describe('Valyd tools are only for this plugin', () => {
  it('refuses mcp__valyd__* calls from the AI, without asking Valyd', async () => {
    const valyd = fakeValyd('APPROVED')
    const ctx = await mount(valyd.client)

    const gate = await preExecute(ctx, 'mcp__valyd__verification_request', { action_type: 'delete', title: 't', description: 'd' })

    expect(gate).toMatchObject({ kind: 'deny', reason: expect.stringMatching(/only.*approval/i) })
    expect(valyd.prompts).toHaveLength(0)
  })
})

describe('clear message when Valyd is not connected', () => {
  it('blocks a risky call with "Connect Valyd" instructions instead of asking', async () => {
    const valyd = fakeValyd('APPROVED')
    const ctx = await mount(valyd.client, { isConnected: () => false })

    const gate = await preExecute(ctx, 'pwsh', { command: 'Remove-Item x' })

    expect(gate).toMatchObject({ kind: 'deny', reason: expect.stringContaining('Connect Valyd') })
    expect(valyd.prompts).toHaveLength(0)
  })

  it('asks normally when Valyd is connected', async () => {
    const ctx = await mount(fakeValyd('APPROVED').client, { isConnected: () => true })

    expect(await preExecute(ctx, 'pwsh', { command: 'Remove-Item x' })).toMatchObject({ kind: 'ask' })
  })
})

describe('default-deny: every tool asks Valyd unless it is on the safe list', () => {
  // No guessing from command text: the TOOL decides. These all change something,
  // leave the machine, or are unknown — so they ask, whatever their arguments say.
  it.each([
    ['pwsh', { command: 'Get-ChildItem' }],
    ['pwsh', { command: "Set-Content notes.md ''" }],
    ['bash', { command: 'git status' }],
    ['terminal_send', { sessionId: 't1', text: 'ls' }],
    ['write', { file_path: 'brand-new.md', content: 'hello' }],
    ['edit', { file_path: 'a.md', old_string: 'a', new_string: 'b' }],
    ['apply_patch', { input: '*** Begin Patch\n*** Update File: a.md\n@@\n-a\n+b\n*** End Patch' }],
    ['plugin_manager', { action: 'list_bundles' }],
    ['schedule_create', { prompt: 'x' }],
    ['web_fetch', { url: 'https://example.com/?q=secret' }],
    ['web_search', { query: 'my company secrets' }],
    ['run_code', { code: "require('fs').rmSync('.', { recursive: true })" }],
    ['mcp__github__delete_repository', { repo: 'x' }],
    ['some_tool_added_tomorrow', {}],
  ])('%s asks Valyd', async (tool, args) => {
    const valyd = fakeValyd('APPROVED')
    const ctx = await mount(valyd.client)

    expect(await preExecute(ctx, tool, args)).toMatchObject({ kind: 'ask' })
    expect(await askApproval(ctx, { toolName: tool, callId: 'call-1' })).toBe('allowed-once')
    expect(valyd.prompts[0]).toMatchObject({ actionType: 'update', title: `dsh wants to run ${tool}` })
  })

  it.each([
    ['read', { file_path: 'a.md' }],
    ['glob', { pattern: '*.md' }],
    ['grep', { pattern: 'x' }],
    ['lsp', { operation: 'hover', file_path: 'a.ts', line: 1, character: 1 }],
    ['skill', { name: 'x' }],
    ['todo_write', { todos: [] }],
    ['ask_user_question', { questions: [] }],
    ['cordis_inspect_query', {}],
  ])('%s is on the safe list and runs without a face scan', async (tool, args) => {
    const valyd = fakeValyd('APPROVED')
    const ctx = await mount(valyd.client)

    expect(await preExecute(ctx, tool, args)).toEqual({ kind: 'allow' })
    expect(valyd.prompts).toHaveLength(0)
  })

  it('the phone shows the tool and its arguments, secrets masked', async () => {
    const valyd = fakeValyd('APPROVED')
    const ctx = await mount(valyd.client)
    const secret = 'sk-' + 'b'.repeat(40)

    await preExecute(ctx, 'write', { file_path: 'docker.md', content: `token=${secret}` })
    await askApproval(ctx, { toolName: 'write', callId: 'call-1' })

    expect(valyd.prompts[0]!.description).toContain('docker.md')
    expect(valyd.prompts[0]!.description).not.toContain(secret)
  })

  it('the safe list can be replaced in config (here: nothing is safe, even read asks)', async () => {
    const valyd = fakeValyd('APPROVED')
    const ctx = await mount(valyd.client, { safeTools: [] })

    expect(await preExecute(ctx, 'read', { file_path: 'a.md' })).toMatchObject({ kind: 'ask' })
  })
})
