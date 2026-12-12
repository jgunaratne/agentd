import type { Message } from "../daemon/messages.ts";
import type { RevisionRecord, RevisionStep } from "../daemon/revisions.ts";
import type { TaskSnapshot, TaskSummary } from "../daemon/tasks.ts";
import type { JsonSchema, ToolOutput, ToolScope } from "../tools/index.ts";

const DEFAULT_START_WAIT_MS = 1000;
const DEFAULT_POLL_WAIT_MS = 2000;
const DEFAULT_REVISE_TIMEOUT_MS = 60 * 60 * 1000;

export interface ClientOptions {
	/** Base URL of the node, for example https://host.example. */
	baseUrl: string;
	token: string;
	/** Name of a peer of that node. When set, every call is carried out on the peer. */
	node?: string;
	/** Replaces the global fetch. For tests. */
	fetch?: typeof fetch;
}

export interface ToolDescriptor {
	name: string;
	description: string;
	scope: ToolScope;
	parameters: JsonSchema;
}

export interface NodeInfo {
	name: string;
	version: string;
	platform: string;
	arch: string;
	/** Directory the node resolves relative paths against. */
	cwd: string;
	/** Scope of the token this client uses. */
	scope: string;
	tools: ToolDescriptor[];
}

export interface PeerSummary {
	name: string;
	url: string;
	/** Scope of the token the node uses to call this peer. */
	scope: string;
}

export interface AgentSummary {
	name: string;
	description: string;
}

export interface StartOptions {
	/** Directory on the node. Relative paths resolve against the node's own. */
	cwd?: string;
	timeoutMs?: number;
	/** How long the node waits for the task to finish before it answers. */
	waitMs?: number;
}

export interface TaskReadOptions {
	stdoutOffset?: number;
	stderrOffset?: number;
	waitMs?: number;
}

export interface FollowOptions {
	onStdout?: (text: string) => void;
	onStderr?: (text: string) => void;
	/** Aborting kills the task on the node. */
	signal?: AbortSignal;
	/** How long each poll may wait on the node. Output arrives at this pace. */
	pollWaitMs?: number;
}

export interface ReviseOptions {
	/** Which of the node's agents edits the code. Needed when it has more than one. */
	agent?: string;
	onState?: (state: RevisionRecord["state"]) => void;
	onStep?: (step: RevisionStep) => void;
	pollMs?: number;
	timeoutMs?: number;
}

/** The node refused a request, answered with something unexpected, or could not be reached. */
export class AgentdError extends Error {
	/** HTTP status, or 0 when the node could not be reached. */
	readonly status: number;
	readonly code: string;

	constructor(status: number, code: string, message: string) {
		super(message);
		this.status = status;
		this.code = code;
	}
}

/** Calls one agentd node over HTTP. */
export class AgentdClient {
	private readonly baseUrl: string;
	private readonly token: string;
	private readonly node: string | undefined;
	private readonly fetchImpl: typeof fetch;

	constructor(options: ClientOptions) {
		this.baseUrl = options.baseUrl.replace(/\/+$/, "");
		this.token = options.token;
		this.node = options.node;
		this.fetchImpl = options.fetch ?? fetch;
	}

	/** A client for one of this node's peers. Its calls go through this node. */
	peer(name: string): AgentdClient {
		return new AgentdClient({ baseUrl: this.baseUrl, token: this.token, node: name, fetch: this.fetchImpl });
	}

	/** The peers the node itself can call. Not affected by `node`. */
	async listPeers(): Promise<PeerSummary[]> {
		const reply = await this.request<{ peers: PeerSummary[] }>("GET", "/v1/peers");
		return reply.peers;
	}

	/** Post a message that the node relays to its peers. */
	postMessage(text: string): Promise<Message> {
		return this.request("POST", "/v1/messages", { text });
	}

	/** Messages on the node after the given id, oldest first. */
	async listMessages(after = 0): Promise<Message[]> {
		const reply = await this.request<{ messages: Message[] }>("GET", `/v1/messages?after=${after}`);
		return reply.messages;
	}

