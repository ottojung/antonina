import {
  canonicalBytes,
  canonicalJson,
  keyIdFromPublicKey,
  signBytes,
  verifyBytes,
  type CanonicalValue,
  type SigningKeyPair,
} from './canonical.js';
import type { BoardTrustAnchor, VerifiedAuthority, VerifiedBoardState } from './operations.js';

export const BOARD_CREDENTIAL_SCHEMA_VERSION = 2 as const;
export const BOARD_CREDENTIAL_STORAGE_KEY = 'antonina:board-v2:credential';
export const BOARD_TRUST_STORAGE_KEY = 'antonina:board-v2:trust';
export const BOARD_HEAD_STORAGE_KEY = 'antonina:board-v2:accepted-head';

/**
 * The one board credential, schema version 2.
 *
 * Version 1 carried a single `storageCapability` that did two unrelated jobs:
 * it named the shard addresses (a secret derivation input) and it authorized
 * writes (an opaque storage authority). The grant transport separates them:
 *
 *  - `addressSecret` is the per-board secret every shard locator is derived
 *    from. It is never sent to storage. Its value is unchanged from version 1
 *    for an existing board, which is what keeps that board's shard addresses
 *    resolvable after migration.
 *  - `grantToken` is the opaque shared grant user token. It is the write
 *    authority, it is sent only in create/modify/delete headers, and no read
 *    path or address derivation ever uses it.
 *  - `programId` is the public 32-byte grant program ID. It is routing only:
 *    possessing it grants nothing.
 *
 * The board's signing identity and trust anchor are unchanged and still mean
 * exactly what they meant in version 1.
 */
export interface BoardCredential {
  schemaVersion: typeof BOARD_CREDENTIAL_SCHEMA_VERSION;
  boardId: string;
  rootKeyId: string;
  rootPublicKey: string;
  keyId: string;
  publicKey: string;
  privateKey: string;
  /** Secret input to shard address derivation; never sent to storage. */
  addressSecret: string;
  /** Public grant program ID; routing only, never authority. */
  programId: string;
  /** Opaque shared grant user token; the write authority. */
  grantToken: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isKeyId(value: unknown): value is string {
  return typeof value === 'string' && /^ed25519:[A-Za-z0-9_-]{43}$/.test(value);
}

function isBase64Url(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]+$/.test(value);
}

function isAddressSecret(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value);
}

function isProgramId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value);
}

/**
 * A grant token is opaque: this checks only that one was configured. It
 * deliberately does not parse a shape, prefix or length out of it, because the
 * grant service is the only authority on what its tokens look like.
 */
function isGrantToken(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096;
}

export function parseBoardTrustAnchor(value: unknown): BoardTrustAnchor {
  if (!isRecord(value)
      || !hasExactKeys(value, ['boardId', 'rootKeyId', 'rootPublicKey'])
      || !isText(value.boardId)
      || !isKeyId(value.rootKeyId)
      || !isBase64Url(value.rootPublicKey)) {
    throw new Error('Antonina board trust anchor is malformed');
  }
  return {
    boardId: value.boardId,
    rootKeyId: value.rootKeyId,
    rootPublicKey: value.rootPublicKey,
  };
}

export async function verifyBoardTrustAnchor(value: unknown): Promise<BoardTrustAnchor> {
  const anchor = parseBoardTrustAnchor(value);
  const derived = await keyIdFromPublicKey(anchor.rootPublicKey);
  if (derived !== anchor.rootKeyId) throw new Error('Antonina board trust anchor key ID does not match its public key');
  return anchor;
}

export function parseBoardCredential(value: unknown): BoardCredential {
  if (!isRecord(value)
      || !hasExactKeys(value, [
        'schemaVersion',
        'boardId',
        'rootKeyId',
        'rootPublicKey',
        'keyId',
        'publicKey',
        'privateKey',
        'addressSecret',
        'programId',
        'grantToken',
      ])
      || value.schemaVersion !== BOARD_CREDENTIAL_SCHEMA_VERSION
      || !isText(value.boardId)
      || !isKeyId(value.rootKeyId)
      || !isBase64Url(value.rootPublicKey)
      || !isKeyId(value.keyId)
      || !isBase64Url(value.publicKey)
      || !isBase64Url(value.privateKey)
      || !isAddressSecret(value.addressSecret)
      || !isProgramId(value.programId)
      || !isGrantToken(value.grantToken)) {
    throw new Error('Antonina board credential is malformed');
  }
  return {
    schemaVersion: BOARD_CREDENTIAL_SCHEMA_VERSION,
    boardId: value.boardId,
    rootKeyId: value.rootKeyId,
    rootPublicKey: value.rootPublicKey,
    keyId: value.keyId,
    publicKey: value.publicKey,
    privateKey: value.privateKey,
    addressSecret: value.addressSecret.toLowerCase(),
    programId: value.programId.toLowerCase(),
    grantToken: value.grantToken,
  };
}

