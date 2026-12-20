import { createAssistantMessageEventStream, ToolCallArgumentsStream, type AssistantMessage, type AssistantMessageEvent, type AssistantMessageEventStream, type Context, type ImageContent, type Model, type SimpleStreamOptions, type TextContent, type Tool, type UserMessage } from "@earendil-works/pi-ai";
import { getModels, registerApiProvider } from "@earendil-works/pi-ai/compat";
import { isToolCallEventType, VERSION as PI_VERSION, type ExtensionAPI, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { query, type EffortLevel, type SDKMessage, type SettingSource, type ThinkingConfig } from "@anthropic-ai/claude-agent-sdk";
import type { Base64ImageSource, ContentBlockParam } from "@anthropic-ai/sdk/resources";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync } from "fs";
import { dirname } from "path";
import { PROVIDER_ID, messageContentToText } from "./convert.js";
import { QueryProcess } from "./query-process.js";
import { debugLogPath, diagLogPath } from "./log-paths.js";
import { applyLongContext, buildModels, claudeCodeModelId, extraUsageByChoice, type LongContextSettings } from "./models.js";
import { MCP_SERVER_NAME, MCP_TOOL_PREFIX } from "./skills.js";
import { extractAllToolResults as _extractAllToolResults, type McpResult } from "./extract-tool-results.js";
import { digestMessage } from "./message-digests.js";
import { newAssistantOutput, QueryContext } from "./query-state.js";
import { makePromptStream, userMessage, type PromptStream } from "./prompt-stream.js";
import { claudeCodeSettings, globalConfigPath, loadConfig, type Config } from "./config.js";
import { createToolServer } from "./mcp-server.js";
import { nonSystemMessages, toBridgeContext } from "./transcript.js";
import { forgetSessionCwd, rememberSessionCwd, rememberSummarySession, sessionCwdFor, summarySessionFor } from "./session-cwd.js";
import { updateUsage, type SdkUsage } from "./usage.js";
import { rateLimitResponse } from "./rate-limit.js";
import { BRIDGE_VERSION, packageVersion, setTraceNotifier, traceAssertReady, traceEvent, traceId, traceInput, traceQueryStart, traceSignalId, traceStrict } from "./cache-trace.js";
import { DEBUG, debug, makeCliDebugOptions, moduleInstanceId } from "./debug.js";
import { bundledClaudeExecutable, CC_CHILD_ENV, ccChildEnv, CLAUDE_MD_EXCLUDES, errorMessage, REASONING_TO_EFFORT, resultErrorText } from "./cc-child.js";

/** Unconditional diagnostic dump — for "should never happen" paths. Creates pi's agent
 *  dir itself: callers run inside streamSimple, where a missing dir must not throw. */
function diagDump(label: string, data: Record<string, unknown>) {
	const ts = new Date().toISOString();
	const entry = { ts, moduleInstanceId, label, ...data };
	const logPath = diagLogPath();
	mkdirSync(dirname(logPath), { recursive: true });
	appendFileSync(logPath, JSON.stringify(entry) + "\n");
	debug(`DIAG: ${label} (see ${logPath})`);
}

// --- Constants ---

// Marks which bridge module instance owns the registered provider's stream fn.
// Full registration policy (first vs later instances, shared vs own registry):
// see the "--- Provider ---" block in activate() below.
const ACTIVE_STREAM_SIMPLE_KEY = Symbol.for("claude-bridge:activeStreamSimple");

// MODELS is buildModels(getModels("anthropic")) — projection kept in models.js.
const MODELS = buildModels(getModels("anthropic"));
let providerSettings: NonNullable<Config["provider"]> = {};
let longContextSettings: LongContextSettings = { plan: "pro", longContextExtraUsage: false };

// --- Session persistence (Hob patch) ---

// Hob never reads, writes, trims, forks or deletes Claude Code's own session
// files (~/.claude/projects/*.jsonl): ~/.claude is the `claude` program's, and
// the bridge only spawns it. The mirror below is this process's own memory —
// which pi session's turns run on which CC session id, and how many pi
// messages that CC session has already seen. When the history continues it,
// Claude Code resumes its own session by id; when it does not (restart, edit,
// compaction, fork), Hob replays its own history through the SDK prompt and
// the CC session stays whatever it was.
interface SessionState {
	/** CC session id the conversation's turns run on. */
	sessionId: string;
	/** How many leading pi (non-system) messages that session already holds. */
	cursor: number;
	cwd: string;
	/** Context rewrites and interrupted queries require a fresh SDK replay. */
	needsRebuild?: boolean;
}

/** Mirror of the CC conversation one pi session's turns are running on. One
 *  entry per pi session: a bridge process serves several sessions at once
 *  (in-process subagents run their own AgentSessions), and a single shared
 *  slot forced them to fight over it — a length-matching foreign sync could
 *  REUSE another session's CC conversation. Keyed lookup removes the fight:
 *  each session's reads, writes and teardown marks touch only its own mirror.
 *
 *  One registry per process, shared by every module instance (Symbol.for, like
 *  MARK_REBUILD_HOOKS_KEY below): a /reload or worktree instance must see the
 *  newest in-memory state, or an old instance's completion could overwrite a
 *  newer mirror. Unattributed calls (a host that omits options.sessionId)
 *  cannot be told apart, so they share the "(none)" bucket. */
const SESSION_REGISTRY_KEY = Symbol.for("claude-bridge:sessionRegistry");
interface SessionRegistry {
	states: Map<string, SessionState>;
}
const sessionRegistry: SessionRegistry = ((globalThis as Record<symbol, unknown>)[SESSION_REGISTRY_KEY] as SessionRegistry | undefined)
	?? { states: new Map() };
(globalThis as Record<symbol, unknown>)[SESSION_REGISTRY_KEY] = sessionRegistry;
const sharedSessions = sessionRegistry.states;

/** The session key a pi session's provider calls address. */
function sessionKey(piSessionId: string | null | undefined): string {
	return piSessionId ?? "(none)";
}

/** The mirror for `piSessionId`, or null when this session has none yet. */
function sessionStateFor(piSessionId: string | null | undefined): SessionState | null {
	return sharedSessions.get(sessionKey(piSessionId)) ?? null;
}

/** Replace (or plant) the mirror for `piSessionId`. */
function setSessionStateFor(piSessionId: string | null | undefined, state: SessionState | null): void {
	if (state === null) sharedSessions.delete(sessionKey(piSessionId));
	else sharedSessions.set(sessionKey(piSessionId), state);
}

// pi replaced one of its sessions' history (compact, tree) rather than appending
// to it. Copied onto that session's parked queries (armStaleContexts), whose
// historyStale the tool-result path checks — the one provider call that never
// reaches syncSharedSession — so a query parked at a tool boundary is discarded
// rather than resumed (issue #101). Keyed by pi session id, not process-global: a bridge
// process serves several pi sessions at once (subagents run their own
// AgentSessions and can compact mid-run while the parent is parked), and
// marking across that boundary kills healthy queries (or, worse, rebuilds the
// parent around a compaction that never touched it).
const historyRewrittenBySession = new Set<string>();

/** Handlers that arm rewrite staleness, one per module instance. Worktree-
 *  spawned subagents can load this module fresh (pi's loader cache is keyed on
 *  cwd, and a worktree cwd clears it), while the serving instance — whose
 *  streamSimple the pi sessions actually call — is whoever registered first.
 *  A fresh instance must forward its session's rewrites to the serving one.
 *  Symbol.for: one registry per process, like SHARED_CAPTURES_KEY below. */
const MARK_REBUILD_HOOKS_KEY = Symbol.for("claude-bridge:markRebuildHooks");
type MarkRebuildHook = (piSession: string | null, event: string) => void;
const markRebuildHooks: Set<MarkRebuildHook> =
	((globalThis as Record<symbol, unknown>)[MARK_REBUILD_HOOKS_KEY] as Set<MarkRebuildHook> | undefined) ?? new Set();
(globalThis as Record<symbol, unknown>)[MARK_REBUILD_HOOKS_KEY] = markRebuildHooks;

/** pi mutated its messages array out from under us: force the next
 *  syncSharedSession down REBUILD, and arm the discard above. `piSession`
 *  is never null from an event handler (each pi session has its own runner);
 *  the "(none)" key covers a hypothetical unattributed caller. */
function markRebuildForSession(piSession: string | null, event: string): void {
	// The rewriting session's own mirror: the rewrite changed the history it was
	// built from, so its next sync must REBUILD rather than REUSE. Every other
	// session's mirror stays untouched — its conversation was never rewritten.
	const key = sessionKey(piSession);
	const state = sharedSessions.get(key);
	if (!state) {
		debug(`${event}: history rewritten, no session to mark yet ${sessionTag(piSession)}`);
	} else {
		sharedSessions.set(key, { ...state, needsRebuild: true });
		debug(`${event}: marking needsRebuild on session ${state.sessionId.slice(0, 8)} ${sessionTag(piSession)}`);
	}
	// Arming parked contexts cannot wait for delivery: the entry checks
	// `resultCtx.historyStale`, and a rewrite usually lands *while* the query is
	// parked (compaction runs inside pi's turn loop, not between provider calls).
	if (piSession) historyRewrittenBySession.add(piSession);
	armStaleContexts();
}

/** Copy each armed session's mark onto the parked queries built from it. */
function armStaleContexts(): void {
	for (const c of activeQueryContexts) {
		if (c.piSessionId && historyRewrittenBySession.has(c.piSessionId)) c.historyStale = true;
	}
}

// This instance enlists. Session ids reaching any hook equal options.sessionId
// on the serving instance's provider calls, so forwarding is safe: only the
// owning instance's contexts and SessionState match the key.
markRebuildHooks.add(markRebuildForSession);

/** Event handlers call this: it fans the rewrite out to every module instance
 *  in the process, of which exactly one is serving provider traffic for any
 *  given pi session. */
function sponsorMarkRebuildForSession(piSession: string | null, event: string): void {
	for (const hook of markRebuildHooks) hook(piSession, event);
}

// Pi doesn't pass tool results directly — it appends them to the context and calls
// the provider again. Thin wrapper over extract-tool-results.js that adds per-turn
// debug logging at the extraction boundary.
function extractAllToolResults(context: Context): McpResult[] {
	const results = _extractAllToolResults(context.messages as unknown as Array<{ role: string; [key: string]: unknown }>);
	if (DEBUG) {
		debug(`extractAllToolResults: ${results.length} results from ${context.messages.length} msgs`);
		debug(`extractAllToolResults: all msg roles:`, context.messages.map((m, i) => `[${i}]${m.role}`).join(" "));
		for (let r = 0; r < results.length; r++) {
			debug(`extractAllToolResults: result[${r}] id=${results[r].toolCallId}${results[r].isError ? " ERROR" : ""} preview:`, JSON.stringify(results[r].content).slice(0, 150));
		}
	}
	return results;
}

/** Index of the first message of the current user turn — the trailing run of
 *  user messages that has not been written into the Claude Code session yet.
 *  Equals messages.length when the last message is not a user message.
 *
 *  Single source of truth for the history/prompt split: everything before this
 *  index is replayed as session history, everything from it onward becomes the
 *  prompt. Deriving both halves from one index is what keeps a message from
 *  landing in both — an extension appending a display-only user message after
 *  the real one (see issue #34) makes the turn longer than one message. */
function turnStart(messages: Context["messages"]): number {
	let i = messages.length;
	while (i > 0 && messages[i - 1].role === "user") i--;
	return i;
}

/** The user messages each pi session's last request ended with, to notice when pi
 *  never keeps them: an extension's `context` hook appending a message to every
 *  request (issue #246). Claude Code records each copy and puts its cache marker
 *  on it, so cutting the copy out on the next request leaves nothing cached past
 *  the system prompt. pi hands the provider a plain user message, so the warning
 *  can only quote it, not name the extension. */
const sentTurns = new Map<string, { index: number; digests: string[]; texts: string[]; dropped: number }>();
const DROPPED_TURNS_BEFORE_WARNING = 3;

function noticeDroppedTurn(piSessionId: string, messages: Context["messages"]): void {
	const start = turnStart(messages);
	const previous = sentTurns.get(piSessionId);
	const rewritten = historyRewrittenBySession.has(piSessionId);
	// A retry neither adds to nor breaks the streak; a rewrite (compaction, /tree) resets it.
	let dropped = previous && start === previous.index && !rewritten ? previous.dropped : 0;
	if (previous && start > previous.index && !rewritten) {
		const missing = previous.digests.findIndex((digest, i) => {
			const now = messages[previous.index + i];
			return now?.role !== "user" || digestMessage(now) !== digest;
		});
		if (missing !== -1) {
			dropped = previous.dropped + 1;
			const text = previous.texts[missing].replace(/\s+/g, " ").trim();
			debug(`provider: pi did not keep a message the previous request sent (${dropped} in a row): ${text.slice(0, 80)} ${sessionTag(piSessionId)}`);
			if (dropped === DROPPED_TURNS_BEFORE_WARNING) {
				const quote = text.length > 60 ? `${text.slice(0, 60)}...` : text;
				piUI?.notify(`Claude bridge: an extension adds a message to every request without saving it ("${quote}"), so every request rewrites the whole prompt cache. `
					+ "Disable that extension, or ask its author to save the message with pi.sendMessage instead of adding it in a context hook. "
					+ "See \"Extensions that add a message to every request\" in the pi-claude-bridge README.", "warning");
			}
		}
	}
	const turn = messages.slice(start) as UserMessage[];
	sentTurns.set(piSessionId, {
		index: start,
		digests: turn.map(digestMessage),
		texts: turn.map((m) => (typeof m.content === "string" ? m.content : messageContentToText(m.content))),
		dropped,
	});
}

/** Extract the current user turn as a prompt string. Returns null if the last message is not a user message. */
function extractUserPrompt(messages: Context["messages"]): string | null {
	const turn = messages.slice(turnStart(messages)) as UserMessage[];
	if (turn.length === 0) return null;
	// Drop empties before joining so an all-empty turn still yields "" and trips
	// the caller's empty-prompt guard rather than sending bare newlines.
	return turn
		.map((m) => (typeof m.content === "string" ? m.content : messageContentToText(m.content)))
		.filter((text) => text)
		.join("\n");
}

type PromptBlock = Extract<ContentBlockParam, { type: "text" }> | { type: "image"; source: Base64ImageSource };

