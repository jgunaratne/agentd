import {
	createServer,
	request as httpRequest,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http";
import { connect as netConnect, type Socket } from "node:net";
import { arch, platform } from "node:os";
import { resolve } from "node:path";
import { FILE_TOOLS, type JsonSchema, type PathGuard, type ToolScope } from "../tools/index.ts";
import { AgentConfigError, type AgentDefinition, buildArgv, loadAgents, MAX_PROMPT_CHARS } from "./agents.ts";
import { BandwidthMeter } from "./bandwidth.ts";
import { DEBUG_PAGE_HTML } from "./debug-page.ts";
import { type EventCaller, type EventKind, EventLog } from "./events.ts";
import { HOME_PAGE_HTML } from "./home-page.ts";
import { JTUI_PAGE_HTML } from "./jtui-page.ts";
import { createMcpHandler } from "./mcp.ts";
import { MAX_MESSAGE_CHARS, type Message, MessageLog } from "./messages.ts";
import type { PagePassword } from "./page-password.ts";
import type { Peer, PeerStore } from "./peers.ts";
import { RevisionBusyError, type RevisionManager } from "./revisions.ts";
import { TaskLimitError, type TaskManager, type TaskSnapshot } from "./tasks.ts";
import { type Scope, scopeAllows, type TokenRecord, type TokenStore } from "./tokens.ts";

const DEFAULT_MAX_BODY_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_AUTH_FAILURES = 10;
const AUTH_WINDOW_MS = 60_000;
const DEFAULT_WAIT_MS = 10_000;
const MAX_WAIT_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_AGENT_TIMEOUT_MS = 60 * 60 * 1000;
const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const FORWARD_TIMEOUT_MS = 120_000;
const RELAY_TIMEOUT_MS = 10_000;
/** A call may cross from one node to one other, and no further. */
const MAX_HOPS = 1;
const HOPS_HEADER = "x-agentd-hops";
/**
 * The debug page keeps an admin token in the browser. These headers stop it
 * from loading or sending anything beyond this node, and from being framed.
 * The page is one file with its script and styles inline, hence 'unsafe-inline'.
 */
export const DEBUG_PAGE_HEADERS: Record<string, string> = {
	"content-security-policy": [
		"default-src 'none'",
		"script-src 'unsafe-inline'",
		"style-src 'unsafe-inline'",
		"connect-src 'self'",
		"img-src 'self' data:",
		"base-uri 'none'",
		"form-action 'none'",
		"frame-ancestors 'none'",
	].join("; "),
	"x-frame-options": "DENY",
	"x-content-type-options": "nosniff",
	"referrer-policy": "no-referrer",
};
const ANDROID_REMOTE_PORT = Number(process.env.AGENTD_ANDROID_PORT) || 8787;
const ANDROID_PAGE_HEADERS: Record<string, string> = {
	"content-security-policy": [
		"default-src 'none'",
		"script-src 'self'",
		"style-src 'self'",
		"connect-src 'self' ws: wss:",
		"img-src 'self' data: blob:",
		"base-uri 'none'",
		"form-action 'none'",
		"frame-ancestors 'none'",
	].join("; "),
	"x-frame-options": "DENY",
	"x-content-type-options": "nosniff",
	"referrer-policy": "no-referrer",
};
const ANDROID_STATIC_PATHS = new Set(["/android/", "/android/styles.css", "/android/app.js", "/android/markdown.js"]);

/** Where computeruse (https://github.com/jgunaratne/computeruse) listens on this machine. Unset: /computer is off. */
function computerPort(): number | undefined {
	const port = Number(process.env.AGENTD_COMPUTER_PORT);
	return Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined;
}
/** One request to computeruse's MCP endpoint. A person may have to approve an action, but it answers before that. */
async function askComputer(port: number, request: unknown, signal: AbortSignal): Promise<unknown> {
	let response: Response;
	try {
		response = await fetch(`http://127.0.0.1:${port}/api/mcp`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(request),
			signal,
		});
	} catch {
		signal.throwIfAborted();
		throw new Error(`computeruse is not running on 127.0.0.1:${port}.`);
	}
	if (response.status === 404 || response.status === 405)
		throw new Error("This computeruse is too old for this. Update it.");
	return await response.json();
}

const COMPUTER_PREFIX = "/computer";
/** The JSON API and its sockets, which the iPhone app uses. The web console needs a host name of its own. */
const COMPUTER_API = `${COMPUTER_PREFIX}/api/`;

/** The routes one node will pass on to a peer. */
const FORWARDABLE = ["info", "tools", "tasks", "agents", "messages"];

export interface DaemonOptions {
	/** This node's name, as other nodes and callers see it. */
	name: string;
	version: string;
	tokens: TokenStore;
	tasks: TaskManager;
	/** Directory that relative paths resolve against when a call names none. */
	defaultCwd: string;
	maxBodyBytes?: number;
	/** Failed authentications allowed per address per minute. */
	maxAuthFailures?: number;
	/** Lower-case header holding the client address when behind a local reverse proxy. */
	clientAddressHeader?: string;
	/** File that lists the agent programs this node may start. Read on every use. */
	agentsPath?: string;
	/** Variables given to agent runs, and to nothing else. */
	agentEnv?: Record<string, string>;
	/** Keeps the file tools away from keys and from the node's own state. */
	guard?: PathGuard;
	/** In-memory log of recent requests for /debug. Pass false to disable /debug and the byte counts it shows. */
	eventLog?: EventLog | false;
	/** Lets callers ask the node to revise its own code. Absent when the node cannot restart itself. */
	revisions?: RevisionManager;
	/** The other nodes this one can call. */
	peers?: PeerStore;
	/** Messages shared with peers. One is created when absent. */
	messages?: MessageLog;
	/** When its file exists, /debug and /jtui ask for this user name and password (HTTP Basic) before serving the page. */
	pagePassword?: PagePassword;
}

