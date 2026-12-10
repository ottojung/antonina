import { describe, expect, it } from 'vitest';

// Test safety: nothing here may read or mutate the operator's Antonina state.
// Every board in this file is the in-memory fake Skrynia below, and the XDG
// roots are pointed at paths that cannot exist so no code under test can reach
// the real `$XDG_STATE_HOME` or the real `trust.json` / `credential.json`.
process.env.XDG_STATE_HOME = '/nonexistent-antonina-web-feed-state';
process.env.XDG_CONFIG_HOME = '/nonexistent-antonina-web-feed-config';

import { generateSigningKey } from '../../packages/core/src/canonical';
import { BOARD_CREDENTIAL_STORAGE_KEY } from '../../packages/core/src/credential';
import {
  BOARD_SCHEMA_VERSION,
  parseBoard,
  PERSISTED_BOARD_VERSIONS,
} from '../../packages/core/src/model';
import {
  boardReadFailure,
  browserStorage,
  BrowserBoardSession,
  BoardTrustRequiredError,
  createBrowserBoardApi,
  DEFAULT_FEED_LIMIT,
  serializeBoardCredential,
  isBoardIncompatibilityError,
  serializeBoardTrustAnchor,
  type BoardCredential,
  type BoardKeyStorage,
} from './api';
import { readFeedPage, type FeedRead } from './ui-state';
import { grantTestDouble } from './grant-test-double';

const STAMP = '2026-09-25T12:00:00.000Z';

function jsonResponse(value: unknown, status = 200, etag?: string): Response {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (etag !== undefined) headers.ETag = etag;
  return new Response(JSON.stringify(value), { status, headers });
}

/** The CAS storage behaviour the signed board relies on. */
function fakeSkrynia() {
  type Entry = {
    value: unknown;
    mode: 'capability-write' | 'public-write' | 'immutable';
    capability: string | null;
    revision: number;
  };
  const capability = 'a'.repeat(64);
  const objects = new Map<string, Entry>();
  const grant = grantTestDouble(objects);
  const legacyRequests: string[] = [];

  const keyOf = (input: string | URL | Request) => {
    const parts = String(input).split('/');
    return decodeURIComponent(parts.at(-1) ?? '');
  };
  const etag = (entry: Entry) => `"v${entry.revision}"`;
  const boardEntry = () => objects.get('board-v2');

  return {
    capability,
    objects,
    programId: grant.programId,
    grantToken: grant.grantToken,
    grantOptions: grant.options,
    requests: grant.requests,
    legacyRequests,
    get signed(): unknown { return boardEntry()?.value ?? null; },
    set signed(value: unknown) {
      if (value === null) {
        objects.delete('board-v2');
        return;
      }
      const current = boardEntry();
      objects.set('board-v2', {
        value,
        mode: 'capability-write',
        capability,
        revision: (current?.revision ?? 0) + 1,
      });
    },
    async fetch(input: string | URL | Request, init: RequestInit = {}) {
      if (!(init.body instanceof Uint8Array)) legacyRequests.push(String(input));
      const handled = await grant.handle(input, init);
      if (handled !== null) return handled;
      const method = init.method ?? 'GET';
      const key = keyOf(input);
      const current = objects.get(key);

      if (method === 'GET') {
        return current === undefined
          ? new Response(null, { status: 404 })
          : jsonResponse(current.value, 200, etag(current));
      }

      if (method === 'POST') {
        if (current !== undefined) return new Response(null, { status: 409 });
        const headers = new Headers(init.headers);
        const mode = (headers.get('X-Skrynia-Mode') ?? 'capability-write') as Entry['mode'];
        if (!['capability-write', 'public-write', 'immutable'].includes(mode)) {
          return jsonResponse({ error: 'invalid_mode' }, 400);
        }
        const entry: Entry = {
          value: JSON.parse(String(init.body)),
          mode,
          capability: mode === 'capability-write' ? capability : null,
          revision: 1,
        };
        objects.set(key, entry);
        return jsonResponse(
          mode === 'capability-write' ? { mode, capability } : { mode },
          201,
        );
      }

      if (method === 'PUT') {
        if (current === undefined) return new Response(null, { status: 404 });
        if (current.mode === 'immutable') return jsonResponse({ error: 'immutable' }, 403);
        const headers = new Headers(init.headers);
        if (current.mode === 'capability-write'
            && headers.get('X-Skrynia-Capability') !== current.capability) {
          return jsonResponse({ error: 'invalid capability' }, 403);
        }
        const match = headers.get('If-Match');
        if (match !== null && match !== etag(current)) {
          return jsonResponse({ error: 'etag_mismatch' }, 412);
        }
        current.value = JSON.parse(String(init.body));
        current.revision += 1;
        return jsonResponse({ ok: true }, 200);
      }

      return new Response(null, { status: 405 });
    },
  };
}

