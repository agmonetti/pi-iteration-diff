import { createHash, randomUUID } from "node:crypto";
import { captureSnapshot, type CaptureLimits } from "../snapshots/capture.js";
import { compareSnapshots, type NetDelta, type Snapshot } from "../snapshots/model.js";

export interface CaptureScope { readonly sessionId: string; readonly root: string }
export interface WindowId extends CaptureScope { readonly runtimeEpoch: string; readonly sequence: number }
export interface CapturedWindow {
  readonly id: WindowId;
  readonly attribution: "individual" | "grouped" | "unverified";
  readonly status: "complete" | "partial" | "cancelled" | "failed";
  readonly inputCount: number;
  readonly before: Snapshot;
  readonly after: Snapshot;
  readonly delta: NetDelta;
}
export type CaptureState =
  | { readonly state: "unavailable"; readonly reason: string; readonly window?: CapturedWindow }
  | { readonly state: "capturing"; readonly id: WindowId }
  | { readonly state: "individual"; readonly window: CapturedWindow };

const MAX_HISTORY = 10;

type Capture = (root: string, signal: AbortSignal) => Promise<Snapshot>;
interface Candidate {
  readonly abort: AbortController;
  readonly baseline: Promise<Snapshot>;
  readonly fingerprint?: string;
  readonly interactive: boolean;
  grouped: boolean;
  inputs: number;
}
interface Active extends Candidate {
  readonly id: WindowId;
  readonly expected?: string;
  unverified: boolean;
  users: number;
  outcome: "completed" | "aborted" | "error";
  closing: boolean;
}