/** Extract the current user turn, preserving images. Returns null if no images. */
function extractUserPromptBlocks(messages: Context["messages"]): PromptBlock[] | null {
	const turn = messages.slice(turnStart(messages)) as UserMessage[];
	if (turn.length === 0) return null;

	let hasImage = false;
	const blocks: PromptBlock[] = [];
	for (const message of turn) {
		const content: (TextContent | ImageContent)[] = typeof message.content === "string"
			? [{ type: "text", text: message.content }]
			: message.content;
		// Off-type content violates UserMessage's contract, so fail rather than
		// degrade — but name the shape, since the cause is almost always another
		// extension appending a malformed message, not this file.
		if (!Array.isArray(content)) {
			throw new Error(
				`extractUserPromptBlocks: user message content must be a string or block array, got ${typeof content} — likely a malformed message from another extension`,
			);
		}
		for (const block of content) {
			if (block.type === "text" && block.text) {
				blocks.push({ type: "text", text: block.text });
			} else if (block.type === "image") {
				// Guard before logging: data-less image blocks do occur, and reading
				// .length off the missing field in the debug template would throw
				// before this check ever runs (template args evaluate unconditionally).
				if (!block.data || !block.mimeType) {
					debug(`image block missing data or mimeType, skipping: keys=${Object.keys(block).join(",")}`);
					continue;
				}
				debug(`image block: mimeType=${block.mimeType}, data length=${block.data.length}`);
				hasImage = true;
				blocks.push({
					type: "image",
					source: {
						type: "base64",
						media_type: block.mimeType as Base64ImageSource["media_type"],
						data: block.data,
					},
				});
			}
		}
	}
	debug(`extractUserPromptBlocks: ${turn.length} msgs in turn, ${blocks.length} blocks, types=${blocks.map((b) => b.type).join(",")}`);
	return hasImage ? blocks : null;
}

/** Name a failure as a rate limit when a rejection preceded it.
 *
 *  pi has no typed rate-limit error — `stopReason` is only ever `"error"` and the sole carrier
 *  is `errorMessage` — so everything that reacts to a rate limit pattern-matches that string:
 *  pi-subagents gates `fallbackModels` on its own pattern list, and key-rotating extensions use
 *  their own. Claude Code words a subscription limit as "You're out of extra usage · resets
 *  6:30pm", which matches none of them, so an exhausted quota reads as a fatal error and the
 *  fallback chain never runs (issue #58).
 *
 *  Leading with "Claude quota exceeded — rate limit" rather than appending keeps both phrases
 *  in any truncated render, and avoids the `<tool> failed (exit N):` shape that pi-subagents
 *  treats as a tool failure and refuses to retry. "quota exceeded" is on pi-ai's non-retryable
 *  list, which wins over its retryable "rate limit" pattern, so pi hands the rejected window
 *  straight to fallback instead of retrying a limit that resets in hours (issue #183). */
function describeRateLimitFailure(rejection: { rateLimitType?: string; resetsAt?: number }, failure: string): string {
	const kind = rejection.rateLimitType ? ` (${rejection.rateLimitType})` : "";
	const resets = rejection.resetsAt ? ` — resets ${new Date(rejection.resetsAt * 1000).toLocaleTimeString()}` : ""; // resetsAt: Unix seconds (unit undocumented in the SDK; observed)
	return `Claude quota exceeded — rate limit${kind}${resets}: ${failure}`;
}

/** Why Anthropic would bill or refuse Extra Usage with the plan limit not reached: it
 *  classifies some system prompts as a third-party app's (diag/EXTRA-USAGE-400.md). */
const THIRD_PARTY_SUSPECT = "no plan limit was reported as reached, so Anthropic may have read the system prompt as a third-party app";

/** Reports to the call that owns the open stream, before its next event, as pi's own
 *  providers do. A failing consumer must not end the turn it is observing. */
async function reportHeldRateLimit(c: QueryContext, model: Model<any>): Promise<void> {
	const info = c.heldRateLimit;
	if (!info || !c.currentPiStream || !c.currentOnResponse) return;
	c.heldRateLimit = undefined;
	try {
		await c.currentOnResponse(rateLimitResponse(info), model);
	} catch (error) {
		debug("rate limit: onResponse failed", error);
	}
}

/** `context` must already be in bridge shape (toBridgeContext). */
function isolatedStreamFn(model: Model<any>, context: Context, options?: SimpleStreamOptions, traceCallId?: string): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	void runIsolatedSummary(model, context, options, stream, traceCallId);
	return stream;
}

/** Entry point for extensions that call pi-ai's complete()/stream() directly with a
 *  bridge model (session_query, pi-session-summary). Such a call is not part of pi's
 *  conversation even when it carries that conversation's sessionId, so it never touches
 *  the conversation's Claude Code session: a one-shot text prompt runs on the isolated
 *  path, anything else fails on the stream. */
function streamDirectCall(model: Model<any>, context: Context, options?: SimpleStreamOptions): AssistantMessageEventStream {
	const bridgeContext = toBridgeContext(context);
	const [message, ...rest] = bridgeContext.messages;
	const oneShot = !bridgeContext.tools?.length && rest.length === 0 && message?.role === "user"
		&& (typeof message.content === "string" || message.content.every((block) => block.type === "text"));
	if (oneShot) return isolatedStreamFn(model, bridgeContext, options);
	const stream = createAssistantMessageEventStream();
	const error = newAssistantOutput(model, "", "error", "claude-bridge: direct pi-ai calls support only a single text user message with no tools");
	queueMicrotask(() => endStream(stream, { type: "error", reason: "error", error }));
	return stream;
}

async function runIsolatedSummary(
	model: Model<any>,
	context: Context,
	options: SimpleStreamOptions | undefined,
	stream: AssistantMessageEventStream,
	traceCallId?: string,
): Promise<void> {
	let sdkQuery: ReturnType<typeof query> | undefined;
	let wasAborted = false;
	const traceQueryId = traceId("summary");
	const onAbort = () => {
		wasAborted = true;
		void sdkQuery?.interrupt().catch(() => {});
		try { sdkQuery?.close(); } catch {}
	};
	const endAborted = () => {
		debug("compact summary: aborted");
		endStream(stream, { type: "error", reason: "aborted", error: newAssistantOutput(model, "", "aborted", "Operation aborted") });
	};

	try {
		if (options?.signal?.aborted) return endAborted();
		const promptText = extractUserPrompt(context.messages);
		if (!promptText) throw new Error("runIsolatedSummary: one-off summary without a user prompt (last message is not user?)");
		const cwd = sessionCwdFor(summarySessionFor(options?.signal) ?? options?.sessionId);
		const claudeExecutable = providerSettings.pathToClaudeCodeExecutable || bundledClaudeExecutable();
		const cliModel = claudeCodeModelId(model, longContextSettings);
		// Honour the caller's reasoning level, same mapping as the provider path.
		const effort = effortForReasoning(model, options?.reasoning);
		const thinking = thinkingForReasoning(model, options?.reasoning);
		debug(`compact summary: spawn model=${cliModel} registeredModel=${model.id} effort=${effort ?? "default"}${thinking ? " thinking=disabled" : ""} promptLen=${promptText.length}`);

		sdkQuery = queryImpl({
			prompt: promptText,
			options: {
				cwd,
				env: traceQueryStart(traceQueryId, { kind: "isolated-summary", callId: traceCallId, model: cliModel }, ccChildEnv(options?.env)),
				// User settings as on the provider path (auth via env/apiKeyHelper, model
				// routing), but no customizations: this is a one-off call with the caller's own
				// prompt. --safe-mode drops CLAUDE.md, skills, plugins, hooks and custom output
				// styles (managed policy still applies); outputStyle covers built-in ones such
				// as "Concise"; --disable-slash-commands keeps a prompt that starts with "/" literal.
				settings: { outputStyle: "default" },
				extraArgs: { "safe-mode": null, "disable-slash-commands": null },
				tools: [],
				strictMcpConfig: true,
				settingSources: ["user"] as SettingSource[],
				skills: [],
				persistSession: false,
				systemPrompt: context.systemPrompt,
				model: cliModel,
				maxTurns: 1,
				...(effort ? { effort } : {}),
				...(thinking ? { thinking } : {}),
				...(claudeExecutable ? { pathToClaudeCodeExecutable: claudeExecutable } : {}),
				...makeCliDebugOptions("compact-summary"),
			},
		});

		if (options?.signal) {
			if (options.signal.aborted) onAbort();
			else options.signal.addEventListener("abort", onAbort, { once: true });
		}

		let assistantText = "";
		let finalText = "";
		let errorText: string | undefined;
		let usage: SdkUsage | undefined;
		let firstEventLogged = false;

		for await (const message of sdkQuery) {
			if (!firstEventLogged) {
				debug(`compact summary: first event type=${message.type}`);
				firstEventLogged = true;
			}
			if (wasAborted) break;

			if (message.type === "assistant") {
				for (const block of (message as any).message?.content ?? []) {
					if (block.type === "text" && typeof block.text === "string") assistantText += block.text;
				}
			} else if (message.type === "result") {
				logServedContextWindow("compact summary", message, model);
				usage = message.usage;
				errorText = resultErrorText(message);
				if (!errorText && message.subtype === "success") finalText = message.result || assistantText;
			}
		}

		if (wasAborted) return endAborted();

		const text = finalText || assistantText;
		if (errorText || !text.trim()) {
			const msg = errorText ?? "Claude Code summary returned empty text";
			debug(`compact summary: error ${msg}`);
			endStream(stream, { type: "error", reason: "error", error: newAssistantOutput(model, "", "error", msg) });
			return;
		}

		debug(`compact summary: done textLen=${text.length}`);
		const output = newAssistantOutput(model, text, "stop");
		if (usage) recordUsage(output, usage, model, null);
		endStream(stream, { type: "done", reason: "stop", message: output });
	} catch (err) {
		// Closing the query on abort can reject the iteration.
		if (wasAborted) return endAborted();
		const msg = errorMessage(err);
		debug("runIsolatedSummary threw; pushing terminal error", err);
		endStream(stream, { type: "error", reason: "error", error: newAssistantOutput(model, "", "error", msg) });
	} finally {
		options?.signal?.removeEventListener("abort", onAbort);
		if (sdkQuery) traceEvent("query-end", { queryId: traceQueryId, aborted: wasAborted });
		try { sdkQuery?.close(); } catch {}
	}
}

interface SyncResult {
	sessionId: string | null;
	preserveSharedSession?: boolean;
	replay?: Context["messages"];
}

// A session cannot be resumed after a restart or context rewrite. Replay only
// Hob's own history as SDK input; Claude Code alone manages its session files.
// Historical images are never re-sent: the whole history travels inside ONE
// SDK user message, so an inline image reads as an attachment of the current
// turn (the model answered a text-only message by describing "the three images
// attached here" — issue #71), and every replay re-uploads all of them. Each
// becomes a text placeholder instead; the current turn's own images still
// travel via extractUserPromptBlocks after the 「以下是当前消息：」 marker.
function replayBlocks(messages: Context["messages"]): ContentBlockParam[] {
	const blocks: ContentBlockParam[] = [{ type: "text", text: "以下是此前的对话与工具结果，按顺序作为历史参考；历史里的图片不重发，只以占位文字标注；最后一段是当前消息。" }];
	for (const message of messages) {
		const m = message as unknown as Record<string, unknown>;
		const text = JSON.stringify({ role: m.role, content: m.content, toolCallId: m.toolCallId, toolName: m.toolName, isError: m.isError }, (_key, value) => {
			if (value && typeof value === "object" && value.type === "image" && typeof value.data === "string" && typeof value.mimeType === "string") {
				return "[图片：这条历史消息当时带了一张图片，不在当前消息里]";
			}
			return value;
		});
		blocks.push({ type: "text", text: `历史消息：${text}` });
	}
	blocks.push({ type: "text", text: "以下是当前消息：" });
	return blocks;
}

/**
 * Ensure the shared session has all messages up to (but not including) the last user message.
 * Returns session ID to resume from, or null plus a replay payload when Hob's
 * history must be re-sent through the SDK prompt instead.
 */
// Resume an unchanged Claude session or replay Hob history through the SDK.
//
// System messages are pi's transcript representation of prompt and tool state, not
// conversation history — they are never counted against the cursor (issue #106).
// The mirror this sync coordinates belongs to the syncing pi session alone:
// every read and write below addresses sessionStateFor(piSessionId), so a
// foreign session's shape-matching context can never REUSE another session's
// CC conversation.
function syncSharedSession(
	messages: Context["messages"],
	cwd: string,
	_customToolNameToSdk?: Map<string, string>,
	_modelId?: string,
	piSessionId?: string | null,
): SyncResult {
	const sharedSession = sessionStateFor(piSessionId);
	const history = nonSystemMessages(messages);
	const priorMessages = history.slice(0, turnStart(history)); // everything before the current user turn

	// REUSE path
	//
	// Guard on priorMessages.length >= cursor: a shorter incoming context cannot
	// be a continuation of the cached session. This is the general invariant for
	// pi-side history rewrites such as /compact and session_tree: without it,
	// missed = [].slice(cursor) can falsely hit REUSE and resume an unrelated
	// longer CC session. See issue #25.
	if (sharedSession && !sharedSession.needsRebuild && priorMessages.length >= sharedSession.cursor) {
		const missed = priorMessages.slice(sharedSession.cursor);
		const trailingAssistantOnly =
			missed.length === 1 && (missed[0] as { role?: string }).role === "assistant";
		if (missed.length === 0 || trailingAssistantOnly) {
		if (trailingAssistantOnly) {
				setSessionStateFor(piSessionId, { ...sharedSession, cursor: priorMessages.length, cwd });
				debug(`Case 3: advanced cursor past trailing assistant, resuming session ${sharedSession.sessionId.slice(0, 8)}, cursor=${priorMessages.length}`);
			} else {
				debug(`Case 3: resuming session ${sharedSession.sessionId.slice(0, 8)}, cursor=${sharedSession.cursor}`);
			}
		debug(`syncResult: path=reuse sessionId=${sharedSession.sessionId} cursor=${sharedSession.cursor}`);
		return { sessionId: sharedSession.sessionId };
		}
	}
	// This is what keeps a caller with a pruned or short context from resuming
	// — then overwriting — the bucket's session: shorter-than-cursor means the
	// incoming history cannot be a continuation, so start clean and preserve.
	// Reentrant subagents reach it too (a subagent's priors are shorter than the
	// parent's cursor). The preserved conversation is left for its own session.
	// Only reachable when needsRebuild is false — user-facing history rewrites
	// (/compact, session_tree, /new, fork) set needsRebuild or clear the mirror
	// before the next syncSharedSession call.
	if (sharedSession && !sharedSession.needsRebuild && priorMessages.length < sharedSession.cursor) {
		debug(`Case 1 synthetic: clean start for shorter context, preserving shared session ${sharedSession.sessionId.slice(0, 8)}, cursor=${sharedSession.cursor}`);
		debug(`syncResult: path=clean-start preserve-shared sessionId=${sharedSession.sessionId} cursor=${sharedSession.cursor}`);
		return { sessionId: null, preserveSharedSession: true, replay: priorMessages };
	}

	// REBUILD path
	if (priorMessages.length === 0) {
		setSessionStateFor(piSessionId, null);
		debug(`Case 1: clean start, ${history.length} total messages`);
		debug(`syncResult: path=clean-start`);
		return { sessionId: null };
	}
	// Replay Hob's own history through the SDK rather than touching Claude Code files.
	setSessionStateFor(piSessionId, null);
	debug(`syncResult: path=replay priors=${priorMessages.length}`);
	return { sessionId: null, replay: priorMessages };
}

