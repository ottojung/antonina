#!/usr/bin/env node
// Operator tool: give an existing Antonina board its own grant write token.
//
// The board moved to the shared grant transport, whose write authority is an
// opaque grant user token. A version 1 credential's `storageCapability` is not
// such a token (the grant answers `invalid_grant_user_token`), and Antonina
// cannot mint one: only a holder of a grant user token that covers the board's
// objects can delegate a grant to it. This script does that one delegation
// and writes a version 2 credential that keeps the board's identity, signing
// key and address secret.
//
//   node scripts/board-grant-credential.mjs \
//     --operator-token-file FILE    grant user token allowed to delegate over
//                                   antonina/* (mode 0600), or instead
//     --root-credential-file FILE   the grant service's root credential file:
//                                   two lines, root grant ID and root issuer
//                                   token (mode 0600). The script issues a
//                                   root user token from it and uses that.
//     --credential FILE             the board's current credential, version 1
//                                   or 2 (only its identity, key and address
//                                   secret are reused)
//     --program-id HEX              the public shared grant program ID
//     --out FILE                    where to write the new credential; must
//                                   not exist yet
//     [--endpoint URL]              default https://vau.place/_skrynia/
//     [--max-bytes N]               the board's space; default 1000000000
//     [--max-objects N]             default 100000
//
// Run `npm run typecheck` first so packages/core/dist exists.
//
// It prints no token. The delegated grant's issuer token is not kept: to
// replace the board's token later, run this again with the operator token and
// revoke the old grant by the ID printed here. The board itself is only read
// (its pointer, to check the identity); nothing on it is written.

import { readFileSync, statSync, writeFileSync } from 'node:fs';

import {
  createBoardCredential,
  serializeBoardCredential,
} from '../packages/core/dist/credential.js';
import { decodeGrantFrame, encodeGrantFrame } from '../packages/core/dist/grant.js';

const DEFAULT_ENDPOINT = 'https://vau.place/_skrynia/';
const BOARD_LOCATIONS = 'antonina/*';
const BOARD_OPERATIONS = ['create', 'modify', 'delete'];

function fail(message) {
  process.stderr.write(`board-grant-credential: ${message}\n`);
  process.exit(1);
}

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index];
    const value = argv[index + 1];
    if (!name?.startsWith('--') || value === undefined) fail(`unexpected argument ${name ?? ''}`);
    options[name.slice(2)] = value;
  }
  for (const required of ['credential', 'program-id', 'out']) {
    if (options[required] === undefined) fail(`--${required} is required`);
  }
  if ((options['operator-token-file'] === undefined) === (options['root-credential-file'] === undefined)) {
    fail('give exactly one of --operator-token-file and --root-credential-file');
  }
  return options;
}

function readPrivateFile(path, what) {
  let info;
  try {
    info = statSync(path);
  } catch {
    fail(`cannot read ${what} ${path}`);
  }
  if (!info.isFile()) fail(`${what} must be a regular file`);
  if ((info.mode & 0o077) !== 0) fail(`${what} must not be group- or world-accessible (chmod 600)`);
  return readFileSync(path, 'utf8');
}

function positiveInteger(value, name, fallback) {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) fail(`--${name} must be a positive integer`);
  return number;
}

function grantCaller(endpoint, programId) {
  const program = Buffer.from(programId, 'hex');
  return async (op, fields) => {
    const frame = encodeGrantFrame({ v: 1, op, ...fields });
    const body = new Uint8Array(program.length + frame.length);
    body.set(program, 0);
    body.set(frame, program.length);
    let response;
    try {
      response = await fetch(endpoint, { method: 'POST', body, redirect: 'error' });
    } catch (cause) {
      fail(`${op}: grant endpoint unreachable (${cause?.message ?? cause})`);
    }
    if (!response.ok) fail(`${op}: grant endpoint answered HTTP ${response.status}`);
    const { header, body: payload } = decodeGrantFrame(new Uint8Array(await response.arrayBuffer()));
    if (header.ok !== true) return { error: String(header.error ?? 'malformed response') };
    return { result: header.result, body: payload };
  };
}

async function rootUserToken(call, [rootId, issuerToken]) {
  const issued = await call('issueToken', { token: issuerToken, id: rootId });
  if (issued.error !== undefined) fail(`the root credential could not issue a user token (${issued.error})`);
  return issued.result.userToken;
}

