// Opt-in recorder for diagnosing prompt-cache failures. Private: no extension
// event, no settings entry, no effect unless the environment asks for it.
//
//   CLAUDE_BRIDGE_TRACE_DIR=<dir>    record to <dir>/run-<time>-<pid>/
//   CLAUDE_BRIDGE_TRACE_RAW=1        also keep the provider inputs themselves as
//                                    artifacts (conversation content: owner-only files)
//   CLAUDE_BRIDGE_TRACE_PROXY=<url>  send each Claude Code child's API traffic to
//                                    diag/capture-proxy.mjs as <url>/q/<queryId>
//
// A run directory holds manifest.json, events.jsonl (provider inputs, routing,
// routing decisions, query lifecycle, all linked by ids) and artifacts/ (raw mode
// only, named by digest). Disabled, every export returns at its first line:
// no hashing, files, listeners or retained messages.
//
// Recorder I/O failure: before a query starts or a session file is replaced,
// traceAssertReady/traceStrict/traceQueryStart throw, so that operation never
// begins. Anywhere later (delivery, abort, completion callbacks) traceEvent
// latches the run as incomplete, stops recording and reports it instead of
// throwing into a live query; the next strict call then fails its provider call.
// Serialization errors are programming errors and always throw.

import type { Context, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { VERSION as PI_VERSION } from "@earendil-works/pi-coding-agent";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

interface TraceRun {
	dir: string;
	raw: boolean;
	proxy: string | undefined;
	maxArtifactBytes: number;
	maxRunBytes: number;
	artifactBytes: number;
	seq: number;
	ids: number;
	incomplete: string | null;
	signals: WeakMap<AbortSignal, string>;
	manifest: Record<string, unknown>;
}

/** One run per process, shared by every module instance (worktree subagents
 *  load this module fresh), so ids and seq stay unique within the run. */
const RUN_KEY = Symbol.for("claude-bridge:cacheTrace");
/** Which module instance wrote a record. */
const INSTANCE = randomBytes(3).toString("hex");

let notify: (message: string) => void = (message) => console.error(message);

/** Where an incomplete trace is reported. index.ts points this at the pi UI. */
export function setTraceNotifier(fn: (message: string) => void): void {
	notify = fn;
}

function run(): TraceRun | null {
	const root = process.env.CLAUDE_BRIDGE_TRACE_DIR;
	if (!root) return null;
	const g = globalThis as Record<symbol, unknown>;
	return (g[RUN_KEY] as TraceRun | undefined) ?? (g[RUN_KEY] = startRun(root)) as TraceRun;
}

/** Test-only: forget the process's run so the next call starts a new one. */
export function resetTraceForTests(): void {
	delete (globalThis as Record<symbol, unknown>)[RUN_KEY];
}

export function packageVersion(name: string): string | null {
	try {
		const require = createRequire(import.meta.url);
		let dir = dirname(require.resolve(name));
		while (!existsSync(join(dir, "package.json"))) dir = dirname(dir);
		return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version ?? null;
	} catch {
		return null; // not resolvable from here: recorded as unknown
	}
}

export const BRIDGE_VERSION: string = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8")).version;

function startRun(root: string): TraceRun {
	const proxy = process.env.CLAUDE_BRIDGE_TRACE_PROXY?.replace(/\/$/, "") || undefined;
	const r: TraceRun = {
		dir: join(root, `run-${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}`),
		raw: process.env.CLAUDE_BRIDGE_TRACE_RAW === "1",
		proxy,
		maxArtifactBytes: Number(process.env.CLAUDE_BRIDGE_TRACE_MAX_ARTIFACT_BYTES ?? 64 * 1024 * 1024),
		maxRunBytes: Number(process.env.CLAUDE_BRIDGE_TRACE_MAX_RUN_BYTES ?? 2 * 1024 * 1024 * 1024),
		artifactBytes: 0,
		seq: 0,
		ids: 0,
		incomplete: null,
		signals: new WeakMap(),
		manifest: {},
	};
	r.manifest = {
		schema: 1,
		run: r.dir.split("/").pop(),
		startedAt: new Date().toISOString(),
		endedAt: null,
		incomplete: null,
		pid: process.pid,
		platform: `${process.platform}-${process.arch}`,
		node: process.version,
		bridge: BRIDGE_VERSION,
		sdk: packageVersion("@anthropic-ai/claude-agent-sdk"),
		pi: PI_VERSION,
		recording: r.raw ? "raw" : "shape",
		// A base URL can itself change what Claude Code sends: traced and untraced
		// runs are comparable only with that in mind.
		routing: proxy ? { mode: "per-query-base-url", proxy } : null,
		limits: { maxArtifactBytes: r.maxArtifactBytes, maxRunBytes: r.maxRunBytes },
	};
	try {
		mkdirSync(join(r.dir, "artifacts"), { recursive: true, mode: 0o700 });
		writeFileSync(join(r.dir, "manifest.json"), JSON.stringify(r.manifest, null, 1), { mode: 0o600 });
	} catch (error) {
		latch(r, error);
		return r;
	}
	// Claude Code refuses to be routed twice; refusing beats silently overriding
	// a gateway the user configured.
	// The configured URL is not repeated: a gateway URL can carry credentials.
	if (proxy && process.env.ANTHROPIC_BASE_URL) latch(r, new Error("CLAUDE_BRIDGE_TRACE_PROXY set but ANTHROPIC_BASE_URL is already configured"));
	process.on("exit", () => {
		try {
			writeFileSync(join(r.dir, "manifest.json"), JSON.stringify({ ...r.manifest, endedAt: new Date().toISOString(), incomplete: r.incomplete, events: r.seq, artifactBytes: r.artifactBytes }, null, 1));
		} catch {
			// A manifest without endedAt is itself the record that the run did not finish cleanly.
		}
	});
	return r;
}

function latch(r: TraceRun, error: unknown): void {
	if (r.incomplete) return;
	r.incomplete = error instanceof Error ? error.message : String(error);
	// Now, not only at exit: a process that is killed must still read as incomplete.
	try {
		writeFileSync(join(r.dir, "manifest.json"), JSON.stringify({ ...r.manifest, incomplete: r.incomplete }, null, 1), { mode: 0o600 });
	} catch {
		// The failure being latched may be this very disk; the notice below still reports it.
	}
	notify(`Claude bridge cache trace is incomplete and stopped recording: ${r.incomplete} (${r.dir})`);
}

export function digest(value: unknown): string {
	return createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex").slice(0, 32);
}

function write(r: TraceRun, type: string, fields: Record<string, unknown>, strict: boolean): void {
	const line = `${JSON.stringify({ seq: r.seq + 1, at: new Date().toISOString(), instance: INSTANCE, type, ...fields })}\n`;
	if (r.incomplete) {
		if (strict) throw new Error(`Claude bridge cache trace is incomplete: ${r.incomplete}`);
		return;
	}
	try {
		appendFileSync(join(r.dir, "events.jsonl"), line, { mode: 0o600 });
		r.seq++;
	} catch (error) {
		latch(r, error);
		if (strict) throw error;
	}
}

/** A new id for a provider call, query or side call; undefined when disabled. */
export function traceId(kind: string): string | undefined {
	const r = run();
	return r ? `${kind}-${INSTANCE}-${++r.ids}` : undefined;
}

/** A stable id for an abort signal, so ownership is recorded without the object. */
export function traceSignalId(signal: AbortSignal | undefined): string | undefined {
	const r = run();
	if (!r || !signal) return undefined;
	let id = r.signals.get(signal);
	if (!id) r.signals.set(signal, id = `signal-${INSTANCE}-${++r.ids}`);
	return id;
}

/** Record after a query started: never throws for recorder I/O. */
export function traceEvent(type: string, fields: Record<string, unknown>): void {
	const r = run();
	if (r) write(r, type, fields, false);
}

/** Record before a query starts or a session file is replaced: throws if the
 *  trace cannot be written, so the operation never happens unrecorded. */
export function traceStrict(type: string, fields: Record<string, unknown>): void {
	const r = run();
	if (r) write(r, type, fields, true);
}

/** Throws if an enabled trace cannot record; call before starting a query. */
export function traceAssertReady(): void {
	const r = run();
	if (r?.incomplete) throw new Error(`Claude bridge cache trace is incomplete: ${r.incomplete}`);
}

/** Record a query about to start and route its child's API traffic through the
 *  capture proxy under /q/<queryId>. Returns `env` untouched when disabled.
 *  `digests` values are recorded as digests, and in raw mode also kept as
 *  artifacts (so a query can be reproduced with them); only when enabled. */
export function traceQueryStart<E extends Record<string, string | undefined>>(
	queryId: string | undefined,
	fields: Record<string, unknown> & { digests?: Record<string, unknown> },
	env: E,
): E {
	const r = run();
	if (!r || !queryId) return env;
	const { digests, ...rest } = fields;
	const hashed = digests && Object.fromEntries(Object.entries(digests).map(([k, v]) => [k, v === undefined ? null : digest(v)]));
	let kept: Record<string, unknown> | undefined;
	try {
		kept = r.raw && digests && !r.incomplete
			? Object.fromEntries(Object.entries(digests).filter(([, v]) => v !== undefined).map(([k, v]) => [k, artifact(r, v)]))
			: undefined;
	} catch (error) {
		// artifact() writes are recorder I/O; anything else here is a bug.
		if ((error as NodeJS.ErrnoException)?.code === undefined) throw error;
		latch(r, error);
		throw error;
	}
	write(r, "query-start", { queryId, ...rest, ...(hashed ? { digests: hashed } : {}), ...(kept ? { artifacts: kept } : {}), route: r.proxy ? queryId : null }, true);
	// CC treats a base URL other than api.anthropic.com as not first-party and changes
	// what it sends (no thinking-binding beta, tool search off, ...); the override keeps
	// a traced request shaped like an untraced one. Mirrored in diag/lib/first-party.mjs.
	return r.proxy ? { ...env, _CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL: "1", ANTHROPIC_BASE_URL: `${r.proxy}/q/${queryId}` } : env;
}

/** Fields that are pi's bookkeeping rather than history content. Left out of the
 *  source digest so they do not read as edits; still listed in `keys`. */
const BOOKKEEPING = new Set(["timestamp", "usage", "responseId", "responseModel", "diagnostics", "details", "providerThinkingLevel", "thinkingLevel"]);

function projectMessage(message: Record<string, unknown>): Record<string, unknown> {
	const source = Object.fromEntries(Object.entries(message).filter(([key]) => !BOOKKEEPING.has(key)));
	const content = message.content;
	const blocks = typeof content === "string"
		? [{ type: "string", digest: digest(content) }]
		: Array.isArray(content)
			? content.map((block: Record<string, unknown>) => ({
				type: block.type,
				keys: Object.keys(block),
				digest: digest(block),
				...(block.type === "toolCall" ? { id: block.id, name: block.name } : {}),
			}))
			: [{ type: typeof content }];
	return {
		role: message.role,
		keys: Object.keys(message),
		digest: digest(source),
		blocks,
		...(message.role === "toolResult" ? { toolCallId: message.toolCallId, toolName: message.toolName, isError: message.isError } : {}),
		...(message.role === "assistant" ? { provider: message.provider, stopReason: message.stopReason } : {}),
	};
}

/** Content-addressed copy of `value` in raw mode, within the run's limits.
 *  Over a limit the artifact is refused, never truncated. */
function artifact(r: TraceRun, value: unknown): { artifact?: string; artifactRejected?: string } {
	if (!r.raw) return {};
	const text = JSON.stringify(value);
	const name = `${digest(text)}.json`;
	const path = join(r.dir, "artifacts", name);
	if (existsSync(path)) return { artifact: name };
	const bytes = Buffer.byteLength(text);
	if (bytes > r.maxArtifactBytes) return { artifactRejected: "max-artifact-bytes" };
	if (r.artifactBytes + bytes > r.maxRunBytes) return { artifactRejected: "max-run-bytes" };
	// Whole or absent: a crash must not leave a truncated file under its digest name.
	writeFileSync(`${path}.tmp`, text, { mode: 0o600 });
	renameSync(`${path}.tmp`, path);
	r.artifactBytes += bytes;
	return { artifact: name };
}

/** The provider input as pi handed it over (`source`, before transcript folding)
 *  and as the bridge uses it (`effective`). Hashed (and in raw mode copied) now:
 *  pi may mutate these messages after the call returns. */
export function traceInput(callId: string | undefined, source: Context, effective: Context, model: Model<any>, options: SimpleStreamOptions | undefined): void {
	const r = run();
	if (!r || !callId || r.incomplete) return;
	try {
		const sameAsSource = source === effective;
		write(r, "input", {
			callId,
			piSessionId: options?.sessionId ?? null,
			signal: traceSignalId(options?.signal),
			model: model.id,
			reasoning: options?.reasoning ?? null,
			cacheRetention: options?.cacheRetention ?? null,
			source: { messages: source.messages.map((m) => projectMessage(m as unknown as Record<string, unknown>)), ...artifact(r, source) },
			effective: sameAsSource ? "source" : {
				systemPrompt: effective.systemPrompt === undefined ? null : digest(effective.systemPrompt),
				tools: (effective.tools ?? []).map((tool) => ({ name: tool.name, digest: digest(tool) })),
				messages: effective.messages.map((m) => projectMessage(m as unknown as Record<string, unknown>)),
				...artifact(r, effective),
			},
		}, false);
	} catch (error) {
		// artifact() writes are recorder I/O; anything else here is a bug.
		if ((error as NodeJS.ErrnoException)?.code === undefined) throw error;
		latch(r, error);
	}
}
