// Tests for the todo-enforcer idle hook. Run: node --test index.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import plugin, { resolveLogTarget } from './index.js'

// The plugin exports only its definition, so drive it through the hook it
// registers. That is also what OpenCode does. `store` is shared across harness
// instances to simulate a server restart, which keeps plugin storage.
function memoryStorage(store = new Map()) {
  return {
    get: async (key) => store.get(key),
    set: async (key, value) => {
      store.set(key, value)
    },
    remove: async (key) => {
      store.delete(key)
    },
    scan: async () => ({ entries: [] }),
  }
}

const withTodoTool = { list: async () => [{ id: 'todowrite' }, { id: 'bash' }] }

async function harness({
  messages = [],
  goal,
  options,
  store,
  tool = withTodoTool,
  expectHook = true,
} = {}) {
  let idle
  const synthetic = []
  const storage = memoryStorage(store)
  const get = storage.get
  storage.get = async (key) => (key === 'session:s1' ? goal : get(key))
  const ctx = {
    options,
    ...(tool ? { tool } : {}),
    session: {
      hook: async (name, cb) => {
        if (name === 'experimental.idle') idle = cb
        return { dispose: async () => {} }
      },
      context: typeof messages === 'function' ? messages : async () => ({ data: messages }),
      synthetic: async (input) => {
        synthetic.push(input)
      },
    },
    storage,
  }
  await plugin.setup(ctx)
  if (expectHook) {
    assert.equal(typeof idle, 'function', 'experimental.idle must be registered')
  }
  const fire = (background = []) => idle({ sessionID: 's1', background })
  return { fire, synthetic, hasHook: () => typeof idle === 'function' }
}

function assistant(todos, name = 'todowrite', status = 'completed') {
  return {
    type: 'assistant',
    content: [{ type: 'tool', name, state: { status, input: { todos } } }],
  }
}

test('resumes once for a session with one open todo', async () => {
  const h = await harness({ messages: [assistant([{ content: 'write the docs', status: 'pending' }])] })
  await h.fire()
  assert.equal(h.synthetic.length, 1)
  assert.match(h.synthetic[0].text, /write the docs/)
  assert.match(h.synthetic[0].text, /pending/)
  assert.deepEqual(h.synthetic[0].metadata, { source: 'todo-enforcer' })
  assert.equal(h.synthetic[0].sessionID, 's1')
})

test('does not resume when every todo is completed or cancelled', async () => {
  const h = await harness({
    messages: [
      assistant([
        { content: 'a', status: 'completed' },
        { content: 'b', status: 'cancelled' },
      ]),
    ],
  })
  await h.fire()
  assert.equal(h.synthetic.length, 0)
})

test('does not resume when there are no todos', async () => {
  const h = await harness({ messages: [{ type: 'assistant', content: [{ type: 'text', text: 'hi' }] }] })
  await h.fire()
  assert.equal(h.synthetic.length, 0)
})

// A set that changes on every read, so the stall check never fires and only
// the cap can stop the loop.
function changingTodos(prefix) {
  let n = 0
  return async () => {
    n++
    return [assistant([{ content: `${prefix} ${n}`, status: 'pending' }])]
  }
}

test('stops at maxResumes', async () => {
  const h = await harness({ messages: changingTodos('step'), options: { maxResumes: 3 } })
  for (let i = 0; i < 10; i++) await h.fire()
  assert.equal(h.synthetic.length, 3)
})

test('defaults to 5 resumes', async () => {
  const h = await harness({ messages: changingTodos('step') })
  for (let i = 0; i < 10; i++) await h.fire()
  assert.equal(h.synthetic.length, 5)
})

test('stops when the remaining todos did not change', async () => {
  const h = await harness({ messages: [assistant([{ content: 'same', status: 'pending' }])] })
  await h.fire()
  await h.fire()
  await h.fire()
  assert.equal(h.synthetic.length, 1)
})

test('the cap survives a restart', async () => {
  const store = new Map()
  const first = await harness({ messages: changingTodos('step'), options: { maxResumes: 2 }, store })
  for (let i = 0; i < 5; i++) await first.fire()
  assert.equal(first.synthetic.length, 2)

  const second = await harness({ messages: changingTodos('step'), options: { maxResumes: 2 }, store })
  for (let i = 0; i < 5; i++) await second.fire()
  assert.equal(second.synthetic.length, 0)
})

test('the stall check survives a restart', async () => {
  const store = new Map()
  const first = await harness({ messages: [assistant([{ content: 'same', status: 'pending' }])], store })
  await first.fire()
  assert.equal(first.synthetic.length, 1)

  const second = await harness({ messages: [assistant([{ content: 'same', status: 'pending' }])], store })
  await second.fire()
  assert.equal(second.synthetic.length, 0)
})

