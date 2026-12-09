import { describe, expect, it } from 'vitest'
import { createValydClient } from '../src/valyd-client.ts'

const ENDPOINT = 'https://mcp.valyd.example/verification/mcp'

interface Seen {
  method: string
  params: unknown
  headers: Record<string, string>
}

type ToolReply = (args: Record<string, unknown>) => unknown

/**
 * A fake Valyd MCP server behind `fetch`. It speaks just enough Streamable HTTP:
 * `initialize` (gives a session id), `notifications/initialized` (202), and
 * `tools/call` answered from `tools`. Every request is recorded in `seen`.
 */
function fakeValyd(tools: Record<string, ToolReply>, options: { sse?: boolean; sessionId?: string } = {}) {
  const seen: Seen[] = []
  const sessionId = options.sessionId ?? 'mcp-session-1'
  const reply = (body: unknown, init: ResponseInit = {}) => {
    if (!options.sse) return Response.json(body, init)
    return new Response(`event: message\ndata: ${JSON.stringify(body)}\n\n`, {
      ...init,
      headers: { 'content-type': 'text/event-stream', ...init.headers },
    })
  }
  const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    expect(String(url)).toBe(ENDPOINT)
    const message = JSON.parse(String(init?.body))
    const headers = Object.fromEntries(new Headers(init?.headers).entries())
    seen.push({ method: message.method, params: message.params, headers })
    switch (message.method) {
      case 'initialize':
        return reply(
          { jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'fake' } } },
          { headers: { 'mcp-session-id': sessionId } },
        )
      case 'notifications/initialized':
        return new Response(null, { status: 202 })
      case 'tools/call': {
        const tool = tools[message.params.name]
        if (!tool) return reply({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'unknown tool' } })
        const value = tool(message.params.arguments)
        return reply({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: JSON.stringify(value) }] } })
      }
      default:
        throw new Error(`unexpected method ${message.method}`)
    }
  }
  return { fetch, seen, calls: () => seen.filter(s => s.method === 'tools/call') }
}

const token = async () => 'test-token'

