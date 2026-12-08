import assert from 'node:assert/strict';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import test from 'node:test';

const CLI = resolve('packages/cli/dist/packages/cli/src/main.js');
const OPENCODE_BIN_ENV = 'ANTONINA_OPENCODE_BIN';
// A setting the runtime no longer reads. The tests below set it deliberately, to
// prove that host-capacity configuration can no longer affect a launch.
const ANTONINA_MIN_HEADROOM_ENV = 'ANTONINA_AGENT_MIN_HEADROOM_BYTES';
const REPO_FIXTURE_PARENT = resolve('.antonina-test-tmp');
const PROBE_SENTINEL = 'ANTONINA-FIXTURE-EXEC-OK';

// The fixture must be exec-able: on hosts where tmpdir() is mounted noexec the
// fake backend would fail to exec, and a bare `opencode` lookup would then
// fall through to whatever real backend is on PATH. Probe candidate parents
// and pick the first that can actually exec a script, so a non-exec-able
// location becomes a loud, named host problem instead of a silent substitution.
function execProbe(parent, name) {
  const dir = mkdtempSync(join(parent, name));
  const probe = join(dir, 'probe.sh');
  writeFileSync(probe, `#!/bin/sh\nprintf '%s\\n' "${PROBE_SENTINEL}"\n`, { mode: 0o755 });
  const result = spawnSync(probe, [], { encoding: 'utf8', timeout: 15_000 });
  rmSync(dir, { recursive: true, force: true });
  if (result.error) return { ok: false, reason: String(result.error.code ?? result.error.message) };
  if (result.status !== 0) return { ok: false, reason: `probe exited with status ${result.status}` };
  if (result.stdout.trim() !== PROBE_SENTINEL) {
    return { ok: false, reason: `probe produced ${JSON.stringify(result.stdout)}` };
  }
  return { ok: true, reason: 'exec ok' };
}

function candidateParents() {
  return [tmpdir(), REPO_FIXTURE_PARENT];
}

// Removing the repo-local fixture parent is best effort, and only ever happens
// once it is empty: rmdir fails with ENOTEMPTY while a sibling suite's root is
// still live, which is expected. Any other failure is a real leftover and is
// reported rather than swallowed. (`rmSync(path, { recursive: false })` cannot
// be used here: on a directory it fails EISDIR on Node 22+, which is why the
// earlier bare `catch {}` never removed anything.)
function pruneFixtureParent(t) {
  try {
    rmdirSync(REPO_FIXTURE_PARENT);
  } catch (error) {
    if (error.code === 'ENOTEMPTY' || error.code === 'ENOENT') return;
    t?.diagnostic(`fixture parent ${REPO_FIXTURE_PARENT} left behind: ${error.message}`);
  }
}

// The root's cleanup is registered here, inside selectExecRoot, at the moment
// the directory is created and before the no-exec throw path can be reached:
// a probe failure, a mid-suite abort or a stray file must not leave a directory
// in the worktree.
function selectExecRoot(prefix, parents = candidateParents(), probe = execProbe, t) {
  const failures = [];
  for (const parent of parents) {
    try {
      mkdirSync(parent, { recursive: true });
    } catch (error) {
      failures.push(`${parent}: cannot create fixture parent (${error.message})`);
      continue;
    }
    const outcome = probe(parent, prefix);
    if (outcome.ok) {
      const root = mkdtempSync(join(parent, prefix));
      t?.after(() => {
        rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
        pruneFixtureParent(t);
      });
      return root;
    }
    failures.push(`${parent}: ${outcome.reason}`);
  }
  pruneFixtureParent(t);
  const error = new Error(
    `no exec-capable fixture directory for the fake opencode; tried: ${failures.join('; ')}`,
  );
  error.code = 'ANTONINA_FIXTURE_NOEXEC';
  throw error;
}

function fixture(t) {
  const root = selectExecRoot('antonina-cli-e2e-', undefined, undefined, t);
  const bin = join(root, 'bin');
  const work = join(root, 'work');
  mkdirSync(bin);
  mkdirSync(work);
  const opencode = join(bin, 'opencode');
  const pathBin = join(root, 'path-bin');
  mkdirSync(pathBin);
  const invocations = join(root, 'fixture-invocations.log');
  const escapes = join(root, 'path-escapes.log');
  // Bare `opencode` on PATH resolves to this trap, never to a real backend.
  writeFileSync(join(pathBin, 'opencode'), `#!/bin/sh
printf '%s %s\\n' "$0" "$*" >>'${escapes}'
echo "antonina-test: PATH resolved a non-fixture opencode ($0)" >&2
exit 70
`, { mode: 0o755 });
  writeFileSync(opencode, `#!/bin/sh
printf '%s %s\\n' "$0" "$*" >>'${invocations}'
case "$1" in
  models)
    echo "opencode-go/longcat-2.5-preview-free"
    exit 0
    ;;
  session)
    if [ -n "$ANTONINA_FIXTURE_SESSION_CWD" ] && [ "$(pwd -P)" != "$ANTONINA_FIXTURE_SESSION_CWD" ]; then
      echo '[]'
      exit 0
    fi
    session_agent="$ANTONINA_FIXTURE_SESSION_AGENT"
    if [ -z "$session_agent" ]; then session_agent="$ANTONINA_AGENT_ID"; fi
    printf '[{"id":"ses_fake","title":"antonina-%s","created":100,\"directory\":\"%s\"}]\n' "$session_agent" "$(pwd -P)"
    exit 0
    ;;
  run)
    if [ -n "$ANTONINA_TEST_CALLS" ]; then
      printf '%s\n' "$*" >>"$ANTONINA_TEST_CALLS"
    fi
    # Opt-in capture of the prompt the runtime pipes over stdin. Only the
    # prompt-file/stdin tests set this: every other invocation leaves stdin
    # inherited, where an unconditional cat could block or steal a terminal.
    if [ -n "$ANTONINA_TEST_STDIN" ]; then
      cat >"$ANTONINA_TEST_STDIN"
    fi
    last=""
    for arg in "$@"; do last="$arg"; done
    if [ "$last" = "slow-with-session" ]; then
      echo '{"type":"step_start","sessionID":"ses_fake","part":{"type":"step-start"}}'
      echo "slow-start"
      sleep 30
      exit 0
    fi
    if [ "$last" = "slow" ]; then
      echo "slow-start"
      sleep 30
      exit 0
    fi
    if [ "$last" = "term-trap" ]; then
      # A backend that refuses to die politely: SIGTERM is ignored, so only a
      # SIGKILL escalation to the recorded process group can stop it.
      trap '' TERM
      echo "term-trap-armed"
      sleep 300
      exit 0
    fi
    if [ "$last" = "server-error" ]; then
      marker="$ANTONINA_TEST_CALLS.first-server-error"
      if [ ! -f "$marker" ]; then
        : >"$marker"
        echo '{"name":"UnknownError","data":{"message":"Unexpected server error. Check server logs for details.","ref":"err_e2e"}}'
        exit 1
      fi
    fi
    if [ "$last" = "fatal-error" ]; then
      echo 'Error: Failed to execute statement'
      exit 1
    fi
    if [ "$last" = "die-by-signal" ]; then
      # A backend killed from outside, with no provider error and a log that
      # simply stops: the shape that used to be indistinguishable from a model
      # crash, and from a host OOM kill.
      echo "about to be killed"
      kill -KILL $$
    fi
    # The directory the backend process was actually started in. Reported by
    # the front itself, so a test can compare it with what status claims.
    echo "FAKE_CWD:$(pwd)"
    echo "FAKE:$last"
    exit 0
    ;;
  *)
    exit 2
    ;;
esac
`);
  chmodSync(opencode, 0o755);
  const modelDir = join(root, 'config', 'antonina');
  mkdirSync(modelDir, { recursive: true });
  writeFileSync(join(modelDir, 'config.json'), JSON.stringify({ models: [
    { model: 'opencode-go/longcat-2.5-preview-free', comment: 'isolated fixture; not a product default' },
  ] }));
  const env = {
    ...process.env,
    PATH: `${pathBin}:${process.env.PATH ?? ''}`,
    XDG_STATE_HOME: join(root, 'state'),
    // Trust/credential configuration must also be test-owned: without this the
    // suite would read the operator's real ~/.config/antonina.
    XDG_CONFIG_HOME: join(root, 'config'),
    ANTONINA_TEST_CALLS: join(root, 'opencode-calls.log'),
    [OPENCODE_BIN_ENV]: opencode,
    // The pre-launch capacity guard is exercised on its own, in the cases
    // below. Pinning the threshold to 0 here keeps every other case in this
    // suite independent of the host's live, constantly moving cgroup counters
    // — without this, a launch on a busy host would refuse for real reasons
    // and these tests would be asserting on the weather.
  };
  // Positive control: the fixture about to be used is exec-able and answers.
  const direct = spawnSync(opencode, ['models'], { env, encoding: 'utf8', timeout: 15_000 });
  assert.equal(
    direct.status,
    0,
    `fake opencode fixture ${opencode} is not runnable here: ${direct.error?.code ?? direct.stderr}`,
  );
  assert.match(direct.stdout, /opencode-go\/longcat-2.5-preview-free/);
  // Negative control: a bare `opencode` lookup in this environment hits the
  // trap, so any PATH fall-through is recorded instead of reaching a real host
  // backend.
  const trapped = spawnSync('opencode', ['models'], { env, encoding: 'utf8', timeout: 15_000 });
  assert.equal(trapped.status, 70, 'the PATH trap for bare `opencode` is not armed');
  // Discard the controls' own records; only test-time invocations are asserted.
  rmSync(escapes, { force: true });
  rmSync(invocations, { force: true });
  t.after(() => {
    assert.deepEqual(
      pathEscapes({ escapes }),
      [],
      'a non-fixture opencode was executed via PATH during this test',
    );
  });
  return { root, work, env, opencode, escapes, invocations };
}

function fixtureInvocations(env) {
  if (!existsSync(env.ANTONINA_TEST_CALLS)) return [];
  return readFileSync(env.ANTONINA_TEST_CALLS, 'utf8').split('\n').filter(Boolean);
}

function pathEscapes(fixtureHandle) {
  const { escapes } = fixtureHandle;
  if (!existsSync(escapes)) return [];
  return readFileSync(escapes, 'utf8').split('\n').filter(Boolean);
}

// Asserts the fake backend, at its exact absolute path, is the program that ran.
function assertFixtureInvoked(fixtureHandle, expected) {
  const { env, opencode } = fixtureHandle;
  const escapes = pathEscapes(fixtureHandle);
  assert.deepEqual(
    escapes,
    [],
    `a non-fixture opencode was executed via PATH: ${escapes.join(' | ')}`,
  );
  assert.ok(isAbsolute(opencode), 'the backend fixture must be addressed by absolute path');
  const recorded = existsSync(fixtureHandle.invocations)
    ? readFileSync(fixtureHandle.invocations, 'utf8').split('\n').filter(Boolean)
    : [];
  for (const line of recorded) {
    assert.equal(
      line.split(' ')[0],
      opencode,
      `a program other than the fixture backend was executed as the backend: ${line}`,
    );
  }
  if (expected === undefined) return;
  const calls = fixtureInvocations(env);
  assert.ok(
    calls.some((line) => line.includes(expected)),
    `expected the fixture backend (${opencode}) to be invoked with ${JSON.stringify(expected)}; saw ${JSON.stringify(calls)}`,
  );
}

function run(args, env) {
  return spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8', timeout: 15_000 });
}

// Board issue 320: `agent new` mints its own id and prints exactly it and a
// newline on stdout. This helper runs the command, asserts it succeeded, and
// returns the generated id, so a test can name the agent it just created
// without hardcoding one. The caller supplies only the non-id options.
function newAgent(env, args = []) {
  const created = run(['agent', 'new', ...args], env);
  assert.equal(created.status, 0, created.stderr);
  return created.stdout.trim();
}

function metaPath(root, id) {
  return join(root, 'state', 'antonina', 'agents', id, 'meta.json');
}