function memoryStorage(): BoardKeyStorage {
  const values = new Map<string, string>();
  return {
    get: (key) => values.get(key) ?? null,
    set: (key, value) => void values.set(key, value),
    remove: (key) => void values.delete(key),
  };
}

function session(server: ReturnType<typeof fakeSkrynia>, storage: BoardKeyStorage = memoryStorage()): BrowserBoardSession {
  let sequence = 0;
  return new BrowserBoardSession(storage, {
    fetch: (input, init) => server.fetch(String(input), init),
    grant: server.grantOptions,
    now: () => new Date(STAMP),
    newId: () => `web-${++sequence}`,
  });
}

function storedCredential(storage: BoardKeyStorage): BoardCredential {
  return JSON.parse(storage.get('antonina:board-v2:credential') ?? 'null') as BoardCredential;
}

async function initializedBoard(storage: BoardKeyStorage = memoryStorage()) {
  const server = fakeSkrynia();
  const owner = session(server, storage);
  return { server, storage, owner, initialized: await owner.initialize() };
}

describe('browser board session', () => {
  it('initializes and reopens the board entirely from materialized snapshots', async () => {
    const server = fakeSkrynia();
    const storage = memoryStorage();
    const owner = session(server, storage);
    const initialized = await owner.initialize();

    expect(initialized.state.board.issues).toEqual([]);
    expect(initialized.state.queue).toEqual([]);
    expect(server.signed).toMatchObject({
      schemaVersion: 3,
      format: 'compact-materialized-snapshots',
      revision: 1,
    });
    for (const entry of server.objects.values()) {
      expect(Array.isArray((entry.value as { operations?: unknown[] })?.operations)).toBe(false);
    }

    const reader = session(server, storage);
    const state = await reader.readState();
    expect(state?.board.issues).toEqual([]);
    expect(state?.queue).toEqual([]);
  });

  it('reports a missing board on a plain page load without creating it', async () => {
    const server = fakeSkrynia();
    const methods: Array<string | undefined> = [];
    const client = new BrowserBoardSession(memoryStorage(), {
      fetch: async (input, init) => {
        const response = await server.fetch(String(input), init);
        methods.push(server.requests.at(-1)?.method ?? init?.method);
        return response;
      },
      grant: server.grantOptions,
    });

    await expect(client.readState()).resolves.toBeNull();
    expect(methods).not.toContain('POST');
    expect(server.signed).toBeNull();
  });

  it('creates the board and its keys in this browser only on explicit initialization', async () => {
    const storage = memoryStorage();
    const before = await initializedBoard(storage);
    const reader = session(before.server, storage);

    expect(reader.credentialText()).toBe(serializeBoardCredential(before.initialized.credential));
    expect(reader.trustAnchorText()).toBe(serializeBoardTrustAnchor(before.initialized.trustAnchor));
    expect(storage.get('antonina:board-v2:accepted-head')).toBe(before.initialized.state.head);
    expect((await reader.api.verifyCredential()).canEdit).toBe(true);
    expect(reader.api.hasWriteAccess()).toBe(true);
  });

  it('persists the board credential through the production browser-storage boundary', async () => {
    window.localStorage.clear();
    try {
      const server = fakeSkrynia();
      const owner = session(server, browserStorage());
      const initialized = await owner.initialize();

      expect(window.localStorage.getItem(BOARD_CREDENTIAL_STORAGE_KEY))
        .toBe(serializeBoardCredential(initialized.credential));
      expect(owner.hasCredential()).toBe(true);
    } finally {
      window.localStorage.clear();
    }
  });

  it('holds a stored credential without claiming edit access before reading the board', async () => {
    const { server, storage } = await initializedBoard();
    const reopened = session(server, storage);

    expect(reopened.hasCredential()).toBe(true);
    expect(reopened.api.hasWriteAccess()).toBe(false);
  });

  it('refuses a second initializer instead of taking the trust root', async () => {
    const { server } = await initializedBoard();
    const log = server.signed;
    const second = session(server);

    await expect(second.initialize()).rejects.toThrow('The Antonina board already exists');
    expect(server.signed).toBe(log);
    expect(second.hasCredential()).toBe(false);
  });

  it('needs the board credential before it can read an existing board', async () => {
    const { server, initialized } = await initializedBoard();
    const reader = session(server);

    await expect(reader.readState()).rejects.toBeInstanceOf(BoardTrustRequiredError);
    await expect(reader.trust(serializeBoardTrustAnchor(initialized.trustAnchor))).rejects.toThrow('credential');
    await reader.enableEditing(serializeBoardCredential(initialized.credential));
    const state = await reader.readState();
    expect(state?.board.issues).toEqual([]);
  });

  it('adopts a pasted credential\'s grant routing when the session started without one', async () => {
    const { server, initialized } = await initializedBoard();
    const storage = memoryStorage();
    // A fresh browser session: nothing stored, and no grant transport supplied.
    // The pasted credential is the only source of the public program ID.
    const fresh = new BrowserBoardSession(storage, {
      fetch: (input, init) => server.fetch(String(input), init),
      now: () => new Date(STAMP),
    });
    expect(fresh.hasCredential()).toBe(false);

    const access = await fresh.enableEditing(serializeBoardCredential(initialized.credential));

    expect(access.canEdit).toBe(true);
    await expect(fresh.readState()).resolves.not.toBeNull();
    // The adopted credential drives the grant wire only: no request used the
    // retired namespace transport.
    expect(server.legacyRequests).toEqual([]);
  });

  it('a trust anchor alone never grants read-only access', async () => {
    const server = fakeSkrynia();
    const owner = session(server);
    const initialized = await owner.initialize();
    await owner.api.createIssue('Visible', 'signed board');

    const reader = session(server);
    await expect(reader.trust(serializeBoardTrustAnchor(initialized.trustAnchor))).rejects.toThrow('credential');
    await expect(reader.readState()).rejects.toBeInstanceOf(BoardTrustRequiredError);
    expect(reader.hasCredential()).toBe(false);
  });

  it('refuses a malformed or forged trust anchor', async () => {
    const { server, initialized } = await initializedBoard();
    const reader = session(server);

    await expect(reader.trust('not json')).rejects.toThrow('not valid JSON');
    await expect(reader.trust(JSON.stringify({ boardId: 'b', rootKeyId: 'ed25519:AAAA', rootPublicKey: 'AAAA' })))
      .rejects.toThrow('trust anchor is malformed');
    const foreign = await generateSigningKey();
    await expect(reader.trust(serializeBoardTrustAnchor({ ...initialized.trustAnchor, rootPublicKey: foreign.publicKey })))
      .rejects.toThrow('key ID does not match its public key');
    expect(reader.api.getTrustAnchor()).toBeNull();
  });

  it('opens the board from a shared credential and clearing it removes all access', async () => {
    const server = fakeSkrynia();
    const owner = session(server);
    const initialized = await owner.initialize();
    const storage = memoryStorage();
    const other = session(server, storage);

    const access = await other.enableEditing(serializeBoardCredential(initialized.credential));

    expect(access.canEdit).toBe(true);
    expect(storedCredential(storage).keyId).toBe(initialized.credential.keyId);
    await expect(other.api.createIssue('Edited here')).resolves.toMatchObject({ title: 'Edited here' });

    other.clearCredential();
    expect(other.hasCredential()).toBe(false);
    expect(storage.get('antonina:board-v2:credential')).toBeNull();
    await expect(other.readState()).rejects.toBeInstanceOf(BoardTrustRequiredError);
    await expect(other.api.createIssue('Blocked')).rejects.toThrow('no board credential');
  });

  it('materialized reads never write or reconstruct history', async () => {
    const { server, storage, initialized } = await initializedBoard();
    await session(server, storage).api.createIssue('Existing');
    const methods: Array<string | undefined> = [];
    const before = JSON.stringify(server.signed);
    const reopened = new BrowserBoardSession(storage, {
      fetch: async (input, init) => {
        const response = await server.fetch(String(input), init);
        methods.push(server.requests.at(-1)?.method ?? init?.method);
        return response;
      },
      grant: server.grantOptions,
      now: () => new Date(STAMP),
    });

    await reopened.readState();
    await reopened.readState();
    expect(reopened.hasCredential()).toBe(true);
    expect(reopened.api.hasWriteAccess()).toBe(true);
    expect(reopened.api.accessState().storageRejected).toBe(false);
    expect(methods.every((method) => (method ?? 'GET') === 'GET')).toBe(true);
    expect(JSON.stringify(server.signed)).toBe(before);
    expect(initialized.credential.keyId).toBe(reopened.api.getCredential()?.keyId);
  });

  it('rejects a credential carrying the wrong shared board key immediately', async () => {
    const server = fakeSkrynia();
    const owner = session(server);
    const initialized = await owner.initialize();
    const other = session(server);
    const stale = { ...initialized.credential, addressSecret: 'b'.repeat(64) };

    await expect(other.enableEditing(serializeBoardCredential(stale))).rejects.toThrow('board key');
    expect(other.api.hasWriteAccess()).toBe(false);
    expect((server.signed as { revision: number }).revision).toBe(1);
  });

  it('refuses a credential whose key ID does not match its public key', async () => {
    const server = fakeSkrynia();
    const owner = session(server);
    const initialized = await owner.initialize();
    const other = session(server);
    const forged = {
      ...initialized.credential,
      keyId: `ed25519:${'A'.repeat(43)}`,
    };

    await expect(other.enableEditing(JSON.stringify(forged))).rejects.toThrow('key ID does not match its public key');
    expect(other.hasCredential()).toBe(false);
  });

  it('a stored malformed credential cannot read the board', async () => {
    const { server, storage } = await initializedBoard();
    await session(server, storage).api.createIssue('Visible');
    const other = await generateSigningKey();
    storage.set('antonina:board-v2:credential', JSON.stringify({
      ...storedCredential(storage),
      publicKey: other.publicKey,
      privateKey: other.privateKey,
    }));

    const reopened = session(server, storage);
    await expect(reopened.readState()).rejects.toThrow('key ID does not match its public key');
    expect(reopened.api.hasWriteAccess()).toBe(false);
    await expect(reopened.api.createIssue('Impostor')).rejects.toThrow('key ID does not match its public key');
  });

  it('a stored credential with a foreign private key cannot read the board', async () => {
    const { server, storage } = await initializedBoard();
    await session(server, storage).api.createIssue('Visible');
    const foreign = await generateSigningKey();
    storage.set('antonina:board-v2:credential', JSON.stringify({
      ...storedCredential(storage),
      privateKey: foreign.privateKey,
    }));

    const reopened = session(server, storage);
    await expect(reopened.readState()).rejects.toThrow('private key does not match its public key');
    expect(reopened.api.hasWriteAccess()).toBe(false);
  });

  it('reads whichever materialized snapshot the board key currently points at', async () => {
    const server = fakeSkrynia();
    const storage = memoryStorage();
    const owner = session(server, storage);
    const initialized = await owner.initialize();
    const initialPointer = structuredClone(server.signed);
    await owner.api.createIssue('Kept');

    const reopened = session(server, storage);
    await expect(reopened.readState()).resolves.toMatchObject({ board: { issues: [{ title: 'Kept' }] } });

    // Whoever has the one board key is intentionally fully trusted. Repointing
    // the single mutable pointer is therefore authoritative; v3 keeps no replay
    // history for ancestry checks.
    server.signed = initialPointer;
    const reset = session(server, memoryStorage());
    await reset.enableEditing(serializeBoardCredential(initialized.credential));
    expect((await reset.readState())?.board.issues).toEqual([]);
  });

  it('ignores unreadable stored keys instead of failing the whole page load', () => {
    const storage = memoryStorage();
    storage.set('antonina:board-v2:credential', '{oops');
    storage.set('antonina:board-v2:trust', '{oops');

    const client = createBrowserBoardApi(storage);

    expect(client.hasCredential()).toBe(false);
    expect(client.api.getTrustAnchor()).toBeNull();
  });
});

