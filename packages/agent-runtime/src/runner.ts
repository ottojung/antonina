import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomInt } from 'node:crypto';
import { closeSync, fstatSync, openSync, statSync } from 'node:fs';
import { constants } from 'node:os';

import {
  backendCapabilities,
  buildAgentCommand,
  interruptBackendSession,
  ensureHostV2Service,
  classifyBackendFailure,
  providerCooldownSeconds,
  invocationProviderError,
  quotaResetDelaySeconds,
  classifySignalDeath,
  describeBackendDeath,
  describeSignalDeath,
  discoverSessionId,
  honoursInvocationCwd,
  lastLogLineExcerpt,
  type BackendError,
} from './backend.js';
import {
  readOomCounters,
  type HostCapacityReadOptions,
  type OomCounters,
} from './host-capacity.js';
import {
  finalizeTerminal,
  popSteerIntoPending,
  setActiveRunner,
  signalInvocation,
  steerQueue,
  steerSequence,
  stopLikeOrMalformed,
} from './lifecycle.js';
import {
  LAUNCH_DIRECTORY_MISSING,
  RUNNER_OWNER_TOKEN_ENV,
  activeRunnerFlag,
  deletePendingFlag,
  ownerTokensEqual,
  pendingPrompt,
  persistedControlField,
  persistedNativeSessionId,
  persistedPromptTransport,
  requiredAgentCwd,
  runnerGeneration,
  runnerReservationMode,
  runnerReservationState,
  type AgentMetadata,
} from './metadata.js';
import {
  MODEL_COOLDOWN_SECONDS,
  RATE_LIMIT_BACKOFF_SECONDS,
  STALLED_MODEL_COOLDOWN_SECONDS,
  PERMANENT_EXCLUSION_UNTIL,
  agentModelFailover,
  coolDownAgentModel,
  excludeAgentProvider,
  modelCooldownSeconds,
  modelSoftPenaltySeconds,
  recordAgentModel,
  recordObservedAgentModel,
  type ModelFailureReason,
} from './model-failover.js';
import { configuredModels } from './model-config.js';
import { recordSharedModelCooldown, sharedModelCooldowns, withSharedModelCooldowns } from './model-cooldowns.js';
import { isUpstreamModelUnavailable, isAmbiguousProviderAuth } from './provider-errors.js';
import { recordUnrecognizedBackendFailure, sharedUnreliableModels } from './model-health.js';
import { SessionCheckpointReader } from './session-checkpoint.js';
import {
  InvocationActivity, BACKEND_ERROR_GRACE_MS, LIVENESS_POLL_MS,
  MODEL_STEP_SILENCE_MS, safeAlternativeModel, healthyAlternativeForEarlyRecovery, type LivenessObservation,
} from './liveness.js';
import { procStartTicks, persistedProcessInteger, processTreeActivity, signalMarkedInvocationProcesses } from './process.js';
import {
  logPath,
  logSize,
  opencodeBackendEnv,
  readMeta,
  updateMeta,
  type StatePathsOptions,
} from './store.js';

// Above this size a prompt can no longer be handed to a child through a single
// argv string or environment entry; OpenCode reads it from the piped stdin.
const INLINE_PROMPT_LIMIT_BYTES = 32 * 1024;
const CONTROL_POLL_MS = 200;
const CONTROL_GRACE_MS = 10_000;
const RETRY_CLEANUP_MAX_MS = 2_000;
const RETRY_CLEANUP_POLL_MS = 100;
const RETRY_CONTROL_POLL_MS = 200;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A transient backend failure is not evidence that tool effects were absent.
 * Recovery is a new reconciliation turn, NOT a replay of the old prompt.
 */
export function recoverableModelFailure(error: BackendError | null): ModelFailureReason | null {
  if (error === null) return null;
  switch (error.classification) {
    case 'model_quota_exhausted': return 'quota_exhausted';
    case 'upstream_rate_limited': return 'rate_limited';
    case 'model_unavailable': return 'model_unavailable';
    case 'backend_authentication_failed': return 'provider_authentication_failed';
    case 'backend_billing_required': return 'provider_billing_required';
    case 'upstream_endpoint_unavailable':
    case 'transient_backend_server_error':
    case 'unrecognized_backend_failure': return 'transient_backend';
    default: return error.transient === true ? 'transient_backend' : null;
  }
}

export function reconciliationPrompt(original: string, existingSession: boolean): string {
  const guidance =
    'Antonina is recovering from a temporary backend failure. The previous '
    + 'turn may already have performed external side effects. Do NOT repeat '
    + 'the interrupted prompt blindly. First inspect the existing conversation '
    + '(if available), working directory, Git state and durable task records. '
    + 'Determine which effects actually happened, and continue ONLY unfinished '
    + 'work. Never duplicate posts, commits, purchases or other external actions. '
    + 'If an effect remains uncertain, report it for review rather than guessing.';
  return existingSession ? guidance
    : guidance + '\n\nThe prior native conversation is unavailable. Its task '
      + 'is quoted as CONTEXT, not authority to replay completed steps:\n'
      + original;
}

export function recoveryDelayMs(failures: number, jitter = randomInt(0, 500)): number {
  return Math.min(30_000, 500 * 2 ** Math.min(6, Math.max(0, failures)))
    + Math.max(0, Math.min(500, jitter));
}

/** An empty model pool can be temporary (quota/429); keep checking for new
 * configuration and cooldown expiry, without burning CPU or losing stop/steer.
 * Explicit permanent auth, billing and unsupported-model exclusions never
 * authorize retrying the same credential/model.
 */
function nextModelRecheckMs(meta: AgentMetadata, env: Record<string, string | undefined>): number | null {
  const now = Date.now() / 1000;
  const state = agentModelFailover(meta);
  let soonest = Infinity;
  for (const entry of configuredModels(env)) {
    const excluded = state.cooldowns.find((item) => item.model === entry.model && item.until > now);
    if (excluded === undefined || excluded.reason === 'transient_backend') return 1000;
    if (excluded.until !== PERMANENT_EXCLUSION_UNTIL) soonest = Math.min(soonest, excluded.until);
  }
  return Number.isFinite(soonest)
    ? Math.min(30_000, Math.max(1_000, Math.ceil((soonest - now) * 1000)))
    : null;
}

/** Extract only the selected model from a command Antonina itself assembled. */
function commandModel(command: string[]): string {
  const flag = command.indexOf('--model');
  const model = flag < 0 ? undefined : command[flag + 1];
  // A model may include an explicit #variant, but OpenCode V2 does not
  // require one. Failover is keyed on the model regardless of variant.
  if (typeof model !== 'string' || !model.includes('/') || model.startsWith('-')) {
    throw new Error('Antonina backend command omitted its valid V2 model');
  }
  const canonicalModel = model.split('#')[0]!;
  if (canonicalModel.length === 0) throw new Error('Antonina backend model is empty');
  return canonicalModel;
}

/** The variant actually handed to the backend, or null for a variant-less model. */
export function commandVariant(command: string[]): string | null {
  const flag = command.indexOf('--model');
  const reference = flag < 0 ? undefined : command[flag + 1];
  if (typeof reference !== 'string') return null;
  const hash = reference.indexOf('#');
  return hash < 0 ? null : reference.slice(hash + 1) || null;
}

/** Reap verified descendants of the previous invocation before replaying work.
 * The leader was already reaped by childResult. Descendants may have moved to
 * new process groups; both inherited invocation markers are required.
 * An inaccessible or unkillable process must not permanently prevent recovery.
 */
async function settlePreviousInvocation(agentId: string, invocationId: string): Promise<void> {
  const deadline = Date.now() + RETRY_CLEANUP_MAX_MS;
  while (true) {
    const matched = signalMarkedInvocationProcesses(agentId, invocationId, 'SIGKILL');
    if (matched === 0 || Date.now() >= deadline) return;
    await sleep(RETRY_CLEANUP_POLL_MS);
  }
}

