# Private prompt transport (board issue yBLxLryis9hNBuoatP4nLK-moaning)

`antonina agent run` accepts exactly one prompt source: `--prompt`,
`--prompt-file <absolute path>`, or `--prompt-stdin`. File/stdin prompts are read
inside the process and persisted in the agent's 0600 metadata. Their content is
never placed in argv or an environment variable. `--steer` with a file/stdin
source is refused, because a queued steer cannot carry the transport marker.

`readPromptFile` requires an absolute path, an openable regular file (no
symlink), ownership by the current uid, and no group/other permission bits.
Both sources reject empty, >8 MiB, and invalid UTF-8 prompts with stable error
messages that never echo prompt content. The 8 MiB bound admits 250 KiB work.

The runner marks accepted file/stdin prompts with optional metadata
`prompt_transport: 'stdin'`. `buildAgentCommand(..., viaStdin)` then omits the
trailing positional prompt, the runner drops `ANTONINA_PROMPT` from the backend
environment, and pipes the exact prompt to OpenCode's stdin. OpenCode's
noninteractive `run` reads stdin when no message argument is supplied. Recovery
prompts use the same pipe. Inline prompts keep their existing transport.

`host-integration/antonina-orchestrator-turn.prompt-file` is a **draft, not
installed**: it writes the full prompt (all ordered model comments and every
open issue) to a 0600 file under `$XDG_STATE_HOME/antonina/scheduler-prompts`,
passes `--prompt-file`, and removes the file on every exit path. The same
private state holds a 0700 `delegate/` directory: the prompt instructs the
scheduler to write each delegated task with its file-writing tool -- never
argv, a shell heredoc or an environment variable -- to a new 0600 file there
and pass it with `antonina-scheduler-launch --prompt-file`, and the turn
removes that directory on every exit path, including timeout and cancellation.
The live hotfix and operator configuration are untouched. Its
model-configuration section documents the optional per-model `variant` field
alongside `model` and `comment`, so an operator reordering the list does not
mistake a variant for part of the canonical model ID.

`host-integration/antonina-scheduler-launch` is the same kind of **draft host
glue, not product code** (Python, installed outside this repository): it composes
the issue body, delegated task and newest handoff excerpt and hands that whole
string to `agent run --prompt-stdin`, so the composing process never places it in
argv either. Its own delegated-task input accepts exactly one of `--prompt`
(legacy inline transport), `--prompt-file` or `--prompt-stdin`. A prompt file
must be absolute, opened with `O_NOFOLLOW`, a regular file owned by the current
user, and not group- or world-accessible; file and stdin share the product
transport's 8 MiB bound and strict UTF-8 rule, the file descriptor is always
closed, and stable errors never echo prompt content.

`host-integration/antonina-scheduler-launch.test.mjs` drives the real script
with stub host commands and a ~250 KiB multi-byte prompt through both the file
and stdin sources, asserts the prompt reaches `agent run` stdin only, covers the
refusal cases (relative path, missing file, symlink, directory, group-readable
file, empty, invalid UTF-8, oversized), checks source exclusivity, keeps a
single-argv E2BIG control for the inline path, and checks the failed-run release
path. `host-integration/antonina-orchestrator-turn.test.mjs` drives the real
turn script and checks the delegation instruction plus cleanup on success,
failure, timeout and cancellation. Both need `python3` (and `sh`) and are not in
the root chain, so run them directly:

```sh
node --test host-integration/antonina-scheduler-launch.test.mjs \
  host-integration/antonina-orchestrator-turn.test.mjs
```

Coverage: `packages/cli/test/agent-prompt-file.test.mjs`,
`packages/cli/test/scheduler-prompt-file.integration.test.mjs` (240 KiB model
comment + 120 open issues, E2BIG control, private file deletion),
`packages/cli/test/agent.e2e.test.mjs` (a >250 KiB multi-byte `--prompt-file`
prompt reaches the backend through stdin, never argv), and
`packages/agent-runtime/test/prompt-file-transport.test.mjs` (270 KiB from
metadata to backend stdin with no argv/env leak).
