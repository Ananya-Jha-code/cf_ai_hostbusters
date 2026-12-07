import { createAI } from "agents/models/ai-sdk";
import {
  routeAgentRequest,
  type Connection,
  type ConnectionContext,
  type WSMessage
} from "agents";
import { clientIp, warnMissingLimiter } from "./http/ip-limit";
import { admitChatFrame, WIRE } from "./ai/gate";
import { AIChatAgent, type OnChatMessageOptions } from "@cloudflare/ai-chat";
import {
  convertToModelMessages,
  isStepCount,
  streamText,
  type LanguageModel
} from "ai";
import {
  findStuckChecks,
  getCheckInputs,
  recordCheck,
  type CheckRecordInput,
  type RecordOutcome
} from "./agent/checks";
import { storageDb } from "./agent/db";
import {
  applyTransition,
  bumpGeneration,
  countByState,
  getHostname,
  getSettings
} from "./agent/repo";
import {
  buildAgentState,
  INITIAL_AGENT_STATE,
  type AgentState
} from "./agent/state";
import { migrate } from "./agent/schema";
import {
  acknowledgeSweepApi,
  approveReleaseApi,
  cancelReleaseApi,
  checksApi,
  consumeRateLimit,
  eventsApi,
  getHostnameApi,
  getSettingsApi,
  getSweepApi,
  importApi,
  jsonReply,
  keepHostnameApi,
  listApi,
  patchHostnameApi,
  problemReply,
  putSettingsApi,
  type ApiCall,
  type ApiReply
} from "./agent/api";
import { createApiHandlers } from "./http/api";
import { handleEdge } from "./http/edge";
import {
  createSweep,
  getSweep,
  latestSweepId,
  markItemRequested,
  markItemSkipped,
  reconcileWorkRemains,
  refreshSweep,
  runningSweepId,
  type SweepView
} from "./agent/sweeps";
import { consumeChatTurn } from "./agent/chat-turns";
import { pruneHistory } from "./ai/history";
import { SYSTEM_PROMPT_V2 } from "./ai/prompts/system.v2";
import { guardRepeats } from "./ai/repeat-guard";
import { buildChatTools } from "./ai/tools";
import { killSwitchOn } from "./ai/kill-switch";
import {
  BUDGET_REPLY,
  fixedReply,
  KILL_SWITCH_REPLY,
  turnLimitReply
} from "./ai/replies";
import { NEURON_BUDGET_NAME } from "./agent/neuron-budget";
import { stepNeurons, type BudgetStatus } from "./core/budget";
import { addCall, formatTurnLog, newTurnUsage } from "./ai/turn-log";
import type { AgentChatBudget } from "./agent/state";
import {
  CHAT_MAX_OUTPUT_TOKENS,
  CHAT_MAX_STEPS,
  CHAT_MODEL_ID,
  DAILY_SWEEP_CRON,
  RECONCILE_DELAY_MS
} from "./config/limits";
import {
  checkInstanceId,
  dnsErrorRetryDelayMs,
  releaseInstanceId
} from "./core/check-plan";
import { isAlreadyExistsError } from "./core/errors";
import type { CheckParams } from "./workflows/check";
import type { ReleaseParams } from "./workflows/release";
import {
  confirmGoneUpstream,
  prepareRelease,
  recordFinalCheck,
  recordRelease,
  recordReleaseFailure,
  findDueApprovals,
  findStuckReleasing,
  releaseDueNow,
  releaseUpstream
} from "./agent/release";
import { haltedSweepId } from "./agent/sweeps";
import { manualInventory } from "./inventory/manual";
import type { Inventory } from "./inventory/types";

export { CheckWorkflow } from "./workflows/check";
export { ReleaseWorkflow } from "./workflows/release";
export { NeuronBudget } from "./agent/neuron-budget";

export type ReconcileReleaseResult =
  | { id: number; action: "start"; status: string; instanceId?: string }
  | { id: number; action: "confirm"; status: string };

