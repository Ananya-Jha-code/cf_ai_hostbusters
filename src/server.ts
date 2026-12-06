import { createAI } from "agents/models/ai-sdk";
import {
  routeAgentRequest,
  type Connection,
  type Schedule,
  type WSMessage
} from "agents";
import { admitChatFrame, WIRE } from "./ai/gate";
import { getSchedulePrompt, scheduleSchema } from "agents/schedule";
import { AIChatAgent, type OnChatMessageOptions } from "@cloudflare/ai-chat";
import {
  convertToModelMessages,
  isStepCount,
  streamText,
  tool,
  type LanguageModel
} from "ai";
import { z } from "zod";
import {
  findStuckChecks,
  getCheckInputs,
  recordCheck,
  type CheckRecordInput,
  type RecordOutcome
} from "./agent/checks";
import { storageDb } from "./agent/db";
import { getHostname, getSettings, bumpGeneration } from "./agent/repo";
import { migrate } from "./agent/schema";
import {
  checksApi,
  consumeRateLimit,
  eventsApi,
  getHostnameApi,
  getSettingsApi,
  getSweepApi,
  importApi,
  jsonReply,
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
  markItemRequested,
  markItemSkipped,
  reconcileWorkRemains,
  refreshSweep,
  runningSweepId,
  type SweepView
} from "./agent/sweeps";
import { consumeChatTurn } from "./agent/chat-turns";
import { pruneHistory } from "./ai/history";
import { killSwitchOn } from "./ai/kill-switch";
import { fixedReply, KILL_SWITCH_REPLY, turnLimitReply } from "./ai/replies";
import {
  CHAT_MAX_OUTPUT_TOKENS,
  CHAT_MAX_STEPS,
  CHAT_MODEL_ID,
  DAILY_SWEEP_CRON,
  RECONCILE_DELAY_MS
} from "./config/limits";
import { checkInstanceId, dnsErrorRetryDelayMs } from "./core/check-plan";
import { isAlreadyExistsError } from "./core/errors";
import type { CheckParams } from "./workflows/check";

export { CheckWorkflow } from "./workflows/check";

export type StartSweepResult =
  | { status: "started"; sweepId: number; total: number }
  | { status: "already-running"; sweepId: number }
  | { status: "no-settings" };

export type RequestCheckResult =
  | {
      status: "started" | "already-running" | "start-failed";
      generation: number;
      instanceId: string;
    }
  | { status: "not-found" | "not-checkable" | "no-settings" };

