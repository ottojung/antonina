// The operator tool against a local stand-in for the grant endpoint. It never
// reaches a real grant service or the operator's credential files.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { createTrustAnchor } from '../packages/core/dist/operations.js';
import { generateSigningKey } from '../packages/core/dist/canonical.js';
import { verifyBoardCredential } from '../packages/core/dist/credential.js';
import { decodeGrantFrame, encodeGrantFrame } from '../packages/core/dist/grant.js';

const run = promisify(execFile);
const script = new URL('./board-grant-credential.mjs', import.meta.url).pathname;
const PROGRAM = 'cd'.repeat(32);
const OPERATOR_TOKEN = 'operator-token-value';
const BOARD_TOKEN = 'issued-board-token-value';
const ROOT_ISSUER = 'root-issuer-token-value';

function reply(response, header, body = new Uint8Array()) {
  response.writeHead(200);
  response.end(Buffer.from(encodeGrantFrame({ v: 1, ...header }, body)));
}

async function fakeGrant(board, calls) {
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const bytes = new Uint8Array(Buffer.concat(chunks));
      assert.equal(Buffer.from(bytes.subarray(0, 32)).toString('hex'), PROGRAM);
      const { header } = decodeGrantFrame(bytes.subarray(32));
      calls.push(header);
      if (header.op === 'get') {
        const value = new TextEncoder().encode(JSON.stringify(board));
        return reply(response, { ok: true, result: { bytes: value.length, sha256: 'x' } }, value);
      }
      if (header.op === 'delegate') {
        if (header.token !== OPERATOR_TOKEN) return reply(response, { ok: false, error: 'invalid_grant_user_token' });
        return reply(response, { ok: true, result: { id: 'grant-7', issuerToken: 'issuer-7', locations: header.locations,
          operations: header.operations, maxBytes: header.maxBytes, maxObjects: header.maxObjects } });
      }
      if (header.op === 'issueToken') {
        if (header.id === 'root-1' && header.token === ROOT_ISSUER) {
          return reply(response, { ok: true, result: { grantId: 'root-1', userId: 'r1', userToken: OPERATOR_TOKEN } });
        }
        if (header.id !== 'grant-7' || header.token !== 'issuer-7') {
          return reply(response, { ok: false, error: 'invalid_grant_issuer_token' });
        }
        return reply(response, { ok: true, result: { grantId: 'grant-7', userId: 'u1', userToken: BOARD_TOKEN } });
      }
      if (header.op === 'inspect') {
        return reply(response, { ok: true, result: { id: 'grant-7', usage: { bytes: 1234, objects: 5 } } });
      }
      return reply(response, { ok: false, error: 'unsupported' });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, endpoint: `http://127.0.0.1:${server.address().port}/` };
}

async function oldCredential() {
  const root = await generateSigningKey();
  const anchor = await createTrustAnchor('board-under-test', root);
  return {
    schemaVersion: 1,
    boardId: anchor.boardId,
    rootKeyId: anchor.rootKeyId,
    rootPublicKey: anchor.rootPublicKey,
    keyId: root.keyId,
    publicKey: root.publicKey,
    privateKey: root.privateKey,
    storageCapability: 'ab'.repeat(32),
  };
}