export type StartReleaseResult =
  | {
      status: "started" | "already-running" | "start-failed";
      generation: number;
      instanceId: string;
    }
  | { status: "not-approved" | "not-due" | "halted" };

export type StartSweepResult =
  | { status: "started"; sweepId: number; total: number }
  | { status: "already-running"; sweepId: number }
  | { status: "halted"; sweepId: number }
  | { status: "no-settings" };

export type RequestCheckResult =
  | {
      status: "started" | "already-running" | "start-failed";
      generation: number;
      instanceId: string;
    }
  | { status: "not-found" | "not-checkable" | "no-settings" };

/** REST routes that can change what the table shows (§11 state sync). */
const WRITE_ROUTES: ReadonlySet<ApiCall["route"]> = new Set([
  "settings.put",
  "hostnames.import",
  "hostnames.patch",
  "hostnames.check",
  "hostnames.approve",
  "hostnames.cancel",
  "hostnames.keep",
  "sweeps.start",
  "sweeps.acknowledge"
]);

export class SweepAgent extends AIChatAgent<Env, AgentState> {
  maxPersistedMessages = 100;
  initialState: AgentState = INITIAL_AGENT_STATE;
  chatRecovery = true as const;

  constructor(ctx: DurableObjectState, env: Env) {
    // DESIGN §10: our migrations run before any other SQL, including the
    // tables the agents and chat SDKs create in their constructors. Only
    // `ctx` is used here: `this` does not exist before super().
    migrate(storageDb(ctx.storage));
    super(ctx, env);
    this.gateChatFrames();
  }

  /**
   * DESIGN §15: every WebSocket text frame passes `admitChatFrame` before
   * the chat SDK sees it, so the model only ever sees history the server
   * stored. The SDK installs its own `onMessage` on the instance in its
   * constructor; this wraps that one, so it runs first.
   */
  private gateChatFrames(): void {
    const sdkOnMessage = this.onMessage;
    this.onMessage = async (connection: Connection, message: WSMessage) => {
      if (typeof message !== "string") return sdkOnMessage(connection, message);
      const decision = admitChatFrame(message, this.messages, Date.now());
      switch (decision.action) {
        case "pass":
          return sdkOnMessage(connection, message);
        case "rewrite": {
          // §17: per IP, before the turn counts or reaches the model.
          const refused = await this.chatIpLimit(connection);
          if (refused !== null)
            return this.refuseChat(connection, decision.id, refused);
          return sdkOnMessage(connection, decision.frame);
        }
        case "refuse":
          return this.refuseChat(connection, decision.id, decision.reason);
        case "drop":
          this.resyncChat(connection);
          return;
      }
    };
  }

  /**
   * Ends the browser's pending chat request with an error, then sends it
   * the stored history so its local copy drops the refused message.
   */
  private refuseChat(connection: Connection, id: string, reason: string) {
    connection.send(
      JSON.stringify({
        type: WIRE.USE_CHAT_RESPONSE,
        id,
        body: `Message not accepted: ${reason}.`,
        done: true,
        error: true,
        outcome: "error"
      })
    );
    this.resyncChat(connection);
  }

  /**
   * §17: the WebSocket's client IP, kept in the connection's own state
   * (which survives hibernation; the SDK keeps its flags apart from it),
   * for the per-IP chat limit.
   */
  override async onConnect(
    connection: Connection,
    ctx: ConnectionContext
  ): Promise<void> {
    connection.setState({ ip: clientIp(ctx.request.headers) });
    // The page shows the budget note before anyone asks.
    await this.chatBudgetStatus().catch(() => undefined);
    return super.onConnect(connection, ctx);
  }