export function credentialTrustAnchor(credential: BoardCredential): BoardTrustAnchor {
  return {
    boardId: credential.boardId,
    rootKeyId: credential.rootKeyId,
    rootPublicKey: credential.rootPublicKey,
  };
}

export function credentialSigningKey(credential: BoardCredential): SigningKeyPair {
  return {
    keyId: credential.keyId,
    publicKey: credential.publicKey,
    privateKey: credential.privateKey,
  };
}

export async function verifyBoardCredential(value: unknown): Promise<BoardCredential> {
  const credential = parseBoardCredential(value);
  const anchor = await verifyBoardTrustAnchor(credentialTrustAnchor(credential));
  const derivedKeyId = await keyIdFromPublicKey(credential.publicKey);
  if (derivedKeyId !== credential.keyId) throw new Error('Antonina credential key ID does not match its public key');

  const challenge = canonicalBytes({
    boardId: anchor.boardId,
    keyId: credential.keyId,
    purpose: 'antonina-board-credential-self-check-v1',
  });
  const signature = await signBytes(credential.privateKey, challenge);
  if (!await verifyBytes(credential.publicKey, signature, challenge)) {
    throw new Error('Antonina credential private key does not match its public key');
  }
  return credential;
}

/** Why a credential is not an authority of a verified board. */
export type CredentialRejection = 'unverified' | 'unknown' | 'revoked';

export type CredentialAuthority =
  | { active: true; authority: VerifiedAuthority }
  | { active: false; rejection: 'unverified'; cause: unknown }
  | { active: false; rejection: 'unknown' | 'revoked' };

/** Either a credential that verifies as one key, or the `'unverified'` cause. */
export type CredentialVerification =
  | { verified: BoardCredential }
  | { verified: null; cause: unknown };

export async function verifyCredentialValue(value: unknown): Promise<CredentialVerification> {
  try {
    return { verified: await verifyBoardCredential(value) };
  } catch (cause) {
    return { verified: null, cause };
  }
}

/** What a verified credential's key id means in a verified board's log. */
export type AuthorityLookup =
  | { active: true; authority: VerifiedAuthority }
  | { active: false; rejection: 'unknown' | 'revoked' };

export function lookupCredentialAuthority(
  credential: BoardCredential,
  state: VerifiedBoardState,
): AuthorityLookup {
  const authority = state.authorities.find((candidate) => candidate.keyId === credential.keyId);
  if (authority === undefined) return { active: false, rejection: 'unknown' };
  return authority.revoked ? { active: false, rejection: 'revoked' } : { active: true, authority };
}

/**
 * The one place a credential value is turned into board authority: it must
 * first verify as one key, and only then is its verified key id looked up in
 * the verified log. A field the credential declares about itself is never
 * evidence of identity.
 */
export async function resolveCredentialAuthority(
  value: unknown,
  state: VerifiedBoardState,
): Promise<CredentialAuthority> {
  const verification = await verifyCredentialValue(value);
  if (verification.verified === null) {
    return { active: false, rejection: 'unverified', cause: verification.cause };
  }
  return lookupCredentialAuthority(verification.verified, state);
}

/** The two storage-access values a credential needs beyond its address secret. */
export interface GrantAccess {
  programId: string;
  grantToken: string;
}

export async function createBoardCredential(
  anchor: BoardTrustAnchor,
  signingKey: SigningKeyPair,
  addressSecret: string,
  grant: GrantAccess,
): Promise<BoardCredential> {
  return verifyBoardCredential({
    schemaVersion: BOARD_CREDENTIAL_SCHEMA_VERSION,
    boardId: anchor.boardId,
    rootKeyId: anchor.rootKeyId,
    rootPublicKey: anchor.rootPublicKey,
    keyId: signingKey.keyId,
    publicKey: signingKey.publicKey,
    privateKey: signingKey.privateKey,
    addressSecret,
    programId: grant.programId,
    grantToken: grant.grantToken,
  });
}

export function serializeBoardCredential(credential: BoardCredential): string {
  return canonicalJson(parseBoardCredential(credential) as unknown as CanonicalValue);
}

export function serializeBoardTrustAnchor(anchor: BoardTrustAnchor): string {
  return canonicalJson(parseBoardTrustAnchor(anchor) as unknown as CanonicalValue);
}

export async function parseBoardCredentialText(text: string): Promise<BoardCredential> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error('Antonina board credential is not valid JSON', { cause: error });
  }
  return verifyBoardCredential(value);
}

export async function parseBoardTrustAnchorText(text: string): Promise<BoardTrustAnchor> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error('Antonina board trust anchor is not valid JSON', { cause: error });
  }
  return verifyBoardTrustAnchor(value);
}