export interface ListenOptions extends DaemonOptions {
	host: string;
	port: number;
}

export interface RunningDaemon {
	server: Server;
	url: string;
	close(): Promise<void>;
}

interface ToolDescriptor {
	name: string;
	description: string;
	scope: ToolScope;
	parameters: JsonSchema;
}

/** How the shell tool is advertised. Commands themselves run through the task routes. */
export const BASH_TOOL: ToolDescriptor = {
	name: "bash",
	scope: "exec",
	description:
		"Run a shell command with bash. Use this for builds, tests, git and anything not covered by the file tools. " +
		"Avoid interactive commands; they will hang until the timeout.",
	parameters: {
		type: "object",
		properties: {
			command: { type: "string", description: "Shell command to run." },
			timeout_ms: { type: "number", description: `Timeout in milliseconds. Defaults to ${DEFAULT_TIMEOUT_MS}.` },
			description: { type: "string", description: "Short description of what the command does." },
		},
		required: ["command"],
	},
};

class HttpError extends Error {
	readonly status: number;
	readonly code: string;
	readonly challenge: string;

	constructor(status: number, code: string, message: string, challenge = "Bearer") {
		super(message);
		this.status = status;
		this.code = code;
		this.challenge = challenge;
	}
}

function sendJson(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
	const payload = JSON.stringify(body);
	response.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"content-length": Buffer.byteLength(payload),
		"cache-control": "no-store",
		...headers,
	});
	response.end(payload);
}

async function readJson(request: IncomingMessage, limit: number): Promise<Record<string, unknown>> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request) {
		const buffer = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
		size += buffer.length;
		if (size > limit) throw new HttpError(413, "too_large", `Request body exceeds ${limit} bytes.`);
		chunks.push(buffer);
	}
	if (size === 0) return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	} catch {
		throw new HttpError(400, "bad_json", "Request body is not valid JSON.");
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new HttpError(400, "bad_json", "Request body must be a JSON object.");
	}
	return parsed as Record<string, unknown>;
}

function clampNumber(value: unknown, fallback: number, minimum: number, maximum: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.min(Math.max(value, minimum), maximum);
}

function queryNumber(value: string | null): number | undefined {
	if (value === null) return undefined;
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}

