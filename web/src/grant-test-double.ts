// A grant-protocol layer for the web suite's in-memory Skrynia doubles.
//
// Test-only: the production web client reaches the grant service through
// `packages/core/src/grant.ts`. This file lives in src only because the web
// tsconfig includes src; it is imported exclusively by tests and never by the
// app, so the production bundle does not carry it.
//
// Like the core double, it models the protocol (public get, create-only,
// byte CAS on modify/delete, opaque bearer token) and leaves the doubles' old
// HTTP surface for test setup and inspection.

import { createHash } from 'node:crypto';

import { decodeGrantFrame, encodeGrantFrame } from '../../packages/core/src/grant';

export const GRANT_PROGRAM_ID = 'ab'.repeat(32);
export const GRANT_TOKEN = 'test-grant-token';

export interface GrantEntry {
  value: unknown;
  revision?: number;
}

export interface GrantTestDoubleOptions<E extends GrantEntry> {
  makeEntry?: (value: unknown) => E;
  beforeMutation?: (key: string) => Promise<void> | void;
}

export function grantTestDouble<E extends GrantEntry>(
  objects: Map<string, E>,
  options: GrantTestDoubleOptions<E> = {},
) {
  const textEncoder = new TextEncoder();
  const textDecoder = new TextDecoder();
  const requests: Array<{ method: string; key: string; op: string }> = [];
  const methodOf: Record<string, string> = {
    get: 'GET', create: 'POST', modify: 'PUT', delete: 'DELETE',
  };
  const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
  const bytesOf = (entry: GrantEntry) => textEncoder.encode(JSON.stringify(entry.value));
  const makeEntry = options.makeEntry ?? ((value: unknown) => ({ value, revision: 1 } as E));
  const success = (result: unknown, body: Uint8Array | null = null) => new Response(
    // Uint8Array is a valid BodyInit; the DOM lib types it narrowly.
    encodeGrantFrame({ v: 1, ok: true, result }, body) as unknown as BodyInit,
    { status: 200 },
  );
  const failure = (code: string) => new Response(
    encodeGrantFrame({ v: 1, ok: false, error: code }) as unknown as BodyInit,
    { status: 200 },
  );

  return {
    programId: GRANT_PROGRAM_ID,
    grantToken: GRANT_TOKEN,
    options: { programId: GRANT_PROGRAM_ID, grantToken: GRANT_TOKEN },
    requests,

    async handle(_input: string | URL | Request, init: RequestInit = {}): Promise<Response | null> {
      const request = init.body;
      if (!(request instanceof Uint8Array) || request.length < 32) return null;
      const program = Array.from(request.subarray(0, 32), (byte) => byte.toString(16).padStart(2, '0')).join('');
      if (program !== GRANT_PROGRAM_ID) return null;
      const { header, body } = decodeGrantFrame(request.subarray(32));
      const key = String(header.key).replace(/^antonina\//, '');
      const entry = objects.get(key);
      const bodyValue = body.length === 0 ? null : JSON.parse(textDecoder.decode(body));
      requests.push({ method: methodOf[String(header.op)] ?? 'POST', key, op: String(header.op) });

      if (header.op === 'get') {
        if (entry === undefined) return failure('object_not_found');
        const bytes = bytesOf(entry);
        return success({ bytes: bytes.length, sha256: digest(bytes) }, bytes);
      }

      if (header.op === 'create' || header.op === 'modify' || header.op === 'delete') {
        if (header.token !== GRANT_TOKEN) return failure('invalid_grant_user_token');
        if (header.op === 'create') {
          if (entry !== undefined) return failure('object_exists');
          objects.set(key, makeEntry(bodyValue));
          const bytes = bytesOf(objects.get(key)!);
          return success({ bytes: bytes.length, sha256: digest(bytes) });
        }
        if (entry === undefined) return failure('object_not_found');
        if (header.ifSha256 !== undefined && header.ifSha256 !== digest(bytesOf(entry))) {
          return failure('content_mismatch');
        }
        // A rival write lands between the caller's read and this apply, so the
        // hook runs before the CAS is re-judged -- the server's real order.
        if (options.beforeMutation) await options.beforeMutation(key);
        const current = objects.get(key);
        if (current === undefined) return failure('object_not_found');
        if (header.ifSha256 !== undefined && header.ifSha256 !== digest(bytesOf(current))) {
          return failure('content_mismatch');
        }
        if (header.op === 'delete') {
          objects.delete(key);
          return success(null);
        }
        current.value = bodyValue;
        current.revision = (current.revision ?? 0) + 1;
        const bytes = bytesOf(current);
        return success({ bytes: bytes.length, sha256: digest(bytes) });
      }

      return failure('grant_operation_forbidden');
    },
  };
}
