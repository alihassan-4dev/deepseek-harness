/**
 * The EXACT 38 tools your dsh web gave the AI on 2026-11-24 (taken from the
 * session log's request header), each with the answer our plugin must give.
 * Every tool is accounted for: none can slip through unnoticed.
 */
import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { registerValydApproval } from '../src/index.ts'
import type { ValydClient } from '../src/valyd-client.ts'

type Expected = 'runs' | 'valyd' | 'refused'

const LIVE_TOOLS: Record<string, Expected> = {
  // Read-only or the agent's own planning: run with no scan
  ask_user_question: 'runs',
  cordis_inspect: 'runs',
  create_goal: 'runs',
  get_goal: 'runs',
  glob: 'runs',
  grep: 'runs',
  job_list: 'runs',
  job_output: 'runs',
  list_agents: 'runs',
  list_subagent_models: 'runs',
  present: 'runs',
  read: 'runs',
  read_image: 'runs',
  schedule_list: 'runs',
  schedule_view: 'runs',
  skill: 'runs',
  todo_write: 'runs',
  update_goal: 'runs',
  wait_agent: 'runs',
  // Changes something, leaves the machine, or starts more work: face scan
  edit: 'valyd',
  job_kill: 'valyd',
  list_mcp_resource_templates: 'valyd',
  list_mcp_resources: 'valyd',
  plugin_manager: 'valyd',
  pwsh: 'valyd',
  read_mcp_resource: 'valyd',
  schedule_create: 'valyd',
  schedule_edit: 'valyd',
  send_message: 'valyd',
  subagent: 'valyd',
  subagent_fork: 'valyd',
  web_fetch: 'valyd',
  web_search: 'valyd',
  workflow: 'valyd',
  write: 'valyd',
  // Valyd's own tools: only this plugin may use them
  mcp__valyd__fill_form: 'refused',
  mcp__valyd__verification_request: 'refused',
  mcp__valyd__verification_status: 'refused',
}

async function decisionFor(tool: string) {
  const prompts: unknown[] = []
  const client: ValydClient = {
    async request(input) { prompts.push(input); return { sessionId: 'vs-1' } },
    async status() { return 'APPROVED' },
  }
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin({ apply: (c: Context) => registerValydApproval(c, { client, intervalMs: 1, timeoutMs: 1000 }) })
  const decision = await (ctx as any).waterfall('tools/pre-execute',
    { name: tool, arguments: {}, callId: 'c1', signal: new AbortController().signal },
    () => Promise.resolve({ kind: 'allow' }))
  return decision.kind === 'allow' ? 'runs' : decision.kind === 'ask' ? 'valyd' : 'refused'
}

describe('every tool in the live dsh web tool list', () => {
  it('covers all 38 tools', () => {
    expect(Object.keys(LIVE_TOOLS)).toHaveLength(38)
  })

  it.each(Object.entries(LIVE_TOOLS))('%s → %s', async (tool, expected) => {
    expect(await decisionFor(tool)).toBe(expected)
  })
})