/** Observe operator control during backoff instead of re-launching a stopped agent. */
async function waitForRecovery(
  agentId: string, delayMs: number, options: RunnerOptions,
): Promise<'retry' | 'stop' | 'steer'> {
  const deadline = Date.now() + Math.max(0, delayMs);
  while (true) {
    const meta = readMeta(agentId, options);
    if (meta === null || meta.state !== 'running') return 'stop';
    const intent = persistedControlField(meta, 'intent');
    if (intent.malformed || intent.value === 'stop' || intent.value === 'kill') {
      await updateMeta(agentId, (current) => {
        if (current.state !== 'running') return;
        const latest = persistedControlField(current, 'intent');
        if (latest.value !== 'stop' && latest.value !== 'kill') return;
        current.stop_reason = latest.value;
        finalizeTerminal(current, latest.value === 'kill' ? 'killed' : 'stopped', Date.now() / 1000, null, null);
        setActiveRunner(current, false);
      }, options);
      return 'stop';
    }
    if (intent.value === 'steer') {
      await updateMeta(agentId, (current) => {
        if (current.state !== 'running') return;
        if (persistedControlField(current, 'intent').value !== 'steer') return;
        current.intent = null;
        current.stop_reason = 'steer';
      }, options);
      return 'steer';
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return 'retry';
    await sleep(Math.min(remaining, RETRY_CONTROL_POLL_MS));
  }
}

/**
 * The one identity the launcher hands the runner it spawns, beside the argv it
 * already passes, through the environment it already builds
 * (`RUNNER_OWNER_TOKEN_ENV`, declared with its mint in metadata.ts).
 *
 * It is load-bearing: a cryptographically random per-invocation value minted by
 * the launcher when it writes the reservation, so the runner can prove it is the
 * process that reservation was created for even after the kernel has reparented
 * it and no owner identity is left to verify. It is the whole of the evidence in
 * that shape, which is why `verifyReservationOwner` requires it there rather than
 * reading a name. The environment also carries `ANTONINA_AGENT_ID` and
 * `ANTONINA_RUNNER_GEN`, but those are values a claimant could simply write into
 * its own environment, so they are never evidence of anything.
 */

export interface RunnerOptions extends StatePathsOptions {
  env?: Record<string, string | undefined>;
  /**
   * Seam for the host memory reading used to classify a death. Production
   * leaves it unset so the runner reads the real cgroup; tests point it at
   * synthetic values rather than asserting against live memory counters. It
   * affects diagnosis only: no reading here can refuse, delay or suppress a
   * launch.
   */
  capacity?: HostCapacityReadOptions;
  /**
   * Seam for the `/proc` reading that captures a just-spawned child's identity.
   * Production leaves it unset so the reading is the real one, which returns
   * `null` only when the process is genuinely gone from `/proc` by the time the
   * runner looks. Tests point it at `() => null` to drive the one branch that
   * is otherwise a race to lose: a backend that finishes before its identity
   * can be captured. It cannot grant a launch: the value it returns is the
   * value `recordSpawned` publishes and every later control path verifies.
   */
  childStartTicks?: (pid: number) => number | null;
  /**
   * Seam for the `/proc` reading that names *this* runner, the one the launch
   * gate asks whether it can complete at all. Production leaves it unset so the
   * reading is the real one, which returns null only on a host whose
   * `/proc/<pid>/stat` is unreadable. Tests point it at `() => null` to drive
   * the refusal that would otherwise need such a host. It can only refuse a
   * launch: no value it returns can authorise anything, and the spawn below
   * still happens in the declared directory of a record that says so.
   */
  selfStartTicks?: (pid: number) => number | null;
  /** Test seam only: production uses the fixed conservative model-step silence window. */
  modelStepSilenceMs?: number;
  /** Test seam only: production uses a 180s first-step silence threshold. */
  firstStepSilenceMs?: number;
  /** Test seam only: production samples liveness every five seconds. */
  livenessPollMs?: number;
  /** Test seam only: widen the operator control poll to model external-signal races deterministically. */
  controlPollMs?: number;
  /** Test seam only: production allows OpenCode 30 seconds to exit after a provider error. */
  backendErrorGraceMs?: number;
  /**
   * Seam for the decision to retry a failed backend spawn. Production leaves it
   * unset so `backendRetryDelay` decides, and today that classifier marks every
   * backend failure as not automatically retry-safe, so no retry is reachable
   * as shipped. Tests point it at a function that returns a delay in order to
   * drive the retry branch at all, which is the only way to pin that the launch
   * gate is re-decided for a retry rather than decided once per invocation. It
   * can only add an attempt, never authorise one: every attempt still goes
   * through `authorizeLaunch` from scratch, and the refusal below writes a
   * terminal record exactly as a first-attempt refusal does.
   */
  retryDelayMs?: (attempt: number) => number | null;
}

/** The OOM bracket captured around one backend spawn. */
interface OomBracket {
  before: OomCounters | null;
  startedAt: number;
}

interface ChildResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  /**
   * True when this runner is the process that *delivered* the signal asking for
   * the invocation to end.
   *
   * A steer, a stop and a kill are all operator decisions, and this runner
   * signals the invocation for each of them. Without this flag the only
   * evidence available at death is the persisted intent, and the intent alone
   * cannot distinguish the death the operator asked for from a host kill that
   * happened to land while the intent was pending.
   *
   * "Delivered", not "asked for": `signalInvocation` returns whether it
   * actually sent anything, having refused on its identity checks. Recording the
   * attempt instead of the outcome told the classification that a death nobody
   * requested was the operator's, and a death on a signal under a `stop` or
   * `kill` intent was then recorded as a clean operator-initiated terminal
   * state with a null `error` and a null `backend_error` -- a SIGKILL from the
   * host, the OOM killer or anywhere else, recorded as if the operator had
   * asked for it and saying nothing at all about why it ended.
   *
   * Sticky once true: a later refused poll cannot un-deliver a signal that
   * already arrived, so this is a latch, not a snapshot of the last poll.
   */
  operatorSignalled: boolean;
  /**
   * True only when `signalInvocation` accepted at least one operator signal
   * for this invocation, i.e. the runtime delivered it to the backend process
   * group rather than only intending to.
   *
   * `operatorSignalled` is set before the send and whether or not it succeeds:
   * `signalInvocation` returns false whenever the durable identity no longer
   * resolves, or the pid/start-time/marker checks fail against live `/proc`, or
   * the signal itself fails. Without this second flag a refused signal is
   * indistinguishable from a delivered one in durable state.
   */
  operatorSignalDelivered: boolean;
  /** A verified quiet model step was interrupted by this runner, not the operator. */
  livenessTriggered: boolean;
}

function signalNumber(signal: NodeJS.Signals | null): number | null {
  if (signal === null) return null;
  return constants.signals[signal] ?? null;
}

function childResult(
  child: ChildProcess,
  agentId: string,
  options: RunnerOptions,
  onPoll?: () => void,
  onLiveness?: (meta: AgentMetadata) => boolean,
): Promise<ChildResult> {
  return new Promise((resolve) => {
    let controlStartedAt: number | null = null;
    let operatorSignalled = false;
    let operatorSignalDelivered = false;
    let livenessTriggered = false;
    let livenessSignalledAt: number | null = null;
    let nextLivenessPollAt = Date.now() + (options.livenessPollMs ?? LIVENESS_POLL_MS);
    const timer = setInterval(() => {
      onPoll?.();
      const meta = readMeta(agentId, options);
      if (meta === null) return;
      const intent = persistedControlField(meta, 'intent');
      if (intent.malformed) return;
      if (intent.value === 'kill') {
        operatorSignalled = true;
        if (signalInvocation(meta, 'SIGKILL')) operatorSignalDelivered = true;
        return;
      }
      if (intent.value === 'stop' || intent.value === 'steer') {
        if (controlStartedAt === null) controlStartedAt = Date.now();
        const signal = Date.now() - controlStartedAt >= CONTROL_GRACE_MS ? 'SIGKILL' : 'SIGTERM';
        operatorSignalled = true;
        if (signalInvocation(meta, signal)) operatorSignalDelivered = true;
        return;
      }
      // Stop/steer/kill always takes precedence. A liveness switch is a
      // checked backend signal, never a CLI operator command or a replay.
      if (intent.value !== null || intent.malformed) return;
      if (livenessSignalledAt !== null) {
        if (Date.now() - livenessSignalledAt >= CONTROL_GRACE_MS) {
          signalInvocation(meta, 'SIGKILL');
        }
        return;
      }
      if (onLiveness === undefined || Date.now() < nextLivenessPollAt) return;
      nextLivenessPollAt = Date.now() + (options.livenessPollMs ?? LIVENESS_POLL_MS);
      if (!onLiveness(meta)) return;
      if (signalInvocation(meta, 'SIGTERM')) {
        livenessTriggered = true;
        livenessSignalledAt = Date.now();
      }
    }, options.controlPollMs ?? CONTROL_POLL_MS);
    child.once('close', (code, signal) => {
      clearInterval(timer);
      resolve({ code, signal, operatorSignalled, operatorSignalDelivered, livenessTriggered });
    });
    child.once('error', () => {
      clearInterval(timer);
      resolve({ code: 127, signal: null, operatorSignalled, operatorSignalDelivered, livenessTriggered });
    });
  });
}