// The ids of every agent directory present under the test's state root. Used
// where a test must prove that a refused `new`/fork created *nothing*, which
// cannot be phrased against a generated id it never received.
function agentDirs(root) {
  const dir = join(root, 'state', 'antonina', 'agents');
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

function readMetaPath(root, id) {
  return JSON.parse(readFileSync(metaPath(root, id), 'utf8'));
}

async function waitFor(root, id, predicate, timeoutMs = 8_000) {
  const path = metaPath(root, id);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const meta = JSON.parse(readFileSync(path, 'utf8'));
      if (predicate(meta)) return meta;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for agent ${id}`);
}

test('built CLI runs a fresh prompt then continues the discovered OpenCode session', async (t) => {
  const handle = fixture(t);
  const { root, work, env } = handle;
  const created = run(['agent', 'new', '--cwd', work, '--json'], env);
  assert.equal(created.status, 0, created.stderr);
  const agent_a11d = JSON.parse(created.stdout).id;
  assert.equal(JSON.parse(created.stdout).state, 'idle');

  const first = run(['agent', 'run', '--id', agent_a11d, '--detach', '--prompt', 'hello'], env);
  assert.equal(first.status, 0, first.stderr);
  const firstDone = await waitFor(root, agent_a11d, (meta) => meta.state === 'clearexit' && meta.active_runner === false);
  assert.equal(firstDone.native_session_id, 'ses_fake');
  assert.equal(firstDone.prompt_count, 1);

  const second = run(['agent', 'run', '--id', agent_a11d, '--detach', '--prompt', 'again'], env);
  assert.equal(second.status, 0, second.stderr);
  const secondDone = await waitFor(root, agent_a11d, (meta) => meta.state === 'clearexit' && meta.prompt_count === 2 && meta.active_runner === false);
  assert.equal(secondDone.native_session_id, 'ses_fake');
  const log = readFileSync(join(root, 'state', 'antonina', 'agents', agent_a11d, 'output.log'), 'utf8');
  assert.match(log, /FAKE:hello/);
  assert.match(log, /FAKE:again/);
  assertFixtureInvoked(handle, 'hello');
  assertFixtureInvoked(handle, 'again');
});

test('built CLI dispatches an oversized multi-byte --prompt-file prompt through stdin', async (t) => {
  const handle = fixture(t);
  const { root, work, env } = handle;
  const agentId = newAgent(env, ['--cwd', work]);
  // One string well past Linux's per-argument MAX_ARG_STRLEN (~131072 bytes),
  // with multi-byte characters so a byte/character mix-up cannot pass.
  const marker = 'ARGV-LIMIT-MARKER';
  const prompt = `${marker} Ω frontier line\n`.repeat(9_000);
  assert.ok(Buffer.byteLength(prompt) > 250 * 1024, `only ${Buffer.byteLength(prompt)} bytes`);
  const promptPath = join(root, 'oversized.prompt');
  writeFileSync(promptPath, prompt, { mode: 0o600 });
  const stdinPath = join(root, 'backend-stdin.txt');

  const started = run(
    ['agent', 'run', '--id', agentId, '--detach', '--prompt-file', promptPath],
    { ...env, ANTONINA_TEST_STDIN: stdinPath },
  );
  assert.equal(started.status, 0, started.stderr);
  const done = await waitFor(
    root,
    agentId,
    (meta) => meta.state === 'clearexit' && meta.active_runner === false,
    20_000,
  );
  assert.equal(done.prompt_count, 1);

  const captured = readFileSync(stdinPath);
  assert.equal(captured.length, Buffer.byteLength(prompt), 'backend stdin byte length differs');
  assert.ok(captured.equals(Buffer.from(prompt, 'utf8')), 'backend stdin is not the exact prompt');
  // The prompt itself must never appear in the backend argv recorded by the
  // fixture; only the private file path may cross that boundary, and even the
  // path is consumed by the CLI before the backend is spawned.
  assert.ok(
    !fixtureInvocations(env).join('\n').includes(marker),
    'prompt content reached backend argv',
  );
});

test('hard steer interrupts the running process group and drains redirect FIFO', async (t) => {
  const handle = fixture(t);
  const { root, work, env } = handle;
  const agent_beef = newAgent(env, ['--cwd', work]);
  assert.equal(run(['agent', 'run', '--id', agent_beef, '--detach', '--prompt', 'slow'], env).status, 0);
  await waitFor(root, agent_beef, (meta) => meta.state === 'running' && typeof meta.pid === 'number');

  const steer = run(['agent', 'run', '--id', agent_beef, '--steer', '--detach', '--prompt', 'redirect'], env);
  assert.equal(steer.status, 0, steer.stderr);
  const done = await waitFor(root, agent_beef, (meta) => meta.state === 'clearexit' && meta.prompt_count === 2 && meta.active_runner === false, 12_000);
  assert.equal(done.native_session_id, 'ses_fake');
  const log = readFileSync(join(root, 'state', 'antonina', 'agents', agent_beef, 'output.log'), 'utf8');
  assert.match(log, /slow-start/);
  assert.match(log, /FAKE:redirect/);
  assertFixtureInvoked(handle, 'slow');
  assertFixtureInvoked(handle, 'redirect');
});

test('ordinary prompt remains busy while an invocation is running', async (t) => {
  const handle = fixture(t);
  const { root, work, env } = handle;
  const agent_cafe = newAgent(env, ['--cwd', work]);
  assert.equal(run(['agent', 'run', '--id', agent_cafe, '--detach', '--prompt', 'slow'], env).status, 0);
  await waitFor(root, agent_cafe, (meta) => meta.state === 'running' && typeof meta.pid === 'number');
  const busy = run(['agent', 'run', '--id', agent_cafe, '--detach', '--prompt', 'second'], env);
  assert.equal(busy.status, 1);
  assert.match(busy.stderr, /still running/);
  const killed = run(['agent', 'kill', '--id', agent_cafe], env);
  assert.equal(killed.status, 0, killed.stderr);
  assertFixtureInvoked(handle, 'slow');
});


test('stale reserved work is recovered without overwriting the accepted prompt', async (t) => {
  const handle = fixture(t);
  const { root, work, env } = handle;
  const agent_d00d = newAgent(env, ['--cwd', work]);
  const path = metaPath(root, agent_d00d);
  const meta = JSON.parse(readFileSync(path, 'utf8'));
  Object.assign(meta, {
    state: 'running',
    active_runner: true,
    pending_prompt: 'accepted',
    prompt_count: 1,
    runner_gen: 1,
    runner_reservation: {
      state: 'reserved',
      gen: 1,
      mode: 'new',
      owner_pid: 99999999,
      owner_start_ticks: 1,
      reserved_at: 1,
    },
    started_at: 1,
  });
  writeFileSync(path, JSON.stringify(meta));

  const recovery = run(['agent', 'run', '--id', agent_d00d, '--detach', '--prompt', 'replacement'], env);
  assert.equal(recovery.status, 1);
  assert.match(recovery.stderr, /recovering an already accepted prompt/);
  const done = await waitFor(root, agent_d00d, (value) => value.state === 'clearexit' && value.active_runner === false);
  assert.equal(done.prompt_count, 1);
  const log = readFileSync(join(root, 'state', 'antonina', 'agents', agent_d00d, 'output.log'), 'utf8');
  assert.match(log, /FAKE:accepted/);
  assert.doesNotMatch(log, /FAKE:replacement/);
  assertFixtureInvoked(handle, 'accepted');
});

test('detach acknowledges the runner claim and names the failure when it never lands', async (t) => {
  const handle = fixture(t);
  const { root, work, env } = handle;
  const agent_e207 = newAgent(env, ['--cwd', work]);

  // External tree teardown: kill the detached runner as soon as it appears,
  // before it can claim ownership -- the Lubko short-lived-job cleanup shape
  // from board issue 207. The killer lives in a file, and it identifies the
  // runner by reading each process's own argv from /proc (argv[2] is the
  // `_runner` handoff and argv[3] is this agent's generated id) rather than by
  // a process name, so it cannot match itself and needs no `pgrep`.
  const killerScript = join(root, 'killer.sh');
  writeFileSync(killerScript, `#!/bin/bash
target="$1"
while true; do
  for entry in /proc/[0-9]*/cmdline; do
    [ -r "$entry" ] || continue
    args=()
    while IFS= read -r -d '' arg; do args+=("$arg"); done < "$entry"
    if [ "\${args[2]}" = "_runner" ] && [ "\${args[3]}" = "$target" ]; then
      pid="\${entry#/proc/}"
      pid="\${pid%/cmdline}"
      kill -9 "$pid" 2>/dev/null
      exit 0
    fi
  done
  sleep 0.005
done
`, { mode: 0o755 });
  const killer = spawn('bash', [killerScript, agent_e207], { stdio: 'ignore' });
  t.after(() => {
    killer.kill('SIGKILL');
    rmSync(killerScript, { force: true });
  });

  // The 10s bounded claim acknowledgement dominates this test's runtime.
  const started = run(['agent', 'run', '--id', agent_e207, '--detach', '--prompt', 'hello', '--json'], env, { timeout: 30_000 });
  assert.equal(started.status, 1, started.stderr);
  assert.match(started.stderr, /never claimed ownership/);

  // The record is failed immediately and specifically -- not a reserved
  // record left to be reconciled into a generic disappearance ~60s later.
  const meta = JSON.parse(readFileSync(metaPath(root, agent_e207), 'utf8'));
  assert.equal(meta.state, 'failed');
  assert.equal(meta.runner_pid, null);
  assert.equal(meta.pid, null);
  assert.equal(meta.error, 'detached runner never claimed ownership within 10s');

  const status = run(['agent', 'status', '--id', agent_e207, '--json'], env);
  assert.equal(status.status, 0, status.stderr);
  const statusBody = JSON.parse(status.stdout);
  assert.equal(statusBody.state, 'failed');
  assert.equal(statusBody.last_error, 'detached runner never claimed ownership within 10s');
  assert.deepEqual(
    JSON.parse(run(['agent', 'list', '--page', '1', '--limit', '10', '--running', '--json'], env).stdout),
    { agents: [], unreadable: [] },
  );
});

test('detach ack carries the claiming runner pid', async (t) => {
  const handle = fixture(t);
  const { root, work, env } = handle;
  const agent_e208 = newAgent(env, ['--cwd', work]);
  const started = run(['agent', 'run', '--id', agent_e208, '--detach', '--prompt', 'hello', '--json'], env);
  assert.equal(started.status, 0, started.stderr);
  const ack = JSON.parse(started.stdout);
  assert.equal(ack.detached, true);
  assert.equal(typeof ack.runner_pid, 'number', 'the ack must name the runner that claimed ownership');
  const meta = JSON.parse(readFileSync(metaPath(root, agent_e208), 'utf8'));
  assert.equal(meta.runner_pid, ack.runner_pid);
  await waitFor(root, agent_e208, (value) => value.state === 'clearexit' && value.active_runner === false);
});

test('status reconciles abandoned running metadata to an explicit failure', (t) => {
  const { root, work, env } = fixture(t);
  const agent_dead = newAgent(env, ['--cwd', work]);
  const path = metaPath(root, agent_dead);
  const meta = JSON.parse(readFileSync(path, 'utf8'));
  Object.assign(meta, {
    state: 'running',
    active_runner: false,
    pending_prompt: null,
    runner_reservation: null,
    pid: 99999999,
    pgid: 99999999,
    start_time: 1,
    invocation_id: 'a'.repeat(32),
    started_at: 1,
  });
  writeFileSync(path, JSON.stringify(meta));

  const status = run(['agent', 'status', '--id', agent_dead, '--json'], env);
  assert.equal(status.status, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).state, 'failed');
  assert.match(readFileSync(path, 'utf8'), /disappeared without a captured exit status/);
});


test('stop on idle is a no-op and preserves idle state', (t) => {
  const { root, work, env } = fixture(t);
  const agent_fade = newAgent(env, ['--cwd', work]);
  const stopped = run(['agent', 'stop', '--id', agent_fade], env);
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.match(stopped.stdout, /already stopped/);
  const meta = JSON.parse(readFileSync(metaPath(root, agent_fade), 'utf8'));
  assert.equal(meta.state, 'idle');
});

test('clean dry-run observes and clean removes old terminal agents', (t) => {
  const { root, work, env } = fixture(t);
  const agent_f00d = newAgent(env, ['--cwd', work]);
  const path = metaPath(root, agent_f00d);
  const meta = JSON.parse(readFileSync(path, 'utf8'));
  // created_at is aged alongside finished_at: since board issue 129 the retention
  // anchor is the LATER of the two, so an agent created seconds ago that claims
  // to have finished in 1970 is a record no writer here can produce.
  Object.assign(meta, { state: 'clearexit', created_at: 1, finished_at: 1, active_runner: false });
  writeFileSync(path, JSON.stringify(meta));

  const dry = run(['agent', 'clean', '--days', '1', '--dry-run'], env);
  assert.equal(dry.status, 0, dry.stderr);
  assert.ok(dry.stdout.includes(agent_f00d), dry.stdout);
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).state, 'clearexit');

  const clean = run(['agent', 'clean', '--days', '1'], env);
  assert.equal(clean.status, 0, clean.stderr);
  assert.ok(clean.stdout.includes(`deleted agent ${agent_f00d}`), clean.stdout);
  assert.throws(() => readFileSync(path, 'utf8'));
});


test('delete without force refuses live work and force converges before removal', async (t) => {
  const { root, work, env } = fixture(t);
  const agent_feed = newAgent(env, ['--cwd', work]);
  assert.equal(run(['agent', 'run', '--id', agent_feed, '--detach', '--prompt', 'slow'], env).status, 0);
  await waitFor(root, agent_feed, (meta) => meta.state === 'running' && typeof meta.pid === 'number');

  const refused = run(['agent', 'delete', '--id', agent_feed], env);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /use --force/);
  assert.equal(JSON.parse(readFileSync(metaPath(root, agent_feed), 'utf8')).state, 'running');

  const forced = run(['agent', 'delete', '--id', agent_feed, '--force'], env);
  assert.equal(forced.status, 0, forced.stderr);
  assert.ok(forced.stdout.includes(`deleted agent ${agent_feed}`), forced.stdout);
  assert.throws(() => readFileSync(metaPath(root, agent_feed), 'utf8'));
});

// The --force runner-reaping block in cmdDelete (packages/cli/src/agent.ts).
// The invariant, in one sentence: when `delete --force` removes an agent that
// owns work, it must first reap the reserved/live runner process itself --
// killing the invocation, escalating to SIGKILL on the runner, and failing
// closed if the runner survives -- so that no orphan runner outlives the
// directory it is writing into. The test below pins the outcome with real
// process identity (PID + start ticks), not with a stubbed seam: a mutant that
// drops the block still prints "deleted agent" and still removes the state
// directory, so only the surviving process distinguishes them.
test('delete --force reaps the live runner process before removing the agent', async (t) => {
  const handle = fixture(t);
  const { root, work, env } = handle;
  const agent_feed1 = newAgent(env, ['--cwd', work]);
  assert.equal(run(['agent', 'run', '--id', agent_feed1, '--detach', '--prompt', 'slow'], env).status, 0);
  const live = await waitFor(
    root,
    agent_feed1,
    (meta) => meta.state === 'running'
      && typeof meta.pid === 'number'
      && meta.active_runner === true
      && typeof meta.runner_pid === 'number'
      && meta.runner_pid > 1,
  );
  const runnerPid = live.runner_pid;
  const runnerTicks = live.runner_start_time;
  const invocationPid = live.pid;
  assert.equal(typeof runnerTicks, 'number', 'the live runner must carry recorded identity facts');
  assert.ok(
    procStartTicks(runnerPid) === runnerTicks,
    `runner ${runnerPid} must be alive with the recorded start ticks before delete`,
  );
  // The runner is detached from this test, so it is reaped here whether or not
  // the command under test did it. On the shipped path delete already killed
  // it, and the group kill below is then a no-op on a dead process group.
  t.after(() => {
    for (const pid of [runnerPid, invocationPid]) {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {}
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
  });

  const forced = run(['agent', 'delete', '--id', agent_feed1, '--force'], env);
  assert.equal(forced.status, 0, forced.stderr);
  assert.ok(forced.stdout.includes(`deleted agent ${agent_feed1}`), forced.stdout);
  assert.throws(() => readFileSync(metaPath(root, agent_feed1), 'utf8'), 'the agent directory must be removed');

  assert.equal(
    procStartTicks(runnerPid),
    null,
    `the reserved runner ${runnerPid} must be reaped before delete --force returns`,
  );
  assert.equal(
    procStartTicks(invocationPid),
    null,
    `the runner's OpenCode invocation ${invocationPid} must be reaped before delete --force returns`,
  );
  assertFixtureInvoked(handle, 'slow');
});