// The SDK's query(), or a test double (see setQuery).
let queryImpl: typeof query = query;

// @internal
export const __test = {
	setQuery(fn: typeof query | null) {
		queryImpl = fn ?? query;
	},
	resetSharedSession(piSessionId?: string) {
		// No id: full reset (the pre-map semantics — tests start from a blank slate).
		if (piSessionId === undefined) sharedSessions.clear();
		else setSessionStateFor(piSessionId, null);
		historyRewrittenBySession.clear();
		sentTurns.clear();
	},
	noticeDroppedTurn,
	/** A restart: drop memory. */
	forgetSessionMemory() {
		sharedSessions.clear();
	},
	markRebuildForSession,
	historyRewrittenBySession,
	armStaleContexts,
	discardRewrittenQuery,
	contextForToolResults,
	get activeQueryContexts() {
		return activeQueryContexts;
	},
	setSharedSession(piSessionId: string, state: SessionState | null) {
		setSessionStateFor(piSessionId, state);
	},
	getSharedSession(piSessionId: string) {
		return sessionStateFor(piSessionId);
	},
	setPiUI(ui: ExtensionUIContext | null) {
		piUI = ui;
	},
	resetAskClaudeWarning() {
		askClaudeWarningShown = false;
	},
	resetRateLimitWarn() {
		rateLimitWarnings.clear();
		warnedUnplannedOverage = false;
	},
	toBridgeContext,
	isolatedStreamFn,
	streamClaudeAgentSdk,
	effortForReasoning,
	thinkingForReasoning,
	syncSharedSession,
	extractUserPromptBlocks,
	replayBlocks,
	consumeQuery,
	finalizeCurrentStream,
	resultErrorText,
	deliverToolResults,
	drainForAbort,
	CC_CHILD_ENV,
	ccChildEnv,
	buildMcpServers,
};

// --- Provider helpers: tool name mapping ---

// Provider path: the query runs with `tools: []`, so the only tools CC can
// legitimately call are the pi tools we serve over MCP. Any other name is the
// model hallucinating a builtin (`bash`, `Bash`, `Edit`, an MCP server we don't
// serve). CC answers those itself with "No such tool available" and retries
// inside the same query, never dispatching them to our MCP server — so a tool
// call under such a name must not reach pi. Forwarding one ran a tool CC never
// dispatched (real side effects) and, because the retry carries a fresh
// tool_use id, left the handler for the retry with no result to release it:
// pi's result arrived keyed to the dead id, and both sides deadlocked.
// Names match exactly: CC dispatches only the name we serve, so a served name
// in the wrong case is one of these too.
function piToolNameFor(name: string, customToolNameToPi: Map<string, string>): string | undefined {
	return customToolNameToPi.get(name);
}

// Renames for Claude Code SDK param names that differ from pi's native names.
// Keys not listed here pass through unchanged, so new pi params work automatically.
const SDK_KEY_RENAMES: Record<string, Record<string, string>> = {
	read:  { file_path: "path" },
	write: { file_path: "path" },
	edit:  { file_path: "path", old_string: "oldText", new_string: "newText", old_text: "oldText", new_text: "newText" },
};

// Maps SDK tool args to pi tool args via key renaming + pass-through.
// Pi's own prepareArguments hooks handle any structural transforms (e.g. edit oldText/newText → edits[]).
function mapToolArgs(
	toolName: string, args: Record<string, unknown> | undefined,
): Record<string, unknown> {
	const input = args ?? {};
	const renames = SDK_KEY_RENAMES[toolName.toLowerCase()];
	const result: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(input)) {
		const piKey = renames?.[key] ?? key;
		if (!(piKey in result)) result[piKey] = value; // first alias wins
	}
	if (toolName.toLowerCase() === "edit") {
		const single = (value: unknown): boolean => Boolean(value && typeof value === "object"
			&& typeof (value as Record<string, unknown>).oldText === "string" && typeof (value as Record<string, unknown>).newText === "string");
		if (typeof result.edits === "string") {
			try {
				const parsed: unknown = JSON.parse(result.edits);
				if (Array.isArray(parsed)) result.edits = parsed;
				else if (single(parsed)) result.edits = [parsed];
			} catch { /* Invalid JSON is left for pi's argument validation. */ }
		} else if (single(result.edits)) result.edits = [result.edits];
	}
	return result;
}

// --- Query state ---
// QueryContext lives in query-state.js so tests can import it without
// activating the extension.

// Global (not query state):
let piUI: ExtensionUIContext | null = null;
setTraceNotifier((message) => {
	debug(message);
	piUI?.notify(message, "error");
});
const activeQueryContexts = new Set<QueryContext>();

// Whoever had the old askClaude setting on lost the tool on upgrade. Warned at most once
// per module instance, which pi's per-session reruns of the factory below share.
let askClaudeWarningShown = false;

// Share notice dedupe across queries and sessions, but track each plan window separately.
const rateLimitWarnings = new Map<string | undefined, { resetsAt?: number; step: number; threshold?: number }>();
let warnedUnplannedOverage = false;

/** Close every query a shutting-down pi session still holds, keeping its progress
 *  for a later resume. Scoped to that session: subagents run in the parent's
 *  process and shut down while the parent's query is still live.
 *
 *  A live query here is expected: a tool that returns `terminate: true` ends pi's
 *  run with Claude Code still parked on its result, and that child would keep the
 *  process alive after pi is done (issue #210). A context with no query is a leak
 *  that costs something real: it routes a later orphaned tool result into the
 *  delivery path and returns a stream nobody ends. That leak was present on every
 *  single happy-path run and no test noticed, because nothing asserted that
 *  anything ends clean — so assert it where the real sessions are, and let
 *  diag/audit-warnings.mjs scan for it. */
function closeSessionQueries(piSessionId: string): void {
	for (const c of [...activeQueryContexts]) {
		if (c.piSessionId !== piSessionId) continue;
		debug(
			`${c.activeQuery ? "session_shutdown: closing parked query" : "WARNING: session_shutdown left a context with no query"} — `
			+ `pendingToolCalls=${c.pendingToolCalls.size} promptStream=${c.promptStream !== null}`,
		);
		discardRewrittenQuery(c);
	}
}

/** The parked query of this pi session that these results answer. Tool-call ids
 *  repeat across sessions whenever one copies another's history (a fork, a worker
 *  seeded from its host), so an id alone could deliver one session's turn into
 *  another's Claude Code query. */
function contextForToolResults(results: McpResult[], piSessionId: string | null): QueryContext | undefined {
	for (const result of results) {
		const id = result.toolCallId;
		if (!id) continue;
		for (const queryCtx of activeQueryContexts) {
			if (queryCtx.piSessionId !== piSessionId) continue;
			if (queryCtx.pendingToolCalls.has(id) || queryCtx.pendingResults.has(id) || queryCtx.turnToolCallIds.includes(id)) {
				return queryCtx;
			}
		}
	}
	return undefined;
}

function resolveMcpTools(context: Context): {
	mcpTools: Tool[];
	customToolNameToSdk: Map<string, string>;
	customToolNameToPi: Map<string, string>;
} {
	const mcpTools = context.tools ?? [];
	const customToolNameToSdk = new Map<string, string>();
	const customToolNameToPi = new Map<string, string>();
	for (const tool of mcpTools) {
		const sdkName = `${MCP_TOOL_PREFIX}${tool.name}`;
		customToolNameToSdk.set(tool.name, sdkName);
		customToolNameToSdk.set(tool.name.toLowerCase(), sdkName);
		customToolNameToPi.set(sdkName, tool.name);
	}

	return { mcpTools, customToolNameToSdk, customToolNameToPi };
}

// Creates an MCP server that bridges pi tools to the SDK. Each tool handler
// blocks on a Promise until pi delivers the tool result via streamSimple.
// Handlers receive their toolCallId from Claude's tools/call _meta, so results
// are matched by ID end to end.
//
// The handler and pi's result can arrive in either order, hence the two maps:
// a result that lands first waits in `pendingResults` for the handler to claim
// it, and a handler that runs first parks its resolver in `pendingToolCalls`.
// Handlers close over the captured `queryCtx`, ensuring they operate on the
// correct query's state while multiple queries run concurrently.
function buildMcpServers(tools: Tool[], queryCtx: QueryContext): Record<string, ReturnType<typeof createToolServer>> | undefined {
	if (!tools.length) return undefined;
	const mcpTools = tools.map((tool) => ({
		name: tool.name,
		description: tool.description,
		inputSchema: tool.parameters,
		handler: async (toolCallId: string) => {
			queryCtx.dispatchedToolCalls.add(toolCallId);
			if (queryCtx.pendingResults.has(toolCallId)) {
				const result = queryCtx.pendingResults.get(toolCallId)!;
				queryCtx.pendingResults.delete(toolCallId);
				debug(`mcp handler: ${tool.name} [${toolCallId}] → resolved from queue (${queryCtx.pendingResults.size} remaining)`);
				return result;
			}
			debug(`mcp handler: ${tool.name} [${toolCallId}] → waiting`);
			return new Promise<McpResult>((resolve) => {
				queryCtx.pendingToolCalls.set(toolCallId, { toolName: tool.name, resolve });
			});
		},
	}));
	return { [MCP_SERVER_NAME]: createToolServer(MCP_SERVER_NAME, mcpTools) };
}

// --- Usage helpers ---

// One process serves several pi sessions at once (in-process subagents), so log
// lines diag/audit-cache.mjs pairs on carry the pi session they belong to.
function sessionTag(piSessionId: string | null | undefined): string {
	return `piSession=${piSessionId ?? "none"}`;
}

// The counter mapping lives in usage.ts; the debug line is this side's job, so every
// call site logs the same way rather than three times over.
function recordUsage(output: AssistantMessage, usage: SdkUsage, model: Model<any>, piSessionId: string | null): void {
	const { cachePct, reasoning } = updateUsage(output, usage, model);
	const reasoningText = reasoning == null ? "" : ` reasoning=${reasoning}`;
	debug(`usage: in=${output.usage.input} out=${output.usage.output} cacheRead=${output.usage.cacheRead} cacheWrite=${output.usage.cacheWrite} total=${output.usage.totalTokens}${reasoningText} cachePct=${cachePct}% model=${model.id} ${sessionTag(piSessionId)}`);
}

// Log the *served* context window reported by an SDK result message
// (modelUsage[id].contextWindow), which can differ from the window pi
// registered (model.contextWindow) when the runtime entitlement doesn't
// match the docs — e.g. bare Opus served 200K on Pro, or [1m] not honored.
// The result message's modelUsage is otherwise discarded; this makes the
// gap observable. See issue #18.
function logServedContextWindow(label: string, message: SDKMessage, model: Model<any>): void {
	if (!DEBUG) return;
	const modelUsage = (message as any).modelUsage as Record<string, { contextWindow?: number; maxOutputTokens?: number }> | undefined;
	if (!modelUsage) return;
	for (const [k, v] of Object.entries(modelUsage)) {
		debug(`${label}: served contextWindow=${v.contextWindow ?? "?"} maxOutputTokens=${v.maxOutputTokens ?? "?"} servedModel=${k} registered=${model.contextWindow}`);
	}
}

// --- Effort level mapping ---

const VALID_EFFORTS = new Set<string>(["low", "medium", "high", "xhigh", "max"]);

// Prefer the model's own thinkingLevelMap (per-model overrides — e.g. a map can
// route xhigh→xhigh where the generic table maps xhigh→max). pi-ai's catalog
// ships a map for most Claude models; the table above covers models without
// one, and the levels a map leaves unnamed. A null entry means the level is
// unsupported on that model: no effort argument is sent, so Claude Code's own
// default applies rather than the generic table's value. Map values are
// provider-generic strings, so a map value is trusted only when it names a
// level CC accepts.
function effortForReasoning(model: Model<any>, reasoning: string | undefined): EffortLevel | undefined {
	if (!reasoning) return undefined;
	const mapped = thinkingLevelMap(model)?.[reasoning];
	if (mapped === undefined) return REASONING_TO_EFFORT[reasoning];
	return VALID_EFFORTS.has(mapped as EffortLevel) ? mapped as EffortLevel : undefined;
}

// Pi sends no reasoning level when thinking is off, and Claude Code then applies
// its own default (thinking on). Disable thinking the way pi-ai's Anthropic
// provider does: for reasoning models, unless the model's thinkingLevelMap marks
// "off" unsupported (null), as on models that always think.
function thinkingForReasoning(model: Model<any>, reasoning: string | undefined): ThinkingConfig | undefined {
	if (reasoning || !model.reasoning || thinkingLevelMap(model)?.off === null) return undefined;
	return { type: "disabled" };
}

// pi-ai derives ThinkingLevelMap from a pi-schema schema, which types as `unknown`
// without strictNullChecks (off in this repo).
function thinkingLevelMap(model: Model<any>): Partial<Record<string, string | null>> | undefined {
	return model.thinkingLevelMap as Partial<Record<string, string | null>> | undefined;
}

// --- Provider helpers: misc ---

function mapStopReason(reason: string | undefined): "stop" | "length" | "toolUse" {
	switch (reason) {
		case "tool_use": return "toolUse";
		case "max_tokens": return "length";
		case "end_turn": default: return "stop";
	}
}