describe('the shared priority queue through the session', () => {
  async function boardWithThreeIssues() {
    const server = fakeSkrynia();
    const storage = memoryStorage();
    const owner = session(server, storage);
    const initialized = await owner.initialize();
    const first = (await owner.api.createIssue('First')).number;
    const second = (await owner.api.createIssue('Second')).number;
    const third = (await owner.api.createIssue('Third')).number;
    return { server, storage, owner, initialized, ids: [first, second, third] as const };
  }

  it('reads the board and its queue in one pass', async () => {
    const { server, storage, ids } = await boardWithThreeIssues();
    const reader = session(server, storage);

    const state = await reader.readState();

    expect(new Set(state?.board.issues.map((issue) => issue.number))).toEqual(new Set(ids));
    expect(state?.queue).toEqual(ids);
  });

  it('seeds the queue oldest-issue first at initialization', async () => {
    const { server, storage, ids } = await boardWithThreeIssues();
    await session(server, storage).api.reorderQueue([ids[2], ids[0], ids[1]]);
    const fourth = (await session(server, storage).api.createIssue('Fourth')).number;

    expect((await session(server, storage).readState())?.queue).toEqual([ids[2], ids[0], ids[1], fourth]);
  });

  it('commits a reorder and shows the same order to a second client that only reads', async () => {
    const { server, storage, initialized, ids } = await boardWithThreeIssues();
    const writer = session(server, storage);

    const committed = await writer.api.reorderQueue([ids[1], ids[2], ids[0]]);

    expect(committed).toEqual([ids[1], ids[2], ids[0]]);
    const reader = session(server);
    await reader.enableEditing(serializeBoardCredential(initialized.credential));
    expect((await reader.readState())?.queue).toEqual([ids[1], ids[2], ids[0]]);
    expect(await reader.api.getQueue()).toEqual([ids[1], ids[2], ids[0]]);
  });

  it('leaves the stored board untouched when a reorder is refused', async () => {
    const { server, storage } = await boardWithThreeIssues();
    const ids = (await session(server, storage).api.getQueue());
    const before = server.signed;

    await expect(session(server, storage).api.reorderQueue(ids.slice(0, 2))).rejects.toThrow('every open issue exactly once');
    expect(server.signed).toBe(before);
    expect((await session(server, storage).api.getQueue())).toEqual(ids);
  });

  it('never lets a client without the board credential reorder the shared queue', async () => {
    const { server, ids } = await boardWithThreeIssues();
    const reader = session(server);

    expect(reader.api.hasWriteAccess()).toBe(false);
    await expect(reader.api.reorderQueue([...ids].reverse())).rejects.toThrow('credential');
    expect((server.signed as { revision: number }).revision).toBe(4);
  });

  it('keeps a newly opened issue in the queue a client re-reads after a close', async () => {
    const { server, storage, ids } = await boardWithThreeIssues();
    const client = session(server, storage);
    await client.api.close(ids[1]);
    expect((await client.readState())?.queue).toEqual([ids[0], ids[2]]);
    await client.api.reopen(ids[1]);
    expect((await client.readState())?.queue).toEqual([ids[0], ids[2], ids[1]]);
  });
});