// A reservation that no runner has claimed yet, owned by this (genuinely live)
// test process. The reaping block must still drive the agent to a terminal
// record and say so, instead of silently tombstoning and dropping the
// reservation on the floor: a reserved runner is work that was accepted.
test('delete --force cancels an in-flight runner reservation and reports it', (t) => {
  const { root, work, env } = fixture(t);
  const agent_feed2 = newAgent(env, ['--cwd', work]);
  const path = metaPath(root, agent_feed2);
  const meta = JSON.parse(readFileSync(path, 'utf8'));
  Object.assign(meta, {
    state: 'running',
    active_runner: true,
    runner_pid: null,
    runner_start_time: null,
    pending_prompt: 'accepted',
    prompt_count: 1,
    runner_gen: 1,
    started_at: 1,
    runner_reservation: {
      state: 'reserved',
      gen: 1,
      mode: 'new',
      // This test process is alive and these are its real identity facts, so the
      // reservation is well-formed and held by a live owner. This fixture does
      // NOT exercise `reservationOwnerAlive`: `cmdDelete`'s `ownsWork` tests
      // `deriveState(observed) === 'running'` first, and this fixture sets
      // `state: 'running'`, so the reservation rung is never reached. The
      // reservation facts here are shape, not coverage.
      owner_pid: process.pid,
      owner_start_ticks: procStartTicks(process.pid),
      reserved_at: 1,
    },
  });
  writeFileSync(path, JSON.stringify(meta));

  const refused = run(['agent', 'delete', '--id', agent_feed2], env);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /use --force/);
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).runner_reservation.state, 'reserved');

  const forced = run(['agent', 'delete', '--id', agent_feed2, '--force'], env);
  assert.equal(forced.status, 0, forced.stderr);
  assert.match(
    forced.stdout,
    /cancelled reserved runner work/,
    'delete --force must reap the reservation, not just tombstone it',
  );
  assert.ok(forced.stdout.includes(`deleted agent ${agent_feed2}`), forced.stdout);
  assert.throws(() => readFileSync(path, 'utf8'));
});

// The rung `reservationOwnerAlive` (the `kill(pid, 0)` liveness probe followed
// by the start-ticks comparison in packages/agent-runtime/src/lifecycle.ts) is
// NOT reachable from the delete path, and the case below is what proves it.
//
// `cmdDelete` USED to evaluate:
//   deriveState(observed) === 'running'
//     || invocationAlive(observed)
//     || activeRunnerFlag(observed) === true
//     || reservationInFlight(observed)
//     || pending !== null
// and `||` short-circuits. `reservationInFlight` only consults the reservation
// when `activeRunnerFlag` is exactly true (a false flag returns early, and a
// malformed one fails closed), so `reservationOwnerAlive` was only ever entered
// under an active_runner of true -- which is the THIRD disjunct, and therefore
// already short-circuited before the fourth was ever evaluated. The delete path
// could never reach the rung, for any meta shape.
//
// That disjunct has since been DELETED as unreachable, and
// packages/cli/test/delete-reservation-rung.test.mjs now pins both the absence
// and the reasoning above. This file is left describing the original shape
// because the case below is still meaningful: it pins the refusal that the
// `activeRunnerFlag` disjunct earns on its own, which is exactly the behaviour
// that made the dead disjunct look load-bearing.
//
// The rung is NOT dead code globally. It is dead only with respect to
// `cmdDelete` (and, for the same reason, `stopLike` at agent.ts:720, which
// puts the same `activeRunnerFlag` disjunct in front of `reservationInFlight`).
// `reconcileDeadMeta` calls `reservationInFlight` with no such disjunct in
// front of it, and reaches it from `list`, `status`, `log` and `wait` via
// `reconcileAgent`. The rung is live and load-bearing on those paths, and
// board 118's b7b152e is the coverage for it. Do not read the above as a
// licence to remove `reservationOwnerAlive`.
//
// The observable consequence: with a persisted state that does not derive to
// 'running' and an expired reservation owned by this (live) test process,
// `delete` WITHOUT `--force` is refused -- contradicting board 118's comment
// that such an agent is deletable. The refusal is earned by the active_runner
// disjunct, not by the reservation check, which is why these two cases (whose
// start ticks deliberately disagree) are indistinguishable.
test('delete refuses a non-running agent whose expired reservation owner has mismatched start ticks', (t) => {
  const { root, work, env } = fixture(t);
  const agent_feed3 = newAgent(env, ['--cwd', work]);
  const path = metaPath(root, agent_feed3);
  const meta = JSON.parse(readFileSync(path, 'utf8'));
  const realTicks = procStartTicks(process.pid);
  assert.ok(realTicks !== null, 'this test process must expose real start ticks for the sibling case to mean anything');
  Object.assign(meta, {
    // 'stopped' is terminal, so deriveState() !== 'running' and the first
    // disjunct is false.
    state: 'stopped',
    active_runner: true,
    runner_pid: null,
    runner_start_time: null,
    pending_prompt: null,
    runner_gen: 1,
    started_at: 1,
    runner_reservation: {
      state: 'reserved',
      gen: 1,
      mode: 'new',
      // A live pid, but with start ticks that are NOT this process's, so the
      // identity check inside reservationOwnerAlive would fail if it were read.
      owner_pid: process.pid,
      owner_start_ticks: realTicks + 1,
      // Far outside RUNNER_RESERVATION_GRACE_SECONDS, so the grace window
      // cannot be what makes the reservation in flight either.
      reserved_at: 1,
    },
  });
  writeFileSync(path, JSON.stringify(meta));
  const before = readFileSync(path, 'utf8');

  const refused = run(['agent', 'delete', '--id', agent_feed3], env);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /use --force/);
  // Whole-file compare, not field-by-field: the refusal is thrown before
  // `updateMeta` runs, so a refused delete must not rewrite anything at all.
  assert.equal(readFileSync(path, 'utf8'), before, 'a refused delete must leave the metadata byte-identical');

  // Sibling negative case: same shape, but the live pid's start ticks DO match.
  // Both are refused, and identically -- the delete path cannot tell them apart,
  // which is exactly the short-circuit this pins.
  const agent_feed4 = newAgent(env, ['--cwd', work]);
  const path4 = metaPath(root, agent_feed4);
  const meta4 = JSON.parse(readFileSync(path4, 'utf8'));
  Object.assign(meta4, {
    state: 'stopped',
    active_runner: true,
    runner_pid: null,
    runner_start_time: null,
    pending_prompt: null,
    runner_gen: 1,
    started_at: 1,
    runner_reservation: {
      state: 'reserved',
      gen: 1,
      mode: 'new',
      owner_pid: process.pid,
      owner_start_ticks: realTicks,
      reserved_at: 1,
    },
  });
  writeFileSync(path4, JSON.stringify(meta4));

  const refused4 = run(['agent', 'delete', '--id', agent_feed4], env);
  assert.equal(refused4.status, 1);
  assert.match(refused4.stderr, /use --force/);
  assert.equal(JSON.parse(readFileSync(path4, 'utf8')).runner_reservation.state, 'reserved');
});

// /proc entries for a freshly spawned process can lag, and a reaped process has
// no entry at all: null means "gone", which is what these tests assert on.
function procStartTicks(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const after = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const ticks = Number(after[19]);
    return Number.isFinite(ticks) ? ticks : null;
  } catch {
    return null;
  }
}

// The process group a PID actually belongs to, read the same way the runtime
// reads it. A recorded pgid that disagrees with this is a signal into a group
// the victim is not in, which is a silent no-op.
function procPgrp(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2]);
  } catch {
    return null;
  }
}

// A process is gone when it has no /proc entry at all, and also when the entry
// it does have belongs to a different process (PID reuse). Comparing the start
// ticks is what makes the second case decidable without a name.
function sameProcess(pid, ticks) {
  const observed = procStartTicks(pid);
  return observed !== null && observed === ticks;
}

test('delete tombstone blocks later prompt reservation', (t) => {
  const { root, work, env } = fixture(t);
  const agent_face = newAgent(env, ['--cwd', work]);
  const path = metaPath(root, agent_face);
  const meta = JSON.parse(readFileSync(path, 'utf8'));
  meta.delete_pending = true;
  writeFileSync(path, JSON.stringify(meta));

  const prompt = run(['agent', 'run', '--id', agent_face, '--detach', '--prompt', 'must-not-run'], env);
  assert.equal(prompt.status, 1);
  assert.match(prompt.stderr, /still running|redirect/);
  const after = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(after.pending_prompt ?? null, null);
  assert.equal(after.active_runner, false);
  assert.equal(after.prompt_count, 0);
});


test('transient backend 5xx recovers without replaying the original prompt', async (t) => {
  const handle = fixture(t);
  const { root, work, env } = handle;
  const agent_bad1 = newAgent(env, ['--cwd', work]);
  assert.equal(run(['agent', 'run', '--id', agent_bad1, '--detach', '--prompt', 'server-error'], env).status, 0);
  await waitFor(root, agent_bad1, (meta) => meta.state === 'clearexit' && meta.active_runner === false);

  const status = run(['agent', 'status', '--id', agent_bad1, '--json'], env);
  assert.equal(status.status, 0, status.stderr);
  const body = JSON.parse(status.stdout);
  assert.equal(body.state, 'clearexit');
  assert.equal(body.backend_error, null, 'a recovered provider failure is not terminal');
  assert.equal(body.prompts, 1, 'the one accepted user turn has one successful result');
  const calls = readFileSync(env.ANTONINA_TEST_CALLS, 'utf8').split('\n').filter(Boolean);
  assert.equal(calls.length, 2);
  assert.match(calls[0], /server-error$/);
  assert.match(calls[1], /--session ses_fake/);
  assert.match(calls[1], /Antonina is recovering/);
  assert.doesNotMatch(calls[1], /server-error/);
  assertFixtureInvoked(handle, 'server-error');
});


test('prompt recovers an existing OpenCode session when durable session id was lost', async (t) => {
  const handle = fixture(t);
  const { root, work, env } = handle;
  // Reproduce real OpenCode: session list returns only sessions for its cwd.
  // The caller runs in the repository; the agent runs in its own worktree.
  env.ANTONINA_FIXTURE_SESSION_CWD = work;
  const agent_a11d = newAgent(env, ['--cwd', work]);
  // The fixture titles its session after the agent id. The runner-side probe
  // carries ANTONINA_AGENT_ID, but the CLI-side recovery probe below does not,
  // so the test names the title the fixture should advertise.
  env.ANTONINA_FIXTURE_SESSION_AGENT = agent_a11d;
  assert.equal(run(['agent', 'run', '--id', agent_a11d, '--detach', '--prompt', 'first'], env).status, 0);
  await waitFor(root, agent_a11d, (meta) => meta.state === 'clearexit' && meta.active_runner === false);

  const path = metaPath(root, agent_a11d);
  const meta = JSON.parse(readFileSync(path, 'utf8'));
  meta.native_session_id = null;
  writeFileSync(path, JSON.stringify(meta));

  assert.equal(run(['agent', 'run', '--id', agent_a11d, '--detach', '--prompt', 'recovered'], env).status, 0);
  const done = await waitFor(
    root,
    agent_a11d,
    (value) => value.state === 'clearexit' && value.prompt_count === 2 && value.active_runner === false,
  );
  assert.equal(done.native_session_id, 'ses_fake');

  const calls = readFileSync(env.ANTONINA_TEST_CALLS, 'utf8');
  assert.match(calls, /run --auto --format json --session ses_fake .* recovered/);
  assertFixtureInvoked(handle, 'recovered');
});


