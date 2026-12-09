# dsh-valyd-approval

**Default-deny:** every tool call the AI makes needs a **Valyd face scan** on your phone, unless the
tool is on a short, reviewed **safe list** (reading, searching, the agent's own planning).
It is a normal Cordis plugin, and dsh itself is not changed.

No guessing: the plugin never reads a command and decides it "looks harmless". The **tool name**
decides. A tool nobody reviewed (a new plugin, another MCP server, `run_code`) is not on the list,
so it asks.

```text
AI calls a tool
   │
   ▼ tools/pre-execute          ← our gate (src/policy.ts)
   │   on the safe list?  → runs
   │   mcp__valyd__*?     → refused (only this plugin may use Valyd)
   │   Valyd not connected? → blocked: "Plugins → Valyd approval → Connect Valyd"
   │   otherwise          → { kind: 'ask' }
   ▼ ctx.approval.request()     ← dsh core (unchanged): policy, audit log
   │
   ▼ approval/request           ← our answerer, FIRST in the chain (prepend)
   │   verification_request ──▶ Valyd ──▶ 📱 face scan
   │   verification_status  (poll every 2 s)
   ▼
 APPROVED → allowed-once (runs once)     DECLINED/DENIED/EXPIRED/timeout → rejected
 error / unreachable → unavailable (blocked)     stop button → cancelled
```

## What asks, what doesn't

| Asks Valyd (examples) | Runs freely (the safe list, `src/policy.ts`) |
|---|---|
| every command: `pwsh`, `bash`, `terminal_send` | `read`, `read_image`, `glob`, `grep`, `lsp` |
| every file change: `write`, `edit`, `apply_patch` | `todo_write`, goals, `plan`, `ask_user_question`, `skill`, `present` |
| `plugin_manager`, `schedule_create` / `schedule_edit` | reading sessions, timelines, terminals, jobs |
| network: `web_fetch`, `web_search` | `cordis_inspect`, `cordis_inspect_*`, `load_workspace_dependencies` |
| `run_code`, other MCP servers, any unknown/new tool | listing/waiting for subagents, reading schedules |
| sandbox escalations | |

## Files

| File | Job |
|---|---|
| `src/index.ts` | The plugin: `Config`, `apply`, the gate and the answerer |
| `src/policy.ts` | The safe list, the gate, and the phone text (secrets masked, max 300 chars) |
| `src/dsh-mcp-client.ts` | Valyd through dsh's own MCP connection (default login) |
| `src/valyd-client.ts` | Valyd MCP over Streamable HTTP (for `source: env`): one session, JSON or SSE, safe errors |
| `src/wait.ts` | Polling loop with timeout and stop button |
| `src/config.ts` | Config validation without dependencies (Standard Schema) |
| `src/account-copy.ts` | Text of the Connect Valyd section on the Plugins page |
| `src/token.ts` | Token sanity checks (`source: env`): JWT, issuer, audience, `mcp` scope, expiry |
| `tests/real-dsh.spec.ts` | **Our plugin inside dsh's real tool pipeline + real approval service** (only the phone is fake) |
| `tests/*.spec.ts` | 120 tests in total, no network |

## Check your real chats

After testing in dsh, prove that every tool call that needed approval went to Valyd:

```sh
node --import tsx/esm valyd-approval/scripts/audit-sessions.ts 2026-12-09
```

Each tool call shows `safe list`, `went to Valyd → allowed-once/rejected/…`, `blocked by the plugin`,
or `RAN WITHOUT VALYD <-- PROBLEM`. Run it from the repo root.

## Run the tests

```sh
cd valyd-approval
../node_modules/.bin/vitest run
../node_modules/.bin/tsc -p tsconfig.json
```

This folder is not a pnpm workspace package. For tests, `vitest.config.ts` and `tsconfig.json` borrow
`@deepseek-ai/cordis` and the dsh packages from the repo. At runtime the plugin imports nothing from
dsh (only `import type`), so it loads from a linked folder.

## Config (all optional)

| Key | Default | Meaning |
|---|---|---|
| `source` | `dsh-mcp` | Where the Valyd login comes from (see below) |
| `safeTools` | see `src/policy.ts` | Tools that run without a face scan; everything else asks. `[]` = even reading asks. Can't contain `mcp__valyd__*` |
| `endpoint` | `https://mcp.valyd.work/verification/mcp` | Valyd MCP server |
| `serverName` | `valyd` | `dsh-mcp`: MCP server name, so tools are `mcp__valyd__*` |
| `credentialKey` | `mcp-client/valyd-approval` | `dsh-mcp`: where dsh stores the OAuth grant |
| `tokenEnv` | `VALYD_TOKEN` | `env`: env var with a user OAuth access token (`openid mcp`, not an API key) |
| `pollIntervalMs` | `2000` | Wait between status checks |
| `timeoutMs` | `300000` | Give up after this long → `rejected` |
| `unmarked` | `valyd` | Approvals we didn't raise (sandbox escalations): `valyd` or `next` |

## Login: who signs in to Valyd

| `source` | How | Use for |
|---|---|---|
| `dsh-mcp` (default) | The plugin registers Valyd with dsh's MCP manager (OAuth) and a **Connect Valyd** button on the Plugins page. dsh signs in, stores and refreshes the login. We call `mcp__valyd__verification_*` from code. | Real use |
| `env` | Raw access token in `VALYD_TOKEN` (expires in 15 min) | Quick tests |

## Set it up on another computer

Needs: Node 26.13.1 or newer, pnpm, a Valyd account, and the Valyd app on the phone.

**1. Get the code and build dsh** (the build takes a while):

```sh
git clone -b valyd-approval https://github.com/alihassan-4dev/deepseek-harness.git
cd deepseek-harness
pnpm install
pnpm run build:artifacts          # on a PC with 8 GB of RAM: add --serial
```

**2. Install the plugin into the web profile.** Use the full path of *your* clone:

```sh
pnpm dsh plugin --profile web add link:<full path to your clone>/valyd-approval
```

**3. Make Valyd the only approver.** Open `~/.dsh/profiles/web/cordis.patch.yml` and add these lines
at the end. Make a backup first. Without this step, dsh's normal click card can still approve, and the
`danger-full-access` mode would skip approvals.

```yaml
- id: ui-approval
  name: "@deepseek-ai/dsh-client-ui-approval"
  disabled: true
- id: approval
  name: "@deepseek-ai/dsh-user-approval"
  config: { policy: ask }
- id: permission
  name: "@deepseek-ai/dsh-permission-presets"
  config:
    presets:
      read-only: { sandbox: read-only, approval: ask }
      workspace-write: { sandbox: workspace-write, approval: ask }
      danger-full-access: { sandbox: danger-full-access, approval: ask }
```

**4. Start it and connect:** run `pnpm dsh web`, then open **Plugins → Valyd approval → Connect Valyd**
and sign in. Each person signs in with their own Valyd account, so the face scan goes to their own phone.

**Check it:** `pnpm dsh web --dump-config` should show `policy: ask`, ui-approval disabled, and
`valyd-approval` with `source: dsh-mcp`.

**Undo:** `pnpm dsh plugin --profile web remove @local/dsh-valyd-approval`, then remove the lines from
step 3.

Only the web app is supported. The desktop app can't load this plugin yet: it can't load `.ts` files
and has no MCP OAuth.

## Known limits

- Many face scans: every command and every file change asks. Add a tool to `safeTools` only after
  checking that it cannot change anything.
- An approval allows **one** call. A command that is approved runs with the normal dsh sandbox
  (`workspace-write`), so writing outside the project still triggers a sandbox escalation (another scan).
- The Web UI shows no "waiting for face scan" card. The tool just waits.
- The AI still *sees* the `mcp__valyd__*` tools in its list; calling them is refused.
- The Valyd session id isn't written to the dsh session log yet. dsh's own `approval/asked` and
  `approval/decided` events still are.
