import assert from 'node:assert/strict';
import test from 'node:test';

import { BoardApi, BoardStorageRejectedError } from '../dist/api.js';
import { generateSigningKey } from '../dist/canonical.js';
import { createBoardCredential, verifyBoardCredential } from '../dist/credential.js';
import { fakeSkrynia } from './fake-skrynia.mjs';

const STAMP = '2026-12-10T12:00:00.000Z';

function api(server, options = {}) {
  let sequence = 0;
  return new BoardApi({
    fetch: server.fetch.bind(server),
    grant: server.grantOptions,
    now: () => new Date(STAMP),
    newId: () => `replacement-${++sequence}`,
    ...options,
  });
}

test('a replacement credential keeps the board address and swaps only grant write authority', async () => {
  const server = fakeSkrynia();
  const owner = api(server);
  const initialized = await owner.initialize();

  // The supported API, not a hand-built object: a replacement keeps the exact
  // trust anchor and shard-address secret, and may carry a fresh signing key and
  // the grant user token the operator issued for this board.
  const replacementKey = await generateSigningKey();
  const replacementToken = 'replacement-grant-token';
  const replacement = await createBoardCredential(
    initialized.trustAnchor,
    replacementKey,
    initialized.credential.addressSecret,
    { programId: server.programId, grantToken: replacementToken },
  );

  assert.equal(replacement.boardId, initialized.credential.boardId);
  assert.equal(replacement.rootKeyId, initialized.credential.rootKeyId);
  assert.equal(replacement.addressSecret, initialized.credential.addressSecret,
    'the shard-address derivation secret must not change');
  assert.equal(replacement.programId, server.programId);
  assert.equal(replacement.grantToken, replacementToken);
  assert.equal(replacement.keyId, replacementKey.keyId);
  await verifyBoardCredential(replacement);

  const client = api(server, { credential: replacement, grant: undefined });
  // Reads are addressed by the unchanged secret, so they work before the new
  // grant token does.
  const overview = await client.loadOverview();
  assert.equal(overview.issues.length, 0);

  // The write token is authority, not derivation: until the operator's grant
  // carries it, the mutation is refused rather than silently written.
  await assert.rejects(() => client.createIssue('Refused'), BoardStorageRejectedError);

  // After the grant is replaced, the same credential writes.
  server.setToken(replacementToken);
  const created = await client.createIssue('Written with the replacement');
  assert.equal(created.title, 'Written with the replacement');

  // And the superseded credential keeps read access (same address secret) but
  // loses write authority, which is exactly the split.
  const superseded = api(server, { credential: initialized.credential, grant: undefined });
  assert.equal((await superseded.loadOverview()).issues.length, 1);
  await assert.rejects(() => superseded.createIssue('Old token'), BoardStorageRejectedError);
});
