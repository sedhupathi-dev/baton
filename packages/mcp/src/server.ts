import {
  ApiError,
  type Automation,
  BATON_VERSION,
  type BatchItemCommand,
  type Client,
  type PageResult,
  type Run,
  type RunDetail,
  type RunStatus,
  runFileUrl,
  type SnapshotView,
  type TakeWhen,
} from "@baton/shared";
import { type CallToolResult, Server, type ServerContext, type Tool } from "@modelcontextprotocol/server";
import {
  formatPageAct,
  formatPageSnapshot,
  formatProfilesList,
  formatRun,
  formatRunsList,
  formatToolError,
  isConnectionError,
  rawTextResult,
  serverInstructions,
  textResult,
  toolError,
  UNTRUSTED_PAGE_HEADER,
} from "./answers.ts";
import type { ClaimStore } from "./claims.ts";
import { buildAutomationTool, mapAutomationToolNames } from "./schema.ts";
import { fixedTools, TAKEOVER_TOOL_NAMES } from "./tools.ts";
import { DEFAULT_POLL_MS, DEFAULT_WAIT_MS, waitForClaim, waitForRun, waitWhileQueued } from "./wait.ts";

export type BatonMcpOptions = {
  getClient: () => Promise<Client>;
  claims: ClaimStore;
  /** If set, only automations whose name is in this set are offered as tools. */
  only?: ReadonlySet<string> | undefined;
  /** If true, omit `takeover_*` and `page_*` tools. */
  noTakeover?: boolean | undefined;
  /** Explicit controller name (`--as`); defaults to the client name from the MCP handshake. */
  as?: string | undefined;
  /** Max time to wait on `run_*`, `runs_wait`, `takeover_claim`, `takeover_start` (default 50 s). */
  waitTimeoutMs?: number | undefined;
  /** Poll interval while waiting (default 300 ms). */
  pollMs?: number | undefined;
  /**
   * Runs around every request that does work (`tools/list`, `tools/call`), and may hand it a signal that also aborts
   * for reasons of its own (over HTTP: the request was dropped). By default the protocol's signal is used as it is.
   */
  around?: (<T>(ctx: ServerContext, work: (signal: AbortSignal) => Promise<T>) => Promise<T>) | undefined;
};

const MAX_LIST_LIMIT = 20;
/** A bigger picture is scaled down. */
const MAX_PICTURE_BYTES = 1_000_000;

/** What the picture's magenta boxes stand for. */
function coveredNote(covered: PageResult["covered"]): string {
  if (!covered) return "";
  const parts = [
    [covered.password, "password field(s)"],
    [covered.values, "place(s) showing a stored secret"],
    [covered.selectors, "redactSelectors match(es)"],
    [covered.frames, "frame(s) that couldn't be looked into"],
  ].flatMap(([count, what]) => (count ? [`${count} ${what}`] : []));
  return parts.length ? `\nCovered in magenta: ${parts.join(", ")}.` : "\nNothing needed covering.";
}
const ALLOWED_ACT_KINDS = new Set(["snapshot", "click", "fill", "fillSecret", "select", "press", "goto", "upload"]);

function asObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function requiredString(args: Record<string, unknown>, field: string): string | null {
  const v = args[field];
  return typeof v === "string" && v.trim().length > 0 ? v : null;
}

function optionalString(args: Record<string, unknown>, field: string): string | undefined {
  const v = args[field];
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

/** `page_act` shows the same view as `page_snapshot` unless asked otherwise, so `changes` compares with what was shown. */
function withUsableDefault(command: BatchItemCommand): BatchItemCommand {
  return command.kind === "snapshot" ? { ...command, view: command.view ?? "usable" } : command;
}

/** The server names signed-in users itself, so a claim is held under the name it gave. */
const claimName = (run: RunDetail, asked: string) => run.controlRequest?.name ?? run.controller?.name ?? asked;

/** Runs a claim-bearing server call; on `not_found` forgets the claim, on `conflict`/`forbidden` reconciles against the server's run state. */
async function withClaim<T>(client: Client, claims: ClaimStore, id: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ApiError) {
      if (err.code === "not_found") {
        claims.delete(id);
      } else if (err.code === "conflict" || err.code === "forbidden") {
        const latest = await client.call("runs.get", { params: { id } }).catch(() => null);
        if (latest) claims.reconcile(latest);
      }
    }
    throw err;
  }
}