  /** The per-IP chat limit: null if this turn may go on, else the reason. */
  private async chatIpLimit(connection: Connection): Promise<string | null> {
    // On the Workers Free plan the binding may not exist: then the
    // per-visitor turn limits and the daily AI budget are what limit chat.
    const limiter = this.env.CHAT_RATE_LIMITER as RateLimit | undefined;
    if (limiter === undefined) {
      warnMissingLimiter("CHAT_RATE_LIMITER");
      return null;
    }
    const state = connection.state as { ip?: unknown } | null;
    const ip = typeof state?.ip === "string" ? state.ip : "unknown";
    const { success } = await limiter.limit({ key: ip });
    return success
      ? null
      : "too many messages from this network; try again in a minute";
  }

  /**
   * After a turn is saved, every connection gets the stored history. The
   * SDK's own broadcast skips the sender, whose copy of its question lacks
   * the server's time (src/ai/gate.ts), so the chat could not show it.
   */
  protected override onChatResponse(): void {
    this.broadcast(
      JSON.stringify({ type: WIRE.CHAT_MESSAGES, messages: this.messages })
    );
  }

  /** Sends the stored chat history to one connection. */
  private resyncChat(connection: Connection): void {
    connection.send(
      JSON.stringify({ type: WIRE.CHAT_MESSAGES, messages: this.messages })
    );
  }

  /**
   * §17: agent state is written by the server only. The SDK lets a client
   * push state over the WebSocket unless this hook refuses it.
   */
  validateStateChange(
    _nextState: unknown,
    source: Connection | "server"
  ): void {
    if (source !== "server") throw new Error("state is read-only for clients");
  }

  /**
   * §11: pushes row counts and the latest sweep to every connected browser
   * (the SDK's state sync). Called after every write the table shows; the
   * UI refetches rows when `change` moves.
   */
  private syncState(): void {
    const sweepId = latestSweepId(this.db);
    this.setState(
      buildAgentState(
        countByState(this.db),
        sweepId === null ? null : getSweep(this.db, sweepId),
        this.state.change,
        this.chatBudget
      )
    );
  }

  // ---- The global neuron budget (Workers Free plan).

  /** The NeuronBudget instance this agent charges. Tests use their own. */
  budgetName = NEURON_BUDGET_NAME;
  /** The budget as last seen, pushed to the UI for its note. */
  private chatBudget: AgentChatBudget | null = null;

  private budgetStub() {
    const ns = this.env.NEURON_BUDGET;
    return ns.get(ns.idFromName(this.budgetName));
  }

  /** Keeps the last status, and pushes state when "exhausted" changes. */
  private seeBudget(b: BudgetStatus): BudgetStatus {
    const next = { exhausted: b.exhausted, resets_at: b.resetsAt };
    const prev = this.chatBudget;
    this.chatBudget = next;
    if (prev?.exhausted !== next.exhausted || prev.resets_at !== next.resets_at)
      this.syncState();
    return b;
  }

  async chatBudgetStatus(): Promise<BudgetStatus> {
    return this.seeBudget(await this.budgetStub().status(Date.now()));
  }

  /** Charges one model call's neurons; the status after, or null if not charged. */
  private async chargeChat(neurons: number): Promise<BudgetStatus | null> {
    try {
      return this.seeBudget(
        await this.budgetStub().charge(neurons, Date.now())
      );
    } catch (e) {
      // The answer still goes out; the next turn's check sees the budget.
      console.error("neuron budget not charged", e);
      return null;
    }
  }

  // ---- REST API v1 (DESIGN §11). The Worker's only way in for REST.

  async handleApi(call: ApiCall): Promise<ApiReply> {
    const reply = await this.answerApi(call);
    // Whatever the outcome: a refused write changes nothing, and one more
    // push is cheaper than deciding per reply.
    if (WRITE_ROUTES.has(call.route)) this.syncState();
    return reply;
  }

