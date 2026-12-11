// Focused disposable integration of the grant transport against the ACTUAL
// compiled grant guest, program 0 and kernel. Deliberately outside the root
// `npm test` chain: it needs compiled artifacts and a board seed, and a bare
// checkout has neither.
//
// Inputs (all required; the test refuses by name rather than quietly skipping
// the work when one is missing):
//
//   ANTONINA_GRANT_KIT         directory holding skrynia-server, root.wasm,
//                              grant-guest.wasm and grant-bootstrap
//   ANTONINA_GRANT_SEED_SCRIPT config-server operator branch 1136c0d
//                              operator/antonina-board-once/seed_board.mjs
//   ANTONINA_GRANT_OLD_SOURCE  an Antonina checkout the seed script can import
//                              (it runs the OLD client to generate the board)
//
// The board is synthetic and disposable: the seed script builds it over an
// in-memory fake, this test copies those exact bytes into a fresh grant store in
// a temporary directory, and nothing reads an ambient credential or a live
// board.
//
// What this covers is TRANSPORT, not schema: the seeded pointer is already the
// current `compact-materialized-snapshots` format, so the board-internal
// persisted-version migration (the legacy v2 signed operation log) is NOT
// exercised here and remains a separate intent.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { BoardApi } from '../packages/core/dist/api.js';
import { createBoardCredential } from '../packages/core/dist/credential.js';
import { GrantClient, decodeGrantFrame, encodeGrantFrame } from '../packages/core/dist/grant.js';

const kit = process.env.ANTONINA_GRANT_KIT;
const seedScript = process.env.ANTONINA_GRANT_SEED_SCRIPT;
const oldSource = process.env.ANTONINA_GRANT_OLD_SOURCE;
const missing = [
  ['ANTONINA_GRANT_KIT', kit],
  ['ANTONINA_GRANT_SEED_SCRIPT', seedScript],
  ['ANTONINA_GRANT_OLD_SOURCE', oldSource],
].filter(([, value]) => value === undefined || value === '').map(([name]) => name);