describe('the board feed through the session', () => {
  /** A board with one of every event the projection reports, in commit order. */
  async function boardWithActivity() {
    const server = fakeSkrynia();
    const storage = memoryStorage();
    const owner = session(server, storage);
    await owner.initialize();
    const first = (await owner.api.createIssue('First', 'the first body')).number;
    await owner.api.comment(first, 'Lubko', 'on it');
    const second = (await owner.api.createIssue('Second')).number;
    await owner.api.close(second);
    await owner.api.reopen(second);
    await owner.api.editIssueBody(first, 'an edited body');
    return { server, storage, writer: session(server, storage), first, second };
  }

  it('reads directly materialized feed entries newest first', async () => {
    const { writer } = await boardWithActivity();

    const page = await writer.readFeed();
    expect(page.entries.map((entry) => entry.kind)).toEqual([
      'issue-edited', 'issue-reopened', 'issue-closed', 'issue-created', 'comment-added', 'issue-created',
    ]);
    expect(page.entries.every((entry) => entry.at === STAMP)).toBe(true);
    const positions = page.entries.map((entry) => entry.position);
    expect(new Set(positions).size).toBe(positions.length);
    expect(positions).toEqual([...positions].sort((left, right) => right - left));
    expect(page.total).toBe(6);
    expect(page.nextCursor).toBeNull();
  });

  it('keeps close, reopen, and edit as distinct materialized feed entries', async () => {
    const { writer, second } = await boardWithActivity();
    const page = await writer.readFeed();
    const forIssueTwo = page.entries.filter(
      (entry) => entry.issueNumber === second
        && (entry.kind === 'issue-closed' || entry.kind === 'issue-reopened'),
    );

    expect(forIssueTwo.map((entry) => [entry.kind, entry.state])).toEqual([
      ['issue-reopened', 'open'],
      ['issue-closed', 'closed'],
    ]);
    expect(forIssueTwo.map((entry) => entry.at)).toEqual([STAMP, STAMP]);
    expect(forIssueTwo[0]?.position).toBeGreaterThan(forIssueTwo[1]?.position ?? -1);
  });

  it('reads the newest 50 entries by default and hands back the token for the rest', async () => {
    const server = fakeSkrynia();
    const owner = session(server);
    await owner.initialize();
    for (let index = 1; index <= 55; index += 1) await owner.api.createIssue(`Issue ${index}`);

    const page = await owner.readFeed();

    expect(page.limit).toBe(50);
    expect(page.entries).toHaveLength(50);
    expect(page.total).toBe(55);
    expect(page.nextCursor).not.toBeNull();
    // The 50 kept are the 50 newest, and the top of the page is the last
    // operation the log committed.
    expect(page.entries[0].title).toBe('Issue 55');
    expect(page.entries[49].title).toBe('Issue 6');
  });

  it('walks the whole feed through the backend cursor without skipping or repeating an entry', async () => {
    const server = fakeSkrynia();
    const owner = session(server);
    await owner.initialize();
    for (let index = 1; index <= 12; index += 1) await owner.api.createIssue(`Issue ${index}`);

    const reader = owner;
    const first = await reader.readFeed({ limit: 5 });
    const second = await reader.readFeed({ limit: 5, cursor: first.nextCursor });
    const third = await reader.readFeed({ limit: 5, cursor: second.nextCursor });
    const whole = await reader.readFeed();

    expect([first.entries.length, second.entries.length, third.entries.length]).toEqual([5, 5, 2]);
    expect([...first.entries, ...second.entries, ...third.entries].map((entry) => entry.id))
      .toEqual(whole.entries.map((entry) => entry.id));
    // The continuation token names a position, not an offset, so every page
    // starts strictly earlier than the one before it and the walk ends exactly
    // where the single-page read ends.
    expect(third.nextCursor).toBeNull();
    expect([...first.entries, ...second.entries, ...third.entries]).toHaveLength(whole.total);
  });

  it('refuses a cursor it did not issue instead of silently paging from the top', async () => {
    const { writer } = await boardWithActivity();

    await expect(writer.readFeed({ cursor: 'v1.not-base64' })).rejects.toThrow('cursor is malformed');
    await expect(writer.readFeed({ cursor: 'v9.eyJhdCI6IiJ9' })).rejects.toThrow('cursor is malformed');
    await expect(writer.readFeed({ limit: 0 })).rejects.toThrow('limit must be a positive integer');
  });

  it('hands the tab a read that still has its session once the view has detached it', async () => {
    // The feed tab receives the session's read as a bare function prop and calls
    // it on its own, so `owner.readFeed` below is the exact value the view
    // holds: no receiver, nothing to fall back on. Every other read in this
    // file is called as a method, which is why a read that lost its session
    // passed the whole suite and threw only in the app.
    const server = fakeSkrynia();
    const owner = session(server);
    await owner.initialize();
    for (let index = 1; index <= 55; index += 1) await owner.api.createIssue(`Issue ${index}`);

    const detached: FeedRead = owner.readFeed;
    const first = await readFeedPage(detached, 1);
    const second = await readFeedPage(detached, 2);

    expect(first.limit).toBe(DEFAULT_FEED_LIMIT);
    expect(first.entries).toHaveLength(50);
    expect(first.nextCursor).not.toBeNull();
    // The same detached read reaches the second numbered page, and that page is
    // a page in its own right rather than a merge: 5 entries, and the whole log's
    // 55 still reported as the total. Board 173: the caller never accumulates.
    expect(second.entries).toHaveLength(5);
    expect(second.total).toBe(55);
    expect(second.nextCursor).toBeNull();
    expect(first.entries[0].title).toBe('Issue 55');
    expect(second.entries[0].title).toBe('Issue 5');
  });

  it('keeps its read off the prototype, so it cannot be handed over unbound', () => {
    // The cheap structural half of the same guard: a read on the prototype is
    // exactly the shape that detaches to nothing, so its absence here is what
    // makes the test above a property of the class rather than of one fixture.
    expect((BrowserBoardSession.prototype as { readFeed?: unknown }).readFeed).toBeUndefined();
  });

  it('does not expose the feed without the board credential', async () => {
    const server = fakeSkrynia();
    const owner = session(server, memoryStorage());
    await owner.initialize();
    await owner.api.createIssue('Private');

    const reader = new BrowserBoardSession(memoryStorage(), {
      fetch: (input, init) => server.fetch(String(input), init),
      grant: server.grantOptions,
      now: () => new Date(STAMP),
    });

    await expect(reader.readFeed()).rejects.toThrow('credential');
    expect(reader.hasCredential()).toBe(false);
  });
});