  private async answerApi(call: ApiCall): Promise<ApiReply> {
    const db = this.db;
    const now = Date.now();
    switch (call.route) {
      case "settings.get":
        return getSettingsApi(db, call.ifNoneMatch);
      case "settings.put":
        return putSettingsApi(db, call.ifMatch, call.body, now);
      case "hostnames.import": {
        const r = importApi(db, call.body, now);
        // §7: as after a PATCH, a check under the new customer status.
        for (const id of r.cancelledApprovals) await this.requestCheck(id);
        return r.reply;
      }
      case "hostnames.list":
        return listApi(db, call);
      case "hostnames.get":
        return getHostnameApi(db, call.id, call.ifNoneMatch);
      case "hostnames.patch": {
        const r = patchHostnameApi(db, call.id, call.ifMatch, call.body, now);
        // §7: an approval cancelled by a customer status change is
        // followed by a check under the new status.
        if (r.cancelled) await this.requestCheck(call.id);
        return r.reply;
      }
      case "hostnames.approve": {
        const reply = approveReleaseApi(db, call.id, call.ifMatch, now);
        // §14: the grace timer. Reconcile starts any release it misses.
        if (reply.kind === "json") {
          const releaseAfter = (reply.body as { release_after: number })
            .release_after;
          await this.schedule(new Date(releaseAfter), "releaseDue", {
            hostnameId: call.id,
            releaseAfter
          });
        }
        return reply;
      }
      case "hostnames.cancel":
        return cancelReleaseApi(db, call.id, call.ifMatch, now);
      case "hostnames.keep": {
        const r = keepHostnameApi(db, call.id, call.ifMatch, call.body, now);
        if (r.keptUntil !== null)
          await this.schedule(new Date(r.keptUntil), "reviewKept", {
            hostnameId: call.id,
            keptUntil: r.keptUntil
          });
        return r.reply;
      }
      case "hostnames.checks":
        return checksApi(db, call);
      case "hostnames.events":
        return eventsApi(db, call);
      case "hostnames.check": {
        const limited = consumeRateLimit(db, "check-request", now);
        if (limited !== null) return limited;
        const r = await this.requestCheck(call.id);
        switch (r.status) {
          case "not-found":
            return problemReply(404, "not-found");
          case "not-checkable":
            return problemReply(
              409,
              "conflict",
              "a release is in progress or the hostname is released",
              { reason: "not-checkable" }
            );
          case "no-settings":
            return problemReply(409, "conflict", "save settings first", {
              reason: "no-settings"
            });
          default:
            return jsonReply(
              { status: r.status, generation: r.generation },
              undefined,
              202
            );
        }
      }
      case "sweeps.start": {
        const limited = consumeRateLimit(db, "sweep-start", now);
        if (limited !== null) return limited;
        const r = await this.startSweep("user");
        if (r.status === "no-settings") {
          return problemReply(409, "conflict", "save settings first", {
            reason: "no-settings"
          });
        }
        if (r.status === "already-running") {
          return problemReply(409, "conflict", "a sweep is running", {
            reason: "sweep-running",
            sweep_id: r.sweepId
          });
        }
        if (r.status === "halted") {
          return problemReply(
            409,
            "sweep-halted",
            "a sweep was halted by the circuit breaker; acknowledge it first",
            { sweep_id: r.sweepId }
          );
        }
        return jsonReply(
          { sweep_id: r.sweepId, total: r.total },
          undefined,
          202
        );
      }
      case "sweeps.get":
        return getSweepApi(db, call.id);
      case "sweeps.acknowledge":
        return acknowledgeSweepApi(db, call.id, call.ifMatch, now);
    }
  }

  private get db() {
    return storageDb(this.ctx.storage);
  }

  // ---- Checks (DESIGN §14). RPC for CheckWorkflow and the REST layer.