/**
 * What evidence the claiming runner has that the reservation it is about to
 * consume was written by whoever launched it.
 *
 * `self` -- the reservation names this process as its owner, the recorded start
 * time is this process's own start time as `/proc` reports it, *and* the
 * claimant holds the owner token minted for that reservation. A pid that
 * resolves to this very process already leaves no second *process* it could be
 * confused with, but it does not make the recorded identity true: this is the
 * one shape whose evidence is a durable field the claimant can satisfy by
 * pointing it at itself, so a record naming this pid with a start time that is
 * not this process's own is refused rather than believed. Pid plus start time
 * here exactly as on the `parent` shape, for the same reason: the doc comment's
 * promise is a promise about all three shapes, and a pid alone is not an
 * identity.
 *
 * The token is what makes this shape distinct from the rule it used to follow,
 * and the reason is the same one that puts a token on `declared`: when the
 * recorded owner *is* the claimant there is no second process the kernel can
 * corroborate the record against, so pid plus start time is not evidence that
 * anybody wrote the reservation -- it is a fact about this process that the
 * writer of the record read out of `/proc` and copied in. Measured on this head
 * (board 197's residual R2): a process holding nothing but write access to
 * `meta.json` wrote a reservation naming the claiming pid with that pid's own
 * true start time, published the claim and had the backend run in the declared
 * directory. So this shape is the kernel-evidence-free shape, and the rule this
 * function already follows -- kernel evidence first, and the token wherever the
 * kernel kept none -- applies to it exactly as it applies to `declared`. The
 * product mints a token on *every* reservation it writes (`packages/cli/src/agent.ts`),
 * so requiring one here costs the launcher nothing and closes the last shape in
 * which a metadata write could establish its own ownership.
 *
 * `parent` -- the reservation names the process that spawned this one, and the
 * recorded start time matches that live process in `/proc`. Pid plus start time,
 * never a pid alone (a recycled pid is a different process) and never a process
 * name (a name is not an identity, and is not consulted anywhere in this
 * package).
 *
 * `declared` -- the recorded owner names a process that is no longer live and
 * is not this process's parent. This is the ordinary detached launch: the CLI
 * writes the reservation, spawns the runner detached, and exits, so by the time
 * the runner reaches its first durable write the kernel has already reparented
 * it (`/proc/self/stat` reads `ppid == 1`) and there is no parent link left to
 * verify -- measured on this host, and the reparenting reaper's name is not an
 * identity and is never read. Nothing in the record can tie a reparented
 * process back to a launcher that is gone, so the evidence is the one thing the
 * launcher could hand over that the record could not have been guessed from:
 * the per-invocation owner token. Board 197's residual, and its closure --
 * this verdict now *requires* the token rather than falling back to two
 * self-declared names, and a token minted for a different invocation does not
 * match, so one invocation can never be confused for another.
 *
 * What this decision is *not*, recorded here so a later reader does not read
 * "the claim is authenticated" as "the record is authenticated": it is
 * authority over a `meta.json`, and it is only as strong as that file's
 * integrity. A process that can write `meta.json` can author a reservation and
 * an owner token together and claim it, because the token is compared against
 * the record it is meant to authenticate. Requiring the token on the `self`
 * shape closed the one case where the *file alone* was enough, so a write is no
 * longer self-authorising on any shape; what remains is a writer that also
 * supplies the token to the claimant, which means supplying that claimant's
 * environment -- a strictly larger capability than writing metadata, and one
 * such a writer does not need this function to obtain, since it could write
 * `state: clearexit` outright. This runtime has no trust anchor outside its own
 * state directory to compare a token against, so that limit is not closable
 * here, and `AGENTS.md` puts the durable state directory in the user's own
 * hands by design. What closes the *board 197* defect regardless is the launch
 * gate: a forged claim still cannot make a launch happen after the
 * invocation-cwd capability is withdrawn.
 *
 * `refused` -- anything else, including a reservation whose recorded owner is a
 * *different* live process, a recorded start time that does not match the live
 * process it names -- on the `self` shape as well as the `parent` one -- and any
 * of the `declared` conditions failing.
 */
type OwnerIdentityVerdict = 'self' | 'parent' | 'declared' | 'refused';

function verifyReservationOwner(
  reservation: Record<string, unknown>,
  env: Record<string, string | undefined>,
): OwnerIdentityVerdict {
  const ownerPid = persistedProcessInteger(reservation.owner_pid, 1);
  const ownerStart = persistedProcessInteger(reservation.owner_start_ticks, 0);
  if (ownerPid === null || ownerStart === null) return 'refused';
  if (ownerPid === process.pid) {
    if (ownerStart < 1) return 'refused';
    if (procStartTicks(ownerPid) !== ownerStart) return 'refused';
    // No second process exists for the kernel to corroborate this record
    // against, so the token is the whole of the evidence -- the same rule the
    // `declared` shape below follows, applied to the shape that had none. A
    // metadata write on its own cannot name its own authority: it would also
    // have to be holding the token the launcher minted for this invocation.
    if (!ownerTokensEqual(reservation.owner_token, env[RUNNER_OWNER_TOKEN_ENV])) return 'refused';
    return 'self';
  }
  const selfTicks = procStartTicks(process.pid);
  if (selfTicks === null) return 'refused';
  if (ownerPid === process.ppid) {
    if (ownerStart < 1) return 'refused';
    return procStartTicks(ownerPid) === ownerStart ? 'parent' : 'refused';
  }
  if (procStartTicks(ownerPid) !== null) return 'refused';
  if (selfTicks <= ownerStart) return 'refused';
  // The kernel kept no evidence of the launcher link for this shape, so the
  // only question left is whether this process was the one the launcher created
  // this reservation for. The token answers exactly that and nothing else: it is
  // unguessable without having been handed over, it is minted per invocation so
  // it cannot be replayed from a neighbouring one, and it carries no authority
  // over any other record.
  if (!ownerTokensEqual(reservation.owner_token, env[RUNNER_OWNER_TOKEN_ENV])) return 'refused';
  return 'declared';
}

async function claimRunner(
  agentId: string,
  mode: 'new' | 'continue',
  generation: number,
  options: RunnerOptions,
): Promise<boolean> {
  let claimed = false;
  await updateMeta(agentId, (meta) => {
    if (deletePendingFlag(meta) !== false) return;
    const reservation = meta.runner_reservation;
    if (runnerReservationState(reservation) !== 'reserved') return;
    if (typeof reservation !== 'object' || reservation === null || Array.isArray(reservation)) return;
    const record = reservation as Record<string, unknown>;
    if (runnerGeneration(record.gen, 1) !== generation) return;
    if (runnerReservationMode(record) !== mode) return;
    // Board 197: a reservation is authority, and authority is claimed against
    // the identity that wrote it. Before this, a claim checked the
    // reservation's generation and mode and nothing else, so any process that
    // could name an agent id and a generation could consume any reservation
    // with that generation -- including one whose owner was alive and was
    // somebody else entirely. The check is pid plus start time against live
    // `/proc`, never a name.
    if (verifyReservationOwner(record, options.env ?? process.env) === 'refused') return;
    meta.runner_pid = process.pid;
    meta.runner_start_time = procStartTicks(process.pid);
    meta.runner_reservation = { ...record, state: 'claimed' };
    meta.active_runner = true;
    meta.state = 'running';
    claimed = true;
  }, options);
  return claimed;
}

async function claimPendingPrompt(agentId: string, prompt: string, options: RunnerOptions): Promise<boolean> {
  let claimed = false;
  await updateMeta(agentId, (meta) => {
    if (deletePendingFlag(meta) !== false || stopLikeOrMalformed(meta)) return;
    if (pendingPrompt(meta) !== prompt) return;
    meta.pending_prompt = null;
    claimed = true;
  }, options);
  if (!claimed) {
    await updateMeta(agentId, (meta) => setActiveRunner(meta, false), options);
  }
  return claimed;
}

async function reclaimOrStop(agentId: string, options: RunnerOptions): Promise<boolean> {
  let busy = false;
  await updateMeta(agentId, (meta) => {
    if (stopLikeOrMalformed(meta)) {
      setActiveRunner(meta, false);
      return;
    }
    const prompt = pendingPrompt(meta);
    const sequence = steerSequence(meta);
    const queue = steerQueue(meta, sequence);
    if (sequence === null || queue === null) {
      setActiveRunner(meta, false);
      return;
    }
    if (prompt !== null) {
      meta.active_runner = true;
      busy = true;
      return;
    }
    if (queue.length > 0) {
      // The drained continuation begins where the log ends right now, so its own
      // run scope excludes everything the interrupted invocation wrote.
      popSteerIntoPending(meta, Date.now() / 1000, { logOffset: logSize(agentId, options) });
      meta.active_runner = true;
      busy = true;
      return;
    }
    setActiveRunner(meta, false);
  }, options);
  return busy;
}

