// antonina-test-needs: python3
// Regression for the host-local scheduler launcher's prompt transport.
//
// The launcher composes a prompt from the complete issue body, the delegated
// task and the newest handoff excerpt. That composed string used to be one
// `--prompt` argv value, so a large issue could refuse to exec with E2BIG
// before the launcher started. This test drives the real launcher with stub
// host commands and asserts the prompt reaches `antonina agent run` on stdin,
// never in argv, for a composed prompt far larger than Linux MAX_ARG_STRLEN.
//
// The launcher is host glue (Python), not product code, so this suite is not
// part of the root npm chain. Run it directly:
//
//   node --test host-integration/antonina-scheduler-launch.test.mjs
//
// Set ANTONINA_SCHEDULER_LAUNCH to test another copy (for example the
// installed /home/lubko/.local/bin/antonina-scheduler-launch).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const launcher = process.env.ANTONINA_SCHEDULER_LAUNCH ?? resolve(here, 'antonina-scheduler-launch');
// Resolve the interpreter with the ambient PATH: the fixture below restricts
// PATH to the stub host commands, and python may itself live outside /usr/bin.
const python = process.env.PYTHON ?? spawnSync('sh', ['-c', 'command -v python3'], { encoding: 'utf8' }).stdout.trim();
assert.ok(python, 'python3 is required for the host-integration launcher test');

function executable(path, body) {
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

function fixture(root) {
  const home = join(root, 'home');
  const bin = join(home, '.local', 'bin');
  const state = join(root, 'state');
  const log = join(root, 'log');
  const fixtures = join(root, 'fixtures');
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(state, 'antonina'), { recursive: true });
  mkdirSync(log, { recursive: true });
  mkdirSync(fixtures, { recursive: true });

  // The board's own API caps bodies at 10,000 characters. This synthetic body
  // is deliberately far beyond that: the transport must not be the limit.
  const issueBody = 'HUGE-ISSUE-BODY-MARKER\n' + ('operator context line with unicode \u2014 \u{1D4D8}\n'.repeat(4000));
  const handoff = '[terminal-handoff]\nstate: delivered\n' + ('handoff context \u2014 \u{1D4D8}\n'.repeat(400));
  assert.ok(Buffer.byteLength(issueBody) > 128 * 1024);
  const delegated = 'DELEGATED-TASK-MARKER\n' + ('delegate detail \u2014 \u{1D4D8}\n'.repeat(400));

  writeFileSync(join(fixtures, 'board-show.json'), JSON.stringify({
    number: '9001', title: 'Synthetic oversized issue', state: 'open',
    body: issueBody,
    messages: [{ body: handoff, createdAt: '2026-12-15T00:00:00.000Z' }],
  }));
  writeFileSync(join(fixtures, 'agent-list.json'), JSON.stringify({ agents: [] }));
  writeFileSync(join(fixtures, 'agent-new.json'), JSON.stringify({ id: 'agent-synthetic-1' }));

  executable(join(bin, 'antonina'), `#!/bin/sh
log=${JSON.stringify(log)}
fixtures=${JSON.stringify(fixtures)}
printf '%s\\n' "$*" >> "$log/antonina-argv.log"
case "$1 $2" in
  "board show") cat "$fixtures/board-show.json" ;;
  "board comment") printf '{}\\n' ;;
  "agent list")
    if [ -f "$log/started" ]; then
      printf '{"agents":[{"id":"agent-synthetic-1","title":"Project #9001: synthetic"}]}\\n'
    else
      cat "$fixtures/agent-list.json"
    fi
    ;;
  "agent new") cat "$fixtures/agent-new.json" ;;
  "agent run")
    printf '%s\\n' "$*" > "$log/run-argv.log"
    cat > "$log/run-stdin.log"
    touch "$log/started"
    printf '{"id":"agent-synthetic-1"}\\n'
    exit "\${STUB_RUN_EXIT:-0}"
    ;;
  "agent stop"|"agent delete") printf '{}\\n' ;;
  *) printf '{}\\n' ;;
esac
`);
  executable(join(bin, 'scheduler-local-lease'), `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(log)}/lease-argv.log
printf '{}\\n'
`);
  executable(join(bin, 'antonina-scheduler-lease-guard'), `#!/bin/sh
printf '%s\\n' "$$ $*" >> ${JSON.stringify(log)}/guard-argv.log
sleep 30
`);

  return {
    home, bin, state, log,
    issueBody, handoff, delegated,
    env: {
      HOME: home,
      XDG_STATE_HOME: state,
      // The launcher addresses its host commands by absolute $HOME paths, so
      // PATH only has to serve the stub scripts' own tools (cat, sleep, ...).
      PATH: process.env.PATH,
      STUB_RUN_EXIT: '0',
    },
  };
}