  /**
   * Starts a check: a new generation (compare-and-set), then a
   * CheckWorkflow run with the instance id for that generation. A release
   * in flight owns its row, and a released row is never checked again.
   * If the run fails to start, the generation is already bumped, so the
   * stuck-check reconcile requests it again later.
   */
  async requestCheck(
    hostnameId: number,
    options: { sweepId?: number | null } = {}
  ): Promise<RequestCheckResult> {
    const db = this.db;
    const now = Date.now();
    const prepared = db.transaction(() => {
      const row = getHostname(db, hostnameId);
      if (row === null) return { status: "not-found" } as const;
      if (row.state === "releasing" || row.state === "released")
        return { status: "not-checkable" } as const;
      if (getSettings(db) === null) return { status: "no-settings" } as const;
      const generation = bumpGeneration(db, row.id, row.generation, now);
      if (generation === null) return { status: "not-checkable" } as const;
      return { status: "bumped", generation } as const;
    });
    if (prepared.status !== "bumped") return prepared;

    const { generation } = prepared;
    const instanceId = checkInstanceId(this.name, hostnameId, generation);
    try {
      await this.runWorkflow<CheckParams>(
        "CHECK_WORKFLOW",
        { hostnameId, generation, sweepId: options.sweepId ?? null },
        { id: instanceId }
      );
      await this.ensureReconcileScheduled();
      return { status: "started", generation, instanceId };
    } catch (e) {
      await this.ensureReconcileScheduled();
      if (isAlreadyExistsError(e))
        return { status: "already-running", generation, instanceId };
      console.error("CheckWorkflow did not start", { hostnameId, generation });
      return { status: "start-failed", generation, instanceId };
    }
  }

  /** CheckWorkflow load step. */
  getInputs(
    hostnameId: number,
    generation: number
  ): { hostname: string } | null {
    return getCheckInputs(this.db, hostnameId, generation);
  }

  /** CheckWorkflow record step. A DNS error schedules a retry (§14 cadence). */
  async recordCheck(input: CheckRecordInput): Promise<RecordOutcome> {
    const result = recordCheck(this.db, input, Date.now());
    // Any recorded check may finish a sweep item; start the next ones.
    const sweepId = runningSweepId(this.db);
    if (sweepId !== null) await this.pumpSweep(sweepId);
    this.syncState();
    if (result.status === "recorded" && result.outcome === "dns_error") {
      const delay = dnsErrorRetryDelayMs(result.consecutiveDnsErrors);
      if (delay !== null) {
        await this.schedule(delay / 1000, "retryCheck", {
          hostnameId: input.hostnameId,
          generation: input.generation
        });
      }
    }
    return result;
  }

  /**
   * §7: a Keep's review date has come. kept -> unknown by the schedule
   * actor, then a check under the current settings. Does nothing if the
   * row is no longer kept with this review time: a later Keep scheduled
   * its own review, and any other change ended the Keep.
   */
  async reviewKept(payload: {
    hostnameId: number;
    keptUntil: number;
  }): Promise<void> {
    const db = this.db;
    const row = getHostname(db, payload.hostnameId);
    if (
      row === null ||
      row.state !== "kept" ||
      row.keptUntil !== payload.keptUntil
    )
      return;
    const now = Date.now();
    // A timer that fires a little early waits for the review time.
    if (now < payload.keptUntil) {
      await this.schedule(new Date(payload.keptUntil), "reviewKept", payload);
      return;
    }
    const r = applyTransition(
      db,
      row.id,
      "unknown",
      "schedule",
      { generation: row.generation, state: row.state, version: row.version },
      { now, reason: "review-date" }
    );
    if (!r.ok) return;
    this.syncState();
    await this.requestCheck(row.id);
  }

  // ---- Releases (DESIGN §14). RPC for ReleaseWorkflow.

  /**
   * The inventory adapter (§8): `manual` until Milestone 5. Integration
   * tests replace this on the instance to make the adapter fail.
   */
  inventory(): Inventory {
    return manualInventory(this.db, () => Date.now());
  }

