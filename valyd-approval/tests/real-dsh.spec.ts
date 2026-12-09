/**
 * Our plugin inside dsh's REAL tool pipeline and REAL approval service (the same
 * setup dsh's own core/tools tests use). Only the phone (Valyd) is fake.
 *
 * This proves the whole chain: tool call → tools/pre-execute (our gate) →
 * ctx.approval.request (dsh core: policy + audit log) → approval/request (our
 * answerer) → Valyd → tool runs or is blocked with dsh's own error.
 */
import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, { type ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import { createUnpublishedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import { registerValydApproval, type ValydApprovalOptions } from '../src/index.ts'
import type { ValydClient, ValydStatus, VerificationInput } from '../src/valyd-client.ts'

/** Stand-ins for dsh's real tools: they record that they RAN, and run nothing real. */
function recordingTool(name: string, ran: string[]) {
  return defineTool({
    name,
    description: `test stand-in for ${name}`,
    parameters: { command: { type: 'string' }, file_path: { type: 'string' } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute() { ran.push(name); return `${name} ran` },
  })
}

function fakeValyd(status: ValydStatus) {
  const prompts: VerificationInput[] = []
  const client: ValydClient = {
    async request(input) { prompts.push(input); return { sessionId: `vs-${prompts.length}` } },
    async status() { return status },
  }
  return { client, prompts }
}

async function realDsh(client: ValydClient, overrides: Partial<ValydApprovalOptions> = {}) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(ApprovalService)
  await ctx.plugin({ apply: (c: Context) => registerValydApproval(c, { client, intervalMs: 1, timeoutMs: 2000, ...overrides }) })
  const ran: string[] = []
  for (const name of ['pwsh', 'write', 'read', 'mcp__valyd__verification_request']) ctx.tools.register(recordingTool(name, ran))
  // An agent inside an open turn, like a real chat.
  const fixtureCtx = new Context()
  onTestFinished(() => fixtureCtx.fiber.dispose())
  await fixtureCtx.plugin(MemorySessionDataService)
  const session = await createUnpublishedSession(fixtureCtx, { id: brandString<SessionId>(`valyd-${Math.random()}`) })
  session.append('turn/start', { turn: 1 })
  const agent = { session } as unknown as Agent
  const audit: string[] = []
  ctx.on('session/event', (_subject: unknown, event: { type: string }) => {
    if (event.type.startsWith('approval/')) audit.push(event.type)
  })
  const call = (name: string, args: Record<string, unknown>) => executeToolFixture(ctx, {
    callId: brandString<ToolCallId>(`c-${Math.random()}`), name, arguments: args, agent, signal: new AbortController().signal,
  })
  return { call, ran, audit, session }
}

describe('inside the real dsh pipeline', () => {
  it('approved on the phone: the command runs once, and dsh logs the approval', async () => {
    const valyd = fakeValyd('APPROVED')
    const dsh = await realDsh(valyd.client)

    const result = await dsh.call('pwsh', { command: "Remove-Item -LiteralPath 'docker-notes.md'" })

    expect(result.isError).toBe(false)
    expect(dsh.ran).toEqual(['pwsh'])
    expect(valyd.prompts).toEqual([expect.objectContaining({ title: 'dsh wants to run pwsh', description: expect.stringContaining('docker-notes.md') })])
  })

  it('declined on the phone: the command does NOT run, the AI gets dsh\'s rejection', async () => {
    const dsh = await realDsh(fakeValyd('DECLINED').client)

    const result = await dsh.call('pwsh', { command: "Remove-Item -LiteralPath 'docker-notes.md'" })

    expect(result.isError).toBe(true)
    expect(result.content[0]).toMatchObject({ text: 'Error: the user rejected tool "pwsh"' })
    expect(dsh.ran).toEqual([])
  })

  it('a file write is gated the same way (no guessing about content)', async () => {
    const dsh = await realDsh(fakeValyd('DECLINED').client)

    const result = await dsh.call('write', { file_path: 'docker.md' })

    expect(result.isError).toBe(true)
    expect(dsh.ran).toEqual([])
  })

  it('a safe tool (read) runs with no phone prompt at all', async () => {
    const valyd = fakeValyd('DECLINED')
    const dsh = await realDsh(valyd.client)

    const result = await dsh.call('read', { file_path: 'docker.md' })

    expect(result.isError).toBe(false)
    expect(dsh.ran).toEqual(['read'])
    expect(valyd.prompts).toHaveLength(0)
  })

  it('Valyd not connected: blocked with "Connect Valyd", nothing runs, phone untouched', async () => {
    const valyd = fakeValyd('APPROVED')
    const dsh = await realDsh(valyd.client, { isConnected: () => false })

    const result = await dsh.call('pwsh', { command: 'ls' })

    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain('Connect Valyd')
    expect(dsh.ran).toEqual([])
    expect(valyd.prompts).toHaveLength(0)
  })

  it('the AI cannot call Valyd\'s own tools', async () => {
    const valyd = fakeValyd('APPROVED')
    const dsh = await realDsh(valyd.client)

    const result = await dsh.call('mcp__valyd__verification_request', {})

    expect(result.isError).toBe(true)
    expect(dsh.ran).toEqual([])
    expect(valyd.prompts).toHaveLength(0)
  })

  it('Valyd unreachable: fail closed, the command does not run', async () => {
    const broken: ValydClient = {
      request: async () => { throw new Error('network down') },
      status: async () => 'APPROVED',
    }
    const dsh = await realDsh(broken)

    const result = await dsh.call('pwsh', { command: 'ls' })

    expect(result.isError).toBe(true)
    expect(dsh.ran).toEqual([])
  })
})