// --- Provider: streaming function ---
//
// Push-based streaming with MCP tool bridge:
// 1. streamSimple starts a query() and kicks off consumeQuery() in background
// 2. consumeQuery() iterates the SDK generator, pushing events to currentPiStream
// 3. On tool_use: ends the current pi stream, nulls it out. The MCP handler
//    blocks the generator naturally — no events arrive until resolved.
// 4. Pi executes the tool, calls streamSimple again. We swap in the new stream,
//    resolve the MCP handler, and the generator unblocks — events flow to new stream.
//
// Completed SDK echoes are recorded even while no UI stream is attached.
// Each fresh query owns a separate context, including during discard/exit.

const completedStreams = new WeakSet<object>();

/** Push a stream's terminal event and end it. Marked complete before end():
 *  claimCurrentPiStream's stale-stream warning and bindRunSignal read the mark. */
function endStream(stream: AssistantMessageEventStream, event: AssistantMessageEvent): void {
	stream.push(event);
	completedStreams.add(stream);
	stream.end();
}

/** End the context's current pi stream with `event` and detach it. The caller
 *  must have checked that there is one. */
function endCurrentPiStream(c: QueryContext, event: AssistantMessageEvent): void {
	endStream(c.currentPiStream!, event);
	c.currentPiStream = null;
}

/** The turn stopped on a tool call: end pi's stream so pi runs the tool. */
function endToolUseTurn(c: QueryContext): void {
	c.turnOutput!.stopReason = "toolUse";
	markAssistantRendered(c);
	endCurrentPiStream(c, { type: "done", reason: "toolUse", message: c.turnOutput! });
}

/** Append a complete text block to the turn and stream it to pi. */
function pushTextBlock(c: QueryContext, text: string): void {
	ensureTurnStarted(c);
	c.turnBlocks.push({ type: "text", text });
	const idx = c.turnBlocks.length - 1;
	c.currentPiStream?.push({ type: "text_start", contentIndex: idx, partial: c.turnOutput });
	c.currentPiStream?.push({ type: "text_delta", contentIndex: idx, delta: text, partial: c.turnOutput });
	c.currentPiStream?.push({ type: "text_end", contentIndex: idx, content: text, partial: c.turnOutput });
}

function claimCurrentPiStream(stream: AssistantMessageEventStream, label: string, c: QueryContext, options: SimpleStreamOptions | undefined): void {
	if (c.currentPiStream && !completedStreams.has(c.currentPiStream as object)) {
		debug(`WARNING: currentPiStream overwritten before terminal event (${label}); activeQuery=${Boolean(c.activeQuery)} pendingHandlers=${c.pendingToolCalls.size}`);
	}
	c.currentPiStream = stream;
	c.currentOnResponse = options?.onResponse;
}

function ensureTurnStarted(c: QueryContext): void {
	if (!c.turnStarted && c.currentPiStream && c.turnOutput) {
		c.currentPiStream!.push({ type: "start", partial: c.turnOutput });
		c.turnStarted = true;
	}
}

/** Mark this turn's assistant steps as rendered into a pi stream. A completed
 *  echo can trail tool-result delivery; without the mark it would be rendered
 *  again into the new stream that the delivery attached. */
function markAssistantRendered(c: QueryContext): void {
	const output = c.turnOutput;
	if (!output || output.stopReason === "error" || output.stopReason === "aborted" || c.turnEmissionRecorded) return;
	c.turnEmissionRecorded = true;
	const ids = c.turnAssistantIds.length ? [...c.turnAssistantIds] : c.lastAssistantMessageId ? [c.lastAssistantMessageId] : [];
	for (const id of ids) {
		const step = c.assistantSteps.get(id);
		if (step) step.rendered = true;
	}
}

/** CC took this input into a turn: record it, and drop it from the steers that
 * keep stdin open. Stdin still stays open until that turn's result, since its
 * MCP calls need it. Returns whether it was still pending. */
/** CC took a replayed input into its conversation: drop it from the steers that
 *  keep stdin open. Stdin still stays open until that turn's result, since its
 *  MCP calls need it. */
function incorporate(c: QueryContext, uuid: string): boolean {
	return c.pendingSteerUuids.delete(uuid);
}

/** Track completed SDK assistant blocks (keyed by API message id) for tool-arg
 *  finishing and rejection reporting, and acknowledge replayed steers. Content
 *  rendering happens in processStreamEvent / processAssistantMessage. */
function recordAssistantStep(message: SDKMessage, names: Map<string, string>, c: QueryContext): void {
	if (message.type === "user" && message.parent_tool_use_id === null && message.uuid) {
		if ("isReplay" in message && message.isReplay === true) incorporate(c, message.uuid);
	}
	if (message.type !== "assistant" || message.parent_tool_use_id !== null || message.message.model === "<synthetic>" || message.aborted) return;
	const id = message.message.id;
	let step = c.assistantSteps.get(id);
	if (!step) c.assistantSteps.set(id, step = { content: [], seen: new Set() });
	if (step.seen.has(message.uuid)) return;
	step.seen.add(message.uuid);
	if (!step.rendered) c.lastAssistantMessageId = id;
	for (const block of message.message.content) {
		if (block.type === "text" && block.text) step.content.push({ type: "text", text: block.text });
		else if (block.type === "thinking") step.content.push({ type: "thinking", thinking: block.thinking, thinkingSignature: block.signature });
		else if (block.type === "tool_use") {
			const name = piToolNameFor(block.name, names);
			if (name) step.content.push({ type: "toolCall", id: block.id, name, arguments: mapToolArgs(name, block.input as Record<string, unknown>) } as AssistantMessage["content"][number]);
		}
	}
	step.uuid = message.uuid;
}

function finalizeCurrentStream(c: QueryContext): void {
	if (!c.currentPiStream || !c.turnOutput) return;
	debug(`provider: finalizeCurrentStream called, turnOutput=${JSON.stringify({stopReason: c.turnOutput!.stopReason, error: c.turnOutput!.errorMessage})}`);
	if (!c.turnStarted) ensureTurnStarted(c);
	if (c.turnOutput.stopReason === "error") {
		endCurrentPiStream(c, { type: "error", reason: "error", error: c.turnOutput });
	} else {
		const reason = c.turnOutput.stopReason === "length" ? "length" : "stop";
		markAssistantRendered(c);
		endCurrentPiStream(c, { type: "done", reason, message: c.turnOutput });
	}
}

/** Maps Anthropic stream events to pi stream events (text, thinking, toolcall).
 *  On message_stop with tool_use: ends currentPiStream so pi can execute the tool. */
function processStreamEvent(
	message: SDKMessage,
	customToolNameToPi: Map<string, string>,
	model: Model<any>,
	c: QueryContext,
): void {
	if (!c.currentPiStream || !c.turnOutput) return;
	c.turnSawStreamEvent = true;
	const event = (message as SDKMessage & { event: any }).event;

	if (event?.type === "message_start") {
		// Still open from an earlier message_start: Claude Code gave up on that
		// stream and is retrying it. Its blocks were never completed.
		if (c.turnStreamOpen) dropAbandonedStreamBlocks(c, `restreamed as ${event.message?.id}`);
		c.turnToolCallIds = [];
		c.turnStreamMessageId = event.message?.id;
		if (c.turnStreamMessageId && !c.turnAssistantIds.includes(c.turnStreamMessageId)) c.turnAssistantIds.push(c.turnStreamMessageId);
		c.turnStreamOpen = true;
		c.turnStreamBlockStart = c.turnBlocks.length;
		if (event.message?.usage) recordUsage(c.turnOutput, event.message.usage, model, c.piSessionId);
		return;
	}

	if (event?.type === "content_block_start") {
		ensureTurnStarted(c);
		if (event.content_block?.type === "text") {
			c.turnBlocks.push({ type: "text", text: "", index: event.index });
			c.currentPiStream!.push({ type: "text_start", contentIndex: c.turnBlocks.length - 1, partial: c.turnOutput });
		} else if (event.content_block?.type === "thinking") {
			c.turnBlocks.push({ type: "thinking", thinking: "", thinkingSignature: "", index: event.index });
			c.currentPiStream!.push({ type: "thinking_start", contentIndex: c.turnBlocks.length - 1, partial: c.turnOutput });
		} else if (event.content_block?.type === "tool_use") {
			const piName = piToolNameFor(event.content_block.name, customToolNameToPi);
			if (!piName) {
				debug(`processStreamEvent: skipping tool_use for unserved tool ${event.content_block.name} [${event.content_block.id}] — CC rejects it and retries`);
				return;
			}
			c.turnToolCallIds.push(event.content_block.id);
			const block = {
				type: "toolCall", id: event.content_block.id,
				name: piName,
				arguments: (event.content_block.input as Record<string, unknown>) ?? {},
				index: event.index,
			};
			c.turnBlocks.push(block);
			c.turnToolArgStreams.set(block, new ToolCallArgumentsStream());
			c.currentPiStream!.push({ type: "toolcall_start", contentIndex: c.turnBlocks.length - 1, partial: c.turnOutput });
		} else {
			debug("processStreamEvent: unhandled content_block_start type", event.content_block?.type);
		}
		return;
	}

	if (event?.type === "content_block_delta") {
		const index = c.turnBlocks.findIndex((b: any) => b.index === event.index);
		const block = c.turnBlocks[index];
		if (!block) return;
		if (event.delta?.type === "text_delta" && block.type === "text") {
			block.text += event.delta.text;
			c.currentPiStream!.push({ type: "text_delta", contentIndex: index, delta: event.delta.text, partial: c.turnOutput });
		} else if (event.delta?.type === "thinking_delta" && block.type === "thinking") {
			block.thinking += event.delta.thinking;
			c.currentPiStream!.push({ type: "thinking_delta", contentIndex: index, delta: event.delta.thinking, partial: c.turnOutput });
		} else if (event.delta?.type === "input_json_delta" && block.type === "toolCall") {
			const delta = event.delta.partial_json ?? "";
			const argStream = c.turnToolArgStreams.get(block);
			if (argStream) {
				const parsed = argStream.append(delta);
				if (argStream.text) block.arguments = parsed;
			}
			c.currentPiStream!.push({ type: "toolcall_delta", contentIndex: index, delta, partial: c.turnOutput });
		} else if (event.delta?.type === "signature_delta" && block.type === "thinking") {
			block.thinkingSignature = (block.thinkingSignature ?? "") + event.delta.signature;
		} else {
			debug("processStreamEvent: unhandled content_block_delta type", event.delta?.type);
		}
		return;
	}

	if (event?.type === "content_block_stop") {
		const index = c.turnBlocks.findIndex((b: any) => b.index === event.index);
		const block = c.turnBlocks[index];
		if (!block) return;
		delete block.index;
		if (block.type === "text") {
			c.currentPiStream!.push({ type: "text_end", contentIndex: index, content: block.text, partial: c.turnOutput });
		} else if (block.type === "thinking") {
			c.currentPiStream!.push({ type: "thinking_end", contentIndex: index, content: block.thinking, partial: c.turnOutput });
		} else if (block.type === "toolCall") {
			c.turnSawToolCall = true;
			const argStream = c.turnToolArgStreams.get(block);
			c.turnToolArgStreams.delete(block);
			// CC's finished tool_use (already in assistantSteps) carries the input it
			// runs and records, e.g. "5" converted for an integer param. Copied so pi
			// can change its arguments without changing the recorded step.
			const finished = c.assistantSteps.get(c.turnStreamMessageId!)?.content
				.find((b): b is Extract<typeof b, { type: "toolCall" }> => b.type === "toolCall" && b.id === block.id);
			if (finished) block.arguments = { ...finished.arguments };
			else {
				debug(`WARNING: Claude Code's finished tool_use ${block.id} did not arrive before content_block_stop; keeping the streamed arguments`);
				if (argStream?.text) {
					const { arguments: parsed, argumentsError } = argStream.finish();
					block.arguments = mapToolArgs(block.name, parsed);
					if (argumentsError) block.argumentsError = argumentsError;
				} else {
					block.arguments = mapToolArgs(block.name, block.arguments);
				}
			}
			c.currentPiStream!.push({ type: "toolcall_end", contentIndex: index, toolCall: block, partial: c.turnOutput });
		}
		return;
	}

	if (event?.type === "message_delta") {
		c.turnOutput.stopReason = mapStopReason(event.delta?.stop_reason);
		if (event.usage) recordUsage(c.turnOutput, event.usage, model, c.piSessionId);
		return;
	}

	if (event?.type === "message_stop") {
		dropUnfinishedStreamBlocks(c, `message_stop for ${c.turnStreamMessageId}`);
		c.turnStreamOpen = false;
	}

	if (event?.type === "message_stop" && c.turnSawToolCall) {
		// Tool call complete — end this pi stream. The SDK will still yield an
		// assistant message for this turn, but currentPiStream=null causes
		// consumeQuery to skip it. The MCP handler blocks the generator until
		// pi delivers the tool result via the next streamSimple call.
		endToolUseTurn(c);
		return;
	}

	if (event?.type !== "message_stop" && event?.type !== "ping") {
		debug("processStreamEvent: unhandled event type", event?.type);
	}
}

/** Remove the blocks of the message that just stopped which never got their own
 *  content_block_stop, because the stream was cut inside them. A tool call left
 *  that way carries whatever JSON survived the cut — `{}` when no delta landed at
 *  all — under an id Claude Code drops from its own conversation before resuming
 *  the turn, so it will never dispatch that id and nothing could answer a result
 *  keyed to it; pi would reject the call, and its result would sit unmatched while
 *  the resumed call waited in a handler. A thinking block left that way has no
 *  signature.
 *
 *  Per block rather than per message: Claude Code keeps the blocks that did
 *  complete, tool calls included, and one it dispatched while pi was never told is
 *  the same deadlock the other way round. Nothing here ends the pi turn — with no
 *  finished tool call left the resume is more of this same turn, and a turn ended
 *  here would leave the real call with no stream to arrive on. */
function dropUnfinishedStreamBlocks(c: QueryContext, why: string): void {
	const dropped: string[] = [];
	for (let i = c.turnBlocks.length - 1; i >= c.turnStreamBlockStart; i--) {
		// `index` is deleted at content_block_stop, so it marks a block that never closed.
		if (c.turnBlocks[i].index === undefined) continue;
		dropped.push(`${c.turnBlocks[i].type}${c.turnBlocks[i].id ? `[${c.turnBlocks[i].id}]` : ""}`);
		c.turnToolArgStreams.delete(c.turnBlocks[i]);
		c.turnBlocks.splice(i, 1);
	}
	if (!dropped.length) return;
	debug(`dropUnfinishedStreamBlocks: ${why}; dropped ${dropped.reverse().join(",")}`);
	c.turnToolCallIds = c.turnBlocks.filter((b: any) => b.type === "toolCall").map((b: any) => b.id);
	c.turnSawToolCall = c.turnBlocks.some((b: any) => b.type === "toolCall");
}