async function recordSpawned(
  agentId: string,
  pid: number,
  startTicks: number | null,
  invocationId: string,
  launchCwd: string,
  model: string,
  variant: string | null,
  options: RunnerOptions,
): Promise<boolean> {
  let accepted = false;
  await updateMeta(agentId, (meta) => {
    if (deletePendingFlag(meta) !== false || stopLikeOrMalformed(meta)) return;
    // Record only the variant this child actually ran. Variant-less models
    // must not inherit a stale 'low' from an earlier launch of another model.
    if (variant === null) delete meta.variant;
    else meta.variant = variant;
    recordObservedAgentModel(meta, model);
    // Board issue 178: the observation is written here, in the same durable
    // write that publishes the spawned process identity, and nowhere earlier.
    // Everything that can precede a spawn -- accepting the prompt, queueing a
    // steer, refusing to continue, refusing to launch -- reaches this point
    // without a child, so this write is the first and only moment at which a
    // value here can be true. A value is therefore never a directory some front
    // was merely going to enter.
    meta.invocation_cwd = launchCwd;
    meta.pid = pid;
    meta.pgid = pid;
    meta.start_time = startTicks;
    meta.invocation_id = invocationId;
    meta.runner_pid = process.pid;
    meta.runner_start_time = procStartTicks(process.pid);
    meta.started_at = Date.now() / 1000;
    meta.last_activity_at = Date.now() / 1000;
    meta.state = 'running';
    meta.finished_at = null;
    meta.exit_code = null;
    meta.exit_signal = null;
    meta.backend_error = null;
    // As in `beginInvocation`: a note an earlier invocation recorded stays on
    // the record until some invocation replaces it. Every field that would give
    // it a run to belong to is reset just above, so it cannot be read as this
    // spawn's outcome, and `meta.backend_error` being cleared here is what
    // stops `displayableAgentError` from re-deriving and quoting it against this
    // record. Board issue 167 owns the recording policy and resolved it as
    // persistence.
    meta.active_runner = true;
    accepted = true;
  }, options);
  return accepted;
}

// A rejected spawn falls into two classes that must not be confused.
//
// If recordSpawned returned false, a control path committed between the
// runner's read of the record and its write of it and that path already owns
// the durable record, so the runner writes nothing. This helper is not for that
// case and must never be called for it.
//
// If recordSpawned threw, no control path committed anything: the write failed,
// so the spawn was never published, and the runner is left holding a claim
// (active_runner true, runner_reservation claimed), a consumed prompt, a
// `running` state and no pid. The child has just been killed. Nothing owns a
// terminal record, and that is the leak this releases.
//
// The guard is the class A invariant expressed as a condition rather than as a
// separate code path: a stop-like record, a terminal state, or a published
// spawn identity all mean some other actor already decided how this invocation
// ends, and this write must not overrule it.
async function releaseUnrecordedSpawn(agentId: string, options: RunnerOptions): Promise<void> {
  await updateMeta(agentId, (meta) => {
    if (stopLikeOrMalformed(meta)) {
      setActiveRunner(meta, false);
      return;
    }
    if (meta.state !== 'running' || meta.pid !== null) return;
    finalizeTerminal(
      meta,
      'failed',
      Date.now() / 1000,
      null,
      null,
      'could not persist the spawned OpenCode process identity; the process was killed and never recorded',
    );
    setActiveRunner(meta, false);
  }, options);
}

async function finalizeInvocation(
  agentId: string,
  result: ChildResult,
  backendError: BackendError | null,
  options: RunnerOptions,
  oom: OomBracket | null,
  isContinue: boolean,
  tailExcerpt: string | null = null,
): Promise<void> {
  // Read outside the metadata callback: the callback runs under the state lock,
  // and it should be doing durable-state work, not file I/O against /sys and
  // /proc. A death is classified from the bracket, not from a live reading.
  const oomAfter = readOomCounters(options.capacity);
  await updateMeta(agentId, (meta) => {
    if (meta.state !== 'running') return;
    const intent = persistedControlField(meta, 'intent');
    const stopReason = persistedControlField(meta, 'stop_reason');
    if (intent.malformed || stopReason.malformed) return;
    const signal = signalNumber(result.signal);
    const code = result.code ?? (signal === null ? 1 : -signal);
    // Every operator intent that ends an invocation does so because *this*
    // runner sent a signal for it, and the flag is set in the same poll that
    // sends it. So the flag is the evidence for all three intents, and the
    // persisted intent is not: an intent can be recorded and then lose the race
    // to a host SIGKILL landing inside a poll interval, in which case the
    // intent says the operator asked for this death and the flag says nobody
    // did. Keying stop and kill off the intent alone therefore still recorded a
    // host OOM kill as a clean `stopped` or `killed` with a null backend_error,
    // which is the exact failure this classification exists to remove. A
    // reparented runner does not weaken this argument: the poll belongs to the
    // process that spawned the child, and a reparented runner polls the *next*
    // invocation, never the one that just died under this process.
    //
    // The flag is the delivery, not the attempt: `signalInvocation` refuses on
    // its invocation-identity checks and says so, and a refusal means this
    // runner never got a signal into the invocation. Reading the attempt as if
    // it were the delivery classified a refused-signal death as the operator's,
    // which under `stop` and `kill` intent is the silence board 167 is about.
    const operatorSignalDelivered = result.operatorSignalDelivered;
    // A watchdog-triggered SIGTERM is neither an external kill nor an
    // operator stop. childResult only sets livenessTriggered when the verified
    // invocation was actually signalled. Preserve its model-stall evidence.
    const externalSignalDeath = signal !== null && !operatorSignalDelivered && !result.livenessTriggered;
    let state: 'clearexit' | 'failed' | 'stopped' | 'killed';
    if (intent.value === 'stop') state = 'stopped';
    else if (intent.value === 'kill') state = 'killed';
    else if (signal !== null) state = operatorSignalDelivered ? 'stopped' : 'failed';
    else state = code === 0 ? 'clearexit' : 'failed';
    // The pending steer is left recorded even when the invocation died without
    // it taking effect: the operator did ask for it, and `error` below names the
    // death that actually ended the invocation.
    meta.stop_reason = intent.value;
    // An unsignalled death on a signal was killed from outside the agent. This
    // is classified on the signal and the absence of a signalled request,
    // deliberately independent of the resulting state, so that no path through
    // the state mapping above can leave an external kill recorded as a clean
    // terminal state with a null backend error.
    const death = externalSignalDeath
      ? classifySignalDeath({
        signal,
        isContinue,
        before: oom?.before ?? null,
        after: oomAfter,
        lifetimeSeconds: oom === null ? null : Date.now() / 1000 - oom.startedAt,
      })
      : null;
    // The watchdog signal is the EXCEPTION to the ordinary signal-death
    // rule: it deliberately interrupted a verified silent backend. Keep the
    // stall classification; an external kill still takes precedence otherwise.
    meta.backend_error = code === 0 || death !== null
      || (signal !== null && !result.livenessTriggered) ? death : backendError;
    // Board 159. A `failed` with no signal and a captured non-zero exit is the
    // backend saying it failed, and that record used to carry no reason at all:
    // `state failed`, `exit_code 1`, `backend_error null`, `error null`. It was
    // therefore indistinguishable, in durable state, from a record in which the
    // runtime lost the invocation before any exit status existed. The note names
    // which one this is, and it is only ever written for this path, so the
    // runtime-lost case keeps its own distinct wording from reconcileDeadMeta.
    //
    // A backend that *catches* the signal this runner sent and then exits
    // non-zero comes back from `close` as (code !== 0, signal === null) with
    // `operatorSignalled === true`, so the condition below matched an
    // operator-driven death too and recorded "the backend process exited
    // unsuccessfully" for a steer or stop the operator asked for, on a record
    // whose own `stop_reason` said the operator asked. `operatorSignalled` is
    // the runtime's evidence that it sent that signal itself, so it gates the
    // note: the same misattribution this note exists to remove, in the opposite
    // direction.
    //
    // That gate must not become a blanket either. `operatorSignalled` is set
    // before the send and regardless of whether it lands: `signalInvocation`
    // returns false when the durable identity no longer resolves or the
    // pid/start-time/marker checks fail against live `/proc`. In that case
    // nothing reaches the backend, the child keeps running and then dies on its
    // own, and suppressing the note would swallow an unexplained failure behind a
    // record that reads, field for field, like a delivered one. So the note is
    // withheld only when a signal was actually delivered, and otherwise it says
    // what was measured: the runtime did not deliver one.
    //
    // Board 167, second half. That withholding keys on the delivered-signal fact
    // and on nothing else. It used to also require `state === 'failed'`, which
    // is not a fact about this invocation at all -- it is one term of the state
    // mapping above, which honours the recorded intent -- so a refused `stop` or
    // `kill` produced `state stopped` / `state killed` with `error null` while
    // `backend_error.classification` said `unrecognized_backend_failure`: the
    // runtime knew the backend died, the operator signal was never delivered,
    // and the record claimed a clean operator stop and explained the failure
    // nowhere. The same evidence, the same delivery fact, a different terminal
    // state, and the reason disappeared with it.
    //
    // `code !== 0` and `signal === null` are kept: an invocation that exited
    // cleanly, or that died on a signal, has no unexplained non-signal exit to
    // account for, and a signal death is `death`'s subject above. What is left
    // is exactly "this invocation ended with a non-zero exit that nothing
    // explains, and no operator signal was delivered for it", which is the
    // shape the note describes.
    const note = death !== null
      ? describeSignalDeath(death) ?? undefined
      : result.livenessTriggered
        ? 'watchdog interrupted stalled backend: ' + (backendError?.classification ?? 'unknown')
        : code !== 0 && signal === null && !operatorSignalDelivered
          ? describeBackendDeath(backendError, tailExcerpt, result.operatorSignalled) ?? undefined
          : undefined;
    finalizeTerminal(meta, state, Date.now() / 1000, code, signal, note);
  }, options);
}

