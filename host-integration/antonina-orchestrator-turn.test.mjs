// antonina-test-needs: sh, python3
// Regression for the scheduler turn's private prompt transport and cleanup.
//
// The turn writes its own full prompt to a 0600 file and hands it to
// `agent run --prompt-file`. It also owns the private directory the scheduler
// uses for delegated-task files handed to antonina-scheduler-launch. This test
// drives the real turn script with stub host commands and asserts that the
// prompt never reaches argv, that the delegation instruction names the file
// transport, and that both the turn's prompt file and the delegate directory
// are removed on success, failure, timeout and cancellation.
//
// The turn script is host glue (POSIX sh), not product code, so this suite is
// not part of the root npm chain. Run it directly:
//
//   node --test host-integration/antonina-orchestrator-turn.test.mjs
//
// Set ANTONINA_ORCHESTRATOR_TURN to test another copy (for example the
// installed /home/lubko/.local/bin/antonina-orchestrator-turn).

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const turn = process.env.ANTONINA_ORCHESTRATOR_TURN ?? resolve(here, 'antonina-orchestrator-turn.prompt-file');

function executable(path, body) {
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

function fixture(root) {
  const home = join(root, 'home');
  const bin = join(home, '.local', 'bin');
  const state = join(root, 'state');
  const log = join(root, 'log');
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(state, 'antonina'), { recursive: true });
  mkdirSync(log, { recursive: true });
  mkdirSync(join(home, 'scheduler-src'), { recursive: true });

  executable(join(bin, 'antonina-scheduler-snapshot'), `#!/bin/sh
printf 'SNAPSHOT-MARKER open_issues: []\\n'
`);
  executable(join(bin, 'antonina'), `#!/bin/sh
log=${JSON.stringify(log)}
case "$1 $2" in
  "agent model")
    case "$3" in
      select) printf 'opencode-go/test-model\\n' ;;
      list) printf 'MODEL-LIST-MARKER opencode-go/test-model\\n' ;;
      *) exit 2 ;;
    esac ;;
  "agent new") printf 'agent-turn-1\\n' ;;
  "agent run")
    printf '%s\\n' "$*" > "$log/run-argv.log"
    previous=""
    for argument in "$@"; do
      if [ "$previous" = "--prompt-file" ]; then cp "$argument" "$log/run-prompt.log"; fi
      previous="$argument"
    done
    exit "\${STUB_RUN_EXIT:-0}" ;;
  "agent status") printf '{"state":"clearexit","exit_code":0}\\n' ;;
  "agent stop"|"agent delete") printf '{}\\n' ;;
  *) printf '{}\\n' ;;
esac
`);
  // Stands in for coreutils timeout: drop its option/limit arguments, then
  // either fail immediately or run the command. Sleeping lets the cancellation
  // test deliver a signal while the turn is genuinely waiting.
  executable(join(root, 'timeout'), `#!/bin/sh
log=${JSON.stringify(log)}
if [ -n "\${STUB_TIMEOUT_SLEEP:-}" ]; then
  printf '%s\\n' "$$" > "$log/timeout.pid"
  sleep "\$STUB_TIMEOUT_SLEEP" &
  wait
fi
if [ -n "\${STUB_TIMEOUT_EXIT:-}" ]; then exit "\$STUB_TIMEOUT_EXIT"; fi
while [ $# -gt 0 ]; do
  case "$1" in
    -k) shift 2 ;;
    [0-9]*s) shift ;;
    *) break ;;
  esac
done
exec "$@"
`);

  return {
    home, state, log,
    prompts: join(state, 'antonina', 'scheduler-prompts'),
    delegate: join(state, 'antonina', 'scheduler-prompts', 'delegate'),
    env: { HOME: home, XDG_STATE_HOME: state, PATH: root + ':' + process.env.PATH },
  };
}

function runTurn(f, extraEnv = {}) {
  return spawnSync('sh', [turn], {
    env: { ...process.env, ...f.env, ...extraEnv },
    encoding: 'utf8',
    timeout: 30_000,
  });
}

function seedDelegate(f) {
  mkdirSync(f.delegate, { recursive: true });
  writeFileSync(join(f.delegate, 'leftover.prompt'), 'leftover delegated task', { mode: 0o600 });
}

function assertClean(f) {
  assert.deepEqual(readdirSync(f.prompts), [], 'prompt and delegate files must be removed');
}

function assertPrivatePromptTransport(f) {
  const argv = readFileSync(join(f.log, 'run-argv.log'), 'utf8').trim();
  const tokens = argv.split(/\s+/);
  assert.ok(tokens.includes('--prompt-file'), argv);
  assert.ok(!tokens.includes('--prompt'), argv);
  const prompt = readFileSync(join(f.log, 'run-prompt.log'), 'utf8');
  assert.match(prompt, /MODEL-LIST-MARKER/);
  assert.match(prompt, /SNAPSHOT-MARKER/);
  assert.match(prompt, /--prompt-file PROMPT_FILE/);
  assert.ok(prompt.includes(f.delegate), 'the delegation instruction must name the private delegate directory');
}

test('a successful turn keeps its prompt out of argv and cleans up', () => {
  const root = mkdtempSync(join(tmpdir(), 'antonina-turn-test-'));
  const f = fixture(root);
  try {
    seedDelegate(f);
    const result = runTurn(f);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assertPrivatePromptTransport(f);
    assertClean(f);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a failed turn cleans up', () => {
  const root = mkdtempSync(join(tmpdir(), 'antonina-turn-test-'));
  const f = fixture(root);
  try {
    seedDelegate(f);
    const result = runTurn(f, { STUB_RUN_EXIT: '3' });
    assert.equal(result.status, 3, result.stderr || result.stdout);
    assert.match(result.stderr, /agent run failed \(exit 3\)/);
    assertClean(f);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a timed-out turn cleans up', () => {
  const root = mkdtempSync(join(tmpdir(), 'antonina-turn-test-'));
  const f = fixture(root);
  try {
    seedDelegate(f);
    const result = runTurn(f, { STUB_TIMEOUT_EXIT: '124' });
    assert.equal(result.status, 124, result.stderr || result.stdout);
    assertClean(f);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a cancelled turn cleans up and exits 143', async () => {
  const root = mkdtempSync(join(tmpdir(), 'antonina-turn-test-'));
  const f = fixture(root);
  try {
    seedDelegate(f);
    const child = spawn('sh', [turn], {
      env: { ...process.env, ...f.env, STUB_TIMEOUT_SLEEP: '30' },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = new Promise((resolveExit) => child.on('exit', (code, signal) => resolveExit(code ?? signal)));
    const deadline = Date.now() + 10_000;
    while (!existsSync(join(f.log, 'timeout.pid')) && Date.now() < deadline) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    }
    assert.ok(existsSync(join(f.log, 'timeout.pid')), 'turn never reached the supervised run');
    process.kill(-child.pid, 'SIGTERM');
    assert.equal(await exited, 143);
    assertClean(f);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