/** Remove the blocks a stream Claude Code abandoned mid-message. Their own
 *  content_block_stop never came, so a thinking block has no signature and a tool
 *  call is one CC will never dispatch; left in, pi would run the tool and the turn
 *  would wait on a handler that never comes, or the next request would replay a
 *  broken block.
 *  The fallback then restarts those indices. pi's normal provider path tolerates that;
 *  pi-agent-core's experimental harness frame encoder keys blocks by contentIndex and
 *  rejects a repeated start, so it would need a change there to drive this provider. */
function dropAbandonedStreamBlocks(c: QueryContext, why: string): void {
	const dropped = c.turnBlocks.splice(c.turnStreamBlockStart);
	for (const block of dropped) c.turnToolArgStreams.delete(block);
	c.turnAssistantIds = c.turnAssistantIds.filter((id) => id !== c.turnStreamMessageId);
	debug(`dropAbandonedStreamBlocks: ${why}; dropped ${dropped.length} blocks from ${c.turnStreamMessageId} types=${dropped.map((b: any) => b.type).join(",")}`);
	c.turnToolCallIds = [];
	c.turnSawToolCall = c.turnBlocks.some((b: any) => b.type === "toolCall");
	c.turnStreamOpen = false;
}

// The SDK always yields `assistant` messages (completed content blocks) after streaming.
// When stream_events already delivered the content, this is a no-op. But after
// resetTurnState (e.g. tool result delivery), if the next turn's assistant message
// arrives before any stream_events, this is the primary content path. Must maintain
// the same stream lifecycle as processStreamEvent — including ending the stream on
// tool_use to prevent deadlock with the MCP handler.
//
// It is also the content path when a stream stalls: Claude Code drops it and asks
// again without streaming ("Error streaming, falling back to non-streaming mode"),
// and the answer arrives one assistant message per content block, all under a new
// message id, with no stream_events of its own. turnSawStreamEvent is already set
// by the dead stream, so gating on it alone dropped that message: its tool calls
// never reached pi, CC sat in the MCP handler waiting for their results, and the
// turn hung on "Working" until the user aborted it.
function processAssistantMessage(message: SDKMessage, model: Model<any>, customToolNameToPi: Map<string, string>, c: QueryContext): void {
	const assistantMsg = (message as any).message;
	if (!assistantMsg?.content) return;
	// Claude Code reports API failures and its own quota/context notices as a
	// `<synthetic>` assistant message: a report, not model output. Streaming its text
	// pins the turn's output before the failure it describes, and a consumer that only
	// fails over before output commits (pi-model-fallback-alias) then cannot reach the
	// next provider. Keep the wording on the failed turn — the error event carries it —
	// but emit no events, so the turn still reads as a call that produced no output.
	// Issue #162.
	if (assistantMsg.model === "<synthetic>") {
		// The report can follow a stalled stream whose non-streaming retry also failed;
		// drop the abandoned partial blocks (unsigned thinking, a tool call CC will never
		// dispatch) the way the fallback path below would.
		if (c.turnSawStreamEvent && c.turnStreamOpen) dropAbandonedStreamBlocks(c, "synthetic failure report");
		debug(`processAssistantMessage: <synthetic> message, keeping ${assistantMsg.content.length} block(s) off the stream`);
		for (const block of assistantMsg.content) {
			if (block.type === "text" && block.text) c.turnBlocks.push({ type: "text", text: block.text });
			else debug("processAssistantMessage: unhandled <synthetic> block type", block.type);
		}
		if (assistantMsg.usage && c.turnOutput) recordUsage(c.turnOutput, assistantMsg.usage, model, c.piSessionId);
		return;
	}
	const id = assistantMsg.id;
	if (c.turnSawStreamEvent && (!id || id !== c.turnFallbackMessageId)) {
		// Same id was already delivered; a new id is CC's non-streaming fallback.
		// Drop the stalled stream's partial blocks if it never stopped. Deliberately
		// deliver even if it stopped, at the risk of duplication if CC renumbers it.
		if (!id || !c.turnStreamMessageId || id === c.turnStreamMessageId) return;
		if (c.turnStreamOpen) dropAbandonedStreamBlocks(c, `non-streaming fallback ${id}`);
		c.turnFallbackMessageId = id;
	}
	// Later blocks of the same id continue the message rather than starting it over.
	if (id !== c.turnStreamMessageId) {
		c.turnStreamMessageId = id;
		if (id && !c.turnAssistantIds.includes(id)) c.turnAssistantIds.push(id);
		c.turnToolCallIds = [];
	}
	debug(`processAssistantMessage fallback: ${assistantMsg.content.length} blocks, types=${assistantMsg.content.map((b: any) => b.type).join(",")}`);
	for (const block of assistantMsg.content) {
		if (block.type === "text" && block.text) {
			pushTextBlock(c, block.text);
		} else if (block.type === "thinking") {
			ensureTurnStarted(c);
			c.turnBlocks.push({ type: "thinking", thinking: block.thinking ?? "", thinkingSignature: block.signature ?? "" });
			const idx = c.turnBlocks.length - 1;
			c.currentPiStream?.push({ type: "thinking_start", contentIndex: idx, partial: c.turnOutput });
			if (block.thinking) c.currentPiStream?.push({ type: "thinking_delta", contentIndex: idx, delta: block.thinking, partial: c.turnOutput });
			c.currentPiStream?.push({ type: "thinking_end", contentIndex: idx, content: block.thinking ?? "", partial: c.turnOutput });
		} else if (block.type === "tool_use") {
			const piName = piToolNameFor(block.name, customToolNameToPi);
			if (!piName) {
				debug(`processAssistantMessage: skipping tool_use for unserved tool ${block.name} [${block.id}] — CC rejects it and retries`);
				continue;
			}
			ensureTurnStarted(c);
			c.turnSawToolCall = true;
			c.turnToolCallIds.push(block.id);
			c.turnBlocks.push({
				type: "toolCall", id: block.id,
				name: piName,
				arguments: mapToolArgs(piName, block.input),
			});
			const idx = c.turnBlocks.length - 1;
			const toolBlock = c.turnBlocks[idx];
			c.currentPiStream?.push({ type: "toolcall_start", contentIndex: idx, partial: c.turnOutput });
			c.currentPiStream?.push({ type: "toolcall_end", contentIndex: idx, toolCall: toolBlock as any, partial: c.turnOutput });
		} else {
			debug("processAssistantMessage: unhandled block type", block.type);
		}
	}
	if (assistantMsg.usage && c.turnOutput) recordUsage(c.turnOutput, assistantMsg.usage, model, c.piSessionId);

	// End the stream on tool_use, same as processStreamEvent's message_stop handler.
	if (c.turnSawToolCall && c.currentPiStream && c.turnOutput) endToolUseTurn(c);
}

/** Errors of queries that ended on a tool call Claude Code rejected while pi was
 *  running it, by pi session. That session's next provider call takes its entry. */
const rejectedToolCalls = new Map<string | null, { toolCallId: string; error: string }>();

/** Claude Code's own tool_result for a call of the current message that never
 *  reached our MCP handler: CC rejected it (a permission rule, a hook, input
 *  that is not JSON). Never matches an unserved tool name (pi never gets that
 *  id) or what CC writes for a dispatched call on interrupt. */
function toolCallRejection(message: SDKMessage, c: QueryContext): { toolCallId: string; describe: (when: string) => string } | undefined {
	if (message.type !== "user" || message.parent_tool_use_id !== null || !Array.isArray(message.message.content)) return undefined;
	const block = message.message.content.find((b) => b.type === "tool_result" && c.turnToolCallIds.includes(b.tool_use_id) && !c.dispatchedToolCalls.has(b.tool_use_id));
	if (block?.type !== "tool_result") return undefined;
	const id = block.tool_use_id;
	const call = [...c.assistantSteps.values()].flatMap((step) => step.content).find((b) => b.type === "toolCall" && b.id === id);
	if (call?.type !== "toolCall") throw new Error(`Claude Code answered tool call ${id}, but its assistant message never arrived`);
	const reason = typeof block.content === "string" ? block.content : (block.content ?? []).map((b) => (b.type === "text" ? b.text : "")).join("");
	return { toolCallId: id, describe: (when) => `Claude Code rejected pi's tool call "${call.name}" ${when}. Claude Code said: ${JSON.stringify(reason.trim())}` };
}

/** Background consumer: iterates the SDK generator, pushing events to currentPiStream.
 *  Runs until the query ends. Per turn, the SDK yields stream_events (deltas), then
 *  an assistant message (completed blocks). On tool_use, the stream is ended by
 *  whichever path handles it first (processStreamEvent or processAssistantMessage),
 *  and the MCP handler blocks the generator until pi delivers the tool result. */
async function consumeQuery(
	sdkQuery: ReturnType<typeof query>,
	customToolNameToPi: Map<string, string>,
	model: Model<any>,
	wasAborted: () => boolean,
	queryCtx: QueryContext,
): Promise<{ capturedSessionId?: string; failure?: Error }> {
	const { traceQueryId } = queryCtx;
	let capturedSessionId: string | undefined;
	let failure: Error | undefined;

	for await (const message of sdkQuery) {
		// CLAUDE_BRIDGE_RECORD_STREAM=<path> appends every SDK message consumeQuery
		// sees, one JSON object per line. Used by tests/lib/record-sdk-streams.mjs to
		// capture replay fixtures, so unit tests assert against message shapes Claude
		// Code really emitted rather than ones we imagined.
		const recordStreamPath = process.env.CLAUDE_BRIDGE_RECORD_STREAM;
		if (recordStreamPath) appendFileSync(recordStreamPath, `${JSON.stringify(message)}\n`);
		if (wasAborted() || queryCtx.discarded) break;
		const rejection = toolCallRejection(message, queryCtx);
		if (rejection) {
			// Stop CC even if pi already returned its result: CC could retry a tool
			// pi executed. If pi is still running it, its next provider call fails on
			// the note. An open stream fails now; its blocks stay so queued event
			// indices remain valid.
			const running = !queryCtx.currentPiStream;
			const beforePi = queryCtx.turnBlocks.some((b: any) => b.id === rejection.toolCallId);
			debug(`consumeQuery: Claude Code rejected tool call [${rejection.toolCallId}] ${running ? "while pi runs it" : beforePi ? "before pi got it" : "after pi ran it"}, ending the query`);
			const error = rejection.describe(running ? "after pi had started running it" : beforePi ? "before pi started running it" : "after pi ran it");
			if (running) rejectedToolCalls.set(queryCtx.piSessionId, { toolCallId: rejection.toolCallId, error });
			// Stop the child before pi sees the error so CC cannot send another
			// request during teardown.
			queryCtx.discarded = true;
			activeQueryContexts.delete(queryCtx);
			queryCtx.stopProcess?.();
			traceEvent("query-end", { queryId: traceQueryId, outcome: "error", error });
			if (queryCtx.currentPiStream && queryCtx.turnOutput) {
				queryCtx.turnOutput.stopReason = "error";
				queryCtx.turnOutput.errorMessage ??= error;
				endCurrentPiStream(queryCtx, { type: "error", reason: "error", error: queryCtx.turnOutput });
			}
			break;
		}
		recordAssistantStep(message, customToolNameToPi, queryCtx);
		await reportHeldRateLimit(queryCtx, model);
		if (wasAborted() || queryCtx.discarded) break;
		// Everything below the currentPiStream guard is content, which there is
		// nowhere to put once a turn has ended on a tool call. Handle lifecycle
		// messages before that gate:
		//
		// - stdin: nothing else closes the CLI's stdin now that the prompt is a
		//   streamed generator (isSingleUserTurn=false), so missing this hangs the query.
		// - the failure a `result` carries: it is the only record that the turn
		//   failed at all. Behind the guard, a 429 arriving at a tool boundary
		//   logged nothing. It fails turnOutput only while the turn's stream is
		//   open; once ended, turnOutput is the message pi already recorded.
		// - rate-limit events: notifications to the user, which are most likely to
		//   fire during exactly the long tool-using turns the guard was skipping.
		if (message.type === "stream_event" && (message as any).event?.type === "message_start") {
			const started = (message as any).event.message;
			traceEvent("api-message", { queryId: traceQueryId, apiMessageId: started?.id ?? null, model: started?.model ?? null, usage: started?.usage ?? null });
		}
		let resultError: string | undefined;
		if (message.type === "result") {
			queryCtx.sawResult = true;
			traceEvent("query-result", { queryId: traceQueryId, subtype: message.subtype, isError: (message as any).is_error ?? null, ccSession: message.session_id, numTurns: (message as any).num_turns ?? null, usage: (message as any).usage ?? null });
			logServedContextWindow("result", message, model);
			resultError = resultErrorText(message);
			// A result ends a turn, not necessarily the query: steers not yet replayed
			// can still start a later turn.
			if (resultError !== undefined || queryCtx.pendingSteerUuids.size === 0) queryCtx.promptStream?.end();
			if (resultError !== undefined) {
				// Consume the rejection alongside the failure it caused, so a later
				// unrelated failure on this query doesn't inherit the label.
				if (queryCtx.rateLimitRejection) {
					resultError = describeRateLimitFailure(queryCtx.rateLimitRejection, resultError);
					queryCtx.rateLimitRejection = null;
				} else if (resultError.includes("out of extra usage") && !extraUsageByChoice(model, longContextSettings)) {
					// Extra Usage off or empty, and no plan window was rejected first.
					resultError += ` (${THIRD_PARTY_SUSPECT})`;
				}
				debug(`consumeQuery: error result, subtype=${message.subtype}, error=${resultError}`);
				if (queryCtx.turnOutput && queryCtx.currentPiStream) {
					queryCtx.turnOutput.stopReason = "error";
					queryCtx.turnOutput.errorMessage = resultError;
				}
				// The failure ends the query. Closing stdin does not: Claude Code still
				// runs a steer it had queued, and that turn's stop reason would overwrite
				// this one. The caller commits and tears the query down as a failed one.
				failure = new Error(resultError);
				break;
			}
		}
		if (message.type === "rate_limit_event") {
			const info = message.rate_limit_info;
			debug("consumeQuery: rate_limit_event", JSON.stringify(info).slice(0, 300));
			if (info) queryCtx.heldRateLimit = info;
			await reportHeldRateLimit(queryCtx, model);
			if (wasAborted() || queryCtx.discarded) break;
			// CC sets isUsingOverage only when a rejected plan window is served from Extra
			// Usage; overageInUse alone means the request was billed there anyway.
			if (info?.overageInUse === true && info.status !== "rejected" && info.isUsingOverage !== true
				&& !extraUsageByChoice(model, longContextSettings) && !warnedUnplannedOverage) {
				warnedUnplannedOverage = true;
				piUI?.notify(`Claude Code request billed to Extra Usage: ${THIRD_PARTY_SUSPECT}, or this model needs usage credits on your plan`, "warning");
			}
			if (info?.status === "rejected") {
				// Held so the failure Claude Code sends next can be named as a rate limit.
				queryCtx.rateLimitRejection = info;
				// resetsAt is Unix seconds, not milliseconds.
				const resetsAt = info.resetsAt ? new Date(info.resetsAt * 1000).toLocaleTimeString() : undefined;
				// isUsingOverage: the plan limit is hit but Extra Usage is serving (and billing) requests.
				piUI?.notify(info.isUsingOverage
					? `Claude subscription rate limit reached (${info.rateLimitType ?? "unknown"}) — requests are now billed to Extra Usage${resetsAt ? ` until ${resetsAt}` : ""}`
					: `Claude subscription rate limit reached (${info.rateLimitType ?? "unknown"}) — resets at ${resetsAt ?? "unknown"}`, "warning");
			} else if (info?.status === "allowed_warning") {
				const { rateLimitType, resetsAt, surpassedThreshold: threshold } = info;
				const previous = rateLimitWarnings.get(rateLimitType);
				const percent = Math.round((info.utilization ?? 0) * 100);
				const step = Math.floor(percent / 5);
				// A warning can omit its reset time; keep the last known time for that limit.
				const rolledOver = resetsAt !== undefined && previous?.resetsAt !== undefined && resetsAt !== previous.resetsAt;
				if (!previous || rolledOver || step > previous.step || threshold !== previous.threshold) {
					rateLimitWarnings.set(rateLimitType, { resetsAt: resetsAt ?? previous?.resetsAt, step, threshold });
					piUI?.notify(`Claude rate limit warning: ${percent}% used (${rateLimitType ?? ""})`, "warning");
				} else {
					previous.resetsAt ??= resetsAt;
				}
			}
			continue;
		}
		if (message.type === "system" && message.subtype === "init") {
			capturedSessionId = message.session_id;
			traceEvent("query-init", { queryId: traceQueryId, ccSession: capturedSessionId, claudeCodeVersion: message.claude_code_version });
		}
		if (!queryCtx.currentPiStream || !queryCtx.turnOutput) continue;

		switch (message.type) {
			case "stream_event":
				processStreamEvent(message, customToolNameToPi, model, queryCtx);
				break;
			case "assistant":
				// A completed echo can trail tool-result delivery. Record it for
				// its original step, never render it again into the new pi stream.
				if (!queryCtx.assistantSteps.get(message.message.id)?.emitted) processAssistantMessage(message, model, customToolNameToPi, queryCtx);
				break;
			case "result": {
				// The failure itself was recorded above the guard, along with the served
				// context window. What is left here is the success path: push the result
				// text when no assistant message already delivered it.
				if (resultError === undefined && !queryCtx.turnSawStreamEvent && !queryCtx.turnStarted && message.subtype === "success") {
					pushTextBlock(queryCtx, message.result || "");
				}
				break;
			}
			case "system":
				break;
			case "user":
				// Prompt/tool-result echoes have no content events to emit. With
				// replay-user-messages, queued steers also arrive as user replays;
				// their lifecycle acknowledgement is handled above the stream guard.
				break;
			default:
				debug("consumeQuery: unhandled SDK message type", message.type);
				break;
		}
	}

	// DEBUG: trace when consumeQuery exits
	debug(`consumeQuery: for-await loop exited, wasAborted=${wasAborted()}, capturedSessionId=${capturedSessionId?.slice(0, 8) ?? "none"}`);

	return { capturedSessionId, failure };
}

