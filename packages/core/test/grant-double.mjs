// A grant-protocol layer for the board test doubles.
//
// The doubles keep their historical HTTP surface for test *setup and
// inspection* (a test may seed an object, corrupt a shard, or read what the
// store wrote). Production code no longer speaks that surface: every store
// request is a grant POST. This helper is the one place that understands the
// grant frame, so each double only has to hand it the request first.
//
// It is deliberately a double of the *protocol* (grant-service/protocol.md v1),
// not of the board: public get, create-only, byte CAS on modify/delete, and an
// opaque bearer token for mutations.

import { createHash } from 'node:crypto';

import { decodeGrantFrame, encodeGrantFrame } from '../dist/grant.js';

/** One public program ID shared by every double. */
export const GRANT_PROGRAM_ID = 'ab'.repeat(32);
/** One opaque shared grant user token, never parsed by the board. */
export const GRANT_TOKEN = 'test-grant-token';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** The semantic request method a grant operation stands for, for old assertions. */
const METHOD_OF = {
  get: 'GET',
  head: 'GET',
  create: 'POST',
  modify: 'PUT',
  delete: 'DELETE',
  list: 'GET',
};

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function success(result, body = null) {
  return new Response(encodeGrantFrame({ v: 1, ok: true, result }, body), { status: 200 });
}

function failure(code) {
  return new Response(encodeGrantFrame({ v: 1, ok: false, error: code }), { status: 200 });
}

/**
 * Attaches grant handling to one double's object map and request log.
 *
 * `objects` maps a bare board key (no `antonina/` prefix) to an entry with a
 * `value`. Entries are kept as values, not bytes, so the stored bytes are
 * always `JSON.stringify(entry.value)` -- exactly what the store writes, and
 * byte-identical when the value round-trips through JSON.
 */
export function grantDouble({
  objects,
  requests,
  programId = GRANT_PROGRAM_ID,
  token: initialToken = GRANT_TOKEN,
  beforeMutation = null,
  beforeCreate = null,
}) {
  const bytesOf = (entry) => textEncoder.encode(JSON.stringify(entry.value));
  const shaOf = (entry) => digest(bytesOf(entry));
  let token = initialToken;

  return {
    programId,
    get token() { return token; },
    get options() { return { programId, grantToken: token }; },
    /** Models the operator replacing the grant's user token. */
    setToken(next) { token = next; },

    /**
     * Handles a grant request, or returns null when this is a legacy request.
     * A grant request is a POST whose body is `program_id32 ++ frame`.
     */
    async handle(_url, init = {}) {
      const request = init.body;
      if (!(request instanceof Uint8Array) || request.length < 32) return null;
      const requestProgram = Buffer.from(request.subarray(0, 32)).toString('hex');
      if (requestProgram !== programId.toLowerCase()) return null;
      const { header, body } = decodeGrantFrame(request.subarray(32));
      if (header.v !== 1) return failure('unsupported_version');
      const op = header.op;
      const key = typeof header.key === 'string' ? header.key.replace(/^antonina\//, '') : null;
      const entry = key === null ? undefined : objects.get(key);
      const bodyValue = body.length === 0 ? null : JSON.parse(textDecoder.decode(body));
      requests.push({
        method: METHOD_OF[op] ?? 'POST',
        key,
        body: bodyValue,
        op,
        grant: true,
        ifSha256: header.ifSha256,
      });

      if (op === 'get') {
        if (entry === undefined) return failure('object_not_found');
        const bytes = bytesOf(entry);
        return success({ bytes: bytes.length, sha256: digest(bytes) }, bytes);
      }

      if (op === 'create' || op === 'modify' || op === 'delete') {
        if (header.token !== token) return failure('invalid_grant_user_token');
        if (op === 'create') {
          if (entry !== undefined) return failure('object_exists');
          // A hook models a namespace that refuses a create for quota. It runs
          // before the object exists, exactly like the real check, and returns
          // the grant error code to answer with (or null to accept).
          if (beforeCreate) {
            const refusal = await beforeCreate({ key, bytes: body.length });
            if (refusal) return failure(refusal);
          }
          objects.set(key, { value: bodyValue, mode: 'grant', revision: 1 });
          const bytes = bytesOf(objects.get(key));
          return success({ bytes: bytes.length, sha256: digest(bytes) });
        }
        if (entry === undefined) return failure('object_not_found');
        // The hook models a rival writer landing between the caller's read and
        // this apply, so it runs BEFORE the CAS is judged -- exactly the order a
        // real server has, where the precondition is checked at apply time.
        if (beforeMutation) await beforeMutation({ op, key });
        const current = objects.get(key);
        if (current === undefined) return failure('object_not_found');
        if (header.ifSha256 !== undefined && header.ifSha256 !== shaOf(current)) {
          return failure('content_mismatch');
        }
        if (op === 'delete') {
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