test('a throwing storage read does not stop the resume', async () => {
  let idle
  const ctx = {
    session: {
      hook: async (name, cb) => {
        if (name === 'experimental.idle') idle = cb
        return { dispose: async () => {} }
      },
      context: async () => ({ data: [assistant([{ content: 'open', status: 'pending' }])] }),
      synthetic: async () => {},
    },
    storage: {
      get: async () => {
        throw new Error('boom')
      },
      set: async () => {},
    },
  }
  await plugin.setup(ctx)
  await idle({ sessionID: 's1', background: [] })
})

test('resumes again once the remaining set changes', async () => {
  const todos = [
    { content: 'alpha', status: 'pending' },
    { content: 'beta', status: 'pending' },
  ]
  const h = await harness({ messages: [assistant(todos)] })
  await h.fire()
  todos[0].status = 'completed'
  await h.fire()
  assert.equal(h.synthetic.length, 2)
  assert.doesNotMatch(h.synthetic[1].text, /alpha/)
  assert.match(h.synthetic[1].text, /beta/)
})

test('an active /goal means no resume', async () => {
  const h = await harness({
    messages: [assistant([{ content: 'open', status: 'pending' }])],
    goal: { status: 'active' },
  })
  await h.fire()
  assert.equal(h.synthetic.length, 0)
})

test('a paused /goal does not block the resume', async () => {
  const h = await harness({
    messages: [assistant([{ content: 'open', status: 'pending' }])],
    goal: { status: 'paused' },
  })
  await h.fire()
  assert.equal(h.synthetic.length, 1)
})

test('a background subagent for this session means no resume', async () => {
  const h = await harness({ messages: [assistant([{ content: 'open', status: 'pending' }])] })
  await h.fire([{ kind: 'subagent', sessionID: 's1' }])
  assert.equal(h.synthetic.length, 0)
})

test('a background item of another session does not block', async () => {
  const h = await harness({ messages: [assistant([{ content: 'open', status: 'pending' }])] })
  await h.fire([{ kind: 'subagent', sessionID: 'other' }])
  assert.equal(h.synthetic.length, 1)
})

test('a malformed context list neither throws nor resumes', async () => {
  for (const messages of [
    null,
    'not a list',
    42,
    { data: 'nope' },
    [{ type: 'assistant', content: [{ type: 'tool', name: 'todowrite' }] }],
    [{ type: 'assistant', content: [{ type: 'tool', name: 'todowrite', state: {} }] }],
    [{ type: 'assistant', content: [{ type: 'tool', name: 'todowrite', state: { status: 'completed' } }] }],
    [assistant([{ content: 'x', status: 'pending' }], 'todowrite', 'running')],
  ]) {
    const h = await harness({ messages })
    await h.fire()
    assert.equal(h.synthetic.length, 0, `must not resume for ${JSON.stringify(messages)}`)
  }
})

test('reads todos from the raw { data } envelope the client returns', async () => {
  const h = await harness({
    messages: async () => ({ data: [assistant([{ content: 'wrapped', status: 'pending' }])] }),
  })
  await h.fire()
  assert.equal(h.synthetic.length, 1)
  assert.match(h.synthetic[0].text, /wrapped/)
})

test('uses the last completed todowrite', async () => {
  const h = await harness({
    messages: [
      assistant([{ content: 'stale', status: 'pending' }]),
      assistant([{ content: 'fresh', status: 'completed' }]),
    ],
  })
  await h.fire()
  assert.equal(h.synthetic.length, 0)
})

test('swallows a throwing session.context', async () => {
  let idle
  const ctx = {
    session: {
      hook: async (name, cb) => {
        if (name === 'experimental.idle') idle = cb
        return { dispose: async () => {} }
      },
      message: {
        list: async () => {
          throw new Error('boom')
        },
      },
      synthetic: async () => {
        throw new Error('must not be called')
      },
    },
    storage: memoryStorage(),
  }
  await plugin.setup(ctx)
  await idle({ sessionID: 's1', background: [] })
})

function logFile() {
  return path.join(mkdtempSync(path.join(tmpdir(), 'todo-enforcer-')), 'nested', 'metrics.jsonl')
}

function readEvents(file) {
  return readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
}

function shape(events) {
  return events.map((e) => [e.plugin, e.event, e.outcome, e.reason, e.open, e.resumes])
}

test('resolves the log target from the option value', () => {
  assert.equal(resolveLogTarget(undefined), null)
  assert.equal(resolveLogTarget(''), null)
  assert.equal(resolveLogTarget(false), null)
  assert.equal(resolveLogTarget('/tmp/x.jsonl'), '/tmp/x.jsonl')
  assert.match(resolveLogTarget(true), /plugin-metrics\.jsonl$/)
  assert.equal(resolveLogTarget('1'), resolveLogTarget(true))
})

test('logs a resume then a stall, without any todo text', async () => {
  const file = logFile()
  const h = await harness({
    options: { log: file },
    messages: [assistant([{ content: 'secret todo text', status: 'pending' }])],
  })
  await h.fire()
  await h.fire()
  const events = readEvents(file)
  assert.deepEqual(shape(events), [
    ['opencode-todo-enforcer', 'idle', 'resume', 'resumed', 1, 1],
    ['opencode-todo-enforcer', 'idle', 'skip', 'stalled', 1, 1],
  ])
  assert.equal(JSON.stringify(events).includes('secret todo text'), false)
  for (const event of events) assert.match(event.ts, /^\d{4}-\d{2}-\d{2}T/)
})

