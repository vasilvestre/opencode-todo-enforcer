# opencode-todo-enforcer

Resumes an idle OpenCode v2 session while its todos are still open.

This project is not built by the OpenCode team and is not affiliated with it in any way.

Only OpenCode v2 is supported. OpenCode v1 is not.

When the agent stops with work left in its todo list, the plugin sends it back
with the list of what remains. The agent either finishes each item or marks it
cancelled.

```text
todo-enforcer: 2 todo(s) are still open.
- [pending] write the migration
- [in_progress] update the tests

Finish each one, or mark it cancelled with todowrite. Do not stop until every todo is completed or cancelled.
```

## Install

```sh
opencode plugin add @vasilvestre/opencode-todo-enforcer
```

Or add it to `opencode.jsonc`:

```jsonc
{
  "plugins": ["@vasilvestre/opencode-todo-enforcer"]
}
```

Requires OpenCode 2. The plugin has one runtime dependency, `@vasilvestre/opencode-plugin-kit`.

## What it does

On every idle event, the plugin:

1. Reads the todos from the last completed `todowrite` tool call in the
   active context, through `session.context`.
2. Does nothing when there are no todos, or when every todo is `completed` or
   `cancelled`.
3. Otherwise resumes the session once with the remaining todos and an
   instruction to finish them or cancel them.
4. Stops resuming that session after 5 resumes.
5. Stops when the remaining todos are identical to the previous resume, because
   the agent made no progress.
6. Does nothing while a subagent or an image is still running for this session.
7. Does nothing while `/goal` is active on this session.

The handler never throws. A failed lookup means "no todos", not a broken
session.

At setup, the plugin reads the tool list from `ctx.tool.list()`. When the list
is non-empty and has no `todowrite` entry, todos are off: the plugin logs one
`setup` event with reason `todos_disabled` and registers no idle hook. When the
list is missing, throws, or is empty, the plugin treats the list as unknown and
keeps working.

To enable todos, turn the feature on in your OpenCode config with
`"experimental": { "todo": true }`, or start OpenCode with
`OPENCODE_FLAGS=todo`. After enabling it, restart OpenCode so the plugin sees
`todowrite` at setup.

## Options

```jsonc
{
  "plugins": [
    ["@vasilvestre/opencode-todo-enforcer", { "maxResumes": 3 }]
  ]
}
```

| Option | Default | Meaning |
| --- | --- | --- |
| `maxResumes` | `5` | How many times the plugin may resume one session |
| `log` | off | Where to append JSONL metrics, see below |

The counter and the last remaining set live in the plugin's own storage, so a
server restart keeps both. A session that already used its resumes does not get
more after a restart.

## Metrics log

The plugin can append one JSON line per idle evaluation. Logging is off by default. Set the `log` option, or the `OPENCODE_PLUGIN_LOG` environment variable:

```jsonc
{
  "plugins": [
    ["@vasilvestre/opencode-todo-enforcer", { "maxResumes": 3, "log": true }]
  ]
}
```

| `log` value | Target file |
| --- | --- |
| absent or empty | nothing is written |
| `true` or `"1"` | `~/.local/share/opencode/plugin-metrics.jsonl` |
| any other string | that path |

The `log` option wins over the environment variable. The plugin creates the parent directory on the first write. A write failure is ignored, so logging never breaks the idle hook.

Each line has `ts` (ISO 8601), `plugin` (`opencode-todo-enforcer`), `event` (`idle` or `setup`), `outcome`, `reason`, and for `idle` lines `open` and `resumes`.

A `setup` line has `outcome` `disabled` and no `open` or `resumes` field:

| `event` | `reason` | `outcome` | Meaning |
| --- | --- | --- | --- |
| `setup` | `todos_disabled` | `disabled` | `todowrite` is absent from the tool list, so no idle hook is registered |
| `idle` | `background` | `skip` | A subagent or image still runs for the session |
| `idle` | `goal_active` | `skip` | `/goal` is active on the session |
| `idle` | `todos_disabled` | `skip` | The tool list was unknown at setup and the idle re-check sees no `todowrite` |
| `idle` | `no_open_todos` | `skip` | No todo is open |
| `idle` | `max_resumes` | `skip` | The session reached `maxResumes` |
| `idle` | `stalled` | `skip` | The open set matches the previous resume |
| `idle` | `resumed` | `resume` | The plugin resumed the session |
| `idle` | `error` | `skip` | A lookup threw and the handler swallowed it |

`open` is the number of open todos, or `0` when the log line comes before the todo read. `resumes` is the session counter after the event, or `0` before the counter is read. The log holds no todo text.

## Known limits

- **It trusts the agent's own `todowrite` state.** A todo the agent never
  writes is invisible. A todo the agent marks `completed` without doing the
  work is accepted.
- **It reads the internal `/goal` storage key.** The key is `session:<id>` in
  OpenCode 2.2.5. If a future OpenCode renames it, the plugin no longer sees an
  active goal and resumes alongside it.
- **`/goal` and this plugin are the two resume mechanisms, and both are
  capped.** `/goal` stops at its round limit, this plugin stops at
  `maxResumes` or at the first stall. Running both gives two independent caps,
  not one.

## Test

```sh
npm test
```

29 tests cover the resume, the cap, the stall check, the `/goal` skip, the
background skip, malformed context lists, the metrics log, the `todos_disabled`
setup and idle paths, and the state kept across a restart.

## License

MIT.