// Board issue 320: `agent new` mints a case-sensitive opaque id. The legacy
// IDs are opaque and case-sensitive, as pinned by the runtime tests; this case keeps the
// CLI-boundary exit-code distinction between an id that is not an id at all
// (usage, 2) and a well-formed id that is not found (3).
test('a generated id round-trips through status, and unknown ids keep their exit codes', (t) => {
  const { root, work, env } = fixture(t);
  const agentId = newAgent(env, ['--cwd', work]);
  assert.doesNotThrow(() => readFileSync(metaPath(root, agentId), 'utf8'));

  const status = run(['agent', 'status', '--id', agentId, '--json'], env);
  assert.equal(status.status, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).id, agentId);

  // A generated id is case-sensitive: where lowercasing changes it, the
  // lowercased spelling is a different id and is not found. (When the random
  // suffix happens to be lowercase already the spellings coincide, so the
  // assertion is only meaningful -- and only made -- when they differ.)
  const lowered = agentId.toLowerCase();
  if (lowered !== agentId) {
    assert.equal(run(['agent', 'status', '--id', lowered, '--json'], env).status, 3);
  }

  assert.equal(run(['agent', 'status', '--id', 'not.hex', '--json'], env).status, 2);
  assert.equal(run(['agent', 'status', '--id', 'deadbeef', '--json'], env).status, 3);
});

test('status fails closed on malformed or old metadata, and list names the unreadable record', (t) => {
  const { root, work, env } = fixture(t);
  const agent_cab1e = newAgent(env, ['--cwd', work]);
  const path = metaPath(root, agent_cab1e);

  let meta = JSON.parse(readFileSync(path, 'utf8'));
  meta.created_at = {};
  writeFileSync(path, JSON.stringify(meta));

  const status = run(['agent', 'status', '--id', agent_cab1e, '--json'], env);
  assert.equal(status.status, 1);
  assert.match(status.stderr, /created_at is malformed/);

  // Board 198: the record is still refused and is still named with the same
  // reason, but a sweep no longer dies on one member -- the inventory is
  // served (exit 0) and the unreadable agent is reported as data rather than
  // thrown. Before 198 this asserted exit 1, which is the defect: one
  // unreadable directory made every readable agent unreachable through the
  // commands meant to reach them.
  const listed = run(['agent', 'list', '--page', '1', '--json'], env);
  assert.equal(listed.status, 0, listed.stderr);
  const payload = JSON.parse(listed.stdout);
  assert.equal(payload.agents.length, 0);
  assert.deepEqual(payload.unreadable.map((entry) => entry.id), [agent_cab1e]);
  assert.match(payload.unreadable[0].reason, /created_at is malformed/);

  meta = JSON.parse(readFileSync(path, 'utf8'));
  meta.created_at = 1;
  meta.agent_version = 3;
  writeFileSync(path, JSON.stringify(meta));
  const oldVersion = run(['agent', 'status', '--id', agent_cab1e, '--json'], env);
  assert.equal(oldVersion.status, 1);
  assert.match(oldVersion.stderr, /unsupported managed-agent metadata version: 3/);

  meta = JSON.parse(readFileSync(path, 'utf8'));
  meta.agent_version = 4;
  delete meta.active_runner;
  writeFileSync(path, JSON.stringify(meta));
  const missing = run(['agent', 'status', '--id', agent_cab1e, '--json'], env);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /metadata fields are not canonical/);
});

test('prompt rejects malformed durable cwd before reservation', (t) => {
  const { root, work, env } = fixture(t);
  const agent_c0de = newAgent(env, ['--cwd', work]);
  const path = metaPath(root, agent_c0de);

  const malformedCwd = JSON.parse(readFileSync(path, 'utf8'));
  malformedCwd.cwd = 'relative';
  writeFileSync(path, JSON.stringify(malformedCwd));
  const cwdPrompt = run(['agent', 'run', '--id', agent_c0de, '--detach', '--prompt', 'must-not-run'], env);
  assert.equal(cwdPrompt.status, 1);
  assert.match(cwdPrompt.stderr, /cwd is malformed/);
  let after = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(after.prompt_count, 0);
  assert.equal(after.active_runner, false);

});

test('legacy top-level agent command spellings are not accepted', (t) => {
  const { env } = fixture(t);
  const result = run(['list', '--json'], env);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /expected "agent", "board" or "daemon" command namespace/);
});


test('model commands are nested under agent and top-level model is rejected', (t) => {
  const { env } = fixture(t);
  const list = run(['agent', 'model', 'list'], env);
  assert.equal(list.status, 0, list.stderr);
  assert.equal(JSON.parse(list.stdout).models[0].model, 'opencode-go/longcat-2.5-preview-free');
  const select = run(['agent', 'model', 'select'], env);
  assert.equal(select.status, 0, select.stderr);
  assert.equal(select.stdout.trim(), 'opencode-go/longcat-2.5-preview-free');
  const old = run(['model', 'select'], env);
  assert.equal(old.status, 2);
  assert.match(old.stderr, /expected "agent", "board" or "daemon" command namespace/);
});

test('public CLI help is available at the top level, namespaces, groups, and leaf commands', (t) => {
  const { env } = fixture(t);
  for (const args of [
    ['--help'],
    ['-h'],
    ['agent', '--help'],
    ['agent', 'model', '--help'],
    ['agent', 'model', 'select', '--help'],
    ['board', 'queue', '--help'],
    ['board', 'create', '-h'],
    ['daemon', 'status', '--help'],
  ]) {
    const result = run(args, env);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Usage: antonina /, args.join(' '));
  }
});


test('public CLI rejects positional data arguments', (t) => {
  const { env } = fixture(t);
  const board = run(['board', 'show', '1'], env);
  assert.equal(board.status, 2);
  assert.match(board.stderr, /every data argument must use a named --option/);

  const agent = run(['agent', 'run', '--id', 'a11d', 'do work'], env);
  assert.equal(agent.status, 2);
  assert.match(agent.stderr, /every data argument must use a named --option/);
});


test('attached prompt streams output and returns invocation status', (t) => {
  const handle = fixture(t);
  const { work, env } = handle;
  const agent_ac1d = newAgent(env, ['--cwd', work]);
  const prompt = run(['agent', 'run', '--id', agent_ac1d, '--prompt', 'attached'], env);
  assert.equal(prompt.status, 0, prompt.stderr);
  assert.match(prompt.stdout, /FAKE:attached/);
  assertFixtureInvoked(handle, 'attached');
});

// Board issue 177: run scope. An attached run reports the output of the
// invocation it accepted, not the transcript every earlier run accumulated.
// The two markers below are per-run: the fixture prints `FAKE:<last prompt>`, so
// `FAKE:first` exists only because the first run happened and `FAKE:second` only
// because the second did. That is what makes the exclusion assertion
// non-vacuous -- the excluded text is proven to exist in the same log the third
// command still reads.
test('a second run reports only its own output while agent log keeps the whole history', (t) => {
  const { root, work, env } = fixture(t);
  const agent_177a = newAgent(env, ['--cwd', work]);

  const first = run(['agent', 'run', '--id', agent_177a, '--prompt', 'first'], env);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /FAKE:first/);

  const second = run(['agent', 'run', '--id', agent_177a, '--prompt', 'second'], env);
  assert.equal(second.status, 0, second.stderr);
  // Its own progress is still surfaced...
  assert.match(second.stdout, /FAKE:second/);
  // ...and the earlier run's output is not.
  assert.doesNotMatch(
    second.stdout,
    /FAKE:first/,
    'a second run replayed the first run\'s output instead of its own',
  );

  // Non-vacuity: both runs really did produce output, both really are in the
  // durable log, and both really did reach the backend.
  const durable = readFileSync(join(root, 'state', 'antonina', 'agents', agent_177a, 'output.log'), 'utf8');
  assert.match(durable, /FAKE:first/);
  assert.match(durable, /FAKE:second/);
  const meta = JSON.parse(readFileSync(metaPath(root, agent_177a), 'utf8'));
  assert.equal(meta.prompt_count, 2);

  // The accumulated history is still `agent log`'s, unchanged.
  const log = run(['agent', 'log', '--id', agent_177a, '--lines', '500'], env);
  assert.equal(log.status, 0, log.stderr);
  assert.match(log.stdout, /FAKE:first/, 'agent log no longer reports the first run');
  assert.match(log.stdout, /FAKE:second/, 'agent log no longer reports the second run');
});

// The same boundary across a steer. An attached `--steer` command must not
// replay the invocation it interrupted, and the cursor the runtime records when
// the runner drains the queued prompt must scope the run that follows: the third
// run reports its own output only, though two invocations preceded it.
test('run scope survives a steer: neither the steer nor the next run replays earlier output', async (t) => {
  const handle = fixture(t);
  const { root, work, env } = handle;
  const agent_a11d = newAgent(env, ['--cwd', work]);
  assert.equal(run(['agent', 'run', '--id', agent_a11d, '--detach', '--prompt', 'slow'], env).status, 0);
  await waitFor(root, agent_a11d, (meta) => meta.state === 'running' && typeof meta.pid === 'number');

  const steer = run(['agent', 'run', '--id', agent_a11d, '--steer', '--prompt', 'redirect'], env);
  assert.ok(
    steer.status === 0 || steer.status === 1,
    `a steer run did not reach a lifecycle outcome: ${steer.status} ${steer.stderr}`,
  );
  assert.doesNotMatch(steer.stdout, /slow-start/, 'a steer run replayed the interrupted invocation');
  await waitFor(root, agent_a11d, (meta) => meta.state === 'clearexit' && meta.prompt_count === 2 && meta.active_runner === false, 12_000);

  // Non-vacuity: the interrupted invocation and the drained continuation both
  // really did write, so the markers excluded below really do exist.
  const durable = readFileSync(join(root, 'state', 'antonina', 'agents', agent_a11d, 'output.log'), 'utf8');
  assert.match(durable, /slow-start/);
  assert.match(durable, /FAKE:redirect/);

  const third = run(['agent', 'run', '--id', agent_a11d, '--prompt', 'third'], env);
  assert.equal(third.status, 0, third.stderr);
  assert.match(third.stdout, /FAKE:third/);
  assert.doesNotMatch(third.stdout, /slow-start/, 'a run replayed the interrupted invocation');
  assert.doesNotMatch(third.stdout, /FAKE:redirect/, 'a run replayed the drained steer continuation');

  const log = run(['agent', 'log', '--id', agent_a11d, '--lines', '500'], env);
  assert.equal(log.status, 0, log.stderr);
  assert.match(log.stdout, /slow-start/, 'agent log no longer reports the interrupted invocation');
  assert.match(log.stdout, /FAKE:redirect/, 'agent log no longer reports the drained continuation');
  assert.match(log.stdout, /FAKE:third/, 'agent log no longer reports the third run');
  assertFixtureInvoked(handle, 'redirect');
  assertFixtureInvoked(handle, 'third');
});

test('graceful stop and wait timeout expose stable lifecycle results', async (t) => {
  const { root, work, env } = fixture(t);
  const agent_5a0f = newAgent(env, ['--cwd', work]);
  assert.equal(run(['agent', 'run', '--id', agent_5a0f, '--detach', '--prompt', 'slow'], env).status, 0);
  await waitFor(root, agent_5a0f, (meta) => meta.state === 'running' && typeof meta.pid === 'number');

  const timed = run(['agent', 'wait', '--id', agent_5a0f, '--timeout', '1'], env);
  assert.equal(timed.status, 124);
  assert.match(timed.stderr, /still running after 1s/);

  const stopped = run(['agent', 'stop', '--id', agent_5a0f], env);
  assert.equal(stopped.status, 0, stopped.stderr);
  const meta = JSON.parse(readFileSync(metaPath(root, agent_5a0f), 'utf8'));
  assert.equal(meta.state, 'stopped');

  const waited = run(['agent', 'wait', '--id', agent_5a0f, '--timeout', '1'], env);
  assert.equal(waited.status, 1);
});

test('status exposes canonical and malformed steer metadata', (t) => {
  const { root, work, env } = fixture(t);
  const agent_57ee = newAgent(env, ['--cwd', work]);
  const path = metaPath(root, agent_57ee);
  let meta = JSON.parse(readFileSync(path, 'utf8'));
  meta.steer_seq = 2;
  meta.steer_queue = [{ seq: 2, prompt: 'first line\nsecond line', queued_at: 1.5 }];
  meta.intent = 'steer';
  writeFileSync(path, JSON.stringify(meta));

  let status = JSON.parse(run(['agent', 'status', '--id', agent_57ee, '--json'], env).stdout);
  assert.equal(status.steers_pending, 1);
  assert.equal(status.next_steer, 'first line');
  assert.equal(status.steer_preempting, true);
  assert.equal(status.steer_metadata_error, null);

  meta = JSON.parse(readFileSync(path, 'utf8'));
  meta.intent = null;
  meta.steer_seq = false;
  meta.steer_queue = [];
  writeFileSync(path, JSON.stringify(meta));
  const malformed = run(['agent', 'status', '--id', agent_57ee, '--json'], env);
  assert.equal(malformed.status, 1);
  assert.match(malformed.stderr, /steer_seq is malformed/);
});