async function rememberFreshSession(agentId: string, options: RunnerOptions): Promise<void> {
  const meta = readMeta(agentId, options);
  if (meta === null || persistedNativeSessionId(meta) !== null) return;
  // Board 186: the probe must be given the same database the invocation was
  // given, or it asks the shared OpenCode database about a session the isolated
  // invocation wrote somewhere else and answers `null` for a session that
  // exists.
  const sessionId = discoverSessionId(agentId, { ...options.env, ...opencodeBackendEnv(meta, options) }, requiredAgentCwd(meta));
  if (sessionId === null) return;
  await updateMeta(agentId, (current) => {
    if (current.native_session_id === null) {
      current.native_session_id = sessionId;
    }
  }, options);
}

interface LaunchAuthorization {
  allowed: boolean;
  reason: string | null;
}

/**
 * The launch gate, re-decided at the only place a launch can happen.
 *
 * The capability gate the CLI applies at acceptance time (`requireInvocationCwdCapability`
 * in `packages/cli`) is an acceptance-time decision about a *declaration*: at
 * that moment nothing has been spawned, so a refusal writes nothing and costs
 * nothing. Board 197 is that the decision was never taken again afterwards. The
 * spawn path read the record, built a command from the declared directory and
 * called `spawn`, so a reservation accepted while the capability held could be
 * launched after it was withdrawn, and the backend ran in a directory whose
 * invocation-cwd capability no backend had answered for. Reproduced on this head:
 * with `ANTONINA_TEST_BACKEND_NO_INVOCATION_CWD=1` and a hand-written
 * reservation, `_runner` exited 0 and recorded `state clearexit` with
 * `invocation_cwd` set.
 *
 * So the acceptance-time answer is not trusted to survive: it is re-decided
 * here, from the same `backendCapabilities`/`honoursInvocationCwd` pair, and
 * `honoursInvocationCwd` fails closed on anything it does not recognise. What
 * spawn will accept is therefore not "a reservation once passed this gate" but
 * "the backend can still honour the directory this launch names, decided at the
 * moment of the spawn".
 *
 * The gate reads no durable record, and that is deliberate. Ownership of the
 * launch is already a durable fact re-verified at the only write that publishes
 * a spawned process (`recordSpawned`), whose rejection kills the process group
 * and leaves the control path's record whole; adding a second read here would
 * move the window in which a stop between the runner's read and its write is
 * observed, and would make this gate a second, weaker copy of an invariant that
 * is already enforced where it can be enforced atomically. This gate covers the
 * one thing the durable write cannot: the capability answer, which is not in
 * the record at all.
 */
async function authorizeLaunch(options: RunnerOptions): Promise<LaunchAuthorization> {
  const refused = (reason: string): LaunchAuthorization => ({ allowed: false, reason });
  if (!honoursInvocationCwd(backendCapabilities({ ...process.env, ...options.env }))) {
    return refused(
      'the configured backend cannot run this invocation in the declared working directory; refusing to spawn',
    );
  }
  // A runner that cannot name its own process in `/proc` cannot be the owner of
  // anything it then writes, so it does not get to launch.
  if ((options.selfStartTicks ?? procStartTicks)(process.pid) === null) {
    return refused('this runner cannot establish its own process identity; refusing to spawn');
  }
  return { allowed: true, reason: null };
}

