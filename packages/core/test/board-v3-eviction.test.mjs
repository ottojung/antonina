import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { SignedBoardStore } from '../dist/board-store.js';
import { fakeSkrynia } from './fake-skrynia.mjs';

/**
 * Automatic eviction: when the grant reports that the board's space is used up
 * and reclaiming superseded generations cannot free enough, the oldest entries
 * are deleted for good so new entries fit. Every test here runs against an
 * in-memory grant, never the operator's board, and redirects the state and
 * config roots so nothing can touch ambient Antonina files.
 */
const roots = await mkdtemp(join(tmpdir(), 'antonina-v3-eviction-'));
const previousStateHome = process.env.XDG_STATE_HOME;
const previousConfigHome = process.env.XDG_CONFIG_HOME;
process.env.XDG_STATE_HOME = join(roots, 'state');
process.env.XDG_CONFIG_HOME = join(roots, 'config');
test.after(async () => {
  if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME;
  else process.env.XDG_STATE_HOME = previousStateHome;
  if (previousConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previousConfigHome;
  await rm(roots, { recursive: true, force: true });
});

const MINUTE_MS = 60_000;
const RETENTION_WINDOW_MS = 5 * MINUTE_MS;

function makeClock(startMs, stepMs = 1000) {
  let ms = startMs;
  return {
    now: () => {
      ms += stepMs;
      return new Date(ms);
    },
    advance: (byMs) => {
      ms += byMs;
    },
  };
}

async function seed(server, issues, stepMs = 1000) {
  const clock = makeClock(Date.UTC(2026, 11, 19, 12, 0, 0), stepMs);
  let id = 0;
  const board = new SignedBoardStore({
    fetch: server.fetch.bind(server),
    grant: server.grantOptions,
    now: clock.now,
    newId: () => `eviction-test-${++id}`,
  });
  const initialized = await board.initialize({
    schemaVersion: 5,
    nextIssueNumber: issues.length + 1,
    issues: issues.map((title, index) => ({
      number: index + 1,
      title,
      body: `body of ${title}`,
      state: 'open',
      createdAt: '2026-12-19T12:00:00.000Z',
      updatedAt: '2026-12-19T12:00:00.000Z',
      messages: [],
    })),
  });
  return { board, credential: initialized.credential, clock };
}

/** Bytes the namespace holds, measured the way the fake stores them. */
function usedBytes(server) {
  let total = 0;
  for (const [, entry] of server.objects) total += JSON.stringify(entry.value).length;
  return total;
}

/** Refuses any create that would take the namespace past `limit` bytes. */
function budget(server, limit) {
  server.beforeCreate = ({ bytes }) => (usedBytes(server) + bytes > limit ? 'grant_quota_exceeded' : null);
}

function anyObjectMentions(server, text) {
  for (const [, entry] of server.objects) {
    if (JSON.stringify(entry.value).includes(text)) return true;
  }
  return false;
}

async function comment(board, credential, number, body) {
  await board.appendFast(credential, {
    kind: 'issue.comment',
    payload: { number, author: 'tester', body },
  });
}

test('a full board evicts its oldest feed page and keeps accepting writes', async () => {
  const server = fakeSkrynia();
  // A minute between writes, as on a real board, so superseded generations
  // leave the retention window and the ordinary reclamation runs first. What
  // is left to evict is then only live data that no longer fits.
  const { board, credential } = await seed(server, ['Busy issue'], MINUTE_MS);
  for (let index = 0; index < 120; index += 1) {
    await comment(board, credential, 1, `early comment ${index}`);
  }
  // Room for a few minutes of superseded generations, which the ordinary
  // reclamation recycles, but not for the board to keep growing.
  budget(server, usedBytes(server) + 100_000);

  let late = 0;
  let overview = await board.readOverview(credential);
  while (overview.evicted.feedEntries < 100) {
    assert.ok(late < 400, 'eviction must start long before this many writes');
    await comment(board, credential, 1, `late comment ${late}`);
    late += 1;
    overview = await board.readOverview(credential);
  }
  server.beforeCreate = null;

  assert.equal(overview.evicted.issues, 0, 'an open issue is never evicted');
  assert.equal(overview.evicted.feedEntries % 50, 0, 'only sealed fifty-entry pages are evicted');
  assert.notEqual(overview.evicted.lastAt, null);

  const written = 120 + late;
  const issue = await board.getIssue(credential, '1');
  assert.equal(issue.messages.length, written, 'the open issue keeps every comment');
  assert.equal(issue.messages.at(-1).body, `late comment ${late - 1}`);

  const feed = await board.readFeed(credential, { limit: 20 });
  assert.equal(feed.entries[0].body, `late comment ${late - 1}`, 'the newest feed entries survive');
  assert.equal(feed.total, written, 'the feed still counts every entry ever written');

  // The feed can be paged to its end without reaching a deleted page.
  let cursor = null;
  let seen = 0;
  do {
    const page = await board.readFeed(credential, cursor === null ? { limit: 50 } : { limit: 50, cursor });
    seen += page.entries.length;
    cursor = page.nextCursor;
  } while (cursor !== null);
  assert.equal(seen, written - overview.evicted.feedEntries);
  assert.equal(anyObjectMentions(server, '"early comment 0"'), true,
    'the issue thread itself still holds its oldest comment');
});

test('a closed issue is evicted only after its feed history, and leaves nothing behind', async () => {
  const server = fakeSkrynia();
  const { board, credential, clock } = await seed(server, ['CLOSED-SECRET title', 'Busy issue']);
  for (let index = 0; index < 60; index += 1) {
    await comment(board, credential, 1, `CLOSED-SECRET comment ${index}`);
  }
  await board.appendFast(credential, { kind: 'issue.close', payload: { number: 1 } });
  for (let index = 0; index < 60; index += 1) {
    await comment(board, credential, 2, `busy comment ${index}`);
  }
  budget(server, usedBytes(server) + 1_000);

  let evicted = null;
  for (let index = 0; index < 200; index += 1) {
    await comment(board, credential, 2, `more busy comment ${index}`);
    const overview = await board.readOverview(credential);
    if (overview.evicted.issues > 0) {
      evicted = overview.evicted;
      break;
    }
  }
  server.beforeCreate = null;
  assert.notEqual(evicted, null, 'the closed issue must eventually be evicted');
  assert.equal(evicted.issues, 1);
  assert.equal(await board.getIssue(credential, '1'), null, 'the evicted issue is gone');
  assert.equal((await board.getIssue(credential, '2')).state, 'open', 'the open issue stays');

  // Superseded generations still hold old list pages that name the issue for
  // the length of the retention window. Once the window passes and the next
  // commit sweeps them, no stored object anywhere mentions it.
  clock.advance(RETENTION_WINDOW_MS + MINUTE_MS);
  await comment(board, credential, 2, 'after the window');
  clock.advance(RETENTION_WINDOW_MS + MINUTE_MS);
  await comment(board, credential, 2, 'after the second window');
  assert.equal(anyObjectMentions(server, 'CLOSED-SECRET'), false, 'nothing of the evicted issue is kept');
});

test('a board that is all open issues and the newest feed page stays full', async () => {
  const server = fakeSkrynia();
  const { board, credential } = await seed(server, ['Only issue']);
  for (let index = 0; index < 10; index += 1) {
    await comment(board, credential, 1, `comment ${index}`);
  }
  budget(server, usedBytes(server));
  const before = new Map([...server.objects].map(([key, entry]) => [key, JSON.stringify(entry.value)]));

  let error = null;
  try {
    await comment(board, credential, 1, 'does not fit');
  } catch (caught) {
    error = caught;
  }
  server.beforeCreate = null;

  assert.equal(error?.code, 'grant_quota_exceeded', 'the grant refusal surfaces unchanged');
  for (const [key, bytes] of before) {
    assert.equal(JSON.stringify(server.objects.get(key)?.value), bytes, `nothing live may change: ${key}`);
  }
  assert.equal((await board.getIssue(credential, '1')).messages.length, 10);
});

test('a board that never ran out of space reports nothing evicted', async () => {
  const server = fakeSkrynia();
  const { board, credential } = await seed(server, ['Quiet issue']);
  await comment(board, credential, 1, 'hello');
  const overview = await board.readOverview(credential);
  assert.deepEqual(overview.evicted, { issues: 0, feedEntries: 0, lastAt: null });
});