test('fixture guard: the backend is pinned to an absolute exec-able fixture path', (t) => {
  const handle = fixture(t);
  const { env, opencode } = handle;
  assert.equal(env[OPENCODE_BIN_ENV], opencode);
  assert.ok(isAbsolute(opencode));
  assert.equal(execProbe(dirname(opencode), 'probe-').ok, true, 'the fixture directory must be exec-able');
  assertFixtureInvoked(handle);
});

test('fixture guard: a non-exec-able fixture location is a named failure, never a substitution', (t) => {
  // Candidate parents are directories this suite owns, not host paths such as
  // `/tmp` or `/workspace`: whether the host permits a test `mkdir /workspace` is
  // host-dependent, and an uncreatable parent reports through the *create*
  // branch ("cannot create fixture parent") rather than the probe reason pinned
  // here. See the matching guard in packages/agent-runtime/test/backend.test.mjs.
  const base = mkdtempSync(join(tmpdir(), 'antonina-fixture-guard-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const parents = [join(base, 'noexec-a'), join(base, 'noexec-b')];

  assert.throws(
    () => selectExecRoot('antonina-cli-e2e-', parents, () => ({ ok: false, reason: 'EACCES' })),
    (error) => {
      assert.equal(error.code, 'ANTONINA_FIXTURE_NOEXEC');
      assert.match(error.message, /no exec-capable fixture directory/);
      for (const parent of parents) {
        assert.ok(
          error.message.includes(`${parent}: EACCES`),
          `expected a per-parent EACCES reason for ${parent}, got: ${error.message}`,
        );
      }
      assert.doesNotMatch(error.message, /cannot create fixture parent/);
      return true;
    },
  );
});

test('fixture guard: an uncreatable fixture parent is a named failure, never a substitution', (t) => {
  // A parent beneath a regular file fails ENOTDIR on every host and for every
  // user, so this pins the create branch without depending on host permissions.
  const base = mkdtempSync(join(tmpdir(), 'antonina-fixture-guard-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const blocker = join(base, 'blocker');
  writeFileSync(blocker, 'not a directory\n');
  const parents = [join(blocker, 'nested'), join(blocker, 'other')];

  assert.throws(
    () => selectExecRoot('antonina-cli-e2e-', parents, () => ({ ok: true, reason: 'exec ok' })),
    (error) => {
      assert.equal(error.code, 'ANTONINA_FIXTURE_NOEXEC');
      assert.match(error.message, /no exec-capable fixture directory/);
      for (const parent of parents) {
        assert.ok(
          error.message.includes(`${parent}: cannot create fixture parent`),
          `expected a per-parent create failure for ${parent}, got: ${error.message}`,
        );
      }
      return true;
    },
  );
});

test('model selection reads local preferences without invoking OpenCode', (t) => {
  const { env, invocations } = fixture(t);
  const result = run(['agent', 'model', 'select'], env);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'opencode-go/longcat-2.5-preview-free');
  assert.equal(existsSync(invocations), false, 'model selection must not launch OpenCode');
});

// ---------------------------------------------------------------- GAP-CLI-1
// The invariant, in one sentence: an attached (non-detached) prompt's exit code
// is the invocation's own outcome, so a backend that failed is reported as a
// failure by the foreground command that ran it -- success is never reported
// for work that failed.
test('attached prompt reports the invocation outcome, not unconditional success', (t) => {
  const handle = fixture(t);
  const { work, env } = handle;
  const agent_a7ac = newAgent(env, ['--cwd', work]);
  const failing = run(['agent', 'run', '--id', agent_a7ac, '--prompt', 'fatal-error'], env);
  assert.equal(
    failing.status,
    1,
    `an attached prompt whose backend failed must exit non-zero; stderr: ${failing.stderr}`,
  );
  assertFixtureInvoked(handle, 'fatal-error');
  // The succeeding path stays pinned too: the same command, same exit-code
  // wiring, opposite outcome.
  const agent_a7ad = newAgent(env, ['--cwd', work]);
  const succeeding = run(['agent', 'run', '--id', agent_a7ad, '--prompt', 'ok'], env);
  assert.equal(succeeding.status, 0, succeeding.stderr);
  assert.match(succeeding.stdout, /FAKE:ok/);
});

// ---------------------------------------------------------------- GAP-CLI-2
// cmdLog's own tail window: `--lines N` is the count the user asked for, not a
// fixed default, and the default itself is 50. The log below is written by the
// test (the invocation is not run) so the tail boundary is exact.
test('log tails exactly the requested number of lines, defaulting to fifty', (t) => {
  const { root, work, env } = fixture(t);
  const agent_1099 = newAgent(env, ['--cwd', work]);
  const logPath = join(root, 'state', 'antonina', 'agents', agent_1099, 'output.log');
  const lines = Array.from({ length: 60 }, (_, index) => `line-${index + 1}`);
  writeFileSync(logPath, `${lines.join('\n')}\n`);

  const three = run(['agent', 'log', '--id', agent_1099, '--lines', '3'], env);
  assert.equal(three.status, 0, three.stderr);
  assert.deepEqual(three.stdout.split('\n').filter(Boolean), ['line-58', 'line-59', 'line-60']);

  const fifty = run(['agent', 'log', '--id', agent_1099], env);
  assert.equal(fifty.status, 0, fifty.stderr);
  const shown = fifty.stdout.split('\n').filter(Boolean);
  assert.equal(shown.length, 50, 'the default tail window is 50 lines');
  assert.equal(shown[0], 'line-11');
  assert.equal(shown.at(-1), 'line-60');
});

test('log on an agent with no output yet says so and succeeds', (t) => {
  const { root, work, env } = fixture(t);
  const agent_109a = newAgent(env, ['--cwd', work]);
  assert.equal(existsSync(join(root, 'state', 'antonina', 'agents', agent_109a, 'output.log')), false);
  const result = run(['agent', 'log', '--id', agent_109a], env);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /\(no output yet\)/);
});

// An async front end is required for anything that must stay open across a live
// invocation: `--follow` must stay attached, and `stop` must stay across its own
// grace period.
function spawnCli(args, env) {
  const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const out = [];
  const err = [];
  child.stdout.on('data', (chunk) => out.push(chunk.toString('utf8')));
  child.stderr.on('data', (chunk) => err.push(chunk.toString('utf8')));
  const exited = new Promise((resolve) => {
    child.on('close', (status) => resolve({ status, stdout: out.join(''), stderr: err.join('') }));
  });
  return { child, exited, stdout: () => out.join(''), stderr: () => err.join('') };
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Condition-based waits, so a slow host cannot turn "not yet" into "never".
// Fixed sleeps are only ever used as the racing timeout, never as the trigger.
async function waitUntil(read, describe, timeoutMs = 15_000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = read();
    if (value) return value;
    await delay(intervalMs);
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${describe}`);
}

function outputLogPath(root, id) {
  return join(root, 'state', 'antonina', 'agents', id, 'output.log');
}

test('log --follow streams a live invocation and returns when it reaches a terminal state', async (t) => {
  const handle = fixture(t);
  const { root, work, env } = handle;
  const agent_109b = newAgent(env, ['--cwd', work]);
  assert.equal(run(['agent', 'run', '--id', agent_109b, '--detach', '--prompt', 'slow'], env).status, 0);
  const live = await waitFor(root, agent_109b, (meta) => meta.state === 'running' && typeof meta.pid === 'number');
  t.after(() => {
    try { process.kill(-live.pid, 'SIGKILL'); } catch {}
    try { process.kill(live.pid, 'SIGKILL'); } catch {}
  });

  const followed = spawnCli(['agent', 'log', '--id', agent_109b, '--follow'], env);
  // Wait until the follower has actually produced its up-front tail, so the
  // marker appended below provably arrives *after* --follow attached.
  await waitUntil(
    () => followed.stdout().includes('slow-start'),
    'log --follow to print the invocation\'s own output',
  );
  assert.equal(
    followed.child.exitCode,
    null,
    'log --follow must keep following while the invocation is still running',
  );

  // Content that did not exist when the follower attached: only the incremental
  // read can surface it, and the up-front tailLines window cannot.
  const marker = `follow-live-${Date.now()}-${process.pid}`;
  assert.doesNotMatch(
    readFileSync(outputLogPath(root, agent_109b), 'utf8'),
    new RegExp(marker),
    'the marker must be unique to this run',
  );
  appendFileSync(outputLogPath(root, agent_109b), `${marker}\n`);
  await waitUntil(
    () => followed.stdout().includes(marker),
    `the post-attach marker ${marker} to be streamed to the follower's stdout`,
  );
  assert.equal(
    followed.child.exitCode,
    null,
    'log --follow must still be following after streaming live content',
  );

  assert.equal(run(['agent', 'stop', '--id', agent_109b], env).status, 0);
  const result = await Promise.race([
    followed.exited,
    delay(20_000).then(() => null),
  ]);
  assert.notEqual(result, null, 'log --follow must return once the agent reaches a terminal state');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(marker), 'the streamed marker must be in the returned output');
  assert.match(followed.stdout(), /slow-start/);
  assertFixtureInvoked(handle, 'slow');
  await waitFor(root, agent_109b, (meta) => meta.state === 'stopped');
});

test('log --follow reports a vanished agent directory instead of following forever', async (t) => {
  if (!existsSync('/proc/self/stat')) {
    t.skip('/proc is unavailable on this host: process identity cannot be checked');
    return;
  }
  const handle = fixture(t);
  const { root, work, env } = handle;
  const agent_109c = newAgent(env, ['--cwd', work]);
  assert.equal(run(['agent', 'run', '--id', agent_109c, '--detach', '--prompt', 'slow'], env).status, 0);
  const live = await waitFor(
    root,
    agent_109c,
    (meta) => meta.state === 'running' && typeof meta.pid === 'number' && meta.pid > 1,
  );
  // The agent's state is removed from under a live --follow; the runner and its
  // invocation outlive the directory they were writing into, so both are reaped
  // by this test rather than by the command under test.
  t.after(() => {
    for (const pid of [live.pid, live.runner_pid]) {
      if (typeof pid !== 'number') continue;
      try { process.kill(-pid, 'SIGKILL'); } catch {}
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
  });

  const followed = spawnCli(['agent', 'log', '--id', agent_109c, '--follow'], env);
  await waitUntil(
    () => followed.stdout().length > 0,
    'log --follow to attach and print the invocation\'s own output',
  );
  assert.equal(followed.child.exitCode, null, 'log --follow must be following while the agent is live');
  rmSync(join(root, 'state', 'antonina', 'agents', agent_109c), { recursive: true, force: true });

  const result = await Promise.race([followed.exited, delay(20_000).then(() => null)]);
  assert.notEqual(result, null, 'log --follow must return when the agent directory vanishes');
  assert.equal(result.status, 3, `expected EXIT_NOT_FOUND, stderr: ${result.stderr}`);
  assertFixtureInvoked(handle, 'slow');
});

// ---------------------------------------------------------------- GAP-CLI-3
// The invariant, in one sentence: `stop` escalates SIGTERM to SIGKILL on the
// recorded process group for a backend that refuses to die politely, and only
// reports the agent stopped once the invocation is actually gone.
//
// The recorded invocation here is deliberately NOT a child of a live runner. A
// runner's own control poller signals SIGKILL to the recorded group at its
// CONTROL_GRACE_MS boundary, so a fixture driven by a real runner cannot tell
// the CLI's escalation from the runner's: deleting the CLI's escalation leaves
// such a test green. This fixture is spawned by the test process, leads its own
// process group, and carries real PID + start ticks + env markers with no
// runner recorded at all, so the only process anywhere that can deliver the
// SIGKILL is `agent stop` itself. The recorded pgid is the invocation's real
// group, so the escalation is a real signal rather than a no-op into a group
// that does not exist.
test('stop escalates SIGTERM to SIGKILL for a backend that ignores SIGTERM', async (t) => {
  if (!existsSync('/proc/self/stat')) {
    t.skip('/proc is unavailable on this host: liveness cannot be decided on PID plus start ticks');
    return;
  }
  const handle = fixture(t);
  const { root, work, env } = handle;
  const agent_7e40 = newAgent(env, ['--cwd', work]);

  const invocationId = 'e'.repeat(32);
  // A live backend that refuses to die politely: SIGTERM is observed and
  // ignored, so only SIGKILL stops it.
  const victim = spawn(
    process.execPath,
    ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 60000);"],
    {
      env: { ...env, ANTONINA_AGENT_ID: agent_7e40, ANTONINA_INVOCATION_ID: invocationId },
      stdio: 'ignore',
      detached: true,
    },
  );
  const reaped = new Promise((resolve) => victim.on('close', () => resolve()));
  t.after(async () => {
    try { process.kill(-victim.pid, 'SIGKILL'); } catch {}
    try { victim.kill('SIGKILL'); } catch {}
    await reaped;
  });

  const ticks = await waitUntil(
    () => procStartTicks(victim.pid),
    'the stubborn invocation to be alive with real start ticks',
  );
  const pgid = procPgrp(victim.pid);
  assert.equal(pgid, victim.pid, 'the invocation must lead its own process group');

  const path = metaPath(root, agent_7e40);
  const meta = JSON.parse(readFileSync(path, 'utf8'));
  Object.assign(meta, {
    state: 'running',
    // No runner and no reservation: nothing else polls this invocation and can
    // escalate on its own.
    active_runner: false,
    runner_pid: null,
    runner_start_time: null,
    runner_reservation: null,
    pending_prompt: null,
    pid: victim.pid,
    pgid,
    start_time: ticks,
    invocation_id: invocationId,
    started_at: 1,
  });
  writeFileSync(path, JSON.stringify(meta));
  assert.equal(procStartTicks(meta.pid), ticks, 'the recorded invocation must be alive before stop');

  // stop waits 10s for a polite death, then escalates, then allows 5s more, so
  // it cannot use the 15s default timeout of run().
  const startedAt = Date.now();
  const stopped = spawnCli(['agent', 'stop', '--id', agent_7e40], env);
  // Watch the victim while stop runs, so the moment of the SIGKILL is observed
  // instead of being inferred from the command's own report.
  let diedAt = null;
  const watcher = (async () => {
    while (diedAt === null) {
      if (!sameProcess(victim.pid, ticks)) diedAt = Date.now();
      else if (Date.now() - startedAt > 30_000) return;
      await delay(25);
    }
  })();
  const result = await Promise.race([stopped.exited, delay(45_000).then(() => null)]);
  await watcher;
  const elapsed = Date.now() - startedAt;

  assert.notEqual(result, null, 'stop must return while the invocation is being escalated');
  assert.equal(result.status, 0, `stop must succeed via escalation; stderr: ${result.stderr}`);
  assert.ok(result.stdout.includes(`stopped agent ${agent_7e40}`), result.stdout);
  assert.notEqual(diedAt, null, 'the invocation must actually be gone, not merely reported gone');
  // The SIGKILL landed inside stop's own post-escalation window, and it could
  // only have come from stop: the whole grace period elapsed first (SIGTERM was
  // ignored throughout it, and no runner existed to escalate on its own), and
  // the kill landed with a second to spare before the 5s post-escalation wait
  // expired.
  assert.ok(
    diedAt - startedAt >= 10_000,
    `stop must wait out the SIGTERM grace period before escalating; killed after ${diedAt - startedAt}ms`,
  );
  assert.ok(
    diedAt - startedAt <= 14_000,
    `the escalation must land inside stop's post-escalation window, not at its deadline; killed after ${diedAt - startedAt}ms`,
  );
  assert.ok(elapsed < 15_000, `stop must not spend its full post-escalation window; took ${elapsed}ms`);
  assert.equal(
    procStartTicks(victim.pid),
    null,
    'the invocation must be gone once stop reports success, escalation or not',
  );
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).state, 'stopped');
});

