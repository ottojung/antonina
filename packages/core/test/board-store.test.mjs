import assert from 'node:assert/strict';
import test from 'node:test';

import { emptyBoard } from '../dist/model.js';
import { SignedBoardStore } from '../dist/board-store.js';
import { fakeSkrynia } from './fake-skrynia.mjs';

test('initialization immediately commits a materialized board pointer and returns the existing board key', async () => {
  const server = fakeSkrynia();
  const store = new SignedBoardStore({
    fetch: server.fetch.bind(server),
    grant: server.grantOptions,
    newId: (() => {
      let sequence = 0;
      return () => `id-${++sequence}`;
    })(),
    now: () => new Date('2026-09-25T12:00:00.000Z'),
  });

  const initialized = await store.initialize();
  assert.equal(initialized.state.board.nextIssueNumber, 1);
  assert.equal(initialized.log, null);
  // The credential carries two distinct secrets: the address secret that
  // names shards (never sent) and the opaque grant token that authorizes
  // writes. The public program ID is routing only.
  assert.match(initialized.credential.addressSecret, /^[0-9a-f]{64}$/);
  assert.notEqual(initialized.credential.addressSecret, initialized.credential.grantToken);
  assert.equal(initialized.credential.programId, server.programId);
  assert.equal(initialized.credential.grantToken, server.grantToken);
  assert.equal(initialized.credential.keyId, initialized.credential.rootKeyId);
  assert.equal(server.signed.schemaVersion, 3);
  assert.equal(server.signed.format, 'compact-materialized-snapshots');
  assert.equal(server.signed.rootKeyId, initialized.credential.rootKeyId);
});

test('concurrent writers converge through the one pointer CAS without losing either mutation', async () => {
  const server = fakeSkrynia();
  const first = new SignedBoardStore({
    fetch: server.fetch.bind(server),
    grant: server.grantOptions,
    newId: (() => { let n = 0; return () => `first-${++n}`; })(),
    now: () => new Date('2026-09-25T12:00:00.000Z'),
  });
  const initialized = await first.initialize();

  const left = new SignedBoardStore({
    fetch: server.fetch.bind(server),
    grant: server.grantOptions,
    newId: (() => { let n = 0; return () => `left-${++n}`; })(),
    now: () => new Date('2026-09-25T12:01:00.000Z'),
  });
  const right = new SignedBoardStore({
    fetch: server.fetch.bind(server),
    grant: server.grantOptions,
    newId: (() => { let n = 0; return () => `right-${++n}`; })(),
    now: () => new Date('2026-09-25T12:02:00.000Z'),
  });

  await Promise.all([
    left.append(initialized.credential, {
      kind: 'issue.create',
      payload: (state) => ({
        number: state.board.nextIssueNumber,
        title: 'Left',
        body: '',
      }),
    }),
    right.append(initialized.credential, {
      kind: 'issue.create',
      payload: (state) => ({
        number: state.board.nextIssueNumber,
        title: 'Right',
        body: '',
      }),
    }),
  ]);

  const committed = await first.readWithCredential(initialized.credential);
  assert.ok(committed);
  assert.deepEqual(
    committed.state.board.issues.map((issue) => issue.number),
    ['1', '2'],
  );
  assert.deepEqual(
    new Set(committed.state.board.issues.map((issue) => issue.title)),
    new Set(['Left', 'Right']),
  );
  assert.equal(committed.log, null);
  assert.equal(server.signed.revision, 3);
});

test('a wrong board key cannot open the materialized snapshots', async () => {
  const server = fakeSkrynia();
  const store = new SignedBoardStore({ fetch: server.fetch.bind(server), grant: server.grantOptions });
  const initialized = await store.initialize();
  const wrong = { ...initialized.credential, addressSecret: 'b'.repeat(64) };

  await assert.rejects(
    () => store.append(wrong, {
      kind: 'issue.create',
      payload: { number: 1, title: 'Refused', body: '' },
    }),
    /board key/i,
  );

  const current = await store.readWithCredential(initialized.credential);
  assert.equal(current?.state.board.issues.length, 0);
});

test('a tampered materialized pointer is rejected instead of becoming board state', async () => {
  const server = fakeSkrynia();
  const store = new SignedBoardStore({ fetch: server.fetch.bind(server), grant: server.grantOptions });
  const initialized = await store.initialize();

  server.bump({
    ...server.signed,
    head: 'sha256:' + 'A'.repeat(43),
    metaRef: 'meta:forged',
  });

  await assert.rejects(
    () => store.readWithCredential(initialized.credential),
    /board key|snapshot|metadata/i,
  );
});

test('initialization and later snapshot mutations are floored by imported timestamps', async () => {
  const server = fakeSkrynia();
  const initial = {
    ...emptyBoard(),
    nextIssueNumber: 2,
    issues: [{
      number: 1,
      title: 'Future initial timestamp',
      body: '',
      state: 'open',
      createdAt: '2026-09-25T13:00:00.000Z',
      updatedAt: '2026-09-25T13:00:00.000Z',
      messages: [],
    }],
  };
  const store = new SignedBoardStore({
    fetch: server.fetch.bind(server),
    grant: server.grantOptions,
    now: () => new Date('2026-09-25T12:00:00.000Z'),
    newId: (() => { let sequence = 0; return () => `floor-${++sequence}`; })(),
  });

  const initialized = await store.initialize(initial);
  const committed = await store.append(initialized.credential, {
    kind: 'issue.comment',
    payload: { number: 1, author: 'root', body: 'after import' },
  });
  assert.equal(
    committed.state.board.issues[0].messages[0].createdAt,
    '2026-09-25T13:00:00.000Z',
  );
});

test('board existence probing remains a cheap pointer-key check', async () => {
  const server = fakeSkrynia();
  const store = new SignedBoardStore({ fetch: server.fetch.bind(server), grant: server.grantOptions });
  assert.equal(await store.signedBoardExists(), false);
  assert.equal(server.signed, null);
  await store.initialize();
  assert.equal(await store.signedBoardExists(), true);
});
