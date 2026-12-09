/**
 * Default-deny: EVERY tool call needs a Valyd face scan, unless the tool is on
 * the safe list below.
 *
 * No guessing. We never read a command and decide "this one looks harmless":
 * that leaked 21 of 21 tricks in an audit (Set-Content '', Move-Item, python
 * os.remove, git restore, uploads…). dsh tools carry no "read-only" flag, so
 * the TOOL NAME decides. A tool nobody reviewed (a new plugin, another MCP
 * server, `run_code`) is not on the list, so it asks.
 */

/**
 * Tools reviewed to only READ local state, or only change the agent's own
 * planning state. Each was checked against its dsh definition.
 * Deliberately NOT here: every command tool (pwsh, bash, terminal_send), every
 * file writer (write, edit, apply_patch), plugin and schedule changes, and the
 * network tools (web_fetch, web_search), because they send data out.
 */
export const SAFE_TOOLS: readonly string[] = [
  // Read files and code (no writing)
  'read', 'read_image', 'glob', 'grep', 'lsp',
  // The agent's own planning state
  'todo_write', 'create_goal', 'update_goal', 'get_goal', 'plan', 'ask_user_question', 'skill', 'present',
  // Inspect dsh itself ("Read-only: cannot invoke business Service methods or modify the runtime")
  'cordis_inspect', 'cordis_inspect_list', 'cordis_inspect_query', 'load_workspace_dependencies',
  // Read past sessions and timelines
  'list_workspace', 'list_session', 'session_search', 'session_trace',
  'session_event_read', 'session_event_search', 'session_event_trace', 'timeline_read', 'timeline_tree',
  // Read terminals and background jobs (sending input is NOT here)
  'terminal_list', 'terminal_read', 'user_terminal_list', 'user_terminal_read', 'job_list', 'job_output',
  // Subagents: listing and waiting (their own tool calls are gated one by one)
  'list_agents', 'wait_agent', 'list_subagent_models',
  // Schedules: reading only
  'schedule_list', 'schedule_view',
]

/** What the phone shows for one gated call. */
export interface Gate {
  actionType: string
  summary: string
}

/** `undefined` = on the safe list, runs freely. Anything else asks Valyd. */
export function gate(toolName: string, args: unknown, safeTools: ReadonlySet<string>): Gate | undefined {
  if (safeTools.has(toolName)) return undefined
  return { actionType: 'update', summary: describeCall(toolName, args) }
}

/** The call as the user will read it on the phone: the tool and its arguments. */
function describeCall(toolName: string, args: unknown): string {
  if (args !== null && typeof args === 'object') {
    const record = args as Record<string, unknown>
    // Show the most telling argument first, so it survives the length limit.
    for (const key of ['command', 'text', 'file_path', 'path', 'url', 'query', 'action', 'input']) {
      if (typeof record[key] === 'string') return summarize(`${toolName}: ${record[key]}`)
    }
  }
  return summarize(`${toolName} ${shortJson(args)}`)
}

function shortJson(value: unknown): string {
  try { return JSON.stringify(value) ?? '' } catch { return '' }
}

const MAX_SUMMARY = 300

/** Short and without obvious secrets: the text leaves this machine for Valyd. */
export function summarize(text: string): string {
  const masked = text
    .replace(/((?:password|passwd|pwd|token|secret|api[_-]?key|authorization)\s*[=:]\s*)\S+/gi, '$1***')
    .replace(/\b[A-Za-z0-9+/_-]{32,}={0,2}/g, '***')
    .replace(/\s+/g, ' ')
    .trim()
  return masked.length > MAX_SUMMARY ? `${masked.slice(0, MAX_SUMMARY - 1)}…` : masked
}
