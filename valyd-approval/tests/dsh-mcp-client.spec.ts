import { describe, expect, it } from 'vitest'
import { createDshMcpClient, type McpTool } from '../src/dsh-mcp-client.ts'

/** What dsh's MCP client returns from a tool's `execute`: an MCP CallToolResult. */
const reply = (value: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] })

/** A fake dsh tool registry holding the two Valyd MCP tools under `mcp__valyd__*`. */
function fakeTools(tools: Record<string, (args: Record<string, unknown>) => unknown>) {
  const calls: Array<{ name: string; args: unknown; signal: AbortSignal }> = []
  const getTool = (name: string): McpTool | undefined => {
    const raw = name.replace(/^mcp__valyd__/, '')
    const tool = tools[raw]
    if (!name.startsWith('mcp__valyd__') || !tool) return undefined
    return {
      execute: async (args, exec) => {
        calls.push({ name, args, signal: exec.signal })
        return tool(args as Record<string, unknown>)
      },
    }
  }
  return { getTool, calls }
}

describe('createDshMcpClient (Valyd through dsh\'s own MCP connection)', () => {
  it('requests a verification through mcp__valyd__verification_request', async () => {
    const tools = fakeTools({ verification_request: () => reply({ valyd_session_id: 'vs-1', status: 'PENDING' }) })
    const client = createDshMcpClient({ serverName: 'valyd', getTool: tools.getTool })

    expect(await client.request({ actionType: 'delete', title: 't', description: 'd' })).toEqual({ sessionId: 'vs-1' })
    expect(tools.calls).toEqual([{
      name: 'mcp__valyd__verification_request',
      args: { action_type: 'delete', title: 't', description: 'd' },
      signal: expect.any(AbortSignal),
    }])
  })

  it('reads the status through mcp__valyd__verification_status, preferring structured content', async () => {
    const tools = fakeTools({
      verification_status: args => ({ structuredContent: { status: 'APPROVED', echo: args['valyd_session_id'] }, content: [] }),
    })
    const client = createDshMcpClient({ serverName: 'valyd', getTool: tools.getTool })

    expect(await client.status('vs-9')).toBe('APPROVED')
    expect(tools.calls[0]?.args).toEqual({ valyd_session_id: 'vs-9' })
  })

  it('passes the stop signal to dsh so a stopped turn cancels the MCP call', async () => {
    const tools = fakeTools({ verification_status: () => reply({ status: 'PENDING' }) })
    const client = createDshMcpClient({ serverName: 'valyd', getTool: tools.getTool })
    const stop = new AbortController()

    await client.status('vs-1', stop.signal)

    expect(tools.calls[0]?.signal).toBe(stop.signal)
  })

  it('throws "not connected" when the Valyd MCP tools are not registered (not signed in yet)', async () => {
    const client = createDshMcpClient({ serverName: 'valyd', getTool: () => undefined })

    await expect(client.status('vs-1')).rejects.toThrow(/not connected/)
  })

  it.each([
    ['a Valyd error object', () => reply({ status: 'error', message: 'secret-body' }), /Valyd error/],
    ['an unknown status', () => reply({ status: 'MAYBE' }), /unknown status/],
    ['a reply without JSON', () => ({ content: [{ type: 'text', text: 'secret-body' }] }), /not valid JSON/],
  ])('throws a safe error on %s', async (_name, result, message) => {
    const client = createDshMcpClient({ serverName: 'valyd', getTool: fakeTools({ verification_status: result }).getTool })

    const error = await client.status('vs-1').then(() => undefined, (e: unknown) => e as Error)

    expect(error?.message).toMatch(message)
    expect(error?.message).not.toContain('secret-body')
  })
})