const skip = missing.length === 0 ? false : `set ${missing.join(', ')} to run the compiled-grant integration`;

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : null;
      server.close(() => (port === null ? reject(new Error('no port')) : resolve(port)));
    });
  });
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function programIdBytes(programId) {
  const bytes = new Uint8Array(32);
  for (let index = 0; index < 32; index += 1) {
    bytes[index] = parseInt(programId.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

async function waitForKernel(base, child) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`kernel exited (${child.exitCode})`);
    try {
      const response = await fetch(base + '/version', { method: 'POST', body: new Uint8Array() });
      if (response.ok) {
        const value = await response.json();
        if (value.abi === 'skrynia_v3_2') return;
      }
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('kernel readiness timeout');
}

function rawCall(base, programId, op, fields = {}, body = new Uint8Array()) {
  return (async () => {
    const frame = encodeGrantFrame({ v: 1, op, ...fields }, body.length === 0 ? null : body);
    const request = Buffer.concat([Buffer.from(programIdBytes(programId)), Buffer.from(frame)]);
    const response = await fetch(base + '/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: request,
    });
    if (response.status !== 200) return { status: response.status, header: null, body: new Uint8Array() };
    const bytes = new Uint8Array(await response.arrayBuffer());
    const { header, body: replyBody } = decodeGrantFrame(bytes);
    return { status: response.status, header, body: replyBody };
  })();
}

async function ok(base, programId, op, fields = {}, body = new Uint8Array()) {
  const reply = await rawCall(base, programId, op, fields, body);
  assert.equal(reply.status, 200, `${op}: HTTP ${reply.status}`);
  assert.equal(reply.header?.ok, true, `${op}: ${JSON.stringify(reply.header)}`);
  return { result: reply.header.result, body: reply.body };
}

test('the ordinary grant client drives a seeded synthetic board on the compiled grant', { skip }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'antonina-grant-integration-'));
  const userDir = join(root, 'user');
  const operatorDir = join(root, 'operator');
  const seedDir = join(root, 'seed');
  const kernelLog = join(root, 'kernel.log');
  mkdirSync(operatorDir, { recursive: true });

  let child = null;
  try {
    // 1. Generate the board with the EXACT pinned operator script and the old
    //    client. It writes backup/store/antonina, address-secret,
    //    old-credential.json and expected.json.
    execFileSync(process.execPath, [seedScript, oldSource, seedDir], { stdio: 'pipe' });
    const backupDir = join(seedDir, 'backup', 'store', 'antonina');
    const expected = JSON.parse(readFileSync(join(seedDir, 'expected.json'), 'utf8'));
    const oldCredential = JSON.parse(readFileSync(join(seedDir, 'old-credential.json'), 'utf8'));
    const addressSecret = readFileSync(join(seedDir, 'address-secret'), 'utf8').trim();
    assert.equal(addressSecret, oldCredential.storageCapability,
      'the seed names the address secret it used');

    // 2. A fresh grant store, a fresh public program ID and the compiled guest.
    const programId = randomBytes(32).toString('hex');
    const registry = join(userDir, 'p0-programs');
    mkdirSync(registry, { recursive: true });
    copyFileSync(join(kit, 'grant-guest.wasm'), join(registry, `${programId}.wasm`));
    mkdirSync(join(userDir, 'grant-service', 'store'), { recursive: true });
    execFileSync(join(kit, 'grant-bootstrap'), ['init', userDir], { env: process.env });
    const rootInfo = JSON.parse(execFileSync(join(kit, 'grant-bootstrap'), ['root', userDir], { env: process.env }));
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const log = [];
    child = spawn(join(kit, 'skrynia-server'), [], {
      env: {
        ...process.env,
        SKRYNIA_ROOT_WASM: join(kit, 'root.wasm'),
        SKRYNIA_OPERATOR_DIR: operatorDir,
        SKRYNIA_USER_DIR: userDir,
        SKRYNIA_BIND: `127.0.0.1:${port}`,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (chunk) => log.push(chunk));
    child.stderr.on('data', (chunk) => log.push(chunk));
    await waitForKernel(base, child);

    // 3. Root user token, then an ordinary delegated board grant. The client
    //    never sees the issuer or the root token.
    const rootToken = (await ok(base, programId, 'issueToken', {
      id: rootInfo.id, token: rootInfo.issuerToken,
    })).result.userToken;
    const delegated = (await ok(base, programId, 'delegate', {
      token: rootToken,
      locations: 'antonina/*',
      operations: ['create', 'modify', 'delete'],
      maxBytes: 1_000_000_000,
      maxObjects: 100_000,
    })).result;
    const grantToken = (await ok(base, programId, 'issueToken', {
      id: delegated.id, token: delegated.issuerToken,
    })).result.userToken;

    // 4. Copy the seeded bytes verbatim into the grant store under the board's
    //    existing object keys. No re-encoding, no re-addressing.
    const shardBytes = new Map();
    for (const name of readdirSync(backupDir).sort()) {
      const bytes = readFileSync(join(backupDir, name));
      shardBytes.set(name, bytes);
      await ok(base, programId, 'create', { key: 'antonina/' + name, token: rootToken }, bytes);
    }

    // 5. The new client, with the SAME board identity and address secret and the
    //    new grant write token: this is the transport replacement, not a
    //    re-materialization.
    const credential = await createBoardCredential(
      {
        boardId: oldCredential.boardId,
        rootKeyId: oldCredential.rootKeyId,
        rootPublicKey: oldCredential.rootPublicKey,
      },
      {
        keyId: oldCredential.keyId,
        publicKey: oldCredential.publicKey,
        privateKey: oldCredential.privateKey,
      },
      addressSecret,
      { programId, grantToken },
    );
    const api = new BoardApi({
      baseUrl: base,
      credential,
      grant: { programId, grantToken },
      fetch,
    });
    const state = await api.loadState();

    // 6. Old/new verified identity and content. expected.json is what the old
    //    client verified after writing the board.
    const anchor = api.getTrustAnchor();
    assert.equal(anchor.boardId, oldCredential.boardId);
    assert.equal(anchor.rootKeyId, oldCredential.rootKeyId);
    assert.equal(state.head, expected.head, 'accepted head');
    assert.deepEqual(state.board, expected.board, 'issues, bodies and comments');
    assert.deepEqual(state.queue, expected.queue, 'queue');
    assert.equal(state.deleted, expected.deleted);

    // The feed pages the live pointer names are the old client's verified feed
    // materialization. Reading every stored page instead would replay pages a
    // later generation superseded but has not reclaimed yet.
    const keyForRef = (ref) => 'board-v3-' + createHash('sha256')
      .update(addressSecret + ':' + ref)
      .digest('base64url');
    const pointerValue = JSON.parse(shardBytes.get('board-v2').toString('utf8'));
    const metaValue = JSON.parse(shardBytes.get(keyForRef(pointerValue.metaRef)).toString('utf8'));
    const oldFeedEntries = metaValue.feedPageRefs
      .flatMap((ref) => JSON.parse(shardBytes.get(keyForRef(ref)).toString('utf8')).entries)
      // The read path serves newest first; the stored pages are positional.
      .sort((left, right) => right.position - left.position);
    const feed = await api.readFeed({ limit: 50 });
    assert.deepEqual(feed.entries, oldFeedEntries, 'feed');

    // 7. One signed synthetic comment through the new transport, then verify it
    //    on the ordinary read path and in the feed.
    const issue = state.board.issues[0];
    assert.ok(issue, 'the seed has one issue');
    const commentBody = 'grant transport integration comment';
    await api.comment(issue.number, 'Synthetic integration', commentBody);
    const reread = await api.getIssue(issue.number);
    const appended = reread.messages.at(-1);
    assert.equal(appended?.body, commentBody);
    assert.equal(appended?.author, 'Synthetic integration');
    const afterFeed = await api.readFeed({ limit: 50 });
    assert.equal(afterFeed.entries[0]?.body, commentBody, 'the new comment is the newest feed entry');

    // 8. Program ID binding, directly on the wire. The configured ID works; a
    //    different public ID is not routed to this guest and is rejected.
    const right = new GrantClient({ endpoint: base + '/', programId, fetch });
    assert.equal(right.programId, programId);
    assert.ok(await right.get('antonina/board-v2') !== null);
    const wrongProgram = randomBytes(32).toString('hex');
    const wrong = new GrantClient({ endpoint: base + '/', programId: wrongProgram, fetch });
    await assert.rejects(() => wrong.get('antonina/board-v2'), /grant|unavailable|unreachable|malformed/i);
    const wrongRaw = await rawCall(base, wrongProgram, 'get', { key: 'antonina/board-v2' });
    assert.notEqual(wrongRaw.header?.ok, true, 'a mismatched program ID must not serve the board');
  } finally {
    if (child !== null && child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise((resolve) => child.once('exit', resolve));
    }
    if (process.env.ANTONINA_GRANT_EVIDENCE_DIR !== undefined) {
      try { copyFileSync(kernelLog, join(process.env.ANTONINA_GRANT_EVIDENCE_DIR, 'kernel.log')); } catch { /* best effort */ }
    }
    rmSync(root, { recursive: true, force: true });
  }
});
