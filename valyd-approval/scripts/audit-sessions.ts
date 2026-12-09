/**
 * Audit your real dsh chats: did every tool call that needs approval go to Valyd?
 *
 * Usage (from the repo root):
 *   node --import tsx/esm valyd-approval/scripts/audit-sessions.ts                 # all sessions
 *   node --import tsx/esm valyd-approval/scripts/audit-sessions.ts 2026-12-09      # since a date
 *
 * For each tool call it prints one of:
 *   safe list, no scan needed       the tool is on SAFE_TOOLS (src/policy.ts)
 *   went to Valyd → <outcome>       dsh logged approval/asked + approval/decided for it
 *   blocked by the plugin           refused before running (Valyd not connected, or mcp__valyd__*)
 *   RAN WITHOUT VALYD <-- PROBLEM   a tool off the safe list ran with no approval: report it
 * Reads only dsh's own session logs. Prints no file contents and no secrets.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { SAFE_TOOLS } from '../src/policy.ts'

const since = process.argv[2] ? new Date(process.argv[2]).getTime() : 0
const root = join(process.env['DSH_HOME'] ?? join(homedir(), '.dsh'), 'sessions')

interface Row { type: string; time: number; data: Record<string, any> }

let calls = 0
let problems = 0
for (const workspace of readdirSync(root)) {
  for (const session of readdirSync(join(root, workspace))) {
    const file = join(root, workspace, session, 'session.v4.jsonl.zstd')
    try { if (statSync(file).mtimeMs < since) continue } catch { continue }
    const rows: Row[] = zstdDecompressSync(readFileSync(file)).toString('utf8')
      .split('\n').filter(Boolean).map(line => JSON.parse(line) as Row)
    const askedId = new Map<string, string>()
    const outcome = new Map<string, string>()
    const blocked = new Set<string>()
    for (const row of rows) {
      if (row.type === 'approval/asked') askedId.set(row.data['callId'], row.data['id'])
      if (row.type === 'approval/decided') outcome.set(row.data['id'], row.data['outcome'])
      if (row.type === 'tool/result') {
        const text = JSON.stringify(row.data['message']?.content ?? '')
        if (/Valyd is not connected|only for the approval plugin/.test(text)) blocked.add(row.data['message']?.toolCallId)
      }
    }
    let header = false
    for (const row of rows) {
      if (row.type !== 'tool/call' || row.time < since) continue
      if (!header) { console.log(`\n== ${workspace} / ${session}`); header = true }
      calls++
      const name = String(row.data['name'])
      const id = askedId.get(row.data['callId'])
      let verdict: string
      if (SAFE_TOOLS.includes(name)) verdict = 'safe list, no scan needed'
      else if (id !== undefined) verdict = `went to Valyd → ${outcome.get(id) ?? '(no decision logged)'}`
      else if (blocked.has(row.data['callId'])) verdict = 'blocked by the plugin'
      else { verdict = 'RAN WITHOUT VALYD  <-- PROBLEM'; problems++ }
      console.log(`${new Date(row.time).toLocaleString()}  ${name.padEnd(24)} ${verdict}`)
    }
  }
}
console.log(`\n${calls} tool calls checked, ${problems} ran without Valyd when they should not have.`)
if (since === 0) console.log('Note: chats from BEFORE the Valyd plugin was installed will show as problems; pass a date to skip them.')
process.exitCode = problems > 0 ? 1 : 0