describe('createValydClient', () => {
  it('sends a verification request with the bearer token and returns the Valyd session id', async () => {
    const valyd = fakeValyd({
      verification_request: () => ({ valyd_session_id: 'vs-42', status: 'PENDING', expires_at: '2026-11-19T10:00:00+00:00' }),
    })
    const client = createValydClient({ endpoint: ENDPOINT, getToken: token, fetch: valyd.fetch })

    const result = await client.request({ actionType: 'delete', title: 'Delete prod', description: 'rm -rf /prod' })

    expect(result).toEqual({ sessionId: 'vs-42' })
    expect(valyd.calls()).toEqual([expect.objectContaining({
      params: { name: 'verification_request', arguments: { action_type: 'delete', title: 'Delete prod', description: 'rm -rf /prod' } },
    })])
    for (const request of valyd.seen) expect(request.headers['authorization']).toBe('Bearer test-token')
    // The MCP session from `initialize` is used for the tool call.
    expect(valyd.calls()[0]!.headers['mcp-session-id']).toBe('mcp-session-1')
  })

  it('reads the status from SSE replies and reuses one MCP session while polling', async () => {
    const statuses = ['PENDING', 'APPROVED']
    const valyd = fakeValyd({
      verification_request: () => ({ valyd_session_id: 'vs-7', status: 'PENDING' }),
      verification_status: args => ({ status: statuses.shift(), assurance_level: 'high', echo: args['valyd_session_id'] }),
    }, { sse: true })
    const client = createValydClient({ endpoint: ENDPOINT, getToken: token, fetch: valyd.fetch })

    const { sessionId } = await client.request({ actionType: 'delete', title: 't', description: 'd' })
    expect(await client.status(sessionId)).toBe('PENDING')
    expect(await client.status(sessionId)).toBe('APPROVED')

    expect(valyd.calls().map(c => c.params)).toEqual([
      expect.objectContaining({ name: 'verification_request' }),
      { name: 'verification_status', arguments: { valyd_session_id: 'vs-7' } },
      { name: 'verification_status', arguments: { valyd_session_id: 'vs-7' } },
    ])
    expect(valyd.seen.filter(s => s.method === 'initialize')).toHaveLength(1)
  })

  /** Normal handshake, but `tools/call` gets exactly the reply under test. */
  function replyingWith(toolReply: () => Response) {
    const valyd = fakeValyd({})
    const fetch = async (url: string | URL | Request, init?: RequestInit) =>
      JSON.parse(String(init?.body)).method === 'tools/call' ? toolReply() : valyd.fetch(url, init)
    return createValydClient({ endpoint: ENDPOINT, getToken: token, fetch })
  }
  const toolText = (value: unknown) => Response.json({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify(value) }] } })

  it.each([
    ['an HTTP error', () => new Response('secret-body', { status: 401 }), /HTTP 401/],
    ['a JSON-RPC error', () => Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'secret-body' } }), /protocol error/],
    ['a tool error result', () => Response.json({ jsonrpc: '2.0', id: 1, result: { isError: true, content: [{ type: 'text', text: 'secret-body' }] } }), /rejected the tool call/],
    ['a Valyd error object', () => toolText({ status: 'error', message: 'secret-body' }), /Valyd error/],
    ['a reply that is not JSON', () => new Response('secret-body'), /not valid JSON/],
    ['an unknown status', () => toolText({ status: 'MAYBE' }), /unknown status/],
  ])('throws a safe error on %s', async (_name, reply, message) => {
    const client = replyingWith(reply)

    const error = await client.status('vs-1').then(() => undefined, (e: unknown) => e as Error)

    expect(error?.message).toMatch(message)
    expect(error?.message).not.toContain('secret-body')
  })

  it('throws when a verification request returns no session id', async () => {
    const client = replyingWith(() => toolText({ status: 'PENDING' }))

    await expect(client.request({ actionType: 'a', title: 't', description: 'd' })).rejects.toThrow(/no valyd_session_id/)
  })

  it('throws before any network call when there is no token', async () => {
    const valyd = fakeValyd({})
    const client = createValydClient({
      endpoint: ENDPOINT,
      getToken: async () => { throw new Error('no Valyd token') },
      fetch: valyd.fetch,
    })

    await expect(client.status('vs-1')).rejects.toThrow(/no Valyd token/)
    expect(valyd.seen).toHaveLength(0)
  })

  it('starts a new MCP session once when Valyd forgot the old one (HTTP 404)', async () => {
    let sessions = 0
    let forget = true
    const valyd = fakeValyd({ verification_status: () => ({ status: 'APPROVED' }) })
    const fetch = async (url: string | URL | Request, init?: RequestInit) => {
      const method = JSON.parse(String(init?.body)).method
      if (method === 'initialize') sessions++
      if (method === 'tools/call' && forget) {
        forget = false
        return new Response(null, { status: 404 })
      }
      return valyd.fetch(url, init)
    }
    const client = createValydClient({ endpoint: ENDPOINT, getToken: token, fetch })

    expect(await client.status('vs-1')).toBe('APPROVED')
    expect(sessions).toBe(2)
  })
})

describe('createValydClient handshake recovery', () => {
  it('tries a fresh handshake on the next call after one failed', async () => {
    let failInit = true
    const valyd = fakeValyd({ verification_status: () => ({ status: 'DECLINED' }) })
    const fetch = async (url: string | URL | Request, init?: RequestInit) => {
      if (JSON.parse(String(init?.body)).method === 'initialize' && failInit) {
        failInit = false
        return new Response(null, { status: 503 })
      }
      return valyd.fetch(url, init)
    }
    const client = createValydClient({ endpoint: ENDPOINT, getToken: token, fetch })

    await expect(client.status('vs-1')).rejects.toThrow(/HTTP 503/)
    expect(await client.status('vs-1')).toBe('DECLINED')
  })
})