// The mirror invariant: when even SIGKILL does not make the invocation go away,
// stop must fail closed rather than record a stop that never happened. The
// target is a real live process (real PID, real start ticks, real env markers)
// whose recorded *group* does not exist, so the group signal is a no-op and the
// process cannot be reaped. Liveness is decided on PID plus start ticks, never
// on a process name.
test('stop refuses to report success when the invocation cannot be terminated', async (t) => {
  if (!existsSync('/proc/self/stat')) {
    t.skip('/proc is unavailable on this host: liveness cannot be decided on PID plus start ticks');
    return;
  }
  const handle = fixture(t);
  const { root, work, env } = handle;
  const agent_7e41 = newAgent(env, ['--cwd', work]);

  const invocationId = 'c'.repeat(32);
  // A live, harmless bystander that carries the markers the runtime uses to
  // confirm ownership, and that the test reaps itself.
  const victim = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
    env: { ...env, ANTONINA_AGENT_ID: agent_7e41, ANTONINA_INVOCATION_ID: invocationId },
    stdio: 'ignore',
  });
  const reaped = new Promise((resolve) => victim.on('close', () => resolve()));
  t.after(async () => {
    try { victim.kill('SIGKILL'); } catch {}
    await reaped;
  });

  const ticks = procStartTicks(victim.pid);
  assert.equal(typeof ticks, 'number', 'the bystander must be alive with real start ticks');

  const path = metaPath(root, agent_7e41);
  const meta = JSON.parse(readFileSync(path, 'utf8'));
  Object.assign(meta, {
    state: 'running',
    active_runner: false,
    pending_prompt: null,
    runner_reservation: null,
    pid: victim.pid,
    // No such process group: the escalation signal is a no-op, so the
    // invocation stays alive through SIGTERM and SIGKILL alike.
    pgid: 99999999,
    start_time: ticks,
    invocation_id: invocationId,
    started_at: 1,
  });
  writeFileSync(path, JSON.stringify(meta));

  // stop waits 10s for a polite death and 5s more after escalating.
  const stopped = spawnSync(process.execPath, [CLI, 'agent', 'stop', '--id', agent_7e41], {
    env,
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(
    stopped.status,
    1,
    `stop must fail closed when the invocation survives escalation; stderr: ${stopped.stderr}`,
  );
  assert.match(stopped.stderr, /did not terminate/);
  const after = JSON.parse(readFileSync(path, 'utf8'));
  assert.notEqual(
    after.state,
    'stopped',
    'a stop that never terminated the invocation must not be recorded as stopped',
  );
  victim.kill('SIGKILL');
  await reaped;
});

// ---------------------------------------------------------------- GAP-CLI-4
// The invariant, in one sentence: `agent new` refuses a --cwd that is not an
// existing directory, and it refuses it *before* creating any state, so a typo
// cannot leave a half-built agent on disk.
test('new refuses a --cwd that is not an existing directory and creates no state', (t) => {
  const { root, work, env } = fixture(t);
  const missing = join(root, 'no-such-directory');
  const result = run(['agent', 'new', '--cwd', missing], env);
  assert.equal(result.status, 1, `expected a refusal, got: ${result.stdout}${result.stderr}`);
  assert.match(result.stderr, /working directory does not exist/);
  assert.equal(existsSync(missing), false, 'the refused working directory must not be created');
  assert.equal(
    existsSync(join(root, 'state', 'antonina', 'agents')),
    false,
    'a refused new must not leave an agent directory behind',
  );

  // A path that exists but is a regular file is the other half of the same
  // guard: isDirectory must be consulted, not just existence.
  const file = join(work, 'not-a-directory');
  writeFileSync(file, 'regular file\n');
  const asFile = run(['agent', 'new', '--cwd', file], env);
  assert.equal(asFile.status, 1, `expected a refusal, got: ${asFile.stdout}${asFile.stderr}`);
  assert.match(asFile.stderr, /working directory does not exist/);
  assert.equal(
    existsSync(join(root, 'state', 'antonina', 'agents')),
    false,
    'a refused new must not leave an agent directory behind',
  );

  // The positive direction, so the guard cannot be satisfied by refusing every
  // --cwd: a real existing directory is still accepted.
  const accepted = run(['agent', 'new', '--cwd', work, '--json'], env);
  assert.equal(accepted.status, 0, accepted.stderr);
  const acceptedId = JSON.parse(accepted.stdout).id;
  assert.equal(JSON.parse(accepted.stdout).cwd, work);
  assert.equal(existsSync(join(root, 'state', 'antonina', 'agents', acceptedId, 'meta.json')), true);
});

test('a/d. a full host still launches, because launch is not host-capacity policy', async (t) => {
  const handle = fixture(t);
  const { root, work, env } = handle;
  const agent_ca91 = newAgent(env, ['--cwd', work]);

  // A threshold no real host could satisfy was the previous branch's way of
  // making a refusal deterministic. The setting no longer exists and setting it
  // must not change anything, which is exactly what this asserts: the same
  // launch that used to be refused now proceeds, and the host readings are
  // reported rather than enforced.
  const impossible = { ...env, [ANTONINA_MIN_HEADROOM_ENV]: '1099511627776' };

  const launched = run(['agent', 'run', '--id', agent_ca91, '--detach', '--prompt', 'work'], impossible);
  assert.equal(launched.status, 0, launched.stderr);

  const done = await waitFor(root, agent_ca91, (meta) => meta.state === 'clearexit' && meta.active_runner === false, 30_000);
  assert.equal(done.state, 'clearexit');
  // The prompt was really delivered, so this is a launch and not a no-op that
  // merely avoided refusing.
  assert.equal(done.pending_prompt, null);
  assertFixtureInvoked(handle, 'work');
});

test('agent status reports only agent state, without shared host or cgroup headroom', async (t) => {
  const handle = fixture(t);
  const { work, env } = handle;
  const agentId = newAgent(env, ['--cwd', work]);

  const status = run(['agent', 'status', '--id', agentId, '--json'], env);
  assert.equal(status.status, 0, status.stderr);
  const data = JSON.parse(status.stdout);
  assert.equal(data.id, agentId);
  assert.equal(typeof data.state, 'string');
  assert.equal(Object.hasOwn(data, 'host_capacity'), false);
  assert.equal(Object.hasOwn(data, 'headroom'), false);
  assert.equal(Object.hasOwn(data, 'memory'), false);

  const human = run(['agent', 'status', '--id', agentId], env);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /state:/);
  assert.doesNotMatch(human.stdout, /headroom:|raw unused:|pressure:|^host:/m);
});

test('e. a signal-killed agent is reported as an external kill through status', async (t) => {
  const handle = fixture(t);
  const { root, work, env } = handle;
  const agent_ca94 = newAgent(env, ['--cwd', work]);
  const launched = run(['agent', 'run', '--id', agent_ca94, '--detach', '--prompt', 'die-by-signal'], env);
  assert.equal(launched.status, 0, launched.stderr);
  await waitFor(root, agent_ca94, (meta) => meta.state === 'failed' && meta.active_runner === false, 30_000);

  const status = run(['agent', 'status', '--id', agent_ca94, '--json'], env);
  assert.equal(status.status, 0, status.stderr);
  const body = JSON.parse(status.stdout);
  assert.equal(body.exit_signal, 9);
  // The recorded cause is a host kill, not a model-backend failure: this is the
  // exact confusion that made the OOM kill undiagnosable from the board.
  assert.equal(body.backend_error.classification, 'external_signal_kill');
  assert.notEqual(body.backend_error.classification, 'transient_backend_server_error');
  assert.equal(body.backend_error.signal, 9);
  assert.equal(body.backend_error.signal_name, 'SIGKILL');
  assert.ok(['observed', 'unavailable'].includes(body.backend_error.oom_evidence));
  assertFixtureInvoked(handle, 'die-by-signal');

  // ---------------------------------------------------------------- BOARD 166
  // The runtime wrote a death note into `meta.error` and no surface showed it.
  // Two things are asserted here, and only because both are separately
  // falsifiable.
  //
  // First, that the note reached the machine surface at all: `body.last_error` is
  // present and non-null. A status document with no such key satisfies every
  // other assertion in this test.
  assert.ok('last_error' in body, 'agent status --json must carry a `last_error` key');
  assert.equal(
    typeof body.last_error,
    'string',
    `recorded note was not surfaced: ${JSON.stringify(body.last_error)}`,
  );
  // Second, that it is the note the runtime actually recorded, unmodified. The
  // comparison is against the durable record, not against a re-derivation of it:
  // this proves the display passed the runtime's own sentence through rather
  // than showing something plausible in its place.
  const recorded = JSON.parse(readFileSync(metaPath(root, agent_ca94), 'utf8'));
  assert.equal(typeof recorded.error, 'string', 'this death recorded no note, so there is nothing to surface');
  assert.equal(body.last_error, recorded.error);
  // And it is the sentence `describeSignalDeath` writes for a signal death, in
  // either of its two shapes: counters observed, or no counters exposed.
  assert.match(
    body.last_error,
    /^killed by SIGKILL \(signal 9\); (?:cgroup memory\.events rose by oom \d+ and oom_kill \d+|the kernel exposed no cgroup OOM counters)/,
  );

  // The human surface carries the same note, on the same record. The label is
  // `last error:` and not `error:` because `finalizeTerminal` never clears
  // `meta.error` -- the staleness case is pinned by the test below -- and an
  // `error:` line under `exit code:` would read as this run's cause.
  const human = run(['agent', 'status', '--id', agent_ca94], env);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /^last error: killed by SIGKILL \(signal 9\); /m);

  // The negative case, which the positive cases cannot supply on their own: an
  // agent that ended cleanly has no note recorded, and the human surface must
  // then be silent about it rather than printing a placeholder. A status that
  // always printed a `last error:` line would satisfy every assertion above.
  const agent_ca96 = newAgent(env, ['--cwd', work]);
  const clean = run(['agent', 'run', '--id', agent_ca96, '--detach', '--prompt', 'ok'], env);
  assert.equal(clean.status, 0, clean.stderr);
  await waitFor(root, agent_ca96, (meta) => meta.state === 'clearexit' && meta.active_runner === false, 30_000);
  const cleanHuman = run(['agent', 'status', '--id', agent_ca96], env);
  assert.equal(cleanHuman.status, 0, cleanHuman.stderr);
  assert.doesNotMatch(cleanHuman.stdout, /^last error:/m);
  const cleanJson = run(['agent', 'status', '--id', agent_ca96, '--json'], env);
  assert.equal(cleanJson.status, 0, cleanJson.stderr);
  assert.equal(JSON.parse(cleanJson.stdout).last_error, null);
  // `cwd:` and the rest of the surface are untouched by this change: a clean
  // agent still reports the directory its front ran in.
  assert.match(cleanHuman.stdout, /^cwd: {8}/m);
});

