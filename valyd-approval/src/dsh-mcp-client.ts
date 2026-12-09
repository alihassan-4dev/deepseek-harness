/**
 * Valyd through dsh's OWN MCP connection.
 *
 * dsh's MCP manager connects to Valyd, runs the OAuth sign-in in the browser,
 * stores the grant, and refreshes it. Its MCP client registers Valyd's tools as
 * `mcp__<server>__verification_request` / `..._status`. We call those tool
 * definitions directly from code (not through the model, not through the tool
 * pipeline), so this plugin never touches a token.
 */
import { readToolResult, sessionIdOf, statusOf, ValydError, type ToolResult, type ValydClient } from './valyd-client.ts'

/** The part of a dsh `ToolDefinition` we call. */
export interface McpTool {
  execute(args: unknown, exec: { signal: AbortSignal }): Promise<unknown>
}

export interface DshMcpClientOptions {
  /** The MCP server name the Valyd server is registered under (the `<server>` in `mcp__<server>__*`). */
  serverName: string
  /** Look up a registered tool definition, e.g. `(name) => ctx.tools.get(name)`. */
  getTool: (name: string) => McpTool | undefined
}

export function createDshMcpClient(options: DshMcpClientOptions): ValydClient {
  const { serverName, getTool } = options

  async function call(rawName: string, args: Record<string, string>, signal?: AbortSignal) {
    const tool = getTool(`mcp__${serverName}__${rawName}`)
    // No tool = the server is not connected yet (no sign-in, offline, or still starting).
    if (tool === undefined) throw new ValydError('Valyd is not connected: connect it on the Plugins page first')
    const result = await tool.execute(args, { signal: signal ?? new AbortController().signal })
    return readToolResult((result ?? {}) as ToolResult)
  }

  return {
    async request(input, signal) {
      const value = await call('verification_request', {
        action_type: input.actionType,
        title: input.title,
        description: input.description,
      }, signal)
      return { sessionId: sessionIdOf(value) }
    },
    async status(sessionId, signal) {
      return statusOf(await call('verification_status', { valyd_session_id: sessionId }, signal))
    },
  }
}