  /**
   * §14: the grace period of an approval has passed. Does nothing if the
   * row no longer has this approval (cancelled, or approved again with its
   * own timer). A timer that fires a little early waits.
   */
  async releaseDue(payload: {
    hostnameId: number;
    releaseAfter: number;
  }): Promise<void> {
    const row = getHostname(this.db, payload.hostnameId);
    if (
      row === null ||
      row.state !== "approved" ||
      row.releaseAfter !== payload.releaseAfter
    )
      return;
    if (Date.now() < payload.releaseAfter) {
      await this.schedule(
        new Date(payload.releaseAfter),
        "releaseDue",
        payload
      );
      return;
    }
    await this.startRelease(payload.hostnameId);
  }

  /**
   * Starts a ReleaseWorkflow attempt for an approved row that is due, with
   * no halted sweep (§14). The instance id names the row's generation, so
   * a timer and reconcile starting the same attempt collide: that is
   * "already running", logged and not raised.
   */
  async startRelease(hostnameId: number): Promise<StartReleaseResult> {
    const db = this.db;
    const row = getHostname(db, hostnameId);
    const due = releaseDueNow(row, Date.now(), haltedSweepId(db) !== null);
    if (due !== "due" || row === null)
      return { status: due === "due" ? "not-approved" : due };
    const generation = row.generation;
    const instanceId = releaseInstanceId(this.name, hostnameId, generation);
    try {
      await this.runWorkflow<ReleaseParams>(
        "RELEASE_WORKFLOW",
        { hostnameId, generation },
        { id: instanceId }
      );
      // A run that stops leaves the row releasing; reconcile finds it.
      await this.ensureReconcileScheduled();
      return { status: "started", generation, instanceId };
    } catch (e) {
      if (isAlreadyExistsError(e)) {
        console.log("ReleaseWorkflow already running", {
          hostnameId,
          generation
        });
        return { status: "already-running", generation, instanceId };
      }
      console.error("ReleaseWorkflow did not start", {
        hostnameId,
        generation
      });
      return { status: "start-failed", generation, instanceId };
    }
  }

  prepareRelease(hostnameId: number, generation: number) {
    return prepareRelease(this.db, hostnameId, generation, Date.now());
  }

  recordFinalCheck(input: Omit<CheckRecordInput, "sweepId">) {
    const r = recordFinalCheck(this.db, input, Date.now());
    this.syncState();
    return r;
  }

  releaseUpstream(hostnameId: number, generation: number) {
    return releaseUpstream(this.db, this.inventory(), hostnameId, generation);
  }

  confirmGoneUpstream(hostnameId: number, generation: number) {
    return confirmGoneUpstream(
      this.db,
      this.inventory(),
      hostnameId,
      generation
    );
  }

  recordRelease(
    hostnameId: number,
    generation: number,
    upstream: "released" | "already_gone"
  ) {
    const r = recordRelease(
      this.db,
      hostnameId,
      generation,
      upstream,
      Date.now()
    );
    this.syncState();
    return r;
  }

  async recordReleaseFailure(hostnameId: number, generation: number) {
    const r = recordReleaseFailure(this.db, hostnameId, generation, Date.now());
    this.syncState();
    // §14: the next attempt comes from reconcile.
    if (r.status === "retry") await this.ensureReconcileScheduled();
    return r;
  }

  /** Scheduled after a DNS error. Skipped if a newer check was requested since. */
  async retryCheck(payload: {
    hostnameId: number;
    generation: number;
  }): Promise<void> {
    const row = getHostname(this.db, payload.hostnameId);
    if (row === null || row.generation !== payload.generation) return;
    await this.requestCheck(payload.hostnameId);
  }

  // ---- Sweeps (DESIGN §14).

  /**
   * Starts a sweep over every hostname that is not kept, releasing or
   * released. Reconcile runs first. One sweep at a time. Works with no AI.
   */
  async startSweep(
    requestedBy: "user" | "schedule" | "model"
  ): Promise<StartSweepResult> {
    await this.reconcileStuckChecks();
    const created = createSweep(this.db, requestedBy, Date.now());
    if (created.status !== "created") return created;
    await this.ensureDailySweep();
    await this.pumpSweep(created.sweepId);
    this.syncState();
    return {
      status: "started",
      sweepId: created.sweepId,
      total: created.total
    };
  }