// ------------------------------------------------------------------ BOARD 166
// The staleness case the fresh-agent negative case above cannot reach.
//
// `finalizeTerminal` writes `meta.error` only when it is given a note, and a
// clean exit is given none, so the note from a failed run is still in the record
// after a later successful run on the same agent. Surfacing the note made that
// visible for the first time. This pins the answer this issue chose (option
// (iii): display the recorded note and say plainly that it is a *last* note, not
// this run's), against the two answers it rejected: clearing `meta.error` would
// make a state record less than it does today, and suppressing the line for
// non-`failed` states would hide a note the runtime genuinely recorded.
//
// What makes this falsifiable: a fresh agent id has `meta.error === null` from
// creation, so an implementation that printed the last known note forever, or one
// that cleared it, both pass every other case in this file. Only one agent that
// fails and then succeeds can tell them apart.
test('a note from an earlier failed run is never presented as this run\'s error', async (t) => {
  const handle = fixture(t);
  const { root, work, env } = handle;
  const agent_ca97 = newAgent(env, ['--cwd', work]);

  // Run one: killed from outside, so the runtime records a note.
  const failed = run(['agent', 'run', '--id', agent_ca97, '--detach', '--prompt', 'die-by-signal'], env);
  assert.equal(failed.status, 0, failed.stderr);
  const firstFailure = await waitFor(
    root,
    agent_ca97,
    (meta) => meta.state === 'failed' && meta.active_runner === false,
    30_000,
  );
  const staleNote = firstFailure.error;
  assert.equal(typeof staleNote, 'string', 'the first run recorded no note to go stale');
  assert.match(staleNote, /^killed by SIGKILL \(signal 9\); /);
  const firstStatus = JSON.parse(run(['agent', 'status', '--id', agent_ca97, '--json'], env).stdout);
  assert.equal(firstStatus.last_error, staleNote, 'the first run\'s note must be displayed while it is the current one');

  // Run two, on the same agent, to success. A clean exit records no note, so
  // nothing on the runtime's side clears the first run's.
  const succeeded = run(['agent', 'run', '--id', agent_ca97, '--detach', '--prompt', 'ok'], env);
  assert.equal(succeeded.status, 0, succeeded.stderr);
  await waitFor(root, agent_ca97, (meta) => meta.state === 'clearexit' && meta.active_runner === false, 30_000);

  // The record itself is unchanged by the second run: the note is still there.
  // Asserted so the assertions below cannot be satisfied by something that
  // quietly dropped it -- the runtime did not clear it, and this change did not
  // make it clear it.
  const afterSuccess = JSON.parse(readFileSync(metaPath(root, agent_ca97), 'utf8'));
  assert.equal(afterSuccess.error, staleNote, 'the runtime cleared the earlier note');

  // What the second status shows. The run succeeded...
  const second = run(['agent', 'status', '--id', agent_ca97, '--json'], env);
  assert.equal(second.status, 0, second.stderr);
  const body = JSON.parse(second.stdout);
  assert.equal(body.state, 'clearexit');
  assert.equal(body.exit_code, 0);
  assert.equal(body.exit_signal, null);
  // ...so nothing on the surface may present the earlier note as this run's
  // cause. The key is `last_error`, not `error`: a consumer reading `error`
  // beside `exit_code: 0` would be told the successful run failed.
  assert.ok(!('error' in body), 'the status document must not offer the earlier note as `error`');
  // The earlier note is genuinely no longer displayable, and the display says
  // so rather than quoting it. The reason is the allowlist working, not a bug:
  // the successful run replaced `meta.backend_error`, so the note no longer
  // matches a sentence derived from *this* record's own backend record, and a
  // note that cannot be re-derived from the record it sits in is not one this
  // display will quote. Before this change nothing was shown at all here; the
  // withheld marker is the honest report of "a note is recorded and the display
  // declines to quote it", and it says nothing about which run wrote it.
  assert.equal(body.last_error, 'a note is recorded but is not displayable here');

  // The human surface makes the same distinction in words, and the outcome
  // fields it prints are the successful ones.
  const human = run(['agent', 'status', '--id', agent_ca97], env);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /^state: {6}clearexit$/m);
  assert.match(human.stdout, /^exit code: {2}0$/m);
  assert.doesNotMatch(human.stdout, /^error:/m, 'the earlier note was labelled as this run\'s error');
  assert.doesNotMatch(human.stdout, /^last error: killed by SIGKILL/m);
  assert.match(human.stdout, /^last error: a note is recorded but is not displayable here$/m);
});

// ------------------------------------------------------------------ BOARD 122
// The invariant, in one sentence: a front runs in the working directory an
// operator declared for it, and every report of that directory -- the agent
// record, `agent status`, `agent list` -- names the directory the front is
// actually in; where no directory was ever declared the report is an explicit
// "none", never some other directory's path.
//
// The regression this pins, measured on 2026-09-29: `agent new` without `--cwd`
// silently recorded the invoking shell's directory, `agent run` had no way to
// correct it, and status presented that inherited path as the front's location.
// An orchestrator read it, concluded three healthy fronts were running in
// worktrees they did not own, and stopped all three. See board issue 122 and
// the incident record on board issue 98.
test('a front runs in, and reports, the directory declared by --cwd on run', async (t) => {
  const handle = fixture(t);
  const { root, work, env } = handle;
  const declared = join(root, 'declared-worktree');
  mkdirSync(declared);
  // The record starts out naming one directory...
  const agent_c0de = newAgent(env, ['--cwd', work]);
  // ...and the launch declares a different one.
  const launched = run(
    ['agent', 'run', '--id', agent_c0de, '--cwd', declared, '--detach', '--prompt', 'declared'],
    env,
  );
  assert.equal(launched.status, 0, launched.stderr);
  const done = await waitFor(
    root,
    agent_c0de,
    (meta) => meta.state === 'clearexit' && meta.active_runner === false,
    20_000,
  );
  assert.equal(done.state, 'clearexit');
  assert.equal(done.prompt_count, 1, 'the prompt must really have been delivered');

  // What the front says about itself, read from its own log. This is the
  // assertion that would fail if status merely reported a plausible path.
  const log = readFileSync(outputLogPath(root, agent_c0de), 'utf8');
  assert.match(log, new RegExp(`FAKE_CWD:${declared}\\n`));
  assert.doesNotMatch(log, new RegExp(`FAKE_CWD:${work}\\n`));

  // And every report names the same directory the front named.
  const status = run(['agent', 'status', '--id', agent_c0de, '--json'], env);
  assert.equal(status.status, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).cwd, declared);
  const listed = run(['agent', 'list', '--page', '1', '--json'], env);
  assert.equal(listed.status, 0, listed.stderr);
  const entry = JSON.parse(listed.stdout).agents.find((agent) => agent.id === agent_c0de);
  assert.equal(entry.cwd, declared);
  // The backend was told the same directory, so the record and the invocation
  // cannot disagree about where the front is.
  assert.doesNotMatch(readFileSync(env.ANTONINA_TEST_CALLS, 'utf8'), /--dir\b|--variant\b/, 'V2 has no legacy directory or variant flags');
  assertFixtureInvoked(handle, 'declared');
});

// The other half of the same invariant: the user who has no trustworthy
// directory to give must not acquire one by accident. Recording the invoking
// shell's directory is what made the field wrong in the first place.
test('an agent with no declared working directory is never launched, and says so', (t) => {
  const { root, work, env } = fixture(t);
  const agentId = newAgent(env);

  // No --cwd anywhere in this agent's life, so there is no such directory to
  // report. Reporting the directory this test process happens to run in would be
  // the defect this pins.
  const status = run(['agent', 'status', '--id', agentId, '--json'], env);
  assert.equal(status.status, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).cwd, null);
  const human = run(['agent', 'status', '--id', agentId], env);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /^cwd:\s+undeclared$/m);

  const launched = run(['agent', 'run', '--id', agentId, '--detach', '--prompt', 'must-not-run'], env);
  assert.equal(launched.status, 1, `expected a refusal, got: ${launched.stdout}${launched.stderr}`);
  assert.match(launched.stderr, /no declared working directory/);
  const meta = JSON.parse(readFileSync(metaPath(root, agentId), 'utf8'));
  assert.equal(meta.prompt_count, 0, 'a refused launch must not accept the prompt');
  assert.equal(meta.pending_prompt, null);
  assert.equal(meta.active_runner, false);
  assert.equal(meta.runner_reservation, null);
  // The directory the front would have been run in, had it been run at all.
  assert.notEqual(meta.cwd, work);
  assert.equal(meta.cwd, null);
});

// A declared working directory is a statement about a front that does not exist
// yet. Rewriting it under a live invocation, an accepted prompt, or an unclaimed
// runner reservation would make the record disagree with a front that already
// exists, so it is refused instead -- and refused without writing anything.
test('--cwd is refused while a front exists, and changes nothing', async (t) => {
  const { root, work, env } = fixture(t);
  const elsewhere = join(root, 'not-yours');
  mkdirSync(elsewhere);
  const agent_f0e5 = newAgent(env, ['--cwd', work]);
  assert.equal(run(['agent', 'run', '--id', agent_f0e5, '--detach', '--prompt', 'slow'], env).status, 0);
  const live = await waitFor(
    root,
    agent_f0e5,
    (meta) => meta.state === 'running'
      && typeof meta.pid === 'number'
      && typeof meta.runner_pid === 'number',
  );
  t.after(() => {
    try { process.kill(-live.pid, 'SIGKILL'); } catch {}
    try { process.kill(live.pid, 'SIGKILL'); } catch {}
  });
  const before = readFileSync(metaPath(root, agent_f0e5), 'utf8');

  const refused = run(
    ['agent', 'run', '--id', agent_f0e5, '--steer', '--cwd', elsewhere, '--detach', '--prompt', 'moved'],
    env,
  );
  assert.equal(refused.status, 1, `expected a refusal, got: ${refused.stdout}${refused.stderr}`);
  assert.match(refused.stderr, /--cwd/);
  assert.equal(readFileSync(metaPath(root, agent_f0e5), 'utf8'), before, 'a refused --cwd must write nothing');

  assert.equal(run(['agent', 'stop', '--id', agent_f0e5], env).status, 0);
  await waitFor(root, agent_f0e5, (meta) => meta.state === 'stopped');
  assert.equal(
    procStartTicks(live.runner_pid),
    null,
    'stop must not return while the detached runner can still write into agent state',
  );
});

// Early steering cannot destroy the only invocation before the backend has
// created any native session: refusing must leave the prompt and process alive.
test('live steer without a backend session is refused without losing original work', async (t) => {
  const { root, work, env } = fixture(t);
  const agent = newAgent(env, ['--cwd', work]);
  const sessionlessEnv = { ...env, ANTONINA_FIXTURE_SESSION_AGENT: 'other-agent' };
  assert.equal(run(['agent', 'run', '--id', agent, '--detach', '--prompt', 'slow'], sessionlessEnv).status, 0);
  const live = await waitFor(root, agent, (meta) =>
    meta.state === 'running' && typeof meta.pid === 'number' && typeof meta.runner_pid === 'number');
  t.after(() => {
    try { process.kill(-live.pid, 'SIGKILL'); } catch {}
    try { process.kill(live.pid, 'SIGKILL'); } catch {}
  });
  const before = readFileSync(metaPath(root, agent), 'utf8');
  const attempt = run(
    ['agent', 'run', '--id', agent, '--cwd', work, '--steer', '--detach', '--prompt', 'premature'],
    sessionlessEnv,
  );
  assert.equal(attempt.status, 1, attempt.stderr);
  assert.match(attempt.stderr, /no recoverable OpenCode session yet/);
  assert.equal(readFileSync(metaPath(root, agent), 'utf8'), before,
    'rejected unsafe steer may not record a new prompt, intent or signal');
  assert.equal(run(['agent', 'stop', '--id', agent], sessionlessEnv).status, 0);
  await waitFor(root, agent, (meta) => meta.state === 'stopped');
});

// Managed callers reassert their already-declared directory on every
// invocation. Such a steer preserves the live front's cwd and MUST be accepted.
test('a same-directory --cwd is accepted during a live steer', async (t) => {
  const { root, work, env } = fixture(t);
  const agent_5eed = newAgent(env, ['--cwd', work]);
  assert.equal(run(['agent', 'run', '--id', agent_5eed, '--detach', '--prompt', 'slow-with-session'], env).status, 0);
  const live = await waitFor(root, agent_5eed, (meta) =>
    meta.state === 'running' && typeof meta.pid === 'number' && typeof meta.runner_pid === 'number' && typeof meta.native_session_id === 'string');
  t.after(() => {
    try { process.kill(-live.pid, 'SIGKILL'); } catch {}
    try { process.kill(live.pid, 'SIGKILL'); } catch {}
  });
  const result = run(
    ['agent', 'run', '--id', agent_5eed, '--steer', '--cwd', work, '--detach', '--prompt', 'same-directory'],
    env,
  );
  assert.equal(result.status, 0, result.stderr);
  const after = JSON.parse(readFileSync(metaPath(root, agent_5eed), 'utf8'));
  assert.equal(after.cwd, work);
  assert.ok(JSON.stringify(after).includes('same-directory') || after.prompt_count > live.prompt_count,
    'the same-directory steer must accept the prompt, not just return success');
});