function runLauncher(f, extraEnv = {}) {
  return spawnSync(python, [
    launcher, '--issue', '9001', '--title', 'Project #9001: synthetic',
    '--summary', 'synthetic launch', '--prompt', f.delegated, '--json',
  ], { env: { ...process.env, ...f.env, ...extraEnv }, encoding: 'utf8', timeout: 30_000 });
}

function stopGuard(f) {
  const path = join(f.log, 'guard-argv.log');
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const pid = Number(line.split(' ', 1)[0]);
    if (Number.isInteger(pid) && pid > 0) {
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
  }
}

test('the scheduler launcher hands an oversized prompt to agent run on stdin', () => {
  const root = mkdtempSync(join(tmpdir(), 'antonina-launch-test-'));
  const f = fixture(root);
  try {
    const result = runLauncher(f);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const runArgv = readFileSync(join(f.log, 'run-argv.log'), 'utf8').trim();
    const tokens = runArgv.split(/\s+/);
    assert.ok(tokens.includes('--prompt-stdin'), runArgv);
    assert.ok(!tokens.includes('--prompt'), runArgv);
    const stdin = readFileSync(join(f.log, 'run-stdin.log'), 'utf8');
    assert.ok(stdin.includes(f.issueBody), 'complete issue body must reach stdin');
    assert.ok(stdin.includes(f.delegated), 'delegated task must reach stdin');
    assert.ok(stdin.includes(f.handoff.slice(0, 2500)), 'handoff excerpt must reach stdin');
    assert.ok(Buffer.byteLength(stdin) > 128 * 1024, `stdin was ${Buffer.byteLength(stdin)} bytes`);

    // Control: the same prompt as ONE argv string cannot be exec'd.
    const control = spawnSync('/bin/sh', ['-c', 'true', stdin], { encoding: 'utf8' });
    assert.equal(control.error?.code, 'E2BIG', String(control.error));

    // The launcher still records its scheduler-turn comment.
    assert.match(readFileSync(join(f.log, 'antonina-argv.log'), 'utf8'), /board comment --id 9001/);
  } finally {
    stopGuard(f);
    rmSync(root, { recursive: true, force: true });
  }
});

test('a failed agent run keeps the stdin transport and releases the claim', () => {
  const root = mkdtempSync(join(tmpdir(), 'antonina-launch-test-'));
  const f = fixture(root);
  try {
    const result = runLauncher(f, { STUB_RUN_EXIT: '1' });
    assert.notEqual(result.status, 0);
    const runArgv = readFileSync(join(f.log, 'run-argv.log'), 'utf8').trim();
    assert.ok(runArgv.split(/\s+/).includes('--prompt-stdin'), runArgv);
    assert.ok(!runArgv.split(/\s+/).includes('--prompt'), runArgv);
    const lease = readFileSync(join(f.log, 'lease-argv.log'), 'utf8');
    assert.match(lease, /acquire/);
    assert.match(lease, /release/);
  } finally {
    stopGuard(f);
    rmSync(root, { recursive: true, force: true });
  }
});