  getSweep(sweepId: number): SweepView | null {
    return getSweep(this.db, sweepId);
  }

  /** Scheduled daily (cron). */
  async dailySweep(): Promise<void> {
    await this.startSweep("schedule");
  }

  /**
   * Starts checks for claimed items. A claimed item whose check cannot be
   * requested is skipped, which frees a slot, so it refreshes again. A
   * start that failed keeps its item in flight: the generation is bumped,
   * so the stuck-check reconcile retries it.
   */
  private async pumpSweep(sweepId: number): Promise<void> {
    for (;;) {
      const { claimed } = refreshSweep(this.db, sweepId, Date.now());
      if (claimed.length === 0) return;
      let skipped = false;
      for (const hostnameId of claimed) {
        const r = await this.requestCheck(hostnameId, { sweepId });
        if ("generation" in r) {
          markItemRequested(this.db, sweepId, hostnameId, r.generation);
        } else {
          markItemSkipped(this.db, sweepId, hostnameId, Date.now());
          skipped = true;
        }
      }
      if (!skipped) return;
    }
  }

  /**
   * §14 reconcile, on a one-shot timer while work remains: stuck checks,
   * the running sweep, then releases. Reschedules itself until nothing is
   * left.
   */
  async reconcile(): Promise<void> {
    await this.reconcileStuckChecks();
    const sweepId = runningSweepId(this.db);
    if (sweepId !== null) await this.pumpSweep(sweepId);
    await this.reconcileReleases();
    if (reconcileWorkRemains(this.db, Date.now()))
      await this.ensureReconcileScheduled();
  }

  /**
   * §14 reconcile for releases. First, approved rows past their grace
   * period with no run (a lost timer, or a failed attempt): start one;
   * a run already in flight is "already running". Then rows releasing for
   * more than 10 minutes, whose run stopped: if the adapter confirms the
   * hostname is gone, released (citing the final check); if not, back to
   * approved with one more failure, which a later reconcile retries.
   * In that order, so a row sent back here waits for the next reconcile.
   */
  async reconcileReleases(): Promise<ReconcileReleaseResult[]> {
    const db = this.db;
    const results: ReconcileReleaseResult[] = [];
    for (const id of findDueApprovals(db, Date.now())) {
      const r = await this.startRelease(id);
      results.push({
        id,
        action: "start",
        status: r.status,
        ...("instanceId" in r ? { instanceId: r.instanceId } : {})
      });
    }
    for (const s of findStuckReleasing(db, Date.now())) {
      const gone = await confirmGoneUpstream(
        db,
        this.inventory(),
        s.id,
        s.generation
      );
      if (gone === null) continue;
      const status = gone
        ? recordRelease(db, s.id, s.generation, "confirmed_gone", Date.now())
            .status
        : recordReleaseFailure(db, s.id, s.generation, Date.now()).status;
      results.push({ id: s.id, action: "confirm", status });
    }
    if (results.length > 0) this.syncState();
    return results;
  }

  /** One future reconcile at a time. */
  private async ensureReconcileScheduled(): Promise<void> {
    const nowSeconds = Date.now() / 1000;
    const pending = this.getSchedules().some(
      (s) => s.callback === "reconcile" && s.time > nowSeconds
    );
    if (!pending) await this.schedule(RECONCILE_DELAY_MS / 1000, "reconcile");
  }

  /** One daily sweep schedule per visitor. */
  private async ensureDailySweep(): Promise<void> {
    if (!this.getSchedules().some((s) => s.callback === "dailySweep")) {
      await this.schedule(DAILY_SWEEP_CRON, "dailySweep");
    }
  }

  /** §14 reconcile: re-request checks stuck for over 5 minutes. */
  async reconcileStuckChecks(): Promise<
    { id: number; generation: number; status: RequestCheckResult["status"] }[]
  > {
    const stuck = findStuckChecks(this.db, Date.now());
    const results = [];
    for (const s of stuck) {
      const r = await this.requestCheck(s.id);
      results.push({ id: s.id, generation: s.generation, status: r.status });
    }
    return results;
  }

