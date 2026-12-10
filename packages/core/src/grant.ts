// Ordinary client of the shared grant service (Skrynia Apps,
// grant-service/protocol.md v1).
//
// Transport: POST <endpoint> with program_id32 ++ frame, where a frame is
//   u32 little-endian JSON-header byte length | UTF-8 JSON header | raw bytes.
// The public program ID is routing only. Authority is the opaque grant token
// carried in create/modify/delete headers; reads of known keys need no token.
//
// This module is deliberately only the operations the board uses. It does not
// know what a board is, and nothing here interprets a token beyond requiring
// it to be a non-empty opaque string.

import { sha256 } from './canonical.js';

export const GRANT_PROTOCOL_VERSION = 1 as const;

/** The response cap is a client protection, not a grant limit. */
export const DEFAULT_MAX_GRANT_RESPONSE_BYTES = 64 * 1024 * 1024;

export interface GrantConfig {
  /** The deployed binary endpoint, e.g. https://host/_skrynia/ */
  endpoint: string;
  /** Public 32-byte program ID, 64 hexadecimal characters. */
  programId: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  maxResponseBytes?: number;
  /** Bounded retries of a definitive `busy` frame; never of an ambiguous one. */
  busyAttempts?: number;
}

export interface GrantObject {
  value: Uint8Array;
  /** Lowercase hexadecimal SHA-256 of exactly `value`. */
  sha256: string;
}

export interface GrantAcknowledgement {
  bytes: number;
  sha256: string;
}

/**
 * A definitive grant refusal (`code` is the stable protocol error name), or a
 * transport failure (`transport`), which for a mutation is an unknown outcome.
 */
export class GrantError extends Error {
  readonly code: string | null;
  readonly transport: boolean;