test('writes a version 2 credential from the old one and prints no token', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'antonina-grant-credential-'));
  const calls = [];
  const old = await oldCredential();
  const { server, endpoint } = await fakeGrant({ boardId: old.boardId, rootKeyId: old.rootKeyId }, calls);
  try {
    writeFileSync(join(dir, 'operator-token'), OPERATOR_TOKEN + '\n', { mode: 0o600 });
    writeFileSync(join(dir, 'old.json'), JSON.stringify(old), { mode: 0o600 });
    const out = join(dir, 'new.json');
    const { stdout, stderr } = await run(process.execPath, [script,
      '--operator-token-file', join(dir, 'operator-token'),
      '--credential', join(dir, 'old.json'),
      '--program-id', PROGRAM.toUpperCase(),
      '--out', out,
      '--endpoint', endpoint,
      '--max-bytes', '5000000',
    ]);
    for (const text of [stdout, stderr]) {
      assert.doesNotMatch(text, new RegExp(`${OPERATOR_TOKEN}|${BOARD_TOKEN}|issuer-7|${old.privateKey}`));
    }
    assert.match(stdout, /up to 5000000 bytes/);
    assert.match(stdout, /1234 bytes in 5 objects/);
    assert.equal(statSync(out).mode & 0o777, 0o600);

    const credential = await verifyBoardCredential(JSON.parse(readFileSync(out, 'utf8')));
    assert.equal(credential.schemaVersion, 2);
    assert.equal(credential.boardId, old.boardId);
    assert.equal(credential.keyId, old.keyId);
    assert.equal(credential.addressSecret, old.storageCapability, 'the board keeps its shard addresses');
    assert.equal(credential.programId, PROGRAM);
    assert.equal(credential.grantToken, BOARD_TOKEN);

    const delegate = calls.find((call) => call.op === 'delegate');
    assert.equal(delegate.locations, 'antonina/*', 'the grant covers the board objects only');
    assert.deepEqual(delegate.operations, ['create', 'modify', 'delete']);
    assert.equal(delegate.maxBytes, 5000000);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('refuses a credential for another board and an existing output file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'antonina-grant-credential-'));
  const calls = [];
  const old = await oldCredential();
  const { server, endpoint } = await fakeGrant({ boardId: 'some-other-board', rootKeyId: old.rootKeyId }, calls);
  try {
    writeFileSync(join(dir, 'operator-token'), OPERATOR_TOKEN, { mode: 0o600 });
    writeFileSync(join(dir, 'old.json'), JSON.stringify(old), { mode: 0o600 });
    const base = [script, '--operator-token-file', join(dir, 'operator-token'),
      '--credential', join(dir, 'old.json'), '--program-id', PROGRAM, '--endpoint', endpoint];

    await assert.rejects(run(process.execPath, [...base, '--out', join(dir, 'new.json')]),
      /not the board this credential names/);
    assert.equal(calls.some((call) => call.op === 'delegate'), false, 'nothing is delegated for the wrong board');

    writeFileSync(join(dir, 'taken.json'), 'keep me', { mode: 0o600 });
    await assert.rejects(run(process.execPath, [...base, '--out', join(dir, 'taken.json')]), /already exists/);
    assert.equal(readFileSync(join(dir, 'taken.json'), 'utf8'), 'keep me');
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('refuses a token file that others can read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'antonina-grant-credential-'));
  try {
    writeFileSync(join(dir, 'operator-token'), OPERATOR_TOKEN, { mode: 0o644 });
    writeFileSync(join(dir, 'old.json'), JSON.stringify(await oldCredential()), { mode: 0o600 });
    await assert.rejects(run(process.execPath, [script,
      '--operator-token-file', join(dir, 'operator-token'), '--credential', join(dir, 'old.json'),
      '--program-id', PROGRAM, '--out', join(dir, 'new.json'), '--endpoint', 'http://127.0.0.1:9/']),
    /group- or world-accessible/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a root credential file issues the delegating token itself', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'antonina-grant-credential-'));
  const calls = [];
  const old = await oldCredential();
  const { server, endpoint } = await fakeGrant({ boardId: old.boardId, rootKeyId: old.rootKeyId }, calls);
  try {
    writeFileSync(join(dir, 'root'), `root-1\n${ROOT_ISSUER}\n`, { mode: 0o600 });
    writeFileSync(join(dir, 'old.json'), JSON.stringify(old), { mode: 0o600 });
    const out = join(dir, 'new.json');
    const { stdout } = await run(process.execPath, [script,
      '--root-credential-file', join(dir, 'root'), '--credential', join(dir, 'old.json'),
      '--program-id', PROGRAM, '--out', out, '--endpoint', endpoint]);
    assert.doesNotMatch(stdout, new RegExp(`${ROOT_ISSUER}|${OPERATOR_TOKEN}|${BOARD_TOKEN}`));
    const credential = await verifyBoardCredential(JSON.parse(readFileSync(out, 'utf8')));
    assert.equal(credential.grantToken, BOARD_TOKEN);
    assert.equal(calls.find((call) => call.op === 'delegate').token, OPERATOR_TOKEN,
      'the root user token, not the issuer token, delegates');

    await assert.rejects(run(process.execPath, [script,
      '--root-credential-file', join(dir, 'root'), '--operator-token-file', join(dir, 'root'),
      '--credential', join(dir, 'old.json'), '--program-id', PROGRAM, '--out', join(dir, 'other.json'),
      '--endpoint', endpoint]), /exactly one of/);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