export function inputFingerprint(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** No Pi/UI imports. Single observable window + bounded per-scope history; never per-turn or tool-based. */
export class IterationCapture {
  private readonly runtimeEpoch = randomUUID();
  private sequence = 0;
  private currentScope?: CaptureScope;
  private candidate?: Candidate;
  private active?: Active;
  private current: CaptureState = { state: "unavailable", reason: "no-capture" };
  private windows: CapturedWindow[] = [];
  private readonly capture: Capture;

  /** `limits` may be resolved per root at each capture, e.g. for per-repository opt-in includes. */
  constructor(limits: Partial<CaptureLimits> | ((root: string) => Partial<CaptureLimits>) = {}, capture?: Capture) {
    const resolve = typeof limits === "function" ? limits : (): Partial<CaptureLimits> => limits;
    const backend = capture ?? ((root: string, signal: AbortSignal) => captureSnapshot(root, resolve(root), signal));
    let pending = Promise.resolve();
    this.capture = (root, signal) => {
      const job = pending.then(() => { signal.throwIfAborted(); return backend(root, signal); });
      pending = job.then(() => undefined, () => undefined);
      return job;
    };
  }

  get state(): CaptureState { return this.current; }
  get scope(): CaptureScope | undefined { return this.currentScope; }
  /** Bounded in-memory history of completed windows in the active scope (newest first). */
  get history(): readonly CapturedWindow[] { return this.windows; }

  /** Synchronous invalidation must precede any asynchronous session/root resolution. */
  invalidate(reason = "scope-invalidated"): void {
    this.candidate?.abort.abort();
    this.active?.abort.abort();
    this.candidate = undefined;
    this.active = undefined;
    this.currentScope = undefined;
    this.windows = [];
    this.current = { state: "unavailable", reason };
  }

  setScope(scope: CaptureScope): void {
    if (scope.sessionId === this.currentScope?.sessionId && scope.root === this.currentScope.root) return;
    this.invalidate();
    this.currentScope = scope;
  }

  private start(fingerprint?: string, interactive = false): Candidate | undefined {
    if (!this.currentScope) return;
    const root = this.currentScope.root;
    const abort = new AbortController();
    const baseline = this.capture(root, abort.signal).catch((): Snapshot => ({ root, startedAt: Date.now(), finishedAt: Date.now(),
      files: new Map(), omitted: new Map(), enumerationComplete: false, bytes: 0, issues: ["capture-failed"] }));
    return { abort, baseline, fingerprint, interactive, grouped: false, inputs: 1 };
  }

  async input(text: string, idle: boolean, source: "interactive" | "rpc" | "extension", streaming: boolean, _hasImages = false): Promise<void> {
    if (this.active) { this.active.grouped = true; this.active.inputs++; return; }
    if (this.candidate && (!idle || streaming)) { this.candidate.grouped = true; this.candidate.inputs++; return; }
    this.candidate?.abort.abort();
    // Release the previous result before allocating another endpoint pair; consumed inputs publish nothing.
    this.current = { state: "unavailable", reason: "input-not-confirmed" };
    const interactive = idle && !streaming && source !== "extension";
    const candidate = this.start(interactive ? inputFingerprint(text) : undefined, interactive);
    this.candidate = candidate;
    if (candidate) await candidate.baseline;
  }

  async beforeStart(prompt?: string): Promise<void> {
    if (!this.currentScope) return;
    if (this.active) { this.active.grouped = true; return; }
    const fingerprint = prompt === undefined ? undefined : inputFingerprint(prompt);
    // Exact fingerprint match OR an idle interactive candidate whose prompt was transformed/templated before start.
    const matched = fingerprint !== undefined && Boolean(this.candidate?.interactive) && !this.candidate?.grouped;
    let candidate = this.candidate;
    if (!matched) {
      const previous = candidate;
      previous?.abort.abort();
      candidate = this.start();
      if (candidate) {
        candidate.grouped = previous?.grouped ?? false;
        candidate.inputs = previous?.inputs ?? 0;
      }
    }
    this.candidate = undefined;
    if (!candidate) return;
    const active: Active = { ...candidate, id: { ...this.currentScope, runtimeEpoch: this.runtimeEpoch, sequence: ++this.sequence },
      expected: fingerprint, unverified: !matched, users: 0, outcome: "completed", closing: false };
    this.active = active;
    this.current = { state: "capturing", id: active.id };
    await active.baseline;
  }

  userMessage(fingerprint?: string): void {
    if (!this.active) return;
    this.active.users++;
    if (this.active.users > 1) this.active.grouped = true;
    if (this.active.users === 1 && fingerprint !== this.active.expected) this.active.unverified = true;
  }

  outcome(outcome: Active["outcome"]): void { if (this.active) this.active.outcome = outcome; }

  async settled(aborted: boolean): Promise<void> {
    const active = this.active;
    if (!active || active.closing) return;
    active.closing = true;
    const before = await active.baseline;
    if (this.active !== active || active.abort.signal.aborted) return;
    let after: Snapshot;
    try { after = await this.capture(active.id.root, active.abort.signal); }
    catch { after = { root: active.id.root, startedAt: Date.now(), finishedAt: Date.now(), files: new Map(), omitted: new Map(),
      enumerationComplete: false, bytes: 0, issues: ["capture-failed"] }; }
    if (this.active !== active || active.abort.signal.aborted) return;
    const delta = compareSnapshots(before, after);
    let attribution: CapturedWindow["attribution"];
    if (active.grouped) attribution = "grouped";
    else if (active.unverified || active.users !== 1) attribution = "unverified";
    else attribution = "individual";

    let status: CapturedWindow["status"];
    if (aborted || active.outcome === "aborted") status = "cancelled";
    else if (active.outcome === "error") status = "failed";
    else if (delta.status === "partial" || attribution === "unverified") status = "partial";
    else status = "complete";

    const window: CapturedWindow = { id: active.id, attribution, status, inputCount: active.inputs, before, after, delta };
    this.active = undefined;
    this.windows = [window, ...this.windows].slice(0, MAX_HISTORY);
    if (attribution === "individual" && status === "complete") {
      this.current = { state: "individual", window };
    } else {
      let reason: string;
      if (attribution === "grouped") reason = "grouped-window";
      else if (status === "complete") reason = "unverified";
      else reason = status;
      this.current = { state: "unavailable", reason, window };
    }
  }
}