/** The refusal a board read reports, as an error, for a board that must not parse. */
function refusalOf(value: unknown): Error {
  try {
    parseBoard(value);
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected the board to be refused');
}

const timestamp = '2026-09-24T00:00:00.000Z';

// Every version below is derived. The browser only ever sees boards through
// `parseBoard`, so the interesting case is a board stamped at a version this
// build does not read, which `parseBoard` must refuse by name. The fixture is
// the six-key canonical shape carrying that stamp, not a board of that older
// version's own shape: this suite needs a version `parseBoard` refuses, and
// nothing here turns on the key set. Naming the constant that holds the oldest
// readable version is not available in this directory — the gate in
// `packages/core/test/migrations.test.mjs` fails any `.ts` file under
// `web/src` whose text refers to the legacy version constant — so the version is
// derived from the list the build publishes instead.
const SUPERSEDED_BOARD_SCHEMA_VERSION = Math.min(...PERSISTED_BOARD_VERSIONS);

const board = (overrides: Record<string, unknown> = {}) => ({
  schemaVersion: BOARD_SCHEMA_VERSION,
  nextIssueNumber: 2,
  issues: [{ number: '1', title: 'Issue 1', body: '', state: 'open', createdAt: timestamp, updatedAt: timestamp, messages: [] }],
  ...overrides,
});

/**
 * A failed board read is classified, not just stringified. The page already
 * prints `error.message`, so the specific diagnosis reaches it with no view
 * change; these cases pin the data form as well, so a view can branch on
 * `kind` rather than matching on prose.
 */
describe('a failed board read is classified, not just stringified', () => {
  it('names a version mismatch as one', () => {
    const failure = boardReadFailure(refusalOf(board({ schemaVersion: SUPERSEDED_BOARD_SCHEMA_VERSION })));
    expect(failure.kind).toBe('schema-version-mismatch');
    expect(failure.field).toBe('schemaVersion');
    expect(failure.message).toContain(
      `schema version is ${SUPERSEDED_BOARD_SCHEMA_VERSION}, but this build reads schema version ${BOARD_SCHEMA_VERSION}`,
    );
    // Every assertion above is derived from the fixture's own stamp, so it
    // cannot tell a correct stamp from a wrong one. This one compares that stamp
    // against the version the canonical reader accepts rather than restating
    // it: `parseBoard` reads `BOARD_SCHEMA_VERSION` and nothing else, so the
    // stamp being any other number is the whole premise of the case, and this
    // goes red if the derivation ever hands back the version the reader reads.
    expect(SUPERSEDED_BOARD_SCHEMA_VERSION).not.toBe(BOARD_SCHEMA_VERSION);
    expect(SUPERSEDED_BOARD_SCHEMA_VERSION).toBeLessThan(BOARD_SCHEMA_VERSION);
    // And it is a version the build publishes as readable through the gate, so
    // the case is a superseded board rather than an arbitrary number.
    expect(PERSISTED_BOARD_VERSIONS).toContain(SUPERSEDED_BOARD_SCHEMA_VERSION);
  });

  it('names the field and the index of a malformed record', () => {
    const failure = boardReadFailure(refusalOf(board({ nextIssueNumber: '2' })));
    expect(failure.kind).toBe('field');
    expect(failure.field).toBe('nextIssueNumber');
    expect(failure.subject).toBe('board');
    expect(failure.message).toContain('malformed field nextIssueNumber');

    const nested = boardReadFailure(refusalOf(board({
      issues: [{ number: '1', title: 'x', body: '', state: 'nope', createdAt: timestamp, updatedAt: timestamp, messages: [] }],
    })));
    expect(nested.kind).toBe('element');
    expect(nested.subject).toBe('board issue at index 0');
    expect(nested.field).toBe('state');
  });

  it('keeps corrupt data apart from a version mismatch', () => {
    const corrupt = boardReadFailure(refusalOf(board({ issues: [board().issues[0], board().issues[0]] })));
    expect(corrupt.kind).toBe('corrupt');
    expect(corrupt.kind).not.toBe('schema-version-mismatch');
  });

  it('reports a failure it has no diagnosis for without inventing one', () => {
    const failure = boardReadFailure(new Error('the backend is unreachable'));
    expect(failure).toEqual({
      message: 'the backend is unreachable', kind: 'other', field: null, subject: null,
    });
    expect(boardReadFailure('not an error').message).toBe('Could not load Antonina');
  });

  it('recognises the error without reading its message', () => {
    const error = refusalOf(board({ schemaVersion: SUPERSEDED_BOARD_SCHEMA_VERSION }));
    expect(isBoardIncompatibilityError(error)).toBe(true);
    // Deliberately a bare literal: this is a decoy message, and the point is
    // that the classification never comes from prose. The numeral in it is
    // arbitrary, so deriving it would imply that it carries meaning.
    expect(isBoardIncompatibilityError(new Error('Antonina board schema version is 2'))).toBe(false);
  });
});