// Board issue 178, the observation half. `cwd` is a declaration and
// `invocation_cwd` is an observation of where a front was actually launched.
// Reporting only the declaration made `status` a statement about intent dressed
// as a location, so a declared directory that no front has ever run in must
// report as such -- which is the only reading under which a later report that
// names a directory means anything.
test('a declared directory no front has run in is reported as never ran', (t) => {
  const { root, work, env } = fixture(t);
  const agent_0b5e = newAgent(env, ['--cwd', work]);

  const status = run(['agent', 'status', '--id', agent_0b5e, '--json'], env);
  assert.equal(status.status, 0, status.stderr);
  const parsed = JSON.parse(status.stdout);
  assert.equal(parsed.cwd, work, 'the declaration is the directory that was declared');
  assert.equal(
    parsed.invocation_cwd,
    null,
    'nothing has been launched, so nothing may be observed',
  );
  assert.match(run(['agent', 'status', '--id', agent_0b5e], env).stdout, /^ran in:\s+never ran$/m);

  const listed = run(['agent', 'list', '--page', '1', '--json'], env);
  assert.equal(listed.status, 0, listed.stderr);
  const entry = JSON.parse(listed.stdout).agents.find((agent) => agent.id === agent_0b5e);
  assert.equal(entry.invocation_cwd, null);

  // And the backend has not run at all, so there is nothing it could have been
  // launched in.
  assert.deepEqual(fixtureInvocations(env), []);
});

// The other half: once a front has actually run, the observation names the
// directory the *backend itself* reported, not the declaration. This is the
// assertion that would fail if `ran in:` were reading `cwd`: here the two are
// written by different actors at different times, and the declaration is
// rewritten between them by a second run in a different directory.
test('the observation names the directory the backend actually ran in', async (t) => {
  const handle = fixture(t);
  const { root, env } = handle;
  const first = join(root, 'first-worktree');
  const second = join(root, 'second-worktree');
  mkdirSync(first);
  mkdirSync(second);
  const agent_0b5f = newAgent(env, ['--cwd', first]);

  assert.equal(
    run(['agent', 'run', '--id', agent_0b5f, '--detach', '--prompt', 'one'], env).status,
    0,
  );
  const ran = await waitFor(
    root,
    agent_0b5f,
    (meta) => meta.state === 'clearexit' && meta.active_runner === false,
    20_000,
  );
  assert.equal(ran.prompt_count, 1, 'the prompt must really have been delivered');
  assert.equal(ran.invocation_cwd, first);
  // The backend's own account of where it was, from its log, is the control the
  // record is checked against.
  assert.match(
    readFileSync(outputLogPath(root, agent_0b5f), 'utf8'),
    new RegExp(`FAKE_CWD:${first}\\n`),
  );

  // A second run in a different directory rewrites the declaration, and the
  // observation follows the real launch rather than being written at acceptance.
  assert.equal(
    run(['agent', 'run', '--id', agent_0b5f, '--cwd', second, '--detach', '--prompt', 'two'], env).status,
    0,
  );
  const moved = await waitFor(
    root,
    agent_0b5f,
    (meta) => meta.state === 'clearexit' && meta.prompt_count === 2 && meta.active_runner === false,
    20_000,
  );
  assert.equal(moved.cwd, second);
  assert.equal(moved.invocation_cwd, second);

  const parsed = JSON.parse(run(['agent', 'status', '--id', agent_0b5f, '--json'], env).stdout);
  assert.equal(parsed.invocation_cwd, second);
  assert.match(
    run(['agent', 'status', '--id', agent_0b5f], env).stdout,
    new RegExp(`^ran in:\\s+${second}$`, 'm'),
  );
  // Every launch of this front was handed the same directory the backend ran in.
  for (const call of fixtureInvocations(env)) {
    assert.doesNotMatch(call, /--dir\b|--variant\b/, 'V2 backend uses its process cwd and model variant');
  }
  assertFixtureInvoked(handle, 'two');
});

// Board issue 178, the gate half. Backend agnosticism is data, not a changed
// meaning: a backend that cannot place an invocation in a named directory must
// refuse by name, before any write, rather than run the invocation somewhere
// else and report the declared directory as if it had honoured it.
//
// These cases run the compiled CLI in a process whose backend reports the
// capability withdrawn, and assert three things together: the command is refused
// by name, the record is byte-identical to what it was before (a refusal writes
// nothing), and the fixture backend was never invoked. The third is the half a
// prose-only gate would miss.
function withoutInvocationCwd(env) {
  return { ...env, ANTONINA_TEST_BACKEND_NO_INVOCATION_CWD: '1' };
}

test('run refuses a launch into a directory the backend cannot honour', async (t) => {
  const { root, work, env } = fixture(t);
  const agent_8a7e = newAgent(env, ['--cwd', work]);
  const before = readFileSync(metaPath(root, agent_8a7e), 'utf8');

  // A directory named on this very invocation.
  const named = join(root, 'named-here');
  mkdirSync(named);
  const refused = run(
    ['agent', 'run', '--id', agent_8a7e, '--cwd', named, '--detach', '--prompt', 'no'],
    withoutInvocationCwd(env),
  );
  assert.equal(refused.status, 1, `expected a refusal, got: ${refused.stdout}${refused.stderr}`);
  assert.match(refused.stderr, /backend cannot run an invocation in a different working directory/);
  assert.equal(readFileSync(metaPath(root, agent_8a7e), 'utf8'), before, 'a refused launch must write nothing');

  // And the same launch of a directory declared *earlier*, in durable state,
// with no `--cwd` on this command at all. This is the case a flag-shaped gate
  // misses: the backend is spawned in the declared cwd by a CLI that has just been
  // told it cannot run an invocation in a named directory.
  const inherited = run(
    ['agent', 'run', '--id', agent_8a7e, '--detach', '--prompt', 'no'],
    withoutInvocationCwd(env),
  );
  assert.equal(inherited.status, 1, `expected a refusal, got: ${inherited.stdout}${inherited.stderr}`);
  assert.match(inherited.stderr, /backend cannot run an invocation in a different working directory/);
  assert.equal(readFileSync(metaPath(root, agent_8a7e), 'utf8'), before, 'a refused launch must write nothing');
  assert.deepEqual(fixtureInvocations(env), [], 'the backend must never be invoked for a refused launch');

  // The positive control: the same commands, with the capability present, run.
  // Without it the cases above would also pass if the gate refused everything.
  assert.equal(run(['agent', 'run', '--id', agent_8a7e, '--detach', '--prompt', 'go'], env).status, 0);
  const launched = await waitFor(
    root,
    agent_8a7e,
    (meta) => meta.state === 'clearexit' && meta.active_runner === false,
    20_000,
  );
  assert.equal(launched.invocation_cwd, work);
  assert.ok(fixtureInvocations(env).length > 0, 'the launch must happen when the capability is present');
});

// The same predicate at `new`: declaring a default directory is the same request
// as running an invocation in one, because the declaration is what `run` later
// launches from. Without this clause `new` accepted a directory `run` refuses.
test('new refuses a declared directory the backend cannot honour, and writes nothing', (t) => {
  const { root, work, env } = fixture(t);
  const refused = run(['agent', 'new', '--cwd', work], withoutInvocationCwd(env));
  assert.equal(refused.status, 1, `expected a refusal, got: ${refused.stdout}${refused.stderr}`);
  assert.match(refused.stderr, /backend cannot run an invocation in a different working directory/);
  assert.equal(
    existsSync(join(root, 'state', 'antonina', 'agents')),
    false,
    'a refused `new` must create no agent directory at all',
  );

  // An agent with no directory is still creatable: the gate is about a named
  // directory, not about the backend's presence.
  const created = run(['agent', 'new'], withoutInvocationCwd(env));
  assert.equal(created.status, 0, created.stderr);
});

// And at `new --fork`, which refuses `--cwd` outright but *inherits* the
// source's declared directory, so it is a route to a declaration that never
// consulted the capability. The gate runs on the value the clone is about to
// record, and above `forkAgent`, so a refusal writes nothing.
test('new --fork refuses to inherit a directory the backend cannot honour', (t) => {
  const { root, work, env } = fixture(t);
  const agent_8a81 = newAgent(env, ['--cwd', work]);

  const refused = run(['agent', 'new', '--fork', agent_8a81], withoutInvocationCwd(env));
  assert.equal(refused.status, 1, `expected a refusal, got: ${refused.stdout}${refused.stderr}`);
  assert.match(refused.stderr, /backend cannot run an invocation in a different working directory/);
  assert.deepEqual(
    agentDirs(root),
    [agent_8a81],
    'a refused fork must create no clone',
  );

  // A source that declared nothing is still forkable under the same backend: the
  // clone would record no directory, so there is nothing to honour.
  const agent_8a83 = newAgent(env);
  const agent_8a84 = newAgent(withoutInvocationCwd(env), ['--fork', agent_8a83]);
  assert.equal(readMetaPath(root, agent_8a84).cwd, null);
});

// `--cwd ''` resolves to the invoking shell's directory, because
// `resolve('') === process.cwd()`, so it passed validation and recorded
// wherever the shell happened to be -- reopening, through a wrapper's
// `${VAR:-}`, exactly the inheritance the declared-cwd contract refuses.
// Board issue 178, the observation half again, from the other side. This is
// the case the observation's whole rule exists for: a prompt that is accepted
// and then never launches. The directory disappears between acceptance and the
// spawn, so the backend is never executed -- and a record that had recorded the
// declaration at acceptance would name, permanently and in a terminal state, a
// directory no front was ever in.
test('a launch that never reached a backend observes nothing', async (t) => {
  const handle = fixture(t);
  const { root, env } = handle;
  const vanishing = join(root, 'vanishing-worktree');
  mkdirSync(vanishing);
  const agent_8a90 = newAgent(env, ['--cwd', vanishing]);

  // Gone before the run command observes it. `run` re-validates only a
  // directory named on this command, so a declaration that has since been
  // removed reaches the spawn and fails there -- which is exactly the gap this
  // case needs.
  rmSync(vanishing, { recursive: true, force: true });

  assert.equal(
    run(['agent', 'run', '--id', agent_8a90, '--detach', '--prompt', 'never-launched'], env).status,
    0,
    'the prompt is accepted; it is the launch that cannot happen',
  );
  const done = await waitFor(
    root,
    agent_8a90,
    (meta) => meta.state === 'failed' && meta.active_runner === false,
    20_000,
  );
  assert.equal(done.prompt_count, 1, 'the prompt really was accepted');
  assert.equal(
    done.invocation_cwd,
    null,
    'a launch that never produced a child must not leave a directory behind',
  );
  assert.equal(
    done.cwd,
    vanishing,
    'the declaration is untouched: it is what the front would have been run in',
  );

  // No backend ever ran, which is the fact the record must not contradict.
  assert.deepEqual(
    fixtureInvocations(env).filter((call) => call.includes('never-launched')),
    [],
    'the backend must not have been executed for a launch that could not happen',
  );
  const parsed = JSON.parse(run(['agent', 'status', '--id', agent_8a90, '--json'], env).stdout);
  assert.equal(parsed.invocation_cwd, null);
  assert.match(run(['agent', 'status', '--id', agent_8a90], env).stdout, /^ran in:\s+never ran$/m);
  assertFixtureInvoked(handle, undefined);
});

test('an empty or whitespace-only --cwd is refused at every entry point', (t) => {
  const { root, work, env } = fixture(t);
  const agent_8a85 = newAgent(env);

  for (const value of ['', ' ', '\t', '\n', '   ']) {
    for (const args of [
      ['agent', 'new', '--cwd', value],
      ['agent', 'run', '--id', agent_8a85, '--cwd', value, '--detach', '--prompt', 'no'],
    ]) {
      const refused = run(args, env);
      assert.equal(
        refused.status,
        2,
        `expected a usage refusal for ${JSON.stringify(value)}, got: ${refused.stdout}${refused.stderr}`,
      );
      assert.match(refused.stderr, /--cwd requires a working directory path/);
    }
  }
  // Neither command created or launched anything, and the record never acquired
  // the shell's directory.
  assert.deepEqual(agentDirs(root), [agent_8a85]);
  const after = readMetaPath(root, agent_8a85);
  assert.equal(after.cwd, null);
  assert.equal(after.prompt_count, 0);
  assert.deepEqual(fixtureInvocations(env), []);
  assert.notEqual(after.cwd, work);
});

// run --cwd is a real option, validated exactly as `new --cwd` is: a path that
// is not an existing directory is refused before any state is written.
test('run refuses a --cwd that is not an existing directory', (t) => {
  const { root, work, env } = fixture(t);
  const agent_9a17 = newAgent(env, ['--cwd', work]);
  const missing = join(root, 'no-such-worktree');
  const before = readFileSync(metaPath(root, agent_9a17), 'utf8');
  const refused = run(['agent', 'run', '--id', agent_9a17, '--cwd', missing, '--detach', '--prompt', 'no'], env);
  assert.equal(refused.status, 1, `expected a refusal, got: ${refused.stdout}${refused.stderr}`);
  assert.match(refused.stderr, /working directory does not exist/);
  assert.equal(readFileSync(metaPath(root, agent_9a17), 'utf8'), before, 'a refused --cwd must write nothing');
});



test('agent list requires --page and uses --limit as the page size', (t) => {
  const { work, env } = fixture(t);
  for (let index = 0; index < 3; index += 1) newAgent(env, ['--cwd', work]);

  const missing = run(['agent', 'list', '--json'], env);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /--page is required/);

  const all = run(['agent', 'list', '--page', '1', '--json'], env);
  assert.equal(all.status, 0, all.stderr);
  assert.equal(JSON.parse(all.stdout).agents.length, 3);

  const first = run(['agent', 'list', '--json', '--limit', '1', '--page', '1'], env);
  const second = run(['agent', 'list', '--json', '--limit', '1', '--page', '2'], env);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(second.status, 0, second.stderr);
  const firstId = JSON.parse(first.stdout).agents[0].id;
  const secondId = JSON.parse(second.stdout).agents[0].id;
  assert.notEqual(firstId, secondId);
});