const options = parseArgs(process.argv.slice(2));
const programId = options['program-id'].toLowerCase();
if (!/^[0-9a-f]{64}$/.test(programId)) fail('--program-id must be 64 hexadecimal characters');
const endpoint = options.endpoint ?? DEFAULT_ENDPOINT;
const maxBytes = positiveInteger(options['max-bytes'], 'max-bytes', 1_000_000_000);
const maxObjects = positiveInteger(options['max-objects'], 'max-objects', 100_000);
try {
  statSync(options.out);
  fail(`${options.out} already exists; choose a new path so no credential is overwritten`);
} catch (error) {
  if (error?.code !== 'ENOENT') throw error;
}

// Read every private input before anything reaches the network.
let givenOperatorToken = null;
let rootLines = null;
if (options['operator-token-file'] !== undefined) {
  givenOperatorToken = readPrivateFile(options['operator-token-file'], 'operator token file').trim();
  if (givenOperatorToken.length === 0 || givenOperatorToken.length > 4096) {
    fail('operator token file must hold one token');
  }
} else {
  rootLines = readPrivateFile(options['root-credential-file'], 'root credential file')
    .split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
  if (rootLines.length !== 2) fail('root credential file must hold two lines: root grant ID and root issuer token');
}
let current;
try {
  current = JSON.parse(readPrivateFile(options.credential, 'credential file'));
} catch {
  fail('credential file is not JSON');
}
const addressSecret = current.schemaVersion === 1 ? current.storageCapability : current.addressSecret;
if (typeof addressSecret !== 'string' || !/^[0-9a-f]{64}$/i.test(addressSecret)) {
  fail('credential file has no board address secret');
}

const call = grantCaller(endpoint, programId);

// 1. The board must already be in this program, under this credential's identity.
const pointer = await call('get', { key: 'antonina/board-v2' });
if (pointer.error !== undefined) fail(`cannot read the board pointer (${pointer.error})`);
const pointerValue = JSON.parse(new TextDecoder().decode(pointer.body));
if (pointerValue.boardId !== current.boardId || pointerValue.rootKeyId !== current.rootKeyId) {
  fail('the board in this program is not the board this credential names');
}

// The authority that delegates: the operator token as given, or a root user
// token issued from the root credential file.
const operatorToken = rootLines === null
  ? givenOperatorToken
  : await rootUserToken(call, rootLines);

// 2. Delegate a grant over the board's objects only, with its space limit.
const delegated = await call('delegate', {
  token: operatorToken,
  locations: BOARD_LOCATIONS,
  operations: BOARD_OPERATIONS,
  maxBytes,
  maxObjects,
});
if (delegated.error !== undefined) fail(`the operator token could not delegate the board grant (${delegated.error})`);
const grantId = delegated.result.id;

// 3. A user token for that grant: the board's write authority.
const issued = await call('issueToken', { token: delegated.result.issuerToken, id: grantId });
if (issued.error !== undefined) {
  fail(`grant ${grantId} was delegated but no token could be issued (${issued.error}); revoke it`);
}

// 4. The version 2 credential: same identity, key and address secret.
const credential = await createBoardCredential(
  { boardId: current.boardId, rootKeyId: current.rootKeyId, rootPublicKey: current.rootPublicKey },
  { keyId: current.keyId, publicKey: current.publicKey, privateKey: current.privateKey },
  addressSecret,
  { programId, grantToken: issued.result.userToken },
);
writeFileSync(options.out, serializeBoardCredential(credential) + '\n', { mode: 0o600, flag: 'wx' });

// 5. Report what the grant allows and already holds, without any token.
const inspected = await call('inspect', { token: issued.result.userToken, id: grantId });
process.stdout.write(`Wrote ${options.out} for board ${current.boardId}.\n`);
process.stdout.write(`Grant ${grantId}: ${BOARD_OPERATIONS.join('/')} on ${BOARD_LOCATIONS}, `
  + `up to ${maxBytes} bytes and ${maxObjects} objects.\n`);
if (inspected.error === undefined && inspected.result?.usage !== undefined) {
  process.stdout.write(`It currently counts ${inspected.result.usage.bytes} bytes `
    + `in ${inspected.result.usage.objects} objects.\n`);
} else {
  process.stdout.write(`Could not inspect its usage (${inspected.error ?? 'no usage reported'}).\n`);
}
process.stdout.write('Install it as $XDG_CONFIG_HOME/antonina/credential.json once you have checked it.\n');