	info(): Promise<NodeInfo> {
		return this.request("GET", "/v1/info");
	}

	/** Run a file or search tool on the node. */
	tool(name: string, args: Record<string, unknown>, cwd?: string, signal?: AbortSignal): Promise<ToolOutput> {
		return this.request("POST", `/v1/tools/${encodeURIComponent(name)}`, { args, cwd }, signal);
	}

	async listAgents(): Promise<AgentSummary[]> {
		const reply = await this.request<{ agents: AgentSummary[] }>("GET", "/v1/agents");
		return reply.agents;
	}

	async listTasks(): Promise<TaskSummary[]> {
		const reply = await this.request<{ tasks: TaskSummary[] }>("GET", "/v1/tasks");
		return reply.tasks;
	}

	/** Start a shell command. The answer may still say `running`. */
	startCommand(command: string, options: StartOptions = {}): Promise<TaskSnapshot> {
		return this.request("POST", "/v1/tasks", {
			command,
			cwd: options.cwd,
			timeout_ms: options.timeoutMs,
			wait_ms: options.waitMs ?? DEFAULT_START_WAIT_MS,
		});
	}

	/** Start one of the node's agents with a prompt. The answer may still say `running`. */
	startAgent(name: string, prompt: string, options: StartOptions = {}): Promise<TaskSnapshot> {
		return this.request("POST", `/v1/agents/${encodeURIComponent(name)}/runs`, {
			prompt,
			cwd: options.cwd,
			timeout_ms: options.timeoutMs,
			wait_ms: options.waitMs ?? DEFAULT_START_WAIT_MS,
		});
	}

	/** Read a task's state and its output from the given offsets. */
	readTask(id: string, options: TaskReadOptions = {}, signal?: AbortSignal): Promise<TaskSnapshot> {
		return this.request("GET", `/v1/tasks/${encodeURIComponent(id)}${taskQuery(options)}`, undefined, signal);
	}

	/** Kill a task and return its final state. */
	killTask(id: string, options: TaskReadOptions = {}): Promise<TaskSnapshot> {
		return this.request("DELETE", `/v1/tasks/${encodeURIComponent(id)}${taskQuery(options)}`);
	}

	/**
	 * Poll a task until it ends. Returns the final snapshot with all output
	 * since `first`, and reports output through the callbacks as it arrives.
	 */
	async follow(first: TaskSnapshot, options: FollowOptions = {}): Promise<TaskSnapshot> {
		let stdout = "";
		let stderr = "";
		const take = (snapshot: TaskSnapshot): void => {
			if (snapshot.stdout) {
				stdout += snapshot.stdout;
				options.onStdout?.(snapshot.stdout);
			}
			if (snapshot.stderr) {
				stderr += snapshot.stderr;
				options.onStderr?.(snapshot.stderr);
			}
		};
		take(first);

		let current = first;
		while (current.state === "running") {
			const offsets = { stdoutOffset: current.nextStdoutOffset, stderrOffset: current.nextStderrOffset };
			if (options.signal?.aborted) {
				current = await this.killTask(current.id, offsets);
			} else {
				try {
					const waitMs = options.pollWaitMs ?? DEFAULT_POLL_WAIT_MS;
					current = await this.readTask(current.id, { ...offsets, waitMs }, options.signal);
				} catch (error) {
					// An abort during the poll is handled by the kill on the next pass.
					if (!options.signal?.aborted) throw error;
					continue;
				}
			}
			take(current);
		}
		return { ...current, stdout, stderr };
	}

	/** Run a shell command to the end. */
	async run(command: string, start: StartOptions = {}, follow: FollowOptions = {}): Promise<TaskSnapshot> {
		return this.follow(await this.startCommand(command, start), follow);
	}