test('logs the background, goal and empty-todo skips', async () => {
  const file = logFile()
  const open = [assistant([{ content: 'open', status: 'pending' }])]

  const background = await harness({ options: { log: file }, messages: open })
  await background.fire([{ kind: 'subagent', sessionID: 's1' }])

  const goal = await harness({ options: { log: file }, messages: open, goal: { status: 'active' } })
  await goal.fire()

  const empty = await harness({
    options: { log: file },
    messages: [{ type: 'assistant', content: [{ type: 'text', text: 'hi' }] }],
  })
  await empty.fire()

  assert.deepEqual(shape(readEvents(file)), [
    ['opencode-todo-enforcer', 'idle', 'skip', 'background', 0, 0],
    ['opencode-todo-enforcer', 'idle', 'skip', 'goal_active', 0, 0],
    ['opencode-todo-enforcer', 'idle', 'skip', 'no_open_todos', 0, 0],
  ])
})

test('logs max_resumes when the cap is reached', async () => {
  const file = logFile()
  const h = await harness({ options: { log: file, maxResumes: 1 }, messages: changingTodos('step') })
  await h.fire()
  await h.fire()
  assert.deepEqual(shape(readEvents(file)), [
    ['opencode-todo-enforcer', 'idle', 'resume', 'resumed', 1, 1],
    ['opencode-todo-enforcer', 'idle', 'skip', 'max_resumes', 1, 1],
  ])
})

test('logs an error outcome when the context lookup throws', async () => {
  const file = logFile()
  let idle
  const ctx = {
    options: { log: file },
    session: {
      hook: async (name, cb) => {
        if (name === 'experimental.idle') idle = cb
        return { dispose: async () => {} }
      },
      context: async () => {
        throw new Error('boom')
      },
      synthetic: async () => {},
    },
    storage: memoryStorage(),
  }
  await plugin.setup(ctx)
  await idle({ sessionID: 's1', background: [] })
  assert.deepEqual(shape(readEvents(file)), [
    ['opencode-todo-enforcer', 'idle', 'skip', 'error', 0, 0],
  ])
})

test('a log path that cannot be opened never breaks the resume', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'todo-enforcer-'))
  const blocker = path.join(dir, 'file')
  writeFileSync(blocker, 'x')
  const h = await harness({
    options: { log: path.join(blocker, 'metrics.jsonl') },
    messages: [assistant([{ content: 'open', status: 'pending' }])],
  })
  await h.fire()
  assert.equal(h.synthetic.length, 1)
})

test('disables itself and logs setup when todowrite is absent', async () => {
  const file = logFile()
  const h = await harness({
    options: { log: file },
    tool: { list: async () => [{ id: 'bash' }] },
    expectHook: false,
  })
  assert.equal(h.hasHook(), false)
  const events = readEvents(file)
  assert.equal(events.length, 1)
  assert.equal(events[0].plugin, 'opencode-todo-enforcer')
  assert.equal(events[0].event, 'setup')
  assert.equal(events[0].outcome, 'disabled')
  assert.equal(events[0].reason, 'todos_disabled')
})

test('keeps working when tool.list throws', async () => {
  const h = await harness({
    tool: { list: async () => { throw new Error('boom') } },
    messages: [assistant([{ content: 'open', status: 'pending' }])],
  })
  await h.fire()
  assert.equal(h.synthetic.length, 1)
})

test('keeps working when tool.list returns an empty list', async () => {
  const h = await harness({ tool: { list: async () => [] } })
  assert.equal(h.hasHook(), true)
})

test('idle re-checks the tool list when it was unknown at setup', async () => {
  const file = logFile()
  let calls = 0
  const tool = {
    list: async () => {
      calls++
      if (calls === 1) throw new Error('boom')
      return [{ id: 'bash' }]
    },
  }
  const h = await harness({
    options: { log: file },
    tool,
    messages: [{ type: 'assistant', content: [{ type: 'text', text: 'hi' }] }],
  })
  await h.fire()
  assert.deepEqual(shape(readEvents(file)), [
    ['opencode-todo-enforcer', 'idle', 'skip', 'todos_disabled', 0, 0],
  ])
})

test('idle keeps no_open_todos when the tool list stays unknown', async () => {
  const file = logFile()
  const h = await harness({
    options: { log: file },
    tool: { list: async () => { throw new Error('boom') } },
    messages: [{ type: 'assistant', content: [{ type: 'text', text: 'hi' }] }],
  })
  await h.fire()
  assert.deepEqual(shape(readEvents(file)), [
    ['opencode-todo-enforcer', 'idle', 'skip', 'no_open_todos', 0, 0],
  ])
})