/** Creates a low-level MCP `Server` backed by Baton's HTTP API. */
export function createBatonMcpServer(options: BatonMcpOptions): Server {
  const noTakeover = options.noTakeover === true;
  const waitTimeoutMs = options.waitTimeoutMs ?? DEFAULT_WAIT_MS;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;

  const server = new Server(
    { name: "baton", version: BATON_VERSION },
    { capabilities: { tools: {} }, instructions: serverInstructions(noTakeover) },
  );

  let automationToolsCache = new Map<string, Automation>();

  async function loadAutomationsMap(): Promise<Map<string, Automation>> {
    const client = await options.getClient();
    const list = await client.call("automations.list");
    const filtered = list.filter((a) => a.info !== null && (!options.only || options.only.has(a.name)));
    const mapped = mapAutomationToolNames(filtered);
    automationToolsCache = mapped;
    return mapped;
  }

  function controllerName(ctx: ServerContext): string {
    if (options.as) return options.as;
    const envelopeName = (ctx.mcpReq as { envelope?: { clientInfo?: { name?: string } } }).envelope?.clientInfo?.name;
    if (envelopeName) return envelopeName;
    const handshakeName = server.getClientVersion()?.name;
    if (handshakeName) return handshakeName;
    return "mcp";
  }

  async function isUnfinishedStepOnce(client: Client, run: RunDetail, known?: Automation): Promise<boolean> {
    if (!run.unfinishedStep) return false;
    if (known?.info) {
      return known.info.steps.some((s) => s.name === run.unfinishedStep && s.once);
    }
    try {
      const auto = await client.call("automations.get", { params: { name: run.automation } });
      return auto.info?.steps.some((s) => s.name === run.unfinishedStep && s.once) ?? false;
    } catch {
      return false;
    }
  }

  const around: NonNullable<BatonMcpOptions["around"]> = options.around ?? ((ctx, work) => work(ctx.mcpReq.signal));

  server.setRequestHandler("tools/list", async (_request, ctx) => around(ctx, listTools));

  async function listTools() {
    const tools: Tool[] = fixedTools(noTakeover);
    try {
      const mapped = await loadAutomationsMap();
      for (const [toolName, automation] of mapped) {
        tools.push(buildAutomationTool(toolName, automation));
      }
    } catch (err) {
      // When the server isn't running, still list the fixed tools instead of failing tools/list.
      if (!isConnectionError(err)) throw err;
    }
    return { tools };
  }

  server.setRequestHandler("tools/call", async (request, ctx): Promise<CallToolResult> => {
    const name = request.params.name;
    const args = asObject(request.params.arguments);
    return around(ctx, (signal) => callTool(name, args, ctx, signal));
  });

  async function callTool(name: string, args: Record<string, unknown>, ctx: ServerContext, signal: AbortSignal): Promise<CallToolResult> {
    if (noTakeover && TAKEOVER_TOOL_NAMES.has(name)) {
      return toolError(`Tool "${name}" is disabled (--no-takeover).`);
    }

    try {
      switch (name) {
        case "runs_list":
          return await handleRunsList(args);
        case "runs_show":
          return await handleRunsShow(args);
        case "runs_wait":
          return await handleRunsWait(args, signal);
        case "profiles_list":
          return await handleProfilesList(args);
        case "takeover_claim":
          return await handleTakeoverClaim(args, controllerName(ctx), signal);
        case "takeover_start":
          return await handleTakeoverStart(args, controllerName(ctx), signal);
        case "takeover_resume":
          return await handleTakeoverResume(args);
        case "takeover_release":
          return await handleTakeoverRelease(args);
        case "takeover_park":
          return await handleTakeoverPark(args);
        case "page_snapshot":
          return await handlePageSnapshot(args);
        case "page_act":
          return await handlePageAct(args);
        case "page_screenshot":
          return await handlePageScreenshot(args, signal);
        default:
          return await handleAutomationTool(name, args, signal);
      }
    } catch (err) {
      return formatToolError(err);
    }
  }

  async function handleRunsList(args: Record<string, unknown>): Promise<CallToolResult> {
    const client = await options.getClient();
    const rawLimit = typeof args.limit === "number" && Number.isInteger(args.limit) ? args.limit : MAX_LIST_LIMIT;
    const limit = Math.max(1, Math.min(MAX_LIST_LIMIT, rawLimit));
    const status = optionalString(args, "status") as RunStatus | undefined;
    const active = typeof args.active === "boolean" ? args.active : undefined;
    const automation = optionalString(args, "automation");
    const profile = optionalString(args, "profile");

    if (status === undefined && active === undefined) {
      const shared = {
        ...(automation ? { automation } : {}),
        ...(profile ? { profile } : {}),
        limit,
      };
      const [activePage, parkedPage] = await Promise.all([
        client.call("runs.list", { query: { ...shared, active: true } }),
        client.call("runs.list", { query: { ...shared, status: "parked" } }),
      ]);
      const byId = new Map<string, Run>();
      for (const r of [...activePage.runs, ...parkedPage.runs]) byId.set(r.id, r);
      const merged = [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id)).slice(0, limit);
      const total = activePage.total + parkedPage.total;
      return textResult(formatRunsList(merged, total));
    }

    const page = await client.call("runs.list", {
      query: {
        ...(status ? { status } : {}),
        ...(active !== undefined ? { active } : {}),
        ...(automation ? { automation } : {}),
        ...(profile ? { profile } : {}),
        limit,
      },
    });
    return textResult(formatRunsList(page.runs, page.total));
  }

  async function handleRunsShow(args: Record<string, unknown>): Promise<CallToolResult> {
    const id = requiredString(args, "run");
    if (!id) return toolError('Missing required string "run".');
    const client = await options.getClient();
    const run = await client.call("runs.get", { params: { id } });
    const held = options.claims.reconcile(run);
    const once = await isUnfinishedStepOnce(client, run);
    return textResult(formatRun(run, { held, unfinishedStepIsOnce: once, noTakeover }));
  }

  async function handleRunsWait(args: Record<string, unknown>, signal: AbortSignal): Promise<CallToolResult> {
    const id = requiredString(args, "run");
    if (!id) return toolError('Missing required string "run".');
    const client = await options.getClient();
    const current = await client.call("runs.get", { params: { id } });
    const waited = await waitForRun(client, current, { signal, timeoutMs: waitTimeoutMs, pollMs });
    const held = options.claims.reconcile(waited.run);
    const once = await isUnfinishedStepOnce(client, waited.run);
    return textResult(
      formatRun(waited.run, {
        timedOut: waited.timedOut,
        cancelled: waited.cancelled,
        held,
        unfinishedStepIsOnce: once,
        noTakeover,
      }),
    );
  }

  async function handleProfilesList(args: Record<string, unknown>): Promise<CallToolResult> {
    const client = await options.getClient();
    const group = optionalString(args, "group");
    const profiles = await client.call("profiles.list", { query: group ? { group } : {} });
    return textResult(formatProfilesList(profiles));
  }

  async function handleTakeoverClaim(args: Record<string, unknown>, asName: string, signal: AbortSignal): Promise<CallToolResult> {
    const id = requiredString(args, "run");
    if (!id) return toolError('Missing required string "run".');
    const when = (optionalString(args, "when") ?? "step") as TakeWhen;
    const client = await options.getClient();
    const claimed = await client.call("runs.claim", { params: { id }, body: { as: asName, when } });
    if (!options.claims.set(claimed.run.id, claimed.claimId, claimName(claimed.run, asName), client)) {
      return toolError("Server is shutting down; claim was released.");
    }

    const waited = await waitForClaim(client, claimed.run, asName, { signal, timeoutMs: waitTimeoutMs, pollMs });
    if (!waited.acquired && !waited.timedOut && !waited.cancelled) {
      options.claims.delete(claimed.run.id);
      return toolError(
        `Control did not pass to you: run ${waited.run.id} is ${waited.run.status}${waited.run.reason ? ` (${waited.run.reason})` : ""}.`,
      );
    }
    const held = options.claims.reconcile(waited.run);
    const once = await isUnfinishedStepOnce(client, waited.run);
    const secrets = held ? await client.call("runs.secrets", { params: { id: waited.run.id } }).catch(() => []) : undefined;
    return textResult(
      formatRun(waited.run, {
        held,
        timedOut: waited.timedOut,
        cancelled: waited.cancelled,
        unfinishedStepIsOnce: once,
        secrets,
      }),
    );
  }

  async function handleTakeoverStart(args: Record<string, unknown>, asName: string, signal: AbortSignal): Promise<CallToolResult> {
    const profile = requiredString(args, "profile");
    if (!profile) return toolError('Missing required string "profile".');
    const url = optionalString(args, "url");
    const client = await options.getClient();
    const deadline = Date.now() + waitTimeoutMs;

    const started = await client.call("runs.manual", { body: { profile, ...(url ? { url } : {}) } });
    if (signal.aborted || options.claims.isClosing) {
      await client.call("runs.stop", { params: { id: started.id } }).catch(() => {});
      return toolError("Cancelled before control was granted; manual run was stopped.");
    }

    const afterQueue = await waitWhileQueued(client, started, deadline, { signal, pollMs });
    if (afterQueue.cancelled || options.claims.isClosing) {
      await client.call("runs.stop", { params: { id: started.id } }).catch(() => {});
      return toolError("Cancelled before control was granted; manual run was stopped.");
    }
    if (afterQueue.timedOut) {
      return textResult(formatRun(afterQueue.run, { timedOut: true, waitThenClaim: true, held: false }));
    }

    const claimed = await client.call("runs.claim", { params: { id: afterQueue.run.id }, body: { as: asName, when: "end" } });
    const heldAs = claimName(claimed.run, asName);
    if (signal.aborted || options.claims.isClosing || !options.claims.set(claimed.run.id, claimed.claimId, heldAs, client)) {
      options.claims.delete(claimed.run.id);
      await client.call("runs.stop", { params: { id: started.id } }).catch(() => {});
      return toolError("Cancelled before control was granted; manual run was stopped.");
    }

    const remaining = Math.max(0, deadline - Date.now());
    const waited = await waitForClaim(client, claimed.run, asName, { signal, timeoutMs: remaining, pollMs });
    if (waited.cancelled || options.claims.isClosing) {
      options.claims.delete(claimed.run.id);
      await client.call("runs.stop", { params: { id: started.id } }).catch(() => {});
      return toolError("Cancelled before control was granted; manual run was stopped.");
    }
    if (!waited.acquired && !waited.timedOut) {
      options.claims.delete(claimed.run.id);
      return toolError(
        `Control did not pass to you: manual run ${waited.run.id} is ${waited.run.status}${waited.run.reason ? ` (${waited.run.reason})` : ""}.`,
      );
    }
    const held = options.claims.reconcile(waited.run);
    const secrets = held ? await client.call("runs.secrets", { params: { id: waited.run.id } }).catch(() => []) : undefined;
    return textResult(
      formatRun(waited.run, {
        held,
        timedOut: waited.timedOut,
        waitThenClaim: waited.timedOut,
        secrets,
      }),
    );
  }

  async function handleTakeoverResume(args: Record<string, unknown>): Promise<CallToolResult> {
    const id = requiredString(args, "run");
    if (!id) return toolError('Missing required string "run".');
    const from = optionalString(args, "from");
    const item = typeof args.item === "number" && Number.isInteger(args.item) ? args.item : undefined;
    const claim = options.claims.get(id);
    const client = await options.getClient();
    const run = await withClaim(client, options.claims, id, () =>
      client.call("runs.resume", {
        params: { id },
        body: { ...(claim ? { claim } : {}), ...(from ? { from } : {}), ...(item !== undefined ? { item } : {}) },
      }),
    );
    options.claims.delete(id);
    return textResult(formatRun(run, { held: false }));
  }

  async function handleTakeoverRelease(args: Record<string, unknown>): Promise<CallToolResult> {
    const id = requiredString(args, "run");
    if (!id) return toolError('Missing required string "run".');
    const claim = options.claims.get(id);
    if (!claim) return toolError(`You do not hold a claim on run ${id}.`);
    const client = await options.getClient();
    const run = await withClaim(client, options.claims, id, () => client.call("runs.release", { params: { id }, body: { claim } }));
    options.claims.delete(id);
    return textResult(formatRun(run, { held: false }));
  }

  async function handleTakeoverPark(args: Record<string, unknown>): Promise<CallToolResult> {
    const id = requiredString(args, "run");
    if (!id) return toolError('Missing required string "run".');
    const reason = optionalString(args, "reason");
    const claim = options.claims.get(id);
    const client = await options.getClient();
    const run = await withClaim(client, options.claims, id, () =>
      client.call("runs.park", {
        params: { id },
        body: { ...(claim ? { claim } : {}), ...(reason ? { reason } : {}) },
      }),
    );
    options.claims.delete(id);
    return textResult(formatRun(run, { held: false }));
  }

  async function handlePageSnapshot(args: Record<string, unknown>): Promise<CallToolResult> {
    const id = requiredString(args, "run");
    if (!id) return toolError('Missing required string "run".');
    const rawView = args.view;
    if (rawView !== undefined && rawView !== "usable" && rawView !== "full") {
      return toolError('view must be "usable" or "full".');
    }
    const view: SnapshotView = rawView ?? "usable";
    if (args.changes !== undefined && typeof args.changes !== "boolean") {
      return toolError("changes must be a boolean.");
    }
    const changes = args.changes === true;
    const within = optionalString(args, "within");
    if (args.within !== undefined && within === undefined) {
      return toolError("within must be a non-empty ref string.");
    }
    const claim = options.claims.get(id);
    if (!claim) return toolError(`You do not hold run ${id}; call takeover_claim first.`);
    const client = await options.getClient();
    const result = await withClaim(client, options.claims, id, () =>
      client.call("runs.page", {
        params: { id },
        body: {
          claim,
          command: {
            kind: "snapshot",
            view,
            ...(changes ? { changes: true } : {}),
            ...(within ? { within } : {}),
          },
        },
      }),
    );
    return rawTextResult(formatPageSnapshot(result));
  }

  async function handlePageAct(args: Record<string, unknown>): Promise<CallToolResult> {
    const id = requiredString(args, "run");
    if (!id) return toolError('Missing required string "run".');
    const claim = options.claims.get(id);
    if (!claim) return toolError(`You do not hold run ${id}; call takeover_claim first.`);
    const commands = args.commands;
    if (!Array.isArray(commands) || commands.length < 1 || commands.length > 20) {
      return toolError("commands must be an array of 1 to 20 page commands.");
    }
    for (let i = 0; i < commands.length; i++) {
      const cmd = asObject(commands[i]);
      const kind = cmd.kind;
      if (typeof kind !== "string" || !ALLOWED_ACT_KINDS.has(kind)) {
        return toolError(`Command ${i} has unsupported kind "${String(kind)}". Allowed: ${[...ALLOWED_ACT_KINDS].join(", ")}.`);
      }
    }

    const client = await options.getClient();
    const res = await withClaim(client, options.claims, id, () =>
      client.call("runs.page", {
        params: { id },
        body: {
          claim,
          command: { kind: "batch", commands: commands.map(withUsableDefault) },
        },
      }),
    );
    const done = res.batch?.done ?? commands.length;
    const failed = res.batch?.failed ?? null;
    const text = formatPageAct(res, done, failed);
    return failed ? { isError: true, content: [{ type: "text", text }] } : rawTextResult(text);
  }

  async function handlePageScreenshot(args: Record<string, unknown>, signal: AbortSignal): Promise<CallToolResult> {
    const id = requiredString(args, "run");
    if (!id) return toolError('Missing required string "run".');
    const claim = options.claims.get(id);
    if (!claim) return toolError(`You do not hold run ${id}; call takeover_claim first.`);
    const fullPage = args.fullPage === true;
    const client = await options.getClient();
    const result = await withClaim(client, options.claims, id, () =>
      client.call("runs.page", {
        params: { id },
        body: { claim, command: { kind: "screenshot", maxBytes: MAX_PICTURE_BYTES, ...(fullPage ? { fullPage: true } : {}) } },
      }),
    );
    if (!result.file) return toolError("Screenshot did not produce an image file.");
    const file = await client.fetchFile(`${runFileUrl(id, result.file.name)}?claim=${encodeURIComponent(claim)}`, signal);
    return {
      content: [
        {
          type: "text",
          text: `${UNTRUSTED_PAGE_HEADER}\nScreenshot of ${result.title || "(no title)"} (${result.url})${coveredNote(result.covered)}`,
        },
        {
          type: "image",
          data: Buffer.from(file.data).toString("base64"),
          mimeType: file.contentType,
        },
      ],
    };
  }

  async function handleAutomationTool(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<CallToolResult> {
    let automation = automationToolsCache.get(name);
    if (!automation) {
      const fresh = await loadAutomationsMap();
      automation = fresh.get(name);
    }
    if (!automation) {
      return toolError(`Unknown tool: ${name}`);
    }

    const profile = requiredString(args, "profile");
    if (!profile) return toolError('Missing required string "profile".');

    const client = await options.getClient();
    const requestKey = optionalString(args, "requestKey");
    const started = await client.call("runs.start", {
      body: {
        automation: automation.name,
        profile,
        input: args.input === undefined ? {} : args.input,
        ...(requestKey ? { requestKey } : {}),
      },
    });

    const waited = await waitForRun(client, started, { signal, timeoutMs: waitTimeoutMs, pollMs });
    const once = await isUnfinishedStepOnce(client, waited.run, automation);
    return textResult(
      formatRun(waited.run, {
        timedOut: waited.timedOut,
        cancelled: waited.cancelled,
        held: false,
        unfinishedStepIsOnce: once,
        noTakeover,
      }),
    );
  }

  return server;
}