  constructor(message: string, options: { code?: string; transport?: boolean; cause?: unknown } = {}) {
    super(message, { cause: options.cause });
    this.name = 'GrantError';
    this.code = options.code ?? null;
    this.transport = options.transport ?? false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function programIdBytes(programId: string): Uint8Array {
  if (typeof programId !== 'string' || !/^[0-9a-fA-F]{64}$/.test(programId)) {
    throw new GrantError('grant program ID must be 64 hexadecimal characters');
  }
  const bytes = new Uint8Array(32);
  for (let index = 0; index < 32; index += 1) {
    bytes[index] = parseInt(programId.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((length, part) => length + part.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

/** u32 LE header length | UTF-8 JSON header | raw body. */
export function encodeGrantFrame(header: Record<string, unknown>, body: Uint8Array | null = null): Uint8Array {
  const headerBytes = textEncoder.encode(JSON.stringify(header));
  const payload = body ?? new Uint8Array(0);
  const out = new Uint8Array(4 + headerBytes.length + payload.length);
  new DataView(out.buffer).setUint32(0, headerBytes.length, true);
  out.set(headerBytes, 4);
  out.set(payload, 4 + headerBytes.length);
  return out;
}

export function decodeGrantFrame(bytes: Uint8Array): { header: Record<string, unknown>; body: Uint8Array } {
  if (bytes.length < 4) throw new GrantError('malformed grant frame: too short', { transport: true });
  const headerLength = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true);
  if (4 + headerLength > bytes.length) {
    throw new GrantError('malformed grant frame: truncated header', { transport: true });
  }
  let header: unknown;
  try {
    header = JSON.parse(textDecoder.decode(bytes.subarray(4, 4 + headerLength)));
  } catch (cause) {
    throw new GrantError('malformed grant frame: header is not JSON', { transport: true, cause });
  }
  if (!isRecord(header) || header.v !== GRANT_PROTOCOL_VERSION) {
    throw new GrantError('malformed grant frame: unsupported header', { transport: true });
  }
  return { header, body: bytes.subarray(4 + headerLength) };
}

function requireToken(token: string): string {
  if (typeof token !== 'string' || token.length === 0) {
    throw new GrantError('grant token is required');
  }
  return token;
}

function requireKey(key: string): string {
  if (typeof key !== 'string' || key.length === 0) throw new GrantError('grant object key is required');
  return key;
}

/**
 * One grant client over one endpoint and program ID. Every call is one POST;
 * the complete response frame is the acknowledgement.
 */
export class GrantClient {
  private readonly config: GrantConfig;

  constructor(config: GrantConfig) {
    programIdBytes(config.programId);
    if (typeof config.endpoint !== 'string' || config.endpoint.length === 0) {
      throw new GrantError('grant endpoint is required');
    }
    this.config = config;
  }

  get programId(): string {
    return this.config.programId.toLowerCase();
  }

  private async post(frame: Uint8Array): Promise<Uint8Array> {
    const fetcher = this.config.fetch ?? fetch.bind(globalThis);
    const endpoint = this.config.endpoint;
    const request = concatBytes([programIdBytes(this.config.programId), frame]);
    const timeoutMs = this.config.timeoutMs ?? 30_000;
    const maxResponseBytes = this.config.maxResponseBytes ?? DEFAULT_MAX_GRANT_RESPONSE_BYTES;
    const controller = typeof AbortController === 'undefined' ? null : new AbortController();
    const timer = controller === null
      ? null
      : setTimeout(() => {
        try {
          controller.abort(new DOMException('The operation timed out.', 'TimeoutError'));
        } catch {
          controller.abort();
        }
      }, timeoutMs);
    try {
      let response: Response;
      const init: RequestInit = {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        // Uint8Array is a valid BodyInit; the DOM lib types it narrowly.
        body: request as unknown as BodyInit,
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
      };
      if (controller !== null) init.signal = controller.signal;
      try {
        response = await fetcher(endpoint, init);
      } catch (cause) {
        throw new GrantError('grant endpoint unreachable', { transport: true, cause });
      }
      if (response.status !== 200 || !response.body) {
        await response.body?.cancel?.().catch?.(() => {});
        throw new GrantError('grant endpoint unavailable', { transport: true });
      }
      const reader = response.body.getReader();
      const parts: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > maxResponseBytes) {
          await reader.cancel().catch(() => {});
          throw new GrantError('grant response exceeds the client limit', { transport: true });
        }
        parts.push(value);
      }
      return concatBytes(parts);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  private async call(
    header: Record<string, unknown>,
    body: Uint8Array | null,
    options: { expectBody: boolean; retryBusy?: boolean },
  ): Promise<{ result: Record<string, unknown> | null; body: Uint8Array }> {
    const frame = encodeGrantFrame({ v: GRANT_PROTOCOL_VERSION, ...header }, body);
    const attempts = options.retryBusy === false ? 1 : (this.config.busyAttempts ?? 8);
    for (let attempt = 0; ; attempt += 1) {
      const raw = await this.post(frame);
      const { header: reply, body: replyBody } = decodeGrantFrame(raw);
      if (reply.ok === true) {
        if (!('result' in reply) || Object.keys(reply).length !== 3 || reply.result === undefined) {
          throw new GrantError('malformed grant response: missing result', { transport: true });
        }
        if (!options.expectBody && replyBody.length !== 0) {
          throw new GrantError('malformed grant response: unexpected trailing bytes', { transport: true });
        }
        if (reply.result !== null && !isRecord(reply.result)) {
          throw new GrantError('malformed grant response: result is not an object', { transport: true });
        }
        return { result: reply.result as Record<string, unknown> | null, body: replyBody };
      }
      if (reply.ok === false) {
        if (replyBody.length !== 0
            || Object.keys(reply).length !== 3
            || typeof reply.error !== 'string'
            || !/^[a-z][a-z0-9_]*$/.test(reply.error)) {
          throw new GrantError('malformed grant error response', { transport: true });
        }
        // `busy` is the one definitive refusal that says the guest never
        // acquired its lease and did not execute the operation, so retrying it
        // cannot replay a mutation. Every other refusal is returned as-is.
        if (reply.error === 'busy' && attempt + 1 < attempts) {
          await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
          continue;
        }
        throw new GrantError(`grant service error: ${reply.error}`, { code: reply.error });
      }
      throw new GrantError('malformed grant response: missing ok', { transport: true });
    }
  }

  private async acknowledge(result: Record<string, unknown> | null, expected: Uint8Array): Promise<GrantAcknowledgement> {
    const digest = hex(await sha256(expected));
    if (result === null
        || Object.keys(result).sort().join(',') !== 'bytes,sha256'
        || result.bytes !== expected.length
        || result.sha256 !== digest) {
      // The request may have committed; the caller must treat the outcome as
      // unknown rather than believing a reply that does not describe its body.
      throw new GrantError('grant object acknowledgement mismatch', { transport: true });
    }
    return { bytes: expected.length, sha256: digest };
  }

  /** A public known-key read. `null` is the definitive absent object. */
  async get(key: string): Promise<GrantObject | null> {
    try {
      const reply = await this.call({ op: 'get', key: requireKey(key) }, null, { expectBody: true });
      const value = reply.body;
      const digest = hex(await sha256(value));
      if (reply.result === null
          || reply.result.bytes !== value.length
          || reply.result.sha256 !== digest) {
        throw new GrantError('grant get acknowledgement mismatch', { transport: true });
      }
      return { value, sha256: digest };
    } catch (error) {
      if (error instanceof GrantError && error.code === 'object_not_found') return null;
      throw error;
    }
  }

  /** Create-only write. An existing object is the definitive `object_exists`. */
  async create(token: string, key: string, value: Uint8Array): Promise<GrantAcknowledgement> {
    const reply = await this.call({ op: 'create', token: requireToken(token), key: requireKey(key) }, value, { expectBody: false });
    return this.acknowledge(reply.result, value);
  }

  /** Byte-CAS write: `ifSha256` is the digest the current object must have. */
  async modify(token: string, key: string, value: Uint8Array, ifSha256?: string): Promise<GrantAcknowledgement> {
    const header: Record<string, unknown> = { op: 'modify', token: requireToken(token), key: requireKey(key) };
    if (ifSha256 !== undefined) header.ifSha256 = ifSha256;
    const reply = await this.call(header, value, { expectBody: false });
    return this.acknowledge(reply.result, value);
  }

  /** Delete, optionally only when the current bytes still have `ifSha256`. */
  async delete(token: string, key: string, ifSha256?: string): Promise<void> {
    const header: Record<string, unknown> = { op: 'delete', token: requireToken(token), key: requireKey(key) };
    if (ifSha256 !== undefined) header.ifSha256 = ifSha256;
    const reply = await this.call(header, null, { expectBody: false });
    if (reply.result !== null) throw new GrantError('malformed grant delete response', { transport: true });
  }
}
