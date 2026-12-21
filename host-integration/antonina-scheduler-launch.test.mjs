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
import {
  chmodSync, closeSync, existsSync, ftruncateSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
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
  // ~250 KiB of multi-byte UTF-8 with no trailing newline, so a byte-exact
  // transport can be asserted with endsWith as well as a full comparison.
  const bigPrompt = 'DELEGATED-MULTIBYTE-MARKER\n' + ('delegated detail \u2014 \u{1D4D8}').repeat(10000);
  assert.ok(Buffer.byteLength(bigPrompt) > 128 * 1024);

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
    env > "$log/run-env.log"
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
    issueBody, handoff, delegated, bigPrompt,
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

function runLauncher(f, { extraEnv = {}, promptArgs = ['--prompt', f.delegated], input } = {}) {
  return spawnSync(python, [
    launcher, '--issue', '9001', '--title', 'Project #9001: synthetic',
    '--summary', 'synthetic launch', ...promptArgs, '--json',
  ], { env: { ...process.env, ...f.env, ...extraEnv }, encoding: 'utf8', input, timeout: 30_000 });
}

function runArgvTokens(f) {
  return readFileSync(join(f.log, 'run-argv.log'), 'utf8').trim().split(/\s+/);
}

function assertPromptReachedStdin(f, prompt) {
  const tokens = runArgvTokens(f);
  assert.ok(tokens.includes('--prompt-stdin'), tokens.join(' '));
  assert.ok(!tokens.includes('--prompt'), tokens.join(' '));
  assert.ok(!tokens.includes('--prompt-file'), tokens.join(' '));
  assert.ok(!readFileSync(join(f.log, 'run-argv.log'), 'utf8').includes('DELEGATED-MULTIBYTE-MARKER'));
  assert.ok(!readFileSync(join(f.log, 'run-env.log'), 'utf8').includes('DELEGATED-MULTIBYTE-MARKER'));
  const stdin = readFileSync(join(f.log, 'run-stdin.log'));
  const expected = Buffer.from(prompt);
  assert.ok(stdin.length > expected.length);
  assert.ok(stdin.subarray(stdin.length - expected.length).equals(expected),
    'the delegated prompt must be transported byte-exactly');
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
    const result = runLauncher(f, { extraEnv: { STUB_RUN_EXIT: '1' } });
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

test('an oversized multi-byte prompt file reaches agent run stdin without argv', () => {
  const root = mkdtempSync(join(tmpdir(), 'antonina-launch-test-'));
  const f = fixture(root);
  try {
    const promptPath = join(root, 'delegated.prompt');
    writeFileSync(promptPath, f.bigPrompt, { mode: 0o600 });
    chmodSync(promptPath, 0o600);
    const result = runLauncher(f, { promptArgs: ['--prompt-file', promptPath] });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assertPromptReachedStdin(f, f.bigPrompt);
    // The launcher reads the caller's file; it does not consume it.
    assert.equal(readFileSync(promptPath, 'utf8'), f.bigPrompt);
  } finally {
    stopGuard(f);
    rmSync(root, { recursive: true, force: true });
  }
});

test('an oversized multi-byte prompt on stdin reaches agent run stdin without argv', () => {
  const root = mkdtempSync(join(tmpdir(), 'antonina-launch-test-'));
  const f = fixture(root);
  try {
    const result = runLauncher(f, { promptArgs: ['--prompt-stdin'], input: f.bigPrompt });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assertPromptReachedStdin(f, f.bigPrompt);
  } finally {
    stopGuard(f);
    rmSync(root, { recursive: true, force: true });
  }
});

test('prompt sources are refused before any agent or claim is created', () => {
  const root = mkdtempSync(join(tmpdir(), 'antonina-launch-test-'));
  const owned = (name, content, mode = 0o600) => {
    const path = join(root, name);
    writeFileSync(path, content, { mode });
    chmodSync(path, mode);
    return path;
  };
  const symlinkTarget = owned('symlink-target.prompt', 'target');
  const symlink = join(root, 'symlink.prompt');
  symlinkSync(symlinkTarget, symlink);
  const oversized = join(root, 'oversized.prompt');
  const oversizedFd = openSync(oversized, 'w', 0o600);
  ftruncateSync(oversizedFd, 8 * 1024 * 1024 + 1);
  closeSync(oversizedFd);

  const cases = [
    { name: 'relative path', args: ['--prompt-file', 'delegated.prompt'], message: /must be absolute/ },
    { name: 'missing file', args: ['--prompt-file', join(root, 'missing.prompt')], message: /does not exist/ },
    { name: 'symlink', args: ['--prompt-file', symlink], message: /regular file, not a symlink/ },
    { name: 'directory', args: ['--prompt-file', root], message: /regular file, not a symlink/ },
    { name: 'group-readable file', args: ['--prompt-file', owned('group.prompt', 'x', 0o644)], message: /group- or world-accessible/ },
    { name: 'empty file', args: ['--prompt-file', owned('empty.prompt', '')], message: /is empty/ },
    { name: 'invalid UTF-8 file', args: ['--prompt-file', owned('invalid.prompt', Buffer.from([0xff, 0xfe]))], message: /not valid UTF-8/ },
    { name: 'oversized file', args: ['--prompt-file', oversized], message: /exceeds 8388608 bytes/ },
    { name: 'empty stdin', args: ['--prompt-stdin'], input: '', message: /is empty/ },
    { name: 'invalid UTF-8 stdin', args: ['--prompt-stdin'], input: Buffer.from([0xc3, 0x28]), message: /not valid UTF-8/ },
  ];
  try {
    for (const entry of cases) {
      const f = fixture(mkdtempSync(join(root, 'case-')));
      try {
        const result = runLauncher(f, { promptArgs: entry.args, input: entry.input });
        assert.notEqual(result.status, 0, entry.name);
        assert.match(result.stderr, entry.message, entry.name);
        assert.ok(!existsSync(join(f.log, 'run-argv.log')), `${entry.name}: agent run must not start`);
        const hostCalls = join(f.log, 'antonina-argv.log');
        assert.ok(!existsSync(hostCalls) || !readFileSync(hostCalls, 'utf8').includes('agent new'),
          `${entry.name}: agent new must not run`);
      } finally {
        stopGuard(f);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('exactly one prompt source is accepted', () => {
  const root = mkdtempSync(join(tmpdir(), 'antonina-launch-test-'));
  const f = fixture(root);
  try {
    const result = runLauncher(f, { promptArgs: ['--prompt', 'inline', '--prompt-stdin'] });
    assert.equal(result.status, 2, result.stderr || result.stdout);
    assert.match(result.stderr, /not allowed with argument/);
    assert.ok(!existsSync(join(f.log, 'run-argv.log')));
  } finally {
    stopGuard(f);
    rmSync(root, { recursive: true, force: true });
  }
});

test('the inline --prompt path is still bounded by the kernel argv limit', () => {
  const root = mkdtempSync(join(tmpdir(), 'antonina-launch-test-'));
  const f = fixture(root);
  try {
    // Control: one 140 KB argv string exceeds Linux MAX_ARG_STRLEN (131072).
    const result = runLauncher(f, { promptArgs: ['--prompt', 'x'.repeat(140_000)] });
    assert.equal(result.error?.code, 'E2BIG', String(result.error));
    assert.ok(!existsSync(join(f.log, 'antonina-argv.log')));
  } finally {
    stopGuard(f);
    rmSync(root, { recursive: true, force: true });
  }
});