  // ---- Chat (DESIGN §15).

  /**
   * The chat model: Llama 3.3 on Workers AI through `createAI`. Integration
   * tests replace this on the instance with a scripted mock (DESIGN §19),
   * so the chat path runs in workerd with no AI binding.
   */
  chatModel(): LanguageModel {
    const ai = createAI({ binding: this.env.AI });
    return ai(CHAT_MODEL_ID, { sessionAffinity: this.sessionAffinity });
  }

  /**
   * One chat turn (§15, §17). The gate has already reduced the request to
   * stored history plus one new user message. Order: the kill switch (no
   * model call, no turn counted), the turn limits (a refused turn is not
   * counted), then the model on pruned history with a step limit.
   */
  async onChatMessage(_onFinish: unknown, options?: OnChatMessageOptions) {
    // One log line per turn: calls, reported tokens, neurons, budget used.
    // No message content.
    const usage = newTurnUsage();
    let logged = false;
    const logTurn = (outcome: string) => {
      if (logged) return;
      logged = true;
      console.log(formatTurnLog(usage, outcome));
    };
    const seen = (b: BudgetStatus) => {
      usage.budgetUsed = b.used;
      usage.budget = b.budget;
    };

    if (killSwitchOn(this.env.AI_KILL_SWITCH)) {
      logTurn("kill-switch");
      return fixedReply(KILL_SWITCH_REPLY, Date.now());
    }
    // The global daily budget: no model call, no turn counted.
    const budget = await this.chatBudgetStatus();
    seen(budget);
    if (budget.exhausted) {
      logTurn("budget-spent");
      return fixedReply(BUDGET_REPLY, Date.now());
    }
    const turn = consumeChatTurn(this.db, Date.now());
    if (!turn.allowed) {
      logTurn("turn-limit");
      return fixedReply(turnLimitReply(turn.retryAfterMs), Date.now());
    }

    const result = streamText({
      model: this.chatModel(),
      instructions: SYSTEM_PROMPT_V2,
      // §15: earlier turns as text only, within the history budget.
      messages: await convertToModelMessages(pruneHistory(this.messages)),
      maxOutputTokens: CHAT_MAX_OUTPUT_TOKENS,
      // §15: a fresh repeat guard per turn (src/ai/repeat-guard.ts).
      tools: guardRepeats(
        buildChatTools({
          db: this.db,
          now: Date.now,
          startSweep: () => this.startSweep("model"),
          changed: () => this.syncState()
        })
      ),
      // §15: a malformed or unknown tool call is a step too.
      stopWhen: isStepCount(CHAT_MAX_STEPS),
      // Each model call is charged to the global budget as it finishes.
      onStepFinish: async (step) => {
        const neurons = stepNeurons(step.usage);
        const after = await this.chargeChat(neurons);
        addCall(usage, step.usage, neurons);
        if (after !== null) seen(after);
      },
      onFinish: () => logTurn("finished"),
      onAbort: () => logTurn("aborted"),
      onError: ({ error }) => {
        // As the SDK's default onError does; then the turn's line.
        console.error(error);
        logTurn("error");
      },
      abortSignal: options?.abortSignal
    });

    return result.toUIMessageStreamResponse({
      // The answer's time, shown in the chat so an old answer reads as old.
      messageMetadata: ({ part }) =>
        part.type === "start" ? { created_at: Date.now() } : undefined
    });
  }
}

export default {
  // DESIGN §9, §11: every request that reaches the Worker goes through the
  // edge pipeline, which derives the agent name from the signed cookie.
  async fetch(request: Request, env: Env) {
    return handleEdge(request, env, {
      routeAgent: (r) => routeAgentRequest(r, env),
      handlers: createApiHandlers(env)
    });
  }
} satisfies ExportedHandler<Env>;