/** The trailing user turn as content blocks, or null if there isn't one.
 *  Blocks rather than text so image steers keep their images. */
function steerBlocks(messages: Context["messages"]): ContentBlockParam[] | null {
	const blocks = extractUserPromptBlocks(messages);
	if (blocks) return blocks;
	const text = extractUserPrompt(messages);
	return text ? [{ type: "text", text }] : null;
}

/** Releases this turn's tool results to their MCP handlers, after first pushing
 *  any steer to CC.
 *
 *  The ordering is mandatory, not an optimization. The steer and the MCP tool
 *  result travel back to CC over the same stdin FIFO. Awaiting the push ack
 *  (which resolves only once the SDK's write to stdin completed) before
 *  resolving any handler guarantees CC enqueues the steer *before* it reads the
 *  tool result, so its post-tool-call drain sees it and acts on it this turn.
 *  Resolve first and the steer misses the drain, silently degrading to
 *  follow-up semantics.
 *
 *  Both the post-tool-call drain and the FIFO ordering are CC CLI internals,
 *  not SDK contract — tests/int-tool-message.mjs is the tripwire if they move. */
/** A steer never reached its query's Claude Code. It is still in pi's context,
 *  and the session cursor may already count it, so the next sync must replay
 *  pi's history or CC would never see it. */
function steerMissedSession(c: QueryContext, text?: string): void {
	c.missedSteer = true;
	const state = sessionStateFor(c.piSessionId);
	if (state) setSessionStateFor(c.piSessionId, { ...state, needsRebuild: true });
	debug(`provider: steer missed${text ? `: ${text.slice(0, 60)}` : ""} ${sessionTag(c.piSessionId)}`);
}

async function deliverToolResults(
	c: QueryContext,
	results: McpResult[],
	steer: ContentBlockParam[] | null,
	contextLength: number,
	messages?: Context["messages"],
): Promise<void> {
	if (steer) {
		const text = steer.map((b) => (b.type === "text" ? b.text : "[image]")).join("\n");
		if (!c.promptStream) {
			debug(`WARNING: steer with no prompt stream, dropping: ${text.slice(0, 60)}`);
			steerMissedSession(c, text);
		} else {
			const uuid = randomUUID();
			// Register before awaiting stdin: a result can arrive during the write.
			c.pendingSteerUuids.add(uuid);
			try {
				await c.promptStream.push({ ...userMessage(steer, "next"), uuid });
				debug(`provider: steer written to CC stdin before tool result: ${text.slice(0, 60)}`);
			} catch (error) {
				// The steer is still in pi's context, and the caller has already
				// advanced the session cursor past it, so force a rebuild or CC would
				// never see it.
				c.pendingSteerUuids.delete(uuid);
				steerMissedSession(c);
				debug(`provider: steer push rejected, delivering tool result anyway:`, error);
			}
		}
	}

	debug(`provider: tool results, ${results.length} results, ${c.pendingToolCalls.size} waiting handlers, ctx.msgs=${contextLength}`);
	for (const result of results) {
		const id = result.toolCallId;
		if (id && c.pendingToolCalls.has(id)) {
			const pending = c.pendingToolCalls.get(id)!;
			c.pendingToolCalls.delete(id);
			if (DEBUG) debug(`provider: resolving ${pending.toolName} [${id}]${result.isError ? " (error)" : ""}`, JSON.stringify(result.content).slice(0, 200));
			pending.resolve(result);
		} else if (id) {
			c.pendingResults.set(id, result);
			debug(`provider: queued result [${id}] (${c.pendingResults.size} pending)`);
		} else {
			debug(`WARNING: tool result without toolCallId, cannot match`);
		}
		if (c.pendingToolCalls.size > 0 && c.pendingResults.size > 0) {
			debug(`BUG: both maps non-empty! handlers=${c.pendingToolCalls.size} results=${c.pendingResults.size}`);
		}
	}
	if (c.pendingToolCalls.size > 0) {
		debug(`WARNING: ${c.pendingToolCalls.size} MCP handlers still waiting after delivering ${results.length} results`);
		piUI?.notify(`Claude bridge: ${c.pendingToolCalls.size} tool handler(s) still waiting — provider may be stuck`, "warning");
	}
}

/** Abort teardown for one query: settle everything that would otherwise be left
 *  awaiting a subprocess we are about to kill. The pump abandons iteration on
 *  abort, so an in-flight prompt-stream push would hang forever and take
 *  tool-result delivery with it. */
function drainForAbort(c: QueryContext, promptStream: PromptStream): void {
	promptStream.fail(new Error("Operation aborted"));
	c.releasePendingToolCalls("Operation aborted");
}

/** The prompt a continuation query is opened with: the pi turn goes on, but its
 *  last message is a tool result rather than a prompt, and query() cannot resume
 *  a session without one. */
const CONTINUE_AFTER_REWRITE_PROMPT =
	"[Your context was compacted. What precedes this is a summary plus the most recent messages, "
	+ "ending with the tool result you were waiting for. Continue the task from there.]";

/** The prompt a resumed tool result is opened with: no query of this process
 *  was parked on it (a restart, a crash, a stall), so the turn goes on from
 *  history that ends at the result. */
const CONTINUE_AFTER_RESUME_PROMPT =
	"[Your session was interrupted and resumed. What precedes this ends with the tool result "
	+ "you were waiting for. Continue the task from there.]";

/** Drop a Claude Code query parked at a tool boundary whose conversation pi has
 *  since rewritten (/compact, tree navigation).
 *
 *  Delivering the turn's tool result into that query hands Claude Code the
 *  context pi just shrank: one pi turn is one CC query, and the query keeps its
 *  own context inside the CLI whatever pi does to its transcript. It answers off
 *  the pre-compaction conversation, reports the pre-compaction usage back, and pi
 *  crosses the same threshold at the next boundary — measured as one compaction
 *  per tool call with usage never dropping (issue #101). Dirty-tail marking
 *  alone does not prevent it: tool-result delivery never runs session sync.
 *
 *  The caller then takes the fresh-query path, where REBUILD imports pi's
 *  rewritten history — this tool result included, since it is already in that
 *  history — so the turn continues instead of ending here. Nothing is lost by
 *  killing the subprocess: pi owns the only copy of the conversation that counts. */
function discardRewrittenQuery(c: QueryContext): void {
	dropParkedQuery(c);
}

function dropParkedQuery(c: QueryContext): void {
	c.discarded = true;
	c.activeQuery = null;
	activeQueryContexts.delete(c);
	c.turnToolCallIds = [];
	c.promptStream?.fail(new Error("conversation rewritten"));
	c.promptStream = null;
	c.releasePendingToolCalls("Context changed; this query was discarded.");
	// Null when no query is running (a context discarded before launch).
	c.stopProcess?.();
	if (c.currentPiStream && c.turnOutput) {
		c.turnOutput.stopReason = "error";
		c.turnOutput.errorMessage = "Conversation replaced";
		endCurrentPiStream(c, { type: "error", reason: "error", error: c.turnOutput });
	}
	if (c.piSessionId) historyRewrittenBySession.delete(c.piSessionId);
	debug("provider: discarded parked query; its recorded prefix remains available for a fork");
}

/** Provider entry point. Pi calls this for each new prompt and each tool result.
 *  Two cases: tool result delivery (active query) or fresh query. */