function isLoopbackAddress(address: string | undefined): boolean {
	return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

function clientAddress(request: IncomingMessage, headerName: string | undefined): string {
	const peer = request.socket.remoteAddress ?? "unknown";
	if (!headerName || !isLoopbackAddress(peer)) return peer;
	const raw = request.headers[headerName];
	const combined = Array.isArray(raw) ? raw.join(",") : raw;
	if (!combined) return peer;
	const last = combined.split(",").at(-1)?.trim();
	return last && last.length > 0 ? last : peer;
}

/** Build the handler for one node. Every route except /healthz, /debug and /jtui needs a token. */
export function createRequestHandler(
	options: DaemonOptions,
): (request: IncomingMessage, response: ServerResponse) => void {
	const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
	const maxAuthFailures = options.maxAuthFailures ?? DEFAULT_MAX_AUTH_FAILURES;
	const clientAddressHeader = options.clientAddressHeader?.trim().toLowerCase() || undefined;
	const eventLog = options.eventLog === false ? undefined : (options.eventLog ?? new EventLog());
	// Only the debug view shows the byte counts, so they are kept only when it is on.
	const bandwidth = eventLog ? new BandwidthMeter() : undefined;
	/** What has been counted on each connection so far. One connection can carry many requests. */
	const counted = new WeakMap<Socket, { read: number; written: number }>();
	const nodeStartedAt = Date.now();
	const failures = new Map<string, { count: number; resetAt: number }>();

	interface AuditContext {
		startedAt: number;
		method: string;
		path: string;
		address: string;
		kind: EventKind;
		action: string;
		caller: EventCaller | null;
		request?: unknown;
		recordable: boolean;
		recorded: boolean;
		/** False for the debug view's own requests, so that watching the byte counts does not move them. */
		metered: boolean;
	}

	function recordAudit(audit: AuditContext, status: number, responseBody?: unknown): void {
		if (!eventLog || !audit.recordable || audit.recorded) return;
		audit.recorded = true;
		eventLog.record({
			timestamp: audit.startedAt,
			durationMs: Date.now() - audit.startedAt,
			method: audit.method,
			path: audit.path,
			status,
			kind: audit.kind,
			action: audit.action,
			address: audit.address,
			caller: audit.caller,
			request: audit.request,
			response: responseBody,
		});
	}

	function replyJson(
		response: ServerResponse,
		audit: AuditContext,
		status: number,
		body: unknown,
		headers: Record<string, string> = {},
	): void {
		recordAudit(audit, status, body);
		sendJson(response, status, body, headers);
	}

	/**
	 * Once the answer is complete, adds what this request and its answer put on
	 * the connection, headers included, to the byte counts. A connection reports
	 * running totals, so what was counted on it before is taken off.
	 */
	function measure(request: IncomingMessage, response: ServerResponse, audit: AuditContext): void {
		if (!bandwidth) return;
		const socket = request.socket;
		response.once("close", () => {
			const before = counted.get(socket) ?? { read: 0, written: 0 };
			const after = { read: socket.bytesRead, written: socket.bytesWritten };
			counted.set(socket, after);
			if (audit.metered) bandwidth.record(after.read - before.read, after.written - before.written);
		});
	}

	/**
	 * A valid token always passes, so nobody can lock a real caller out by
	 * sending bad tokens from the same address. Only repeated failures are
	 * throttled.
	 */
	function authenticate(request: IncomingMessage): TokenRecord {
		const header = request.headers.authorization ?? "";
		const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
		const record = token ? options.tokens.verify(token) : undefined;
		if (record) return record;

		countFailure(request);
		throw new HttpError(401, "unauthorized", "Missing or invalid token.");
	}

	/** Counts a failed attempt from this address; throws 429 once it has made too many. */
	function countFailure(request: IncomingMessage): void {
		const address = clientAddress(request, clientAddressHeader);
		const now = Date.now();
		if (failures.size > 1000) {
			for (const [key, entry] of failures) if (entry.resetAt <= now) failures.delete(key);
		}
		const known = failures.get(address);
		const entry = known && known.resetAt > now ? known : { count: 0, resetAt: now + AUTH_WINDOW_MS };
		entry.count += 1;
		failures.set(address, entry);
		if (entry.count > maxAuthFailures) {
			throw new HttpError(429, "throttled", "Too many failed authentication attempts. Try again in a minute.");
		}
	}

	/** Asks for the page user name and password with HTTP Basic auth, when a password file exists. */
	function requirePagePassword(request: IncomingMessage): void {
		const password = options.pagePassword;
		if (!password?.isSet()) return;
		const header = request.headers.authorization ?? "";
		if (header.startsWith("Basic ")) {
			const decoded = Buffer.from(header.slice(6).trim(), "base64").toString("utf8");
			const colon = decoded.indexOf(":");
			if (colon !== -1 && password.verify(decoded.slice(0, colon), decoded.slice(colon + 1))) return;
			countFailure(request);
		}
		throw new HttpError(
			401,
			"unauthorized",
			"This page needs the page password.",
			'Basic realm="agentd", charset="UTF-8"',
		);
	}

	function requireScope(caller: TokenRecord, needed: Scope): void {
		if (scopeAllows(caller.scope, needed)) return;
		throw new HttpError(403, "forbidden", `This token has scope ${caller.scope}; ${needed} is required.`);
	}

	function cwdFrom(value: unknown): string {
		return typeof value === "string" && value.length > 0 ? resolve(options.defaultCwd, value) : options.defaultCwd;
	}

	const messages = options.messages ?? new MessageLog();

	/** Pass a message on to every peer. Best effort: a peer that is down misses it. */
	function relay(message: Message): void {
		for (const peer of options.peers?.list() ?? []) {
			fetch(`${peer.url}/v1/messages`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${peer.token}`,
					"content-type": "application/json",
					[HOPS_HEADER]: "1",
				},
				body: JSON.stringify({
					text: message.text,
					node: message.node,
					from: message.from,
					timestamp: message.timestamp,
				}),
				signal: AbortSignal.timeout(RELAY_TIMEOUT_MS),
			}).catch(() => {});
		}
	}

	/** Send a call on to a peer and return the peer's answer as this node's own. */
	async function forward(
		peer: Peer,
		rest: string[],
		search: string,
		method: string,
		hops: number,
		caller: TokenRecord,
		request: IncomingMessage,
		response: ServerResponse,
		audit: AuditContext,
	): Promise<void> {
		audit.action = `peer:${peer.name}:${rest.join("/")}`;
		if (!FORWARDABLE.includes(rest[0] ?? "")) {
			throw new HttpError(404, "not_forwardable", `Only ${FORWARDABLE.join(", ")} can be called on a peer.`);
		}
		if (hops >= MAX_HOPS) {
			throw new HttpError(400, "too_many_hops", "A call that was already forwarded cannot be forwarded again.");
		}
		// This node calls the peer with its own token. The caller must hold at
		// least that much here, so forwarding never gives anyone more than they had.
		if (!scopeAllows(caller.scope, peer.scope)) {
			throw new HttpError(
				403,
				"forbidden",
				`Calls to ${peer.name} are made with scope ${peer.scope}; this token has scope ${caller.scope}.`,
			);
		}
		const body = method === "POST" ? await readJson(request, maxBodyBytes) : undefined;
		audit.request = body;
		const headers: Record<string, string> = { authorization: `Bearer ${peer.token}`, [HOPS_HEADER]: String(hops + 1) };
		if (body !== undefined) headers["content-type"] = "application/json";
		let text: string;
		let status: number;
		try {
			const upstream = await fetch(`${peer.url}/v1/${rest.map(encodeURIComponent).join("/")}${search}`, {
				method,
				headers,
				body: body === undefined ? undefined : JSON.stringify(body),
				signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS),
			});
			status = upstream.status;
			text = await upstream.text();
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			throw new HttpError(502, "peer_unreachable", `Cannot reach ${peer.name}: ${reason}`);
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			throw new HttpError(
				502,
				"bad_peer_response",
				`${peer.name} answered HTTP ${status} with a body that is not JSON.`,
			);
		}
		replyJson(response, audit, status, parsed);
	}

	const mcp = createMcpHandler({
		computer: (request, signal) => {
			const port = computerPort();
			return port === undefined ? undefined : askComputer(port, request, signal);
		},
		name: options.name,
		version: options.version,
		defaultCwd: options.defaultCwd,
		tasks: options.tasks,
		guard: options.guard,
		agents: () => (options.agentsPath === undefined ? [] : loadAgents(options.agentsPath)),
		agentEnv: options.agentEnv,
	});

	function startTask(start: () => TaskSnapshot): TaskSnapshot {
		try {
			return start();
		} catch (error) {
			if (error instanceof TaskLimitError) throw new HttpError(429, "task_limit", error.message);
			throw error;
		}
	}

	function agentsOnThisNode(): AgentDefinition[] {
		if (options.agentsPath === undefined) return [];
		try {
			return loadAgents(options.agentsPath);
		} catch (error) {
			if (error instanceof AgentConfigError) throw new HttpError(500, "bad_agent_config", error.message);
			throw error;
		}
	}

	async function runTool(
		name: string,
		caller: TokenRecord,
		request: IncomingMessage,
		response: ServerResponse,
		audit: AuditContext,
	): Promise<void> {
		audit.kind = "tool";
		audit.action = `tool:${name}`;
		const tool = FILE_TOOLS.find((candidate) => candidate.name === name);
		if (!tool) {
			throw new HttpError(404, "unknown_tool", `No tool named "${name}". Commands run through /v1/tasks.`);
		}
		requireScope(caller, tool.scope);
		const body = await readJson(request, maxBodyBytes);
		audit.request = body;
		const args = body.args ?? {};
		if (typeof args !== "object" || args === null || Array.isArray(args)) {
			throw new HttpError(400, "bad_args", "args must be a JSON object.");
		}
		const given = args as Record<string, unknown>;
		const missing = (tool.parameters.required ?? []).filter((key) => given[key] === undefined);
		if (missing.length > 0) {
			replyJson(response, audit, 200, {
				content: `Missing required argument(s): ${missing.join(", ")}`,
				isError: true,
			});
			return;
		}

		// Stop the tool if the caller goes away before the answer is ready.
		const controller = new AbortController();
		response.on("close", () => {
			if (!response.writableEnded) controller.abort();
		});
		try {
			const output = await tool.execute(given as never, {
				cwd: cwdFrom(body.cwd),
				signal: controller.signal,
				guard: options.guard,
			});
			replyJson(response, audit, 200, output);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			replyJson(response, audit, 200, { content: message, isError: true });
		}
	}

	/**
	 * Pass a request on to computeruse, which trusts this machine. Only the
	 * headers it needs go along: this node's token must not leave the node.
	 */
	function proxyToComputer(
		port: number,
		url: URL,
		method: string,
		request: IncomingMessage,
		response: ServerResponse,
	): Promise<void> {
		return new Promise<void>((done, failed) => {
			const headers: Record<string, string> = {};
			for (const key of ["content-type", "content-length", "accept"]) {
				const value = request.headers[key];
				if (typeof value === "string") headers[key] = value;
			}
			const path = url.pathname.slice(COMPUTER_PREFIX.length) + url.search;
			const upstream = httpRequest({ hostname: "127.0.0.1", port, path, method, headers }, (answer) => {
				const out: Record<string, string> = { "x-content-type-options": "nosniff" };
				for (const key of ["content-type", "content-length", "cache-control"]) {
					const value = answer.headers[key];
					if (typeof value === "string") out[key] = value;
				}
				response.writeHead(answer.statusCode ?? 502, out);
				answer.pipe(response);
				answer.on("end", () => done());
				answer.on("error", () => {
					response.destroy();
					done();
				});
			});
			upstream.on("error", () => {
				if (response.headersSent) {
					response.destroy();
					done();
				} else {
					failed(new HttpError(502, "bad_gateway", `computeruse is not running on 127.0.0.1:${port}.`));
				}
			});
			response.on("close", () => {
				if (!response.writableEnded) upstream.destroy();
			});
			request.pipe(upstream);
		});
	}

	async function route(request: IncomingMessage, response: ServerResponse, audit: AuditContext): Promise<void> {
		const url = new URL(request.url ?? "/", "http://localhost");
		const segments = url.pathname.split("/").filter((segment) => segment.length > 0);
		const method = request.method ?? "GET";

		if (method === "GET" && url.pathname === "/healthz") {
			audit.recordable = false;
			response.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
			response.end("ok");
			return;
		}
		if (method === "GET" && url.pathname === "/") {
			audit.recordable = false;
			response.writeHead(200, {
				"content-type": "text/html; charset=utf-8",
				"content-length": Buffer.byteLength(HOME_PAGE_HTML),
				"cache-control": "no-store",
				...DEBUG_PAGE_HEADERS,
			});
			response.end(HOME_PAGE_HTML);
			return;
		}
		if (method === "GET" && (url.pathname === "/debug" || url.pathname === "/debug/")) {
			audit.recordable = false;
			audit.metered = false;
			if (!eventLog) throw new HttpError(404, "not_found", "No such route.");
			requirePagePassword(request);
			response.writeHead(200, {
				"content-type": "text/html; charset=utf-8",
				"content-length": Buffer.byteLength(DEBUG_PAGE_HTML),
				"cache-control": "no-store",
				...DEBUG_PAGE_HEADERS,
			});
			response.end(DEBUG_PAGE_HTML);
			return;
		}
		if (method === "GET" && (url.pathname === "/jtui" || url.pathname === "/jtui/")) {
			audit.recordable = false;
			requirePagePassword(request);
			response.writeHead(200, {
				"content-type": "text/html; charset=utf-8",
				"content-length": Buffer.byteLength(JTUI_PAGE_HTML),
				"cache-control": "no-store",
				...DEBUG_PAGE_HEADERS,
			});
			response.end(JTUI_PAGE_HTML);
			return;
		}
		if (method === "GET" && url.pathname === "/android") {
			audit.recordable = false;
			requirePagePassword(request);
			response.writeHead(302, { location: "/android/", "cache-control": "no-store" });
			response.end();
			return;
		}
		if (method === "GET" && ANDROID_STATIC_PATHS.has(url.pathname)) {
			audit.recordable = false;
			requirePagePassword(request);
			const targetPath = url.pathname.slice("/android".length) || "/";
			await new Promise<void>((done, failed) => {
				const upstream = httpRequest(
					{ hostname: "127.0.0.1", port: ANDROID_REMOTE_PORT, path: targetPath, method: "GET" },
					(upRes) => {
						const chunks: Buffer[] = [];
						upRes.on("data", (chunk: Buffer) => chunks.push(chunk));
						upRes.on("end", () => {
							const body = Buffer.concat(chunks);
							const contentType =
								typeof upRes.headers["content-type"] === "string"
									? upRes.headers["content-type"]
									: "application/octet-stream";
							response.writeHead(upRes.statusCode ?? 200, {
								"content-type": contentType,
								"content-length": body.length,
								"cache-control": "no-store",
								...(targetPath === "/" ? ANDROID_PAGE_HEADERS : {}),
							});
							response.end(body);
							done();
						});
					},
				);
				upstream.on("error", () =>
					failed(
						new HttpError(
							502,
							"bad_gateway",
							`Android remote service is not running on 127.0.0.1:${ANDROID_REMOTE_PORT}.`,
						),
					),
				);
				upstream.end();
			});
			return;
		}
		if (url.pathname.startsWith("/android/api/")) {
			audit.recordable = false;
			let androidCaller: TokenRecord;
			try {
				androidCaller = authenticate(request);
			} catch (error) {
				audit.kind = "auth";
				audit.action = "auth:failed";
				throw error;
			}
			requireScope(androidCaller, "exec");
			const targetPath = url.pathname.slice("/android".length) + url.search;
			await new Promise<void>((done, failed) => {
				const headers: Record<string, string> = {};
				if (typeof request.headers["content-type"] === "string") {
					headers["content-type"] = request.headers["content-type"];
				}
				if (typeof request.headers["content-length"] === "string") {
					headers["content-length"] = request.headers["content-length"];
				}
				const upstream = httpRequest(
					{ hostname: "127.0.0.1", port: ANDROID_REMOTE_PORT, path: targetPath, method, headers },
					(upRes) => {
						const outHeaders: Record<string, string> = { "cache-control": "no-store" };
						for (const key of ["content-type", "content-length", "x-accel-buffering"]) {
							const val = upRes.headers[key];
							if (typeof val === "string") outHeaders[key] = val;
						}
						response.writeHead(upRes.statusCode ?? 200, outHeaders);
						upRes.pipe(response);
						upRes.on("end", () => done());
						upRes.on("error", () => done());
					},
				);
				upstream.on("error", () =>
					failed(
						new HttpError(
							502,
							"bad_gateway",
							`Android remote service is not running on 127.0.0.1:${ANDROID_REMOTE_PORT}.`,
						),
					),
				);
				response.on("close", () => {
					if (!response.writableEnded) upstream.destroy();
				});
				if (method === "GET" || method === "HEAD" || request.readableEnded) {
					upstream.end();
				} else {
					request.pipe(upstream);
				}
			});
			return;
		}
		if (url.pathname.startsWith(COMPUTER_API)) {
			audit.recordable = false; // screenshots and polling would push everything else out of the log
			const port = computerPort();
			if (port === undefined) throw new HttpError(404, "not_found", "No such route.");
			let computerCaller: TokenRecord;
			try {
				computerCaller = authenticate(request);
			} catch (error) {
				audit.kind = "auth";
				audit.action = "auth:failed";
				audit.recordable = true;
				throw error;
			}
			// computeruse can type into a terminal, so reaching it is worth as much as running a command.
			requireScope(computerCaller, "exec");
			await proxyToComputer(port, url, method, request, response);
			return;
		}
		if (url.pathname === "/mcp") {
			audit.action = "mcp";
			if (method !== "POST") {
				throw new HttpError(
					405,
					"method_not_allowed",
					"The MCP endpoint takes POST only. It keeps no session and opens no stream.",
				);
			}
			let mcpCaller: TokenRecord;
			try {
				mcpCaller = authenticate(request);
			} catch (error) {
				audit.kind = "auth";
				audit.action = "auth:failed";
				throw error;
			}
			audit.caller = { id: mcpCaller.id, name: mcpCaller.name, scope: mcpCaller.scope };
			const message = await readJson(request, maxBodyBytes);
			audit.request = message;
			if (typeof message.method === "string") audit.action = `mcp:${message.method}`;
			const controller = new AbortController();
			response.on("close", () => {
				if (!response.writableEnded) controller.abort();
			});
			const reply = await mcp(message, mcpCaller.scope, controller.signal);
			if (reply.body === undefined) {
				recordAudit(audit, reply.status);
				response.writeHead(reply.status, { "cache-control": "no-store" });
				response.end();
				return;
			}
			replyJson(response, audit, reply.status, reply.body);
			return;
		}
		if (segments[0] !== "v1") throw new HttpError(404, "not_found", "No such route.");

		const resource = segments[1];
		const id = segments[2];
		if (resource === "debug") {
			audit.recordable = false;
			audit.metered = false;
		}

		let caller: TokenRecord;
		try {
			caller = authenticate(request);
		} catch (error) {
			audit.kind = "auth";
			audit.action = "auth:failed";
			throw error;
		}
		audit.caller = { id: caller.id, name: caller.name, scope: caller.scope };
		const hops = Number(request.headers[HOPS_HEADER]) || 0;

		if (resource === "peers") {
			const peers = options.peers?.list() ?? [];
			if (method === "GET" && segments.length === 2) {
				audit.action = "peer:list";
				replyJson(response, audit, 200, {
					peers: peers.map((peer) => ({ name: peer.name, url: peer.url, scope: peer.scope })),
				});
				return;
			}
			if (id !== undefined && segments.length >= 4) {
				const peer = peers.find((candidate) => candidate.name === id);
				if (!peer) throw new HttpError(404, "unknown_peer", `This node has no peer named "${id}".`);
				await forward(peer, segments.slice(3), url.search, method, hops, caller, request, response, audit);
				return;
			}
		}

		if (resource === "messages" && segments.length === 2) {
			if (method === "GET") {
				audit.action = "message:list";
				const after = queryNumber(url.searchParams.get("after")) ?? 0;
				replyJson(response, audit, 200, { messages: messages.list(after), latestId: messages.latestId });
				return;
			}
			if (method === "POST") {
				audit.action = "message:post";
				requireScope(caller, "exec");
				const body = await readJson(request, maxBodyBytes);
				audit.request = body;
				const text = body.text;
				if (typeof text !== "string" || text.trim().length === 0 || text.length > MAX_MESSAGE_CHARS) {
					throw new HttpError(400, "bad_args", `text must be a string of 1 to ${MAX_MESSAGE_CHARS} characters.`);
				}
				// A relayed message keeps the node and author it was first posted with.
				const relayed = hops >= 1;
				const message = messages.post({
					node: relayed && typeof body.node === "string" ? body.node : options.name,
					from: relayed && typeof body.from === "string" ? body.from : caller.name,
					text,
					timestamp: relayed && typeof body.timestamp === "number" ? body.timestamp : undefined,
				});
				if (!relayed) relay(message);
				replyJson(response, audit, 200, message);
				return;
			}
		}

		if (resource === "debug" && id === "events" && segments.length === 3) {
			if (!eventLog) throw new HttpError(404, "not_found", "No such route.");
			requireScope(caller, "admin");
			if (method === "GET") {
				const after = queryNumber(url.searchParams.get("after"));
				const limit = queryNumber(url.searchParams.get("limit"));
				sendJson(response, 200, {
					node: {
						name: options.name,
						version: options.version,
						platform: platform(),
						arch: arch(),
						cwd: options.defaultCwd,
						startedAt: nodeStartedAt,
						uptimeMs: Date.now() - nodeStartedAt,
					},
					tasks: options.tasks.list(),
					events: eventLog.list({ after, limit }),
					latestId: eventLog.latestId,
					bandwidth: bandwidth?.snapshot(),
				});
				return;
			}
			if (method === "DELETE") {
				eventLog.clear();
				sendJson(response, 200, { cleared: true, latestId: eventLog.latestId });
				return;
			}
		}

		if (resource === "info" && method === "GET" && segments.length === 2) {
			audit.kind = "info";
			audit.action = "info";
			const tools: ToolDescriptor[] = FILE_TOOLS.map((tool) => ({
				name: tool.name,
				description: tool.description,
				scope: tool.scope,
				parameters: tool.parameters,
			}));
			replyJson(response, audit, 200, {
				name: options.name,
				version: options.version,
				platform: platform(),
				arch: arch(),
				cwd: options.defaultCwd,
				scope: caller.scope,
				tools: [...tools, BASH_TOOL],
			});
			return;
		}

		if (resource === "tools" && method === "POST" && id !== undefined && segments.length === 3) {
			await runTool(id, caller, request, response, audit);
			return;
		}

		if (resource === "tasks") {
			audit.kind = "task";
			requireScope(caller, "exec");
			if (method === "POST" && segments.length === 2) {
				audit.action = "task:start";
				const body = await readJson(request, maxBodyBytes);
				audit.request = body;
				if (typeof body.command !== "string" || body.command.length === 0) {
					throw new HttpError(400, "bad_args", "command must be a non-empty string.");
				}
				const command = body.command;
				const started = startTask(() =>
					options.tasks.start({
						command,
						cwd: cwdFrom(body.cwd),
						timeoutMs: clampNumber(body.timeout_ms, DEFAULT_TIMEOUT_MS, 1, MAX_TIMEOUT_MS),
					}),
				);
				await options.tasks.wait(started.id, clampNumber(body.wait_ms, DEFAULT_WAIT_MS, 0, MAX_WAIT_MS));
				replyJson(response, audit, 200, options.tasks.snapshot(started.id));
				return;
			}
			if (method === "GET" && segments.length === 2) {
				audit.action = "task:list";
				replyJson(response, audit, 200, { tasks: options.tasks.list() });
				return;
			}
			if (id !== undefined && segments.length === 3 && (method === "GET" || method === "DELETE")) {
				audit.action = method === "DELETE" ? `task:kill:${id}` : `task:read:${id}`;
				if (!options.tasks.snapshot(id)) throw new HttpError(404, "unknown_task", `No task with id "${id}".`);
				if (method === "DELETE") {
					options.tasks.kill(id);
					await options.tasks.wait(id, MAX_WAIT_MS);
				} else {
					const waitMs = clampNumber(queryNumber(url.searchParams.get("wait_ms")), 0, 0, MAX_WAIT_MS);
					await options.tasks.wait(id, waitMs);
				}
				replyJson(
					response,
					audit,
					200,
					options.tasks.snapshot(id, {
						stdoutOffset: queryNumber(url.searchParams.get("stdout_offset")),
						stderrOffset: queryNumber(url.searchParams.get("stderr_offset")),
					}),
				);
				return;
			}
		}

		if (resource === "agents") {
			audit.kind = "agent";
			requireScope(caller, "exec");
			const agents = agentsOnThisNode();
			if (method === "GET" && segments.length === 2) {
				audit.action = "agent:list";
				replyJson(response, audit, 200, {
					agents: agents.map((agent) => ({ name: agent.name, description: agent.description })),
				});
				return;
			}
			if (method === "POST" && id !== undefined && segments[3] === "runs" && segments.length === 4) {
				audit.action = `agent:${id}`;
				const agent = agents.find((candidate) => candidate.name === id);
				if (!agent) throw new HttpError(404, "unknown_agent", `This node has no agent named "${id}".`);
				const body = await readJson(request, maxBodyBytes);
				audit.request = body;
				const prompt = body.prompt;
				if (typeof prompt !== "string" || prompt.length === 0) {
					throw new HttpError(400, "bad_args", "prompt must be a non-empty string.");
				}
				if (prompt.length > MAX_PROMPT_CHARS || prompt.includes("\0")) {
					throw new HttpError(400, "bad_args", `prompt must be at most ${MAX_PROMPT_CHARS} characters, with no NUL.`);
				}
				const started = startTask(() =>
					options.tasks.startProcess({
						argv: buildArgv(agent, prompt),
						label: `agent:${agent.name}`,
						cwd: cwdFrom(body.cwd),
						env: options.agentEnv,
						timeoutMs: clampNumber(body.timeout_ms, agent.timeoutMs ?? DEFAULT_AGENT_TIMEOUT_MS, 1, MAX_TIMEOUT_MS),
					}),
				);
				await options.tasks.wait(started.id, clampNumber(body.wait_ms, 0, 0, MAX_WAIT_MS));
				replyJson(response, audit, 200, options.tasks.snapshot(started.id));
				return;
			}
		}

		if (resource === "revisions") {
			requireScope(caller, "admin");
			const revisions = options.revisions;
			if (!revisions) {
				throw new HttpError(
					409,
					"not_available",
					"This node cannot revise itself. It must run from a git checkout and be started with `bin/agentd serve`.",
				);
			}
			if (method === "GET" && segments.length === 2) {
				audit.action = "revision:list";
				const summaries = revisions.list().map(({ diff: _diff, steps: _steps, ...summary }) => summary);
				replyJson(response, audit, 200, { revisions: summaries });
				return;
			}
			if (method === "GET" && id !== undefined && segments.length === 3) {
				audit.action = `revision:read:${id}`;
				const record = revisions.get(id);
				if (!record) throw new HttpError(404, "unknown_revision", `No revision with id "${id}".`);
				replyJson(response, audit, 200, record);
				return;
			}
			if (method === "POST" && segments.length === 2) {
				audit.action = "revision:start";
				const body = await readJson(request, maxBodyBytes);
				audit.request = body;
				const instruction = body.instruction;
				if (typeof instruction !== "string" || instruction.trim().length === 0) {
					throw new HttpError(400, "bad_args", "instruction must be a non-empty string.");
				}
				if (instruction.length > MAX_PROMPT_CHARS || instruction.includes("\0")) {
					throw new HttpError(
						400,
						"bad_args",
						`instruction must be at most ${MAX_PROMPT_CHARS} characters, with no NUL.`,
					);
				}
				const agents = agentsOnThisNode();
				const wanted = typeof body.agent === "string" ? body.agent : undefined;
				const agent = wanted ? agents.find((candidate) => candidate.name === wanted) : agents[0];
				if (!agent || (!wanted && agents.length !== 1)) {
					const names = agents.map((candidate) => candidate.name).join(", ") || "none";
					throw new HttpError(400, "bad_args", `Name the agent to use in "agent". This node has: ${names}.`);
				}
				try {
					replyJson(response, audit, 202, await revisions.start(instruction, agent));
				} catch (error) {
					if (error instanceof RevisionBusyError) throw new HttpError(409, "busy", error.message);
					throw error;
				}
				return;
			}
		}

		throw new HttpError(404, "not_found", "No such route.");
	}

	return (request, response) => {
		const rawUrl = request.url ?? "/";
		const path = rawUrl.split("?")[0] ?? "/";
		const audit: AuditContext = {
			startedAt: Date.now(),
			method: request.method ?? "GET",
			path,
			address: clientAddress(request, clientAddressHeader),
			kind: "other",
			action: path,
			caller: null,
			recordable: true,
			recorded: false,
			metered: true,
		};
		measure(request, response, audit);
		route(request, response, audit).catch((error: unknown) => {
			if (response.headersSent) {
				response.end();
				return;
			}
			if (error instanceof HttpError) {
				const headers: Record<string, string> = error.status === 401 ? { "www-authenticate": error.challenge } : {};
				// The request body may be unread, so do not reuse the connection.
				if (error.status === 413) headers.connection = "close";
				replyJson(response, audit, error.status, { error: { code: error.code, message: error.message } }, headers);
				return;
			}
			const message = error instanceof Error ? error.message : String(error);
			replyJson(response, audit, 500, { error: { code: "internal", message } });
		});
	};
}

export function isLoopbackHost(host: string): boolean {
	return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

/**
 * Start a node on a loopback address.
 *
 * TLS is not implemented yet, so plaintext is refused anywhere else.
 */
export async function startDaemon(options: ListenOptions): Promise<RunningDaemon> {
	if (!isLoopbackHost(options.host)) {
		throw new Error(`Refusing to listen on ${options.host}: TLS is not implemented yet, so only loopback is allowed.`);
	}
	const server = createServer(createRequestHandler(options));
	server.on("upgrade", (request, socket, head) => {
		const url = new URL(request.url ?? "/", "http://localhost");
		const port = url.pathname.startsWith(COMPUTER_API) ? computerPort() : undefined;
		if (url.pathname !== "/android/api/stream-ws" && port === undefined) {
			socket.destroy();
			return;
		}
		const upstreamPort = port ?? ANDROID_REMOTE_PORT;
		let rawToken = "";
		const authHeader = request.headers.authorization;
		if (typeof authHeader === "string" && authHeader.toLowerCase().startsWith("bearer ")) {
			rawToken = authHeader.slice(7).trim();
		}
		const protoHeader =
			typeof request.headers["sec-websocket-protocol"] === "string" ? request.headers["sec-websocket-protocol"] : "";
		const protos = protoHeader
			.split(",")
			.map((part) => part.trim())
			.filter(Boolean);
		if (!rawToken) {
			const bearerProto = protos.find((part) => part.startsWith("bearer."));
			if (bearerProto) rawToken = bearerProto.slice("bearer.".length);
		}
		const caller = rawToken ? options.tokens.verify(rawToken) : undefined;
		if (!caller || !scopeAllows(caller.scope, "exec")) {
			socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
			socket.destroy();
			return;
		}
		const prefix = port === undefined ? "/android" : COMPUTER_PREFIX;
		const targetPath = url.pathname.slice(prefix.length) + url.search;
		const cleanProtos = protos.filter((part) => !part.startsWith("bearer."));
		const upstream = netConnect(upstreamPort, "127.0.0.1", () => {
			const lines = [
				`GET ${targetPath} HTTP/1.1`,
				`Host: 127.0.0.1:${upstreamPort}`,
				"Upgrade: websocket",
				"Connection: Upgrade",
				`Sec-WebSocket-Key: ${request.headers["sec-websocket-key"] ?? ""}`,
				`Sec-WebSocket-Version: ${request.headers["sec-websocket-version"] ?? "13"}`,
			];
			if (cleanProtos.length > 0) lines.push(`Sec-WebSocket-Protocol: ${cleanProtos.join(", ")}`);
			upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
			if (head.length > 0) upstream.write(head);
			upstream.pipe(socket);
			socket.pipe(upstream);
		});
		upstream.on("error", () => socket.destroy());
		socket.on("error", () => upstream.destroy());
		upstream.on("close", () => socket.destroy());
		socket.on("close", () => upstream.destroy());
	});
	await new Promise<void>((listening, failed) => {
		server.once("error", failed);
		server.listen(options.port, options.host, () => listening());
	});
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("The server has no TCP address.");
	const host = address.family === "IPv6" ? `[${address.address}]` : address.address;
	return {
		server,
		url: `http://${host}:${address.port}`,
		close: () =>
			new Promise<void>((closed) => {
				server.close(() => closed());
				server.closeAllConnections();
			}),
	};
}