	/** Run one of the node's agents to the end. */
	async runAgent(
		name: string,
		prompt: string,
		start: StartOptions = {},
		follow: FollowOptions = {},
	): Promise<TaskSnapshot> {
		return this.follow(await this.startAgent(name, prompt, start), follow);
	}

	/** Ask the node to revise its own code. The answer says `running`; read it with `readRevision`. */
	startRevision(instruction: string, agent?: string): Promise<RevisionRecord> {
		return this.request("POST", "/v1/revisions", { instruction, agent });
	}

	readRevision(id: string): Promise<RevisionRecord> {
		return this.request("GET", `/v1/revisions/${encodeURIComponent(id)}`);
	}

	/** Revisions on the node, oldest first, without their diffs and step output. */
	async listRevisions(): Promise<RevisionRecord[]> {
		const reply = await this.request<{ revisions: RevisionRecord[] }>("GET", "/v1/revisions");
		return reply.revisions;
	}

	/**
	 * Ask the node to revise its own code and wait for the outcome. The node
	 * restarts while it applies a revision, so being unreachable for a moment
	 * is expected and not an error.
	 */
	async revise(instruction: string, options: ReviseOptions = {}): Promise<RevisionRecord> {
		const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_REVISE_TIMEOUT_MS);
		let record = await this.startRevision(instruction, options.agent);
		let reported = 0;
		let lastState: string | undefined;
		for (;;) {
			for (const step of record.steps.slice(reported)) options.onStep?.(step);
			reported = record.steps.length;
			if (record.state !== lastState) {
				lastState = record.state;
				options.onState?.(record.state);
			}
			if (record.state !== "running" && record.state !== "restarting") return record;
			if (Date.now() > deadline) {
				throw new AgentdError(0, "timeout", `Revision ${record.id} did not finish in time. It may still be running.`);
			}
			await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? DEFAULT_POLL_WAIT_MS));
			try {
				record = await this.readRevision(record.id);
			} catch (error) {
				const restarting =
					error instanceof AgentdError && (error.code === "unreachable" || error.code === "bad_response");
				if (!restarting) throw error;
			}
		}
	}

	private async request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
		const headers: Record<string, string> = { authorization: `Bearer ${this.token}` };
		if (body !== undefined) headers["content-type"] = "application/json";
		// With a peer selected, everything except the peer list is carried out there.
		const onPeer = this.node !== undefined && path.startsWith("/v1/") && !path.startsWith("/v1/peers");
		const target = onPeer ? `/v1/peers/${encodeURIComponent(this.node ?? "")}/${path.slice(4)}` : path;
		let response: Response;
		try {
			response = await this.fetchImpl(this.baseUrl + target, {
				method,
				headers,
				body: body === undefined ? undefined : JSON.stringify(body),
				signal,
			});
		} catch (error) {
			if (signal?.aborted) throw error;
			const reason = error instanceof Error ? error.message : String(error);
			throw new AgentdError(0, "unreachable", `Cannot reach ${this.baseUrl}: ${reason}`);
		}

		const text = await response.text();
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			throw new AgentdError(
				response.status,
				"bad_response",
				`${this.baseUrl} answered HTTP ${response.status} with a body that is not JSON.`,
			);
		}
		if (!response.ok) {
			const error = (parsed as { error?: { code?: unknown; message?: unknown } } | null)?.error;
			throw new AgentdError(
				response.status,
				typeof error?.code === "string" ? error.code : "error",
				typeof error?.message === "string" ? error.message : `HTTP ${response.status}`,
			);
		}
		return parsed as T;
	}
}

function taskQuery(options: TaskReadOptions): string {
	const query = new URLSearchParams();
	if (options.stdoutOffset !== undefined) query.set("stdout_offset", String(options.stdoutOffset));
	if (options.stderrOffset !== undefined) query.set("stderr_offset", String(options.stderrOffset));
	if (options.waitMs !== undefined) query.set("wait_ms", String(options.waitMs));
	const text = query.toString();
	return text ? `?${text}` : "";
}