function streamClaudeAgentSdk(model: Model<any>, context: Context, options?: SimpleStreamOptions): AssistantMessageEventStream {
	// pi hands providers a transcript (prompt/tools folded into system messages) — fold it
	// back out to the prompt/tools fields every syncSharedSession call below assumes (issue #106).
	const traceCallId = traceId("call");
	const sourceContext = context;
	context = toBridgeContext(context);
	traceInput(traceCallId, sourceContext, context, model, options);

	// Pi's compaction, branch-summary and bug-report calls use cacheRetention:"none"
	// in completeSummarization. Their prompts are one-off, so route them to an isolated
	// persistSession:false CC process without session sync.
	if (options?.cacheRetention === "none") {
		debug(`provider: one-off summarizer call (cacheRetention none) routed to isolated summary, msgs=${context.messages.length}`);
		traceEvent("route", { callId: traceCallId, route: "isolated-summary" });
		return isolatedStreamFn(model, context, options, traceCallId);
	}

	if (options?.sessionId) noticeDroppedTurn(options.sessionId, context.messages);

	const stream = createAssistantMessageEventStream();
	// Report a failure before any query exists on the stream, as pi-ai's provider
	// contract expects, rather than as a synchronous exception.
	const failBeforeQuery = (err: unknown) => {
		const output = newAssistantOutput(model, "", "error", errorMessage(err));
		queueMicrotask(() => endStream(stream, { type: "error", reason: "error", error: output }));
		traceEvent("route", { callId: traceCallId, route: "failed-before-query", error: errorMessage(err) });
		return stream;
	};

	// DEBUG: trace followUp message triggering
	const lastMsgRole = context.messages[context.messages.length - 1]?.role;
	debug(`provider: streamClaudeAgentSdk called, activeContexts=${activeQueryContexts.size}, lastMsgRole=${lastMsgRole}`);

	// The result of a call Claude Code rejected while pi ran it ends the turn with
	// that error. Taken on every call, so it never outlives this one, and checked
	// before routing: the ending query can still look parked on the call. An aborted
	// run fails the same way, since the rejection is what ended the query.
	const rejected = rejectedToolCalls.get(options?.sessionId ?? null);
	rejectedToolCalls.delete(options?.sessionId ?? null);
	if (rejected && extractAllToolResults(context).some((r) => r.toolCallId === rejected.toolCallId)) {
		return failBeforeQuery(new Error(rejected.error));
	}

	let activeQuery = activeQueryContexts.size > 0;
	const allResults = activeQueryContexts.size > 0 ? extractAllToolResults(context) : [];
	let resultCtx = allResults.length > 0 ? contextForToolResults(allResults, options?.sessionId ?? null) : undefined;

	// pi rewrote its history while this query sat parked at a tool boundary, so the
	// query answers about a conversation that no longer exists. Discard it and let
	// this tool result carry the turn into a fresh query over the rewritten history.
	// The staleness mark is per pi session: a subagent's compaction (its own
	// AgentSession, sharing this process) must not discard the parent's parked
	// query, and vice versa.
	const rewrittenUnderQuery = Boolean(resultCtx?.historyStale);
	if (resultCtx && rewrittenUnderQuery) {
		traceEvent("route", { callId: traceCallId, route: "discard-rewritten", queryId: resultCtx.traceQueryId, reason: "rewrite-event" });
		try { discardRewrittenQuery(resultCtx); }
		catch (error) { return failBeforeQuery(error); }
		resultCtx = undefined;
		// Recomputed, not cleared: a reentrant subagent may still hold a query of its own.
		activeQuery = activeQueryContexts.size > 0;
	}

	const isReentrantUserQuery = activeQuery && lastMsgRole === "user" && allResults.length === 0;
	if (isReentrantUserQuery) {
		debug(`provider: active query user-only call treated as reentrant fresh query, ctx.msgs=${context.messages.length}`);
	}

	// --- Tool result delivery ---
	// Pi appends tool results to context and calls back. Extract this turn's results
	// (everything after the last assistant message) and match against waiting MCP
	// handlers. Results that arrive before their handler get queued in pendingResults.
	// The parked query keeps the system prompt it started with: a mid-run prompt change
	// (a setActiveTools re-render, now that pi's tools and rules are forwarded) reaches
	// CC only at the next fresh query, which full-imports.
	if (resultCtx) {
		claimCurrentPiStream(stream, "tool-result", resultCtx, options);
		resultCtx.resetTurnState(model);
		resultCtx.bindRunSignal?.(options?.signal, stream);
		// User messages (steer/followUp) pi injected into context during the
		// active query: a steer sent while a tool was executing, drained by pi at
		// the turn boundary and appended alongside the tool result.
		const steer = lastMsgRole === "user" ? steerBlocks(context.messages) : null;
		traceEvent("route", { callId: traceCallId, route: "tool-result", queryId: resultCtx.traceQueryId, signal: traceSignalId(options?.signal), results: allResults.map((r) => r.toolCallId), steer: Boolean(steer) });
		// Delivery is async because the steer must reach CC's stdin *before* the
		// tool result does — see deliverToolResults. Detached so the provider
		// still returns its stream synchronously.
		void deliverToolResults(resultCtx, allResults, steer, context.messages.length, context.messages);
		// The cursor tracks this session's conversation: CC is about to see these
		// results and the steer, so count them now. The query's completion takes the
		// max of this and pi's current length.
		const state = sessionStateFor(resultCtx.piSessionId);
		if (state) setSessionStateFor(resultCtx.piSessionId, { ...state, cursor: context.messages.length });
		resultCtx.latestCursor = Math.max(resultCtx.latestCursor, context.messages.length);
		return stream;
	}

	// --- Orphaned tool result (e.g. user aborted a tool call) ---
	// The query is gone but pi still delivered the result. Nothing to do — just
	// emit end_turn so pi waits for the next real user message. The discard
	// branch above already siphoned off the stale-query case, which goes on to a
	// rebuild instead — that one has somewhere to deliver the result to.
	// Only when this call's own signal is aborted: after an abort during a tool
	// call, pi calls back with the run's (already aborted) signal. A result that
	// arrives otherwise -- after a restart (a durable host resuming a run), a
	// crash, a stall, or an overflow/quota retry -- has no parked query either, and
	// falls through to the fresh-query path, which resumes the CC session and
	// delivers it.
	const lastMsg = context.messages[context.messages.length - 1];
	const unparkedToolResult = lastMsg?.role === "toolResult" && !rewrittenUnderQuery;
	if (unparkedToolResult && options?.signal?.aborted) {
		debug(`provider: orphaned tool result after abort, emitting end_turn`);
		traceEvent("route", { callId: traceCallId, route: "orphan-after-abort" });
		// With no query in flight anywhere, the session this result belongs to is
		// the one whose turn just ended: its cursor advances to count the result
		// (options.sessionId is that session — pi emits the result event through the
		// same session's streamSimple call).
		const orphanState = sessionStateFor(options?.sessionId ?? null);
		if (orphanState && activeQueryContexts.size === 0) setSessionStateFor(options?.sessionId ?? null, { ...orphanState, cursor: context.messages.length });
		// No query owns this result, so there is no context to reset: resetTurnState
		// on a live parent's context would replace its turnOutput mid-stream,
		// stranding the blocks it had already emitted.
		const message = newAssistantOutput(model, "", "stop");
		queueMicrotask(() => endStream(stream, { type: "done", reason: "stop", message }));
		return stream;
	}

	// A fresh request replaces a parked query of this same pi session.
	try {
		if (options?.sessionId) for (const parked of [...activeQueryContexts]) {
			if (parked.piSessionId === options.sessionId) discardRewrittenQuery(parked);
		}
	} catch (error) { return failBeforeQuery(error); }

	// --- Fresh query ---

	// 1. Determine reentrancy. Reentrant queries get their own QueryContext so
	//    background subagents can run concurrently with the parent query.
	const isReentrant = activeQuery;
	const queryCtx = new QueryContext();
	debug(`provider: fresh query setup, isReentrant=${isReentrant}, activeContexts=${activeQueryContexts.size}`);

	// Tools and trace readiness are resolved before anything is claimed or reset, so a
	// failure here leaves no half-built query behind -- in particular no stream claimed on
	// the shared context that nobody will ever end.
	const { mcpTools, customToolNameToSdk, customToolNameToPi } = resolveMcpTools(context);
	// pi's own prompt, whole: toBridgeContext joined pi's sections via pi-ai. No
	// capture lookup -- the prompt is forwarded as-is, as the preset's append by
	// default or as a plain string when provider.systemPromptPreset is off.
	try {
		traceAssertReady();
	} catch (err) {
		return failBeforeQuery(err);
	}
	const systemPromptText = context.systemPrompt;

	queryCtx.piSessionId = options?.sessionId ?? null;
	queryCtx.resetTurnState(model);
	claimCurrentPiStream(stream, "fresh-query", queryCtx, options);
	activeQueryContexts.add(queryCtx);
	void (async () => {
		if (queryCtx.discarded) return;

		const traceQueryId = queryCtx.traceQueryId = traceId("query");

		const cwd = sessionCwdFor(options?.sessionId);
		// cliModel is the actual id sent to Claude Code (may carry [1m]); model.id is the
		// pi-registered id. Log cliModel so debug lines reflect what CC actually received.
		const cliModel = claudeCodeModelId(model, longContextSettings);
		// Which pi session this query serves — the attribution key for history
		// rewrites (session_compact / session_tree) and for SessionState above.
		const piSessionId = options?.sessionId ?? null;
		// Read before the consume below: with no query parked (an overflow retried
		// after compaction), the session's mark is the only sign of the rewrite.
		const historyRewritten = rewrittenUnderQuery || (piSessionId !== null && historyRewrittenBySession.has(piSessionId));
		const promptBlocks = extractUserPromptBlocks(context.messages);
		let promptText = extractUserPrompt(context.messages) ?? "";
		if (!promptText && !promptBlocks && (historyRewritten || unparkedToolResult)) {
			promptText = historyRewritten ? CONTINUE_AFTER_REWRITE_PROMPT : CONTINUE_AFTER_RESUME_PROMPT;
			debug(`provider: ${historyRewritten ? "continuing the turn after a rewritten history" : "resuming the turn at a tool result with no parked query"}, ${context.messages.length} msgs`);
		}

		const claudeExecutable = providerSettings.pathToClaudeCodeExecutable;
		const executable = claudeExecutable || bundledClaudeExecutable();
		const syncResult = syncSharedSession(context.messages, cwd, customToolNameToSdk, cliModel, piSessionId);
		// This query starts from the history pi has now: consume this session's
		// armed rewrite — a sibling pi session's stays armed for its own queries.
		if (piSessionId) historyRewrittenBySession.delete(piSessionId);
		const { sessionId: resumeSessionId } = syncResult;

		// Guard: empty prompt means the last context message isn't a user message.
		// This should never happen with per-query state — dump diagnostics if it does.
		if (!promptText && !promptBlocks) {
			diagDump("empty_prompt", {
				contextLength: context.messages.length,
				lastMsgRole: lastMsg?.role,
				isReentrant,
				activeQueryContexts: activeQueryContexts.size,
				activeQueryExists: queryCtx.activeQuery !== null,
				sharedSession: sessionStateFor(piSessionId),
				messageRoles: context.messages.map((m, i) => `[${i}]${m.role}`).join(" "),
			});
			// Recover: use a continuation prompt so the SDK doesn't send an empty text block
			promptText = "[continue]";
		}

		// Always stream the prompt rather than passing a string: a parked input
		// generator is what lets us write steers to CC's stdin mid-turn. The cost is
		// that `isSingleUserTurn` is false, so the SDK no longer closes stdin on the
		// first result — consumeQuery ends the stream explicitly instead, or the
		// query would never terminate.
		const promptStream = makePromptStream();
		const stdinPromptUuid = randomUUID();
		const currentBlocks: PromptBlock[] = promptBlocks ?? [{ type: "text", text: promptText }];
		void promptStream.push({ ...userMessage(syncResult.replay?.length ? [...replayBlocks(syncResult.replay), ...currentBlocks] : currentBlocks), uuid: stdinPromptUuid })
			.catch((error) => debug(`provider: initial prompt push rejected:`, error));
		queryCtx.promptStream = promptStream;
		const mcpServers = buildMcpServers(mcpTools, queryCtx);

		// MCP auto-loading suppression: CC reads MCP servers from ~/.claude.json (top-level
		// + per-project) and .mcp.json. Since pi executes tools (not CC), those are pure
		// token overhead. --strict-mcp-config tells the binary to use ONLY mcpServers passed
		// programmatically and ignore filesystem MCP entries.
		const strictMcpConfigEnabled = providerSettings.strictMcpConfig !== false;

		const effort = effortForReasoning(model, options?.reasoning);
		const thinking = thinkingForReasoning(model, options?.reasoning);

		const extraArgs: Record<string, string | null> = { "replay-user-messages": null, "safe-mode": null };
		// Opus 4.7 defaults thinking.display to "omitted" (empty thinking text in stream).
		// Force summarized so thinking_delta events arrive. See anthropics/claude-agent-sdk-python#830.
		if (effort) extraArgs["thinking-display"] = "summarized";

		// Suppress claude.ai cloud MCP servers (Figma/Canva/etc. auto-discovered via OAuth
		// when the user is logged into Anthropic). These are a separate code path from
		// filesystem MCP and are NOT blocked by --strict-mcp-config or settingSources.
		// The native CC binary gates them on env var ENABLE_CLAUDEAI_MCP_SERVERS: setting it
		// to "0"/"false"/"no"/"off" makes the loader return early before any cloud fetch.
		// DISABLE_AUTO_COMPACT=1: pi owns context-management and propagates its own
		// /compact via session_compact (see handler in default export). Letting CC
		// also autocompact would double-flush the prompt cache and races pi's
		// threshold with CC's, including CC's anti-thrashing guard (issue #8).
		// Manual /compact in CC still works (we never invoke it).
		const childEnv = traceQueryStart(traceQueryId, {
			kind: "provider", callId: traceCallId, piSessionId, reentrant: isReentrant, resume: resumeSessionId ?? null,
			model: cliModel, effort: effort ?? null, servedToolNames: Object.fromEntries(customToolNameToSdk), mcpTools: mcpTools.map((t) => t.name),
			signal: traceSignalId(options?.signal), digests: { systemPrompt: systemPromptText }, systemPromptPreset: providerSettings.systemPromptPreset ?? null,
		}, ccChildEnv(options?.env));
		const cliDebug = makeCliDebugOptions("provider");
		const childProcess = new QueryProcess(cliDebug.stderr);
		const queryOptions: NonNullable<Parameters<typeof query>[0]["options"]> = {
			cwd,
			env: childEnv,
			tools: [],
			permissionMode: "bypassPermissions",
			includePartialMessages: true,
			// User settings only. A repo's .claude/settings.json and settings.local.json can
			// carry hooks, apiKeyHelper, env and plugins, and Claude Code trusts the workspace
			// when it isn't interactive, so they would run with no prompt. ~/.claude/settings.json
			// still loads: Bedrock/Vertex users keep env and apiKeyHelper there.
			settingSources: ["user"] as SettingSource[],
			// includeGitInstructions:false drops the gitStatus block from the preset.
			// That block is the trailing suffix of the cached system block, and a
			// git-state transition (new file, staging, commit) rewrites it — busting
			// the prompt cache for the whole conversation from there on (see
			// diag/probe-git-cache.mjs). The bridge re-invokes CC per turn, so this
			// hit on every transition. Cost here is nil: the setting also strips
			// CC's git-workflow guidance from its Bash tool prompt, but the provider
			// path runs CC with `tools: []`, so those definitions never ship.
			settings: {
				...claudeCodeSettings(providerSettings),
				claudeMdExcludes: CLAUDE_MD_EXCLUDES,
				includeGitInstructions: false,
				// A user's output style is persona text written for standalone Claude Code; pi owns the persona here.
				outputStyle: "default",
			},
			systemPrompt: providerSettings.systemPromptPreset
				? { type: "preset", preset: providerSettings.systemPromptPreset, append: systemPromptText ?? undefined }
				: systemPromptText ?? undefined,
			model: cliModel,
			strictMcpConfig: strictMcpConfigEnabled,
			extraArgs,
			...(effort ? { effort } : {}),
			...(thinking ? { thinking } : {}),
			...(mcpServers ? { mcpServers } : {}),
			...(resumeSessionId ? { resume: resumeSessionId } : {}),
			...(executable ? { pathToClaudeCodeExecutable: executable } : {}),
			...cliDebug,
			spawnClaudeCodeProcess: childProcess.spawn,
		};

		debug("provider: fresh query",
			`model=${cliModel} msgs=${context.messages.length} tools=${mcpTools.length}`,
			`resume=${resumeSessionId?.slice(0, 8) ?? "none"} effort=${effort ?? "default"}`,
			`promptChars=${systemPromptText?.length ?? 0} strictMcp=${strictMcpConfigEnabled} ${sessionTag(queryCtx.piSessionId)}`,
			`prompt=${promptText.slice(0, 60)}${promptBlocks ? " [+images]" : ""}`);

		// 3. Start SDK query and claim it for this context
		let wasAborted = false;
		let sdkQuery: ReturnType<typeof query>;
		try { sdkQuery = queryImpl({ prompt: promptStream.stream, options: queryOptions }); }
		catch (error) {
			childProcess.terminate();
			await childProcess.exited;
			throw error;
		}
		queryCtx.activeQuery = sdkQuery;

		// 4. Capture context for abort handling
		const abortCtx = queryCtx;

		const requestAbort = () => {
			// interrupt() asks the CLI to stop gracefully; close() kills it immediately.
			// Both are needed — interrupt alone lets the current API call finish.
			void sdkQuery.interrupt().catch(() => {});
			try { sdkQuery.close(); } catch {}
			childProcess.close();
		};
		queryCtx.stopProcess = requestAbort;
		const onAbort = () => {
			if (wasAborted || queryCtx.discarded) return;
			wasAborted = true;
			activeQueryContexts.delete(abortCtx);
			abortCtx.turnToolCallIds = [];
			traceEvent("query-abort", { queryId: traceQueryId });
			drainForAbort(abortCtx, promptStream);
			requestAbort();
		};
		if (options?.signal) {
			if (options.signal.aborted) onAbort();
			else options.signal.addEventListener("abort", onAbort, { once: true });
		}
		// A later run continuing this query from a tool result brings its own signal;
		// only the latest one is bound, and it is unbound when the query ends. Its abort
		// counts only while that run's stream is live: hosts that abort each request's
		// signal after it ends would otherwise kill the query parked at the next tool call.
		let unbindRunSignal = () => {};
		const bindRunSignal = (signal: AbortSignal | undefined, runStream: AssistantMessageEventStream) => {
			unbindRunSignal();
			unbindRunSignal = () => {};
			if (!signal || signal === options?.signal) return;
			const onRunAbort = () => {
				traceEvent("run-signal-abort", { queryId: traceQueryId, signal: traceSignalId(signal), runStreamEnded: completedStreams.has(runStream as object) });
				if (!completedStreams.has(runStream as object)) onAbort();
			};
			if (signal.aborted) return onRunAbort();
			signal.addEventListener("abort", onRunAbort, { once: true });
			unbindRunSignal = () => signal.removeEventListener("abort", onRunAbort);
		};
		queryCtx.bindRunSignal = bindRunSignal;

		// Ends the live pi stream with a query failure.
		const failStream = (error: unknown) => {
			queryCtx.activeQuery = null;
			activeQueryContexts.delete(queryCtx);
			traceEvent("query-end", { queryId: traceQueryId, outcome: wasAborted ? "aborted" : "error", error: errorMessage(error) });
			if (queryCtx.turnOutput && queryCtx.currentPiStream) {
				queryCtx.turnOutput.stopReason = wasAborted ? "aborted" : "error";
				queryCtx.turnOutput.errorMessage ??= errorMessage(error);
				endCurrentPiStream(queryCtx, { type: "error", reason: wasAborted ? "aborted" : "error", error: queryCtx.turnOutput });
			}
		};
		// A query failure (SDK rejection, error result, abort). The session mirror
		// is dropped (kept but marked for rebuild on abort): its conversation is in
		// an unknown state, and the next turn replays pi's history through the SDK.
		const failQuery = (error: unknown) => {
			if (queryCtx.discarded) return;
			if (wasAborted || options?.signal?.aborted) {
				// The killed subprocess may still flush a record into its CC session —
			// one this mirror's next sync cannot account for.
				const state = sessionStateFor(queryCtx.piSessionId);
				if (state) setSessionStateFor(queryCtx.piSessionId, { ...state, needsRebuild: true });
			} else {
				// Drop this session's mirror: one session's failure says nothing about
				// another's conversation, so other sessions' mirrors stay.
				setSessionStateFor(queryCtx.piSessionId, null);
			}
			failStream(error);
		};

		// Background consumer — on completion it plants this query's CC session id
		// in this session's mirror for the next turn to resume.
		void consumeQuery(sdkQuery, customToolNameToPi, model, () => wasAborted, queryCtx)
			.then(async ({ capturedSessionId, failure }) => {
				if (queryCtx.discarded) return;
				if (failure) return failQuery(failure);
				if (wasAborted || options?.signal?.aborted) return failQuery(new Error("Operation aborted"));
				if (queryCtx.currentPiStream) markAssistantRendered(queryCtx);
				// --- Capture session ID ---
				// This query's own mirror — a reentrant subagent completing does not
				// reassign the parent's conversation to the child's CC session.
				if (syncResult.preserveSharedSession) {
					debug(`provider: query done, ignoring captured session ${capturedSessionId?.slice(0, 8) ?? "none"} to preserve shared session`);
				} else {
					const state = sessionStateFor(queryCtx.piSessionId);
					const sessionId = capturedSessionId ?? state?.sessionId;
					if (sessionId) {
						const cursor = Math.max(context.messages.length, queryCtx.latestCursor, state?.cursor ?? 0);
						debug(`provider: query done, session=${sessionId.slice(0, 8)}, cursor=${cursor}`);
						// A missed steer may arrive while this query is still able to complete.
						// Preserve both rebuild signals.
						setSessionStateFor(queryCtx.piSessionId, { sessionId, cursor, cwd, needsRebuild: queryCtx.missedSteer || state?.needsRebuild });
					}
				}
				if (wasAborted) return failQuery(new Error("Operation aborted"));
				queryCtx.activeQuery = null;
				activeQueryContexts.delete(queryCtx);
				finalizeCurrentStream(queryCtx);
				traceEvent("query-end", { queryId: traceQueryId, outcome: "complete", ccSession: capturedSessionId ?? null });
			}, failQuery)
			.finally(async () => {
				options?.signal?.removeEventListener("abort", onAbort);
				unbindRunSignal();
				queryCtx.bindRunSignal = null;
				queryCtx.stopProcess = null;
				promptStream.fail(new Error("query ended"));
				queryCtx.promptStream = null;
				queryCtx.releasePendingToolCalls("Query ended");
				queryCtx.activeQuery = null;
				activeQueryContexts.delete(queryCtx);
				childProcess.close();
			});

	})().catch((error) => {
		queryCtx.promptStream?.fail(error instanceof Error ? error : new Error(errorMessage(error)));
		queryCtx.promptStream = null;
		if (queryCtx.discarded) return;
		activeQueryContexts.delete(queryCtx);
		const output = newAssistantOutput(model, "", options?.signal?.aborted ? "aborted" : "error", errorMessage(error));
		endStream(stream, { type: "error", reason: output.stopReason as "error" | "aborted", error: output });
		queryCtx.currentPiStream = null;
	});
	return stream;
}

