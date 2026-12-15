// opencode-todo-enforcer — OpenCode v2 plugin.
//
// When the session goes idle with todos still open, resume it once with the
// list of what is left. The agent either finishes them or marks them cancelled.
//
// There is no todo endpoint in v2.2.5. The source is the last completed
// `todowrite` tool call, the same one the TUI reads.
//
// The handler runs inside the session runner. It never throws: a broken lookup
// must not stop the session from going idle.

import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

const DEFAULT_MAX_RESUMES = 5
const DONE = new Set(['completed', 'cancelled'])
const STATE_KEY = 'resume:'
const PLUGIN_ID = 'opencode-todo-enforcer'

// Opt-in metrics: `log` option or OPENCODE_PLUGIN_LOG. Empty means no-op.
export function resolveLogTarget(value) {
  if (value === true || value === '1') {
    return path.join(homedir(), '.local/share/opencode/plugin-metrics.jsonl')
  }
  if (typeof value === 'string' && value.length > 0) return value
  return null
}

function makeLogger(ctx) {
  const file = resolveLogTarget(ctx.options?.log ?? process.env.OPENCODE_PLUGIN_LOG)
  let ready = false
  return (event, fields) => {
    if (!file) return
    try {
      if (!ready) {
        mkdirSync(path.dirname(file), { recursive: true })
        ready = true
      }
      appendFileSync(
        file,
        JSON.stringify({ ts: new Date().toISOString(), plugin: PLUGIN_ID, event, ...fields }) + '\n',
      )
    } catch {
      // Logging is best-effort and must never break the idle hook.
    }
  }
}

// The idle event carries the running background items. /goal skips on the same
// check: a subagent or an image still working for this session means the turn
// is not really over.
function blockedByBackground(background, sessionID) {
  if (!Array.isArray(background)) return false
  return background.some(
    (b) => (b?.kind === 'subagent' || b?.kind === 'image') && b.sessionID === sessionID,
  )
}

// session.context returns { data } holding the active context messages (all
// messages after the last compaction). A message carries its parts in
// `content`. Anything else means "no todos".
function partsOf(messages) {
  const list = Array.isArray(messages) ? messages : messages?.data
  if (!Array.isArray(list)) return []
  return list.flatMap((m) => {
    const content = m?.content ?? m?.data?.content
    return Array.isArray(content) ? content : []
  })
}

function isTodoPart(part) {
  return (
    part?.type === 'tool' &&
    part.name === 'todowrite' &&
    part.state?.status === 'completed' &&
    Array.isArray(part.state.input?.todos)
  )
}

function todosFrom(messages) {
  const parts = partsOf(messages)
  for (let i = parts.length - 1; i >= 0; i--) {
    if (!isTodoPart(parts[i])) continue
    return parts[i].state.input.todos.filter(
      (t) => t && typeof t.content === 'string' && t.content.length > 0,
    )
  }
  return []
}

function openTodos(todos) {
  return todos.filter((t) => !DONE.has(t.status))
}

function resumeText(open) {
  return [
    `todo-enforcer: ${open.length} todo(s) are still open.`,
    ...open.map((t) => `- [${t.status}] ${t.content}`),
    '',
    'Finish each one, or mark it cancelled with todowrite. Do not stop until every todo is completed or cancelled.',
  ].join('\n')
}

// /goal keeps its state under the storage key `session:<id>`, with a `status`
// field. This key is an internal OpenCode detail: a miss just means the plugin
// runs, which is also what happens when /goal is not installed.
async function goalIsActive(ctx, sessionID) {
  try {
    const goal = await ctx.storage.get('session:' + sessionID)
    return goal?.status === 'active'
  } catch {
    return false
  }
}

// The cap and the stall check outlive a restart: a server that restarts on
// every idle would otherwise resume forever. A failed read means "no state",
// which is the same as a fresh session.
async function readState(ctx, sessionID) {
  try {
    const state = await ctx.storage.get(STATE_KEY + sessionID)
    if (!state || typeof state !== 'object') return { count: 0, signature: null }
    return {
      count: Number.isInteger(state.count) ? state.count : 0,
      signature: typeof state.signature === 'string' ? state.signature : null,
    }
  } catch {
    return { count: 0, signature: null }
  }
}

// ctx.tool.list is the documented API. A missing object, a throw or an empty
// list means the tool list is unknown, so the plugin fails open. Only a
// non-empty list without `todowrite` proves the todos feature is off.
async function hasTodoTool(ctx) {
  try {
    if (typeof ctx.tool?.list !== 'function') return null
    const list = await ctx.tool.list()
    if (!Array.isArray(list) || list.length === 0) return null
    return list.map((t) => t?.id).includes('todowrite')
  } catch {
    return null
  }
}

export { blockedByBackground, hasTodoTool, openTodos, readState, resumeText, todosFrom }

export default {
  id: 'vasilvestre.opencode-todo-enforcer',
  async setup(ctx) {
    const maxResumes = Number.isInteger(ctx.options?.maxResumes)
      ? ctx.options.maxResumes
      : DEFAULT_MAX_RESUMES
    const log = makeLogger(ctx)

    const hasTodos = await hasTodoTool(ctx)
    if (hasTodos === false) {
      log('setup', { outcome: 'disabled', reason: 'todos_disabled' })
      return
    }

    await ctx.session.hook('experimental.idle', async (event) => {
      let open = 0
      let resumes = 0
      const skip = (reason) => log('idle', { outcome: 'skip', reason, open, resumes })
      try {
        const sessionID = event?.sessionID
        if (typeof sessionID !== 'string') return
        if (blockedByBackground(event.background, sessionID)) return skip('background')
        if (await goalIsActive(ctx, sessionID)) return skip('goal_active')

        const todos = openTodos(todosFrom(await ctx.session.context({ sessionID })))
        open = todos.length
        if (open === 0) {
          if (hasTodos === null && (await hasTodoTool(ctx)) === false) return skip('todos_disabled')
          return skip('no_open_todos')
        }

        const state = await readState(ctx, sessionID)
        resumes = state.count
        if (resumes >= maxResumes) return skip('max_resumes')

        // Same list as the previous resume means the agent made no progress.
        // /goal pauses on "Not making progress" for the same reason.
        const signature = JSON.stringify(todos.map((t) => [t.content, t.status]))
        if (state.signature === signature) return skip('stalled')

        await ctx.storage.set(STATE_KEY + sessionID, { count: state.count + 1, signature })
        resumes = state.count + 1

        await ctx.session.synthetic({
          sessionID,
          text: resumeText(todos),
          metadata: { source: 'todo-enforcer' },
        })
        log('idle', { outcome: 'resume', reason: 'resumed', open, resumes })
      } catch {
        // Swallow: the idle hook runs inside the session runner.
        skip('error')
      }
    })
  },
}