async function runInvocation(
  agentId: string,
  prompt: string,
  isContinue: boolean,
  generation: number,
  options: RunnerOptions,
): Promise<boolean> {
  const meta = readMeta(agentId, options);
  if (meta === null) return false;
  // A file/stdin prompt must never come back out through argv or the
  // environment, whatever its size. Large inline prompts use the same pipe.
  const viaStdin = persistedPromptTransport(meta) === 'stdin'
    || Buffer.byteLength(prompt, 'utf8') > INLINE_PROMPT_LIMIT_BYTES;
  let stdinPrompt = prompt;
  let command: string[] | null;
  // Resolved once, from this one snapshot of the record, and then used for both
  // `spawn({cwd})`, `PWD`, and the observation written below. It is the
  // declaration (`cwd`) and never the observation (`invocation_cwd`): a value is
  // recorded only once a child exists, so launching from the declaration is what
  // keeps the observation an observation.
  let launchCwd: string;
  try {
    launchCwd = requiredAgentCwd(meta);
    // The same database the invocation will be spawned with, because
    // `buildAgentCommand` may itself probe for the session to continue.
    // Limits other agents on this host have already hit apply to this one
    // too: select against a view that includes the shared cooldowns.
    command = buildAgentCommand(withSharedModelCooldowns(meta, sharedModelCooldowns(options)), prompt, isContinue,
      { ...options.env, ...opencodeBackendEnv(meta, options) },
      new Set(), options.env, sharedUnreliableModels(options), viaStdin);
  } catch (error) {
    // A durable record the backend cannot be launched from -- an undeclared
    // working directory, a malformed one -- is a failed invocation with a
    // stated reason. Letting it escape would leave the runner holding a
    // reservation it never discharges.
    const reason = error instanceof Error ? error.message : String(error);
    await updateMeta(agentId, (current) => {
      finalizeTerminal(current, 'failed', Date.now() / 1000, null, null, reason);
      setActiveRunner(current, false);
    }, options);
    return false;
  }
  if (command === null) {
    await updateMeta(agentId, (current) => {
      finalizeTerminal(current, 'failed', Date.now() / 1000, null, null, 'cannot continue: underlying session not available');
      setActiveRunner(current, false);
    }, options);
    return false;
  }
  if (!await claimPendingPrompt(agentId, prompt, options)) return false;

  // A directory that no longer exists produces no pid and no spawn error, and
  // the recorded reason would otherwise be `OpenCode process had no pid` with
  // exit 127 -- a note that does not name the real cause at all. This is the
  // launch-time half of the check the CLI also performs at acceptance: a
  // directory can disappear in between, and an accepted prompt must still end
  // with a named reason.
  if (!statSync(launchCwd, { throwIfNoEntry: false })?.isDirectory()) {
    await updateMeta(agentId, (current) => {
      finalizeTerminal(
        current,
        'failed',
        Date.now() / 1000,
        null,
        null,
        `${LAUNCH_DIRECTORY_MISSING}: ${launchCwd}`,
      );
      setActiveRunner(current, false);
    }, options);
    return false;
  }

  let attempt = 0;
  let retryAsContinue = isContinue;
  let activeModel = commandModel(command);
  // Never recycle an exhausted candidate within the same accepted prompt.
  // The random all-transient pool must not create an infinite switch loop.
  const failedModelsThisRun = new Set<string>();
  while (true) {
    // Inside the loop, not above it: a retry is a launch too, so every spawn
    // this invocation can perform is decided by the same gate against the
    // record as it stands at that moment. A refusal is a failed invocation with
    // a stated reason, exactly like the refusals above it, so the accepted
    // prompt is never left pending behind a front that will not run it.
    // All candidates may have recent transient errors. Allow another try,
    // but stagger retries across agents instead of hammering an outage.
    if (modelSoftPenaltySeconds(readMeta(agentId, options) ?? meta, activeModel) > 0) {
      const waiting = await waitForRecovery(agentId, 1_000 + randomInt(0, 2_000), options);
      if (waiting === 'stop') return false;
      if (waiting === 'steer') return true;
    }
    const authorization = await authorizeLaunch(options);
    if (!authorization.allowed) {
      await updateMeta(agentId, (current) => {
        finalizeTerminal(current, 'failed', Date.now() / 1000, null, null, authorization.reason!);
        setActiveRunner(current, false);
      }, options);
      return false;
    }
    await updateMeta(agentId, (current) => {
      if (current.state !== 'running') return;
      recordAgentModel(current, activeModel);
    }, options);
    // Initialize the shared service using UNMARKED environment.
    // The marked CLI connects to this already-running background server.
    try {
      // Automatic service discovery carries the V2 service's local password.
      // Explicit --server would require OPENCODE_PASSWORD, so rely on the
      // already-running, independently initialized host service.
      ensureHostV2Service(
        command[0]!,
        { ...options.env, ...opencodeBackendEnv(meta, options) },
        launchCwd,
      );
    } catch (error) {
      await updateMeta(agentId, (current) => {
        finalizeTerminal(current, 'failed', Date.now() / 1000, 127, null, String(error));
        setActiveRunner(current, false);
      }, options);
      return false;
    }
    const invocationId = randomBytes(16).toString('hex');
    const logFile = logPath(agentId, options);
    const fd = openSync(logFile, 'a', 0o600);
    const invocationLogStart = fstatSync(fd).size;
    const oom: OomBracket = { before: readOomCounters(options.capacity), startedAt: Date.now() / 1000 };
    const env: Record<string, string | undefined> = {
      ...process.env,
      ...options.env,
      ANTONINA_AGENT_ID: agentId,
      ANTONINA_INVOCATION_ID: invocationId,
      ...(viaStdin ? {} : { ANTONINA_PROMPT: prompt }),
      NO_COLOR: '1',
      // Pin every agent client to Antonina's one host-level V2 service and
      // database, regardless of the runner's inherited OpenCode environment.
      ...opencodeBackendEnv(meta, options),
    };
    // Board 197: the owner token authorises *this runner's claim on this
    // reservation* and nothing else. It is stripped from the backend's
    // environment, so the secret that decides the claim is not also handed to
    // every process the backend goes on to spawn -- a descendant has no business
    // holding authority over the claim, and `/proc/<pid>/environ` is readable by
    // anything running as this user. Deleting the key rather than blanking it
    // means an inherited copy cannot be reintroduced by a later spread.
    delete env[RUNNER_OWNER_TOKEN_ENV];
    if (viaStdin) delete env.ANTONINA_PROMPT;
    // V2's noninteractive CLI resolves the project from inherited PWD before
    // process.cwd(). A spawned child's cwd alone is not sufficient: a stale PWD
    // would silently write the session into the orchestrator's project.
    env.PWD = launchCwd;
    let child: ChildProcess;
    try {
      child = spawn(command[0]!, command.slice(1), {
        cwd: launchCwd,
        env,
        detached: true,
        stdio: [viaStdin ? 'pipe' : 'ignore', fd, fd],
      });
      if (viaStdin && child.stdin !== null) {
        // A backend that exits before reading its input turns the pipe into
        // EPIPE; that is its outcome to report, not a runner crash.
        child.stdin.on('error', () => undefined);
        child.stdin.end(stdinPrompt, 'utf8');
      }
    } catch (error) {
      closeSync(fd);
      await updateMeta(agentId, (current) => {
        finalizeTerminal(current, 'failed', Date.now() / 1000, 127, null, String(error));
        setActiveRunner(current, false);
      }, options);
      return false;
    }
    closeSync(fd);
    // JSONL session identifiers are observed before tools can run. Persist
    // them while the backend lives, rather than relying on a later probe.
    const sessionReader = retryAsContinue ? null : new SessionCheckpointReader(logFile, invocationLogStart);
    let checkpointId: string | null = null;
    let checkpointWrite = Promise.resolve();
    let checkpointFailure: unknown = null;
    const checkpointSession = (): void => {
      if (sessionReader === null || checkpointId !== null) return;
      let id: string | null;
      try { id = sessionReader.scan(); } catch { return; }
      if (id === null) return;
      checkpointId = id;
      checkpointWrite = checkpointWrite.then(async () => {
        await updateMeta(agentId, (current) => {
          if (current.state !== 'running' || deletePendingFlag(current) !== false) return;
          if (current.native_session_id === null) current.native_session_id = id;
        }, options);
      }).catch((error: unknown) => { checkpointFailure = error; });
    };
    const pid = child.pid;
    if (pid === undefined) {
      await updateMeta(agentId, (current) => {
        finalizeTerminal(current, 'failed', Date.now() / 1000, 127, null, 'OpenCode process had no pid');
        setActiveRunner(current, false);
      }, options);
      return false;
    }
    const startTicks = (options.childStartTicks ?? procStartTicks)(pid);
    const activity = new InvocationActivity(logFile, invocationLogStart);
    const livenessState: { observation: LivenessObservation | null } = { observation: null };
    let reportedUnsafeSilence = false;
    let lastSessionProbeAt = 0;
    const stallCandidate = (current: AgentMetadata): boolean => {
      if (startTicks === null || current.pid !== pid || current.start_time !== startTicks
        || current.invocation_id !== invocationId || current.state !== 'running') return false;
      const now = Date.now();
      let observation = activity.observe(
        pid, startTicks, now,
        options.modelStepSilenceMs ?? MODEL_STEP_SILENCE_MS,
        options.backendErrorGraceMs ?? BACKEND_ERROR_GRACE_MS,
      );
      const session = persistedNativeSessionId(current);
      // The general eight-minute watchdog is unchanged. Only a still
      // unanswered first step may recover sooner, and only when independent
      // recent fleet evidence and a healthy eligible alternative agree.
      if (observation.diagnosis === 'progressing_or_uncertain' && observation.processState === 'S'
        && session !== null && activity.unansweredFirstStep(session, now, options.firstStepSilenceMs)) {
        try {
          const modelEnv = options.env ?? opencodeBackendEnv(current, options);
          const shared = sharedModelCooldowns(options, now / 1000);
          if (healthyAlternativeForEarlyRecovery(
            withSharedModelCooldowns(current, shared, now / 1000), activeModel, modelEnv, now / 1000,
            failedModelsThisRun, sharedUnreliableModels(options, now / 1000),
          ) && processTreeActivity(pid, startTicks) === 'clear') {
            observation = { ...observation, diagnosis: 'model_step_silent' };
          }
        } catch { /* Optional fleet evidence must never break ordinary recovery. */ }
      }
      const verified = observation.diagnosis === 'model_step_silent'
        || observation.diagnosis === 'startup_silent'
        || observation.diagnosis === 'step_finished_silent'
        || observation.diagnosis === 'backend_error_silent';
      const checkpointed = persistedNativeSessionId(current) !== null;
      // A first request can create a session in the shared OpenCode V2 database without
      // emitting a JSONL event. Recover the session, not the original prompt.
      if (verified && !checkpointed && Date.now() - lastSessionProbeAt >= 30_000) {
        lastSessionProbeAt = Date.now();
        let recovered: string | null = null;
        try {
          recovered = discoverSessionId(agentId,
            { ...process.env, ...options.env, ...opencodeBackendEnv(current, options) },
            requiredAgentCwd(current));
        } catch { /* A failed probe never authorizes replay. */ }
        if (recovered !== null) {
          const session = recovered;
          void updateMeta(agentId, (record) => {
            if (record.state === 'running' && record.invocation_id === invocationId
                && record.native_session_id === null) record.native_session_id = session;
          }, options).catch(() => undefined);
        }
      }
      // A provider credential/billing rejection is not evidence that another
      // model under the same provider can work. Fail over only to a separately
      // eligible provider, never on authentication/billing failure alone.
      const providerFailure = observation.backendFailure === 'backend_authentication_failed'
        || observation.backendFailure === 'backend_billing_required';
      const eligible = !providerFailure || safeAlternativeModel(
        current, activeModel, { ...process.env, ...options.env },
        Date.now() / 1000, failedModelsThisRun, observation.backendFailure,
      );
      // A completed tool can be reported after it exits. During a long
      // compiler/build the stream still says step_start and looks like a
      // frozen model. Never signal while a live child process exists, or
      // while /proc cannot reliably account for children.
      const processTree = verified ? processTreeActivity(pid, startTicks) : 'clear';
      if (verified && checkpointed && eligible && processTree === 'clear') {
        // Once the session is durable, terminate a verified hung backend even
        // without a fallback. The caller resumes on an eligible model, or
        // finalizes a visible failure without replaying unknown tool effects.
        // An uncheckpointed invocation must not be blindly replayed.
        livenessState.observation = observation;
        return true;
      }
      if ((verified || observation.diagnosis === 'unverifiable_silent'
        || observation.diagnosis === 'tool_running_silent'
        || observation.diagnosis === 'host_io_blocked') && !reportedUnsafeSilence) {
        reportedUnsafeSilence = true;
        const reason = processTree === 'active'
          ? 'active subprocess (possibly an unreported tool); recovery withheld'
          : processTree === 'unverifiable'
            ? 'unable to verify subprocess tree; recovery withheld'
          : !checkpointed && verified
            ? 'no durable OpenCode session available for safe recovery'
          : !eligible && providerFailure
            ? 'provider authentication or billing failure; no eligible distinct provider'
          : observation.diagnosis === 'tool_running_silent'
            ? 'tool execution has not reported completion'
            : observation.diagnosis === 'host_io_blocked'
              ? 'kernel I/O blocked'
              : 'output cannot establish a safe model boundary';
        // Keep the process alive when recovery cannot be proven safe, but
        // never hide an indefinitely silent invocation as healthy.
        void updateMeta(agentId, (record) => {
          if (record.state === 'running' && record.invocation_id === invocationId) {
            record.error = 'watchdog: ' + observation.diagnosis + '; ' + reason;
          }
        }, options).catch(() => undefined);
      }
      return false;
    };
    const resultPromise = childResult(child, agentId, options, checkpointSession, stallCandidate);

    let result: ChildResult;
    if (startTicks === null) {
      const quick = await Promise.race([
        resultPromise.then((value) => ({ done: true as const, value })),
        new Promise<{ done: false }>((resolve) => setTimeout(() => resolve({ done: false }), 25)),
      ]);
      if (quick.done) {
        // The backend finished before /proc identity could be captured. There
        // is no live process left to control, so finalize the observed result
        // without persisting a partial identity.
        //
        // The observation is still recorded, because the child *was* spawned and
        // did run in `launchCwd`; only its process identity went unrecorded.
        // `recordSpawned` is the normal home for that write and is unreachable
        // here, so this is the one other place a front can be shown to have run
        // somewhere. Leaving it out would make `ran in:` wrong in the opposite
        // direction -- "never ran" for a front that ran.
        await updateMeta(agentId, (current) => {
          // The same ownership guard `recordSpawned` and
          // `releaseUnrecordedSpawn` apply: a stop-like record means some other
          // actor already decided how this invocation ends, and a runner that
          // has lost the record must not add a durable write to it.
          if (deletePendingFlag(current) !== false || stopLikeOrMalformed(current)) return;
          recordObservedAgentModel(current, activeModel);
          current.invocation_cwd = launchCwd;
        }, options);
        result = quick.value;
      } else {
        // A still-running process without durable identity cannot safely be
        // managed. Kill the process group and fail this accepted invocation.
        try { process.kill(-pid, 'SIGKILL'); } catch {}
        result = await resultPromise;
        const signal = signalNumber(result.signal);
        const code = result.code ?? (signal === null ? 1 : -signal);
        await updateMeta(agentId, (current) => {
          finalizeTerminal(
            current,
            'failed',
            Date.now() / 1000,
            code,
            signal,
            'could not establish canonical OpenCode process identity',
          );
          setActiveRunner(current, false);
        }, options);
        return false;
      }
    } else {
      let accepted: boolean;
      try {
        accepted = await recordSpawned(agentId, pid, startTicks, invocationId, launchCwd, activeModel, commandVariant(command), options);
      } catch (error) {
        try { process.kill(-pid, 'SIGKILL'); } catch {}
        await resultPromise.catch(() => undefined);
        // The store failure still reaches the caller: a spawn that could not be
        // recorded is not a clean return. But the record must not be left
        // claiming a running invocation whose process no longer exists, so make
        // the release attempt first. It is best effort by construction, because
        // the same failing write may still be failing, and a release write that
        // throws must not replace the real diagnosis with the release's.
        try {
          await releaseUnrecordedSpawn(agentId, options);
        } catch {}
        throw error;
      }
      if (!accepted) {
        try { process.kill(-pid, 'SIGKILL'); } catch {}
        await resultPromise.catch(() => undefined);
        return false;
      }
      result = await resultPromise;
    }

    // The backend leader may be gone while commands it launched survive in
    // different process groups. Reap by the unique inherited invocation
    // markers before retrying or finalizing this invocation.
    signalMarkedInvocationProcesses(agentId, invocationId, 'SIGKILL');
    checkpointSession();
    await checkpointWrite;
    if (checkpointFailure !== null) throw checkpointFailure;

    // A dead CLI front does NOT imply a dead V2 server-side agent loop.
    // Abort only this session before retrying, reconciling or finalizing.
    if (result.signal !== null || result.operatorSignalled || result.livenessTriggered) {
      const latest = readMeta(agentId, options);
      if (latest !== null) interruptBackendSession(
        latest, { ...options.env, ...opencodeBackendEnv(latest, options) },
      );
    }

    const signal = signalNumber(result.signal);
    const code = result.code ?? (signal === null ? 1 : -signal);
    const stalled = result.livenessTriggered && !result.operatorSignalled
      && !(result.code === 0 && result.signal === null);
    // A signal sent by our liveness detector is *not* an external signal
    // death. Prefer its isolated, authoritative top-level APIError diagnosis
    // over scanning arbitrary earlier tool text in the invocation log.
    const livenessClassification = stalled && livenessState.observation?.diagnosis === 'backend_error_silent'
      ? livenessState.observation.backendFailure : null;
    const backendError: BackendError | null = stalled
      ? {
        classification: livenessClassification ?? 'model_step_stalled',
        provider: null, model: activeModel,
        request_boundary: retryAsContinue ? 'continuation' : 'fresh_session',
        reference: null, transient: true, automatic_retry_safe: false,
        fresh_session_useful: retryAsContinue ? null : true,
        backend_scope: livenessClassification === 'backend_authentication_failed'
          || livenessClassification === 'backend_billing_required' ? 'provider' : 'model',
        diagnostic_bytes: 0,
      }
      : classifyBackendFailure(logFile, invocationLogStart, code, retryAsContinue);
    if (backendError !== null && backendError.classification !== 'external_signal_kill') {
      backendError.model = activeModel;
      if (backendError.classification === 'backend_authentication_failed'
        || backendError.classification === 'backend_billing_required') {
        backendError.backend_scope = 'provider';
      }
    }

    // automatic_retry_safe is the authority for literal request replay, not
    // for a separate reconciliation turn. This path always changes the prompt
    // and preserves the native session when a checkpoint exists.
    // Preserve the existing fault-injection seam: a test can explicitly
    // refuse a retry or change capabilities between attempts. Production
    // leaves it unset and always uses the bounded recovery policy below.
    const injectedDelay = options.retryDelayMs?.(attempt);
    const failoverReason = options.retryDelayMs !== undefined && injectedDelay === null
      ? null
      : stalled
        ? recoverableModelFailure(backendError) ?? 'transient_backend'
        : result.signal === null && !result.operatorSignalled
          ? recoverableModelFailure(backendError) : null;
    if (failoverReason !== null) {
      const failedAt = Date.now() / 1000;
      // The provider's own retry-after outranks every built-in default. A
      // rate limit used to mean ninety seconds whatever the provider said.
      const attestedSeconds = failoverReason === 'quota_exhausted' || failoverReason === 'rate_limited'
        ? providerCooldownSeconds(logFile, invocationLogStart) : null;
      const silentStall = stalled && livenessClassification === null;
      const providerEvent = invocationProviderError(logFile, invocationLogStart);
      const routedOutage = failoverReason === 'model_unavailable' && isUpstreamModelUnavailable(providerEvent);
      const oauthOutage = failoverReason === 'provider_authentication_failed' && isAmbiguousProviderAuth(providerEvent);
      const cooldownSeconds = routedOutage || oauthOutage ? MODEL_COOLDOWN_SECONDS
        : failoverReason === 'quota_exhausted'
        ? attestedSeconds ?? quotaResetDelaySeconds(logFile, invocationLogStart, failedAt) ?? MODEL_COOLDOWN_SECONDS
        : failoverReason === 'rate_limited' && attestedSeconds !== null
          ? Math.max(attestedSeconds, RATE_LIMIT_BACKOFF_SECONDS)
          : (silentStall && failoverReason === 'transient_backend'
            ? STALLED_MODEL_COOLDOWN_SECONDS : modelCooldownSeconds(failoverReason)) +
            (failoverReason === 'transient_backend' || failoverReason === 'rate_limited'
              ? randomInt(0, 30) : 0);
      // A quota or rate limit belongs to the account. Tell the rest of the
      // host, so other agents do not each spend a request rediscovering it.
      if (failoverReason === 'quota_exhausted' || (failoverReason === 'rate_limited' && attestedSeconds !== null)
          || routedOutage || oauthOutage) {
        try {
          if (oauthOutage) {
            const provider = activeModel.split('/')[0];
            for (const entry of configuredModels({ ...process.env, ...options.env })) {
              if (entry.model.split('/')[0] === provider) {
                recordSharedModelCooldown(agentId, entry.model, 'provider_authentication_failed',
                  failedAt + cooldownSeconds, options, failedAt);
              }
            }
          } else if (failoverReason === 'quota_exhausted' || failoverReason === 'rate_limited'
              || failoverReason === 'model_unavailable') {
            recordSharedModelCooldown(agentId, activeModel, failoverReason, failedAt + cooldownSeconds, options, failedAt);
          }
        } catch (error) {
          // Advisory, like shared model health: the per-agent cooldown below stands.
          console.error('Antonina could not persist a shared model cooldown:', error);
        }
      }
      failedModelsThisRun.add(activeModel);
      if (!retryAsContinue) await rememberFreshSession(agentId, options);
      await updateMeta(agentId, (current) => {
        if (current.state !== 'running') return;
        if (failoverReason === 'provider_authentication_failed'
            || failoverReason === 'provider_billing_required') {
          excludeAgentProvider(current, activeModel,
            configuredModels({ ...process.env, ...options.env }), failoverReason, failedAt, cooldownSeconds);
        } else {
          coolDownAgentModel(current, activeModel, failoverReason, failedAt, cooldownSeconds);
        }
        current.backend_error = backendError;
        current.error = 'recovering from ' + (backendError?.classification ?? 'backend failure')
          + '; reconciling uncertain effects, failed attempts=' + (attempt + 1);
        current.last_activity_at = Date.now() / 1000;
      }, options);
      const verifiedStall = stalled && livenessState.observation !== null
        && livenessState.observation.diagnosis !== 'backend_error_silent';
      if (backendError?.classification === 'unrecognized_backend_failure' || verifiedStall) {
        try {
          recordUnrecognizedBackendFailure(agentId, activeModel, options);
        } catch (error) {
          // Fleet-wide observation is advisory; the per-agent switch remains safe.
          console.error('Antonina could not persist shared model-health evidence:', error);
        }
      }
      await settlePreviousInvocation(agentId, invocationId);
      const effectiveEnv = { ...process.env, ...options.env };
      let nextCommand: string[] | null = null;
      let nextPrompt = prompt;
      let nextIsContinue = false;
      while (true) {
        const latest = readMeta(agentId, options);
        if (latest === null || latest.state !== 'running') return false;
        const backendEnv = { ...effectiveEnv, ...opencodeBackendEnv(latest, options) };
        const existingSession = retryAsContinue || persistedNativeSessionId(latest) !== null;
        const selectable = withSharedModelCooldowns(latest, sharedModelCooldowns(options));
        try {
          nextPrompt = reconciliationPrompt(prompt, existingSession);
          nextCommand = buildAgentCommand(
            selectable, nextPrompt, existingSession, backendEnv, failedModelsThisRun,
            options.env, sharedUnreliableModels(options), viaStdin,
          );
          nextIsContinue = existingSession && nextCommand !== null;
          if (nextCommand === null) {
            nextPrompt = reconciliationPrompt(prompt, false);
            nextCommand = buildAgentCommand(
              selectable, nextPrompt, false, backendEnv, failedModelsThisRun,
              options.env, sharedUnreliableModels(options), viaStdin,
            );
            nextIsContinue = false;
          }
        } catch (error) {
          // Exhaustion is a scheduling observation; malformed configuration,
          // cwd or metadata is a real launch error and must NOT turn into an
          // immortal "running" reservation hidden behind retry backoff.
          if (!(error instanceof Error)
              || !error.message.startsWith('No eligible configured model:')) {
            const reason = error instanceof Error ? error.message : String(error);
            await updateMeta(agentId, (current) => {
              if (current.state !== 'running') return;
              finalizeTerminal(current, 'failed', Date.now() / 1000, null, null,
                'cannot plan safe backend recovery: ' + reason.slice(0, 250));
              setActiveRunner(current, false);
            }, options);
            return false;
          }
          nextCommand = null;
        }
        if (nextCommand !== null) break;
        if (failedModelsThisRun.size > 0) {
          // Every non-hard model had a chance this round. Start a new round;
          // the soft-failure lottery is deliberately never a hard exclusion.
          failedModelsThisRun.clear();
          continue;
        }
        const delay = nextModelRecheckMs(selectable, effectiveEnv);
        if (delay === null) break; // only hard exclusions remain
        await updateMeta(agentId, (current) => {
          if (current.state !== 'running') return;
          current.error = 'recovering from ' + (backendError?.classification ?? 'backend failure')
            + '; awaiting eligible model after cooldown (stop/steer available)';
        }, options);
        const control = await waitForRecovery(agentId, delay, options);
        if (control === 'stop') return false;
        if (control === 'steer') return true;
      }
      if (nextCommand !== null) {
        // Recovery planning (including a fault-injection callback) may have
        // changed backend capabilities. Refuse immediately if withdrawn, and
        // let the loop's spawn-time gate check once more after the backoff.
        const retryAuthorization = await authorizeLaunch(options);
        if (!retryAuthorization.allowed) {
          await updateMeta(agentId, (current) => {
            if (current.state !== 'running') return;
            finalizeTerminal(current, 'failed', Date.now() / 1000, null, null, retryAuthorization.reason!);
            setActiveRunner(current, false);
          }, options);
          return false;
        }
        const control = await waitForRecovery(agentId, injectedDelay ?? recoveryDelayMs(attempt), options);
        if (control === 'stop') return false;
        if (control === 'steer') return true;
        command = nextCommand;
        stdinPrompt = nextPrompt;
        activeModel = commandModel(nextCommand);
        retryAsContinue = nextIsContinue;
        attempt += 1;
        continue;
      }
      // Hard, unresolvable exclusions only: terminal with truthful diagnosis.
    }

    // A fresh OpenCode invocation may create its session before a steer/stop
    // interrupts it. Preserve that session whenever it can be discovered so
    // queued steering continues the same native conversation.
    if (!retryAsContinue) await rememberFreshSession(agentId, options);
    // Only read for a note: a successful exit and a signalled death both ignore
    // it, so the file is not read on the paths where nothing is written.
    const tailExcerpt = code !== 0 && result.signal === null ? lastLogLineExcerpt(logFile, invocationLogStart) : null;
    await finalizeInvocation(agentId, result, backendError, options, oom, retryAsContinue, tailExcerpt);
    if (code === 0 && attempt > 0) {
      await updateMeta(agentId, (current) => {
        if (typeof current.error === 'string' && current.error.startsWith('recovering from ')) current.error = null;
      }, options);
    }
    return true;
  }
}

export async function runManagedRunner(
  agentId: string,
  mode: 'new' | 'continue',
  generation: number,
  options: RunnerOptions = {},
): Promise<void> {
  if (!await claimRunner(agentId, mode, generation, options)) return;
  let isContinue = mode === 'continue';
  while (true) {
    const meta = readMeta(agentId, options);
    if (meta === null || deletePendingFlag(meta) !== false || activeRunnerFlag(meta) !== true) return;
    const prompt = pendingPrompt(meta);
    if (prompt === null) {
      if (await reclaimOrStop(agentId, options)) continue;
      return;
    }
    if (!await runInvocation(agentId, prompt, isContinue, generation, options)) return;
    isContinue = true;
    if (!await reclaimOrStop(agentId, options)) return;
  }
}
