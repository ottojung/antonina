import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import {
  GrantClient,
  GrantError,
  decodeGrantFrame,
  encodeGrantFrame,
} from '../dist/grant.js';
import { DEFAULT_BOARD_BASE_URL, SignedBoardStore } from '../dist/board-store.js';

const PROGRAM = 'ab'.repeat(32);
const TOKEN = 'opaque-grant-token';

function hex(bytes) {
  return Buffer.from(bytes).toString('hex');
}

function sha(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function jsonBytes(value) {
  return new TextEncoder().encode(JSON.stringify(value));
}

function success(result, body = null) {
  return new Response(encodeGrantFrame({ v: 1, ok: true, result }, body), { status: 200 });
}

function failure(code) {
  return new Response(encodeGrantFrame({ v: 1, ok: false, error: code }), { status: 200 });
}

/**
 * A minimal grant service: public get, create-only, byte CAS on modify/delete,
 * and one opaque bearer token. It records every operation so a test can assert
 * what the client did, not only what it got back.
 */
function grantServer() {
  const objects = new Map();
  const ops = [];
  let busyReplies = 0;

  const entryBytes = (entry) => jsonBytes(entry.value);

  return {
    objects,
    ops,
    busy(times) { busyReplies = times; },
    async fetch(_url, init = {}) {
      const request = init.body;
      assert.ok(request instanceof Uint8Array, 'the client must POST program id + frame');
      assert.equal(hex(request.subarray(0, 32)), PROGRAM);
      const { header, body } = decodeGrantFrame(request.subarray(32));
      assert.equal(header.v, 1);
      ops.push({ op: header.op, key: header.key, ifSha256: header.ifSha256, token: header.token });
      const entry = objects.get(header.key);

      if (busyReplies > 0) {
        busyReplies -= 1;
        return failure('busy');
      }
      if (header.op === 'get') {
        if (entry === undefined) return failure('object_not_found');
        const bytes = entryBytes(entry);
        return success({ bytes: bytes.length, sha256: sha(bytes) }, bytes);
      }
      if (header.op === 'create') {
        if (header.token !== TOKEN) return failure('invalid_grant_user_token');
        if (entry !== undefined) return failure('object_exists');
        objects.set(header.key, { value: JSON.parse(new TextDecoder().decode(body)) });
        const bytes = entryBytes(objects.get(header.key));
        return success({ bytes: bytes.length, sha256: sha(bytes) });
      }
      if (header.op === 'modify' || header.op === 'delete') {
        if (header.token !== TOKEN) return failure('invalid_grant_user_token');
        if (entry === undefined) return failure('object_not_found');
        if (header.ifSha256 !== undefined && header.ifSha256 !== sha(entryBytes(entry))) {
          return failure('content_mismatch');
        }
        if (header.op === 'delete') {
          objects.delete(header.key);
          return success(null);
        }
        entry.value = JSON.parse(new TextDecoder().decode(body));
        const bytes = entryBytes(entry);
        return success({ bytes: bytes.length, sha256: sha(bytes) });
      }
      return failure('grant_operation_forbidden');
    },
  };
}

function client(server, overrides = {}) {
  return new GrantClient({
    endpoint: 'https://grant.example/_skrynia/',
    programId: PROGRAM,
    fetch: server.fetch.bind(server),
    busyAttempts: 3,
    ...overrides,
  });
}

test('a frame round-trips its header and raw body', () => {
  const body = new Uint8Array([0, 1, 2, 255]);
  const frame = encodeGrantFrame({ v: 1, op: 'create', token: TOKEN, key: 'antonina/x' }, body);
  const decoded = decodeGrantFrame(frame);
  assert.deepEqual(decoded.header, { v: 1, op: 'create', token: TOKEN, key: 'antonina/x' });
  assert.deepEqual([...decoded.body], [...body]);
  assert.throws(() => decodeGrantFrame(frame.subarray(0, 5)), /truncated header/);
});

test('get is public, create is create-only, and modify/delete are byte CAS', async () => {
  const server = grantServer();
  const grant = client(server);
  const key = 'antonina/object';
  const first = jsonBytes({ version: 1 });

  assert.equal(await grant.get(key), null, 'an absent object is a definitive null, not an error');
  const created = await grant.create(TOKEN, key, first);
  assert.equal(created.sha256, sha(first));

  const read = await grant.get(key);
  assert.equal(read.sha256, sha(first));
  assert.deepEqual([...read.value], [...first]);

  await assert.rejects(() => grant.create(TOKEN, key, first), (error) => {
    assert.ok(error instanceof GrantError);
    assert.equal(error.code, 'object_exists');
    return true;
  });

  const second = jsonBytes({ version: 2 });
  await assert.rejects(() => grant.modify(TOKEN, key, second, '0'.repeat(64)), (error) => {
    assert.equal(error.code, 'content_mismatch');
    return true;
  });
  const modified = await grant.modify(TOKEN, key, second, created.sha256);
  assert.equal(modified.sha256, sha(second));

  await assert.rejects(() => grant.delete(TOKEN, key, created.sha256), (error) => {
    assert.equal(error.code, 'content_mismatch');
    return true;
  });
  await grant.delete(TOKEN, key, modified.sha256);
  assert.equal(await grant.get(key), null);
  await assert.rejects(() => grant.delete(TOKEN, key), (error) => {
    assert.equal(error.code, 'object_not_found');
    return true;
  });
});

test('the token is opaque authority and a wrong one is a definitive refusal', async () => {
  const server = grantServer();
  const grant = client(server);
  const key = 'antonina/object';
  await grant.create(TOKEN, key, jsonBytes({ ok: true }));

  await assert.rejects(() => grant.create('wrong', 'other', jsonBytes({})), (error) => {
    assert.equal(error.code, 'invalid_grant_user_token');
    assert.equal(error.transport, false);
    return true;
  });
  await assert.rejects(() => grant.modify('wrong', key, jsonBytes({})), (error) => {
    assert.equal(error.code, 'invalid_grant_user_token');
    return true;
  });
});

test('a definitive busy frame is retried, and nothing else is', async () => {
  const server = grantServer();
  const grant = client(server);
  server.busy(2);
  const result = await grant.create(TOKEN, 'antonina/retried', jsonBytes({ ok: true }));
  assert.equal(result.bytes, jsonBytes({ ok: true }).length);
  assert.equal(server.ops.filter((op) => op.op === 'create').length, 3);

  let calls = 0;
  const unreachable = new GrantClient({
    endpoint: 'https://grant.example/_skrynia/',
    programId: PROGRAM,
    fetch: async () => { calls += 1; throw new Error('connection reset'); },
  });
  await assert.rejects(() => unreachable.get('antonina/x'), (error) => {
    assert.ok(error instanceof GrantError);
    assert.equal(error.transport, true);
    return true;
  });
  assert.equal(calls, 1, 'a transport failure is an unknown outcome and is never replayed');
});

test('an acknowledgement that does not describe the sent body is an unknown outcome', async () => {
  const grant = new GrantClient({
    endpoint: 'https://grant.example/_skrynia/',
    programId: PROGRAM,
    fetch: async (_url, init) => {
      const { header } = decodeGrantFrame(init.body.subarray(32));
      const bytes = new Uint8Array([1, 2, 3]);
      return success({ bytes: bytes.length, sha256: '0'.repeat(64) }, header.op === 'get' ? bytes : null);
    },
  });
  await assert.rejects(() => grant.create(TOKEN, 'antonina/x', new Uint8Array([4, 5, 6])), (error) => {
    assert.ok(error instanceof GrantError);
    assert.equal(error.transport, true);
    return true;
  });
});

test('the grant endpoint is the board base URL with exactly one trailing slash', async () => {
  // The current deployment forwards only POST to the exact /_skrynia/ route, so
  // the default base URL and the join that turns it into the endpoint are both
  // part of the transport contract rather than cosmetic string handling.
  assert.equal(DEFAULT_BOARD_BASE_URL, 'https://vau.place/_skrynia');
  const seen = [];
  const store = new SignedBoardStore({
    baseUrl: 'https://example.invalid/_skrynia/',
    grant: { programId: PROGRAM },
    fetch: async (url) => {
      seen.push(String(url));
      return new Response(encodeGrantFrame({ v: 1, ok: false, error: 'object_not_found' }), { status: 200 });
    },
  });
  assert.equal(await store.signedBoardExists(), false);
  assert.deepEqual(seen, ['https://example.invalid/_skrynia/']);
});
