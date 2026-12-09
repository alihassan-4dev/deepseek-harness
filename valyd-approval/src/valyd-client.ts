import { randomUUID } from 'node:crypto'

/** Every status Valyd's `verification_status` tool can report. */
export type ValydStatus = 'PENDING' | 'APPROVED' | 'DENIED' | 'DECLINED' | 'EXPIRED'

const STATUSES: readonly ValydStatus[] = ['PENDING', 'APPROVED', 'DENIED', 'DECLINED', 'EXPIRED']

/** What the phone shows the user. */
export interface VerificationInput {
  /** Kind of action, e.g. `delete`, `payment`, `update`. */
  actionType: string
  /** Short title on the approval prompt. */
  title: string
  /** What happens if the user approves. */
  description: string
}

/** The two Valyd MCP tools, as plain functions. Every failure throws. */
export interface ValydClient {
  /** `verification_request`: sends the approval prompt to the token owner's Valyd app. */
  request(input: VerificationInput, signal?: AbortSignal): Promise<{ sessionId: string }>
  /** `verification_status`: the current status of one request. */
  status(sessionId: string, signal?: AbortSignal): Promise<ValydStatus>
}

export interface ValydClientOptions {
  /** Valyd's MCP endpoint, e.g. `https://mcp.valyd.work/verification/mcp`. */
  endpoint: string
  /** Returns the user's OAuth access token (scope `mcp`). Throws when there is none. */
  getToken: () => Promise<string>
  /** Injected in tests. */
  fetch?: typeof globalThis.fetch
}

/**
 * Error messages are written here, never copied from Valyd: a remote body can
 * contain private data, and these messages reach logs and the model.
 */
export class ValydError extends Error {
  override name = 'ValydError'
}

const PROTOCOL_VERSION = '2025-03-26'

/** Signals that the MCP session id is no longer known to the server. */
class SessionGone extends Error {}

/** Talk to Valyd's MCP server over Streamable HTTP (JSON-RPC over POST). */
export function createValydClient(options: ValydClientOptions): ValydClient {
  const { endpoint, getToken, fetch = globalThis.fetch } = options
  // One MCP session is shared by every call, so polling costs one request per check.
  let mcpSession: Promise<string | undefined> | undefined

  async function post(body: object, token: string, sessionId: string | undefined, signal?: AbortSignal) {
    return fetch(endpoint, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Accept': 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        ...sessionId ? { 'Mcp-Session-Id': sessionId } : {},
      },
      body: JSON.stringify(body),
      ...signal ? { signal } : {},
    })
  }

  async function initialize(token: string, signal?: AbortSignal): Promise<string | undefined> {
    const response = await post({
      jsonrpc: '2.0', id: randomUUID(), method: 'initialize',
      params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'dsh-valyd-approval', version: '0.1.0' } },
    }, token, undefined, signal)
    checkHttp(response)
    const message = readMessage(await response.text())
    if (message.error || !message.result) throw new ValydError('Valyd MCP initialization failed')
    const sessionId = response.headers.get('mcp-session-id') ?? undefined
    const ack = await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, token, sessionId, signal)
    if (!ack.ok && ack.status !== 202) throw new ValydError(`Valyd MCP initialization failed (HTTP ${ack.status})`)
    return sessionId
  }

  async function callOnce(token: string, name: string, args: Record<string, string>, signal?: AbortSignal) {
    mcpSession ??= initialize(token, signal)
    let sessionId: string | undefined
    try {
      sessionId = await mcpSession
    } catch (error) {
      mcpSession = undefined // let the next call try a fresh handshake
      throw error
    }
    const response = await post({ jsonrpc: '2.0', id: randomUUID(), method: 'tools/call', params: { name, arguments: args } }, token, sessionId, signal)
    // MCP: a 404 on a request carrying a session id means the session expired.
    if (response.status === 404 && sessionId !== undefined) throw new SessionGone()
    checkHttp(response)
    return toolValue(readMessage(await response.text()))
  }

  async function callTool(name: string, args: Record<string, string>, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const token = await getToken()
    try {
      return await callOnce(token, name, args, signal)
    } catch (error) {
      if (!(error instanceof SessionGone)) throw error
      mcpSession = undefined
      return callOnce(token, name, args, signal) // retry once on a fresh session
    }
  }

  return {
    async request(input, signal) {
      const value = await callTool('verification_request', {
        action_type: input.actionType,
        title: input.title,
        description: input.description,
      }, signal)
      return { sessionId: sessionIdOf(value) }
    },
    async status(sessionId, signal) {
      return statusOf(await callTool('verification_status', { valyd_session_id: sessionId }, signal))
    },
  }
}

/** The session id from a `verification_request` value. */
export function sessionIdOf(value: Record<string, unknown>): string {
  const sessionId = value['valyd_session_id']
  if (typeof sessionId !== 'string' || sessionId === '') throw new ValydError('Valyd returned no valyd_session_id')
  return sessionId
}

/** The status from a `verification_status` value. */
export function statusOf(value: Record<string, unknown>): ValydStatus {
  const status = value['status']
  if (!STATUSES.includes(status as ValydStatus)) throw new ValydError('Valyd returned an unknown status')
  return status as ValydStatus
}

function checkHttp(response: Response): void {
  if (response.ok) return
  const hint = response.status === 401 || response.status === 403
    ? ' — the access token is missing, expired, or lacks scope mcp'
    : ''
  throw new ValydError(`Valyd MCP request failed (HTTP ${response.status})${hint}`)
}

interface RpcMessage {
  result?: ToolResult
  error?: unknown
}

/** A Streamable HTTP reply is either plain JSON or an SSE stream whose `data:` line holds the JSON. */
function readMessage(raw: string): RpcMessage {
  const body = raw.trimStart()
  const json = body.startsWith('{')
    ? body
    : body.split(/\r?\n/).find(line => line.startsWith('data:'))?.slice('data:'.length)
  try {
    const message: unknown = JSON.parse(json ?? '')
    if (message !== null && typeof message === 'object') return message as RpcMessage
  } catch { /* handled below */ }
  throw new ValydError('Valyd MCP reply was not valid JSON')
}

/** Unwrap an MCP `tools/call` JSON-RPC message into the tool's JSON object. */
function toolValue(message: RpcMessage): Record<string, unknown> {
  if (message.error !== undefined) throw new ValydError('Valyd MCP protocol error')
  if (message.result === undefined) throw new ValydError('Valyd MCP reply had no result')
  return readToolResult(message.result)
}

/** The MCP `CallToolResult` shape, as both JSON-RPC and dsh's MCP tools return it. */
export interface ToolResult {
  isError?: boolean
  structuredContent?: unknown
  content?: Array<{ type: string; text?: string }>
}

/** Unwrap one MCP tool result into the Valyd tool's JSON object. Every failure throws a safe error. */
export function readToolResult(result: ToolResult): Record<string, unknown> {
  if (result.isError === true) throw new ValydError('Valyd rejected the tool call')
  let value: unknown = result.structuredContent
  if (value === undefined) {
    const text = result.content?.find(part => part.type === 'text')?.text
    try { value = text === undefined ? undefined : JSON.parse(text) } catch { value = undefined }
  }
  if (value === null || typeof value !== 'object') throw new ValydError('Valyd tool reply was not valid JSON')
  const record = value as Record<string, unknown>
  if (record['status'] === 'error') throw new ValydError('Valyd error from the tool')
  return record
}