export class SweepAgent extends AIChatAgent<Env> {
  maxPersistedMessages = 100;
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
      const decision = admitChatFrame(message, this.messages);
      switch (decision.action) {
        case "pass":
          return sdkOnMessage(connection, message);
        case "rewrite":
          return sdkOnMessage(connection, decision.frame);
        case "refuse":
          // End the browser's pending request, then send it the stored
          // history so its local copy drops the refused message.
          connection.send(
            JSON.stringify({
              type: WIRE.USE_CHAT_RESPONSE,
              id: decision.id,
              body: `Message not accepted: ${decision.reason}.`,
              done: true,
              error: true,
              outcome: "error"
            })
          );
          this.resyncChat(connection);
          return;
        case "drop":
          this.resyncChat(connection);
          return;
      }
    };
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

  // ---- REST API v1 (DESIGN §11). The Worker's only way in for REST.

  async handleApi(call: ApiCall): Promise<ApiReply> {
    const db = this.db;
    const now = Date.now();
    switch (call.route) {
      case "settings.get":
        return getSettingsApi(db, call.ifNoneMatch);
      case "settings.put":
        return putSettingsApi(db, call.ifMatch, call.body, now);
      case "hostnames.import":
        return importApi(db, call.body, now);
      case "hostnames.list":
        return listApi(db, call);
      case "hostnames.get":
        return getHostnameApi(db, call.id, call.ifNoneMatch);
      case "hostnames.patch":
        return patchHostnameApi(db, call.id, call.ifMatch, call.body, now);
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
        return jsonReply(
          { sweep_id: r.sweepId, total: r.total },
          undefined,
          202
        );
      }
      case "sweeps.get":
        return getSweepApi(db, call.id);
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
   * then the running sweep. Reschedules itself until nothing is left.
   */
  async reconcile(): Promise<void> {
    await this.reconcileStuckChecks();
    const sweepId = runningSweepId(this.db);
    if (sweepId !== null) await this.pumpSweep(sweepId);
    if (reconcileWorkRemains(this.db)) await this.ensureReconcileScheduled();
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
    if (killSwitchOn(this.env.AI_KILL_SWITCH))
      return fixedReply(KILL_SWITCH_REPLY);
    const turn = consumeChatTurn(this.db, Date.now());
    if (!turn.allowed) return fixedReply(turnLimitReply(turn.retryAfterMs));

    const result = streamText({
      model: this.chatModel(),
      instructions: `You are a helpful assistant that can understand images. You can check the weather, get the user's timezone, run calculations, and schedule tasks. When users share images, describe what you see and answer questions about them.

${getSchedulePrompt({ date: new Date() })}

If the user asks to schedule a task, use the schedule tool to schedule the task.`,
      // §15: earlier turns as text only, within the history budget.
      messages: await convertToModelMessages(pruneHistory(this.messages)),
      maxOutputTokens: CHAT_MAX_OUTPUT_TOKENS,
      tools: {
        // Server-side tool: runs automatically on the server
        getWeather: tool({
          description: "Get the current weather for a city",
          inputSchema: z.object({
            city: z.string().describe("City name")
          }),
          execute: async ({ city }) => {
            // Replace with a real weather API in production
            const conditions = ["sunny", "cloudy", "rainy", "snowy"];
            const temp = Math.floor(Math.random() * 30) + 5;
            return {
              city,
              temperature: temp,
              condition:
                conditions[Math.floor(Math.random() * conditions.length)],
              unit: "celsius"
            };
          }
        }),

        // Client-side tool: no execute function — the browser handles it
        getUserTimezone: tool({
          description:
            "Get the user's timezone from their browser. Use this when you need to know the user's local time.",
          inputSchema: z.object({})
        }),

        // Approval tool: requires user confirmation before executing
        calculate: tool({
          description:
            "Perform a math calculation with two numbers. Requires user approval for large numbers.",
          inputSchema: z.object({
            a: z.number().describe("First number"),
            b: z.number().describe("Second number"),
            operator: z
              .enum(["+", "-", "*", "/", "%"])
              .describe("Arithmetic operator")
          }),
          needsApproval: async ({ a, b }) =>
            Math.abs(a) > 1000 || Math.abs(b) > 1000,
          execute: async ({ a, b, operator }) => {
            const ops: Record<string, (x: number, y: number) => number> = {
              "+": (x, y) => x + y,
              "-": (x, y) => x - y,
              "*": (x, y) => x * y,
              "/": (x, y) => x / y,
              "%": (x, y) => x % y
            };
            if (operator === "/" && b === 0) {
              return { error: "Division by zero" };
            }
            return {
              expression: `${a} ${operator} ${b}`,
              result: ops[operator](a, b)
            };
          }
        }),

        scheduleTask: tool({
          description:
            "Schedule a task to be executed at a later time. Use this when the user asks to be reminded or wants something done later.",
          inputSchema: scheduleSchema,
          execute: async ({ when, description }) => {
            if (when.type === "no-schedule") {
              return "Not a valid schedule input";
            }
            const input =
              when.type === "scheduled"
                ? when.date
                : when.type === "delayed"
                  ? when.delayInSeconds
                  : when.type === "cron"
                    ? when.cron
                    : null;
            if (!input) return "Invalid schedule type";
            try {
              this.schedule(input, "executeTask", description, {
                idempotent: true
              });
              return `Task scheduled: "${description}" (${when.type}: ${input})`;
            } catch (error) {
              return `Error scheduling task: ${error}`;
            }
          }
        }),

        getScheduledTasks: tool({
          description: "List all tasks that have been scheduled",
          inputSchema: z.object({}),
          execute: async () => {
            const tasks = this.getSchedules();
            return tasks.length > 0 ? tasks : "No scheduled tasks found.";
          }
        }),

        cancelScheduledTask: tool({
          description: "Cancel a scheduled task by its ID",
          inputSchema: z.object({
            taskId: z.string().describe("The ID of the task to cancel")
          }),
          execute: async ({ taskId }) => {
            try {
              this.cancelSchedule(taskId);
              return `Task ${taskId} cancelled.`;
            } catch (error) {
              return `Error cancelling task: ${error}`;
            }
          }
        })
      },
      // §15: a malformed or unknown tool call is a step too.
      stopWhen: isStepCount(CHAT_MAX_STEPS),
      abortSignal: options?.abortSignal
    });

    return result.toUIMessageStreamResponse();
  }

  async executeTask(description: string, _task: Schedule<string>) {
    // Do the actual work here (send email, call API, etc.)
    console.log(`Executing scheduled task: ${description}`);

    // Notify connected clients via a broadcast event.
    // We use broadcast() instead of saveMessages() to avoid injecting
    // into chat history — that would cause the AI to see the notification
    // as new context and potentially loop.
    this.broadcast(
      JSON.stringify({
        type: "scheduled-task",
        description,
        timestamp: new Date().toISOString()
      })
    );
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