// --- Extension registration ---

export default function (pi: ExtensionAPI) {
	const config = loadConfig();
	debug(`bridge: version=${BRIDGE_VERSION} sdk=${packageVersion("@anthropic-ai/claude-agent-sdk")} pi=${PI_VERSION}`);
	debug("loadConfig:", JSON.stringify(config));
	providerSettings = config.provider ?? {};
	// Opus 4.6 and Sonnet 4.6 need these settings to know if they're eligible for 1M context
	// Validate at the boundary: a non-array here would throw inside every
	// claudeCodeModelId call and brick the extension at activation.
	const forceTwoHundredK = Array.isArray(providerSettings.forceTwoHundredK)
		? providerSettings.forceTwoHundredK.filter((id): id is string => typeof id === "string")
		: undefined;
	longContextSettings = {
		plan: providerSettings.plan ?? "pro",
		longContextExtraUsage: providerSettings.longContextExtraUsage ?? false,
		forceTwoHundredK,
	};
	const registeredModels = applyLongContext(MODELS, longContextSettings);
	if (registeredModels.length === 0) {
		console.error("claude-bridge: no models available from pi-ai's anthropic catalog — update @earendil-works/pi-ai (requires >=1.5.1)");
	}

	// Pi session lifecycle events: drop the stream registration
	const clearSession = (event: string) => {
		// Mirrors and rewrite marks stay: each is keyed by its own pi session id,
		// so switching sessions or another session's shutdown erases none of them.
		debug(`${event}: retaining ${sharedSessions.size} shared session${sharedSessions.size === 1 ? "" : "s"}`);

		// Clear the global streamSimple if this instance registered it.
		// This allows /reload to work — the old instance clears the flag so
		// the new instance can register fresh without wrapping stale state.
		const g = globalThis as Record<symbol, any>;
		if (g[ACTIVE_STREAM_SIMPLE_KEY] === streamClaudeAgentSdk) {
			debug(`${event}: clearing ACTIVE_STREAM_SIMPLE_KEY`);
			g[ACTIVE_STREAM_SIMPLE_KEY] = undefined;
		}
	};
	pi.on("session_start", (event, ctx) => {
		if (ctx.ui && ctx.hasUI !== false) piUI = ctx.ui;
		rememberSessionCwd(ctx.sessionManager.getSessionId(), ctx.cwd);
		if (event.reason === "new" || event.reason === "resume" || event.reason === "fork") {
			clearSession(`session_start:${event.reason}`);
		}
		// At session start, not the first bridge query: AskClaude users run other providers.
		// Last, so a host API that throws here can't skip the session bookkeeping above.
		if (config.askClaude?.enabled === true && !askClaudeWarningShown) {
			askClaudeWarningShown = true;
			// Optional calls: hosts that load pi extensions (oh-my-pi) may not implement every API.
			if (!pi.getAllTools?.().some((tool) => tool.name === "AskClaude")) {
				ctx.ui?.notify?.(`claude-bridge: AskClaude is now a separate package. Install it with \`pi install npm:pi-claude-bridge-askclaude\`, or remove "askClaude" from ${globalConfigPath()}.`, "warning");
			}
		}
	});
	pi.on("session_before_compact", (event, ctx) => {
		rememberSummarySession(event.signal, ctx.sessionManager.getSessionId());
	});
	pi.on("session_before_tree", (event, ctx) => {
		rememberSummarySession(event.signal, ctx.sessionManager.getSessionId());
	});
	// The provider forwards pi's system message whole (toBridgeContext), so there is
	// nothing to record here. agent_start still clears a stale tool rejection: a
	// terminating tool can end the previous run without consuming its rejection (#218).
	pi.on("agent_start", (_event, ctx) => {
		rejectedToolCalls.delete(ctx.sessionManager.getSessionId());
	});
	pi.on("session_shutdown", (_event, ctx) => {
		forgetSessionCwd(ctx.sessionManager.getSessionId());
		closeSessionQueries(ctx.sessionManager.getSessionId());
		clearSession("session_shutdown");
	});

	// Pi and summary extensions own compaction and branch summaries; native calls use the
	// isolated provider path. Observe the completed rewrite below, not its owner.

	// pi /compact and session-tree navigation (rewind / fork-at-point /
	// branch switch) mutate pi's messages array. Digest sync sees the new
	// content at the next fresh query; parked queries must be discarded now.
	// /compact in particular triggers CC's autocompact-thrashing guard (issue #8). Force the next
	// call down the REBUILD path so CC sees the current history — and, when a
	// query is parked at a tool boundary while this fires, discard that query
	// instead of resuming it (markRebuild, discardRewrittenQuery).
	//
	// Attributed to the compacting session (ctx.sessionManager belongs to the
	// session whose runner fired this), so a subagent compacting while its
	// parent sits parked on the Agent tool result discards nothing — the parent's
	// query is live and its conversation untouched. Registered by every instance
	// of this module; instances sponsoring stale marks forward them to the
	// serving instance via sponsorMarkRebuildForSession.
	pi.on("session_compact", (event, ctx) =>
		sponsorMarkRebuildForSession(ctx.sessionManager.getSessionId(), `session_compact:${event.reason}:willRetry=${event.willRetry}`));
	pi.on("session_tree", (_event, ctx) => sponsorMarkRebuildForSession(ctx.sessionManager.getSessionId(), "session_tree"));

	// Claude Code models expect bash to time out (CC's default is 120s); pi's bash has none.
	// Set it on the execution copy pi hands tool_call handlers, not in the stored call, so
	// pi's history keeps the arguments CC sent and a rebuild matches CC's records (#203).
	// A `background: true` call (added by an extension) doesn't block the turn, so it gets no default.
	pi.on("tool_call", (event, ctx) => {
		if (isToolCallEventType("bash", event) && event.input.timeout == null && ctx.model?.provider === PROVIDER_ID
			&& (event.input as { background?: unknown }).background !== true) {
			event.input.timeout = 120;
		}
	});

	// --- Provider ---
	//
	// Registration policy across module instances (a subagent session can load
	// this module fresh): the FIRST instance registers unconditionally at load,
	// which is what puts claude-bridge models in the picker before any session
	// starts. Later instances decide at session_start, when ctx.modelRegistry
	// reveals who owns this session's registry:
	//
	// - Registry already has the provider (host passes the parent's registry down,
	//   e.g. pi-subagents >=0.14.3): skip. Re-registering would overwrite the
	//   parent's pinned streamSimple with this instance's fresh — empty-state —
	//   stream fn, and the parent's next tool-result delivery would route into it.
	// - Registry lacks the provider (host gives the child its own, e.g. older
	//   pi-subagents forks): register, or every claude-bridge/* dispatch in the
	//   child fails with "Model not found" (#91). Even loading the bridge via the
	//   agent's `extensions:` frontmatter didn't help there — the module loaded,
	//   hit the old skip-guard, and the child's registry stayed empty.
	//
	// A per-instance stream fn registered into a per-instance registry is
	// self-consistent: that session's traffic flows through this module state,
	// which starts clean and serves only that session.
	//
	// On session_shutdown (including /reload), clearSession() resets
	// ACTIVE_STREAM_SIMPLE_KEY so a freshly loaded module can register as first
	// again.

	const g = globalThis as Record<symbol, any>;
	const providerConfig = {
		baseUrl: "claude-bridge",
		apiKey: "not-used",
		api: "claude-bridge",
		models: registeredModels,
		streamSimple: streamClaudeAgentSdk,
	};
	if (!g[ACTIVE_STREAM_SIMPLE_KEY]) {
		// First instance: store our streamSimple and register.
		g[ACTIVE_STREAM_SIMPLE_KEY] = streamClaudeAgentSdk;
		pi.registerProvider(PROVIDER_ID, providerConfig);
	} else {
		// Later instance: register only if this session's registry lacks the provider.
		debug(`provider: deferring registration decision to session_start (module=${moduleInstanceId})`);
		pi.on("session_start", (_event, ctx) => {
			if (ctx.modelRegistry.getProvider(PROVIDER_ID)) {
				debug(`provider: registry already has ${PROVIDER_ID}, skipping registration (module=${moduleInstanceId})`);
				return;
			}
			debug(`provider: registry lacks ${PROVIDER_ID}, registering (module=${moduleInstanceId})`);
			pi.registerProvider(PROVIDER_ID, providerConfig);
		});
	}

	// Extensions that call pi-ai's complete()/stream() directly resolve the api id in
	// pi-ai's own registry, which pi.registerProvider doesn't fill. One process-wide
	// entry, never removed (/reload clears the registry itself): streamDirectCall
	// holds no session state, so the latest activation's copy serves every session,
	// including ones that outlive it. Its config (executable, long context) wins too.
	registerApiProvider({ api: "claude-bridge", stream: streamDirectCall, streamSimple: streamDirectCall });
}
