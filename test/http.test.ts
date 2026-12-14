import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventLog } from "../src/daemon/events.ts";
import { type RunningDaemon, startDaemon } from "../src/daemon/http.ts";
import { DEFAULT_PAGE_USER, PagePassword } from "../src/daemon/page-password.ts";
import { createPathGuard } from "../src/daemon/protect.ts";
import { TaskManager } from "../src/daemon/tasks.ts";
import { type Scope, TokenStore } from "../src/daemon/tokens.ts";

let root: string;
let workspace: string;
let store: TokenStore;
let tasks: TaskManager;
let daemon: RunningDaemon;
let tokens: Record<Scope, string>;

beforeEach(async () => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "agentd-http-")));
	workspace = join(root, "workspace");
	mkdirSync(workspace);
	store = new TokenStore(join(root, "state", "tokens.json"));
	tokens = {
		read: store.create({ name: "reader", scope: "read" }).token,
		write: store.create({ name: "writer", scope: "write" }).token,
		exec: store.create({ name: "runner", scope: "exec" }).token,
		admin: store.create({ name: "operator", scope: "admin" }).token,
	};
	tasks = new TaskManager({ killGraceMs: 200 });
	daemon = await startDaemon({
		name: "test-node",
		version: "0.0.0",
		tokens: store,
		tasks,
		defaultCwd: workspace,
		agentsPath: join(root, "state", "agents.json"),
		agentEnv: { FAKE_KEY: "from-env-file" },
		guard: createPathGuard({ envFile: join(root, "keys.txt"), stateDirectory: join(root, "state") }),
		host: "127.0.0.1",
		port: 0,
	});
});

afterEach(async () => {
	tasks.dispose();
	await daemon.close();
	rmSync(root, { recursive: true, force: true });
});

interface Reply {
	status: number;
	body: unknown;
}

async function call(
	method: string,
	path: string,
	token?: string,
	body?: unknown,
	base?: string,
	extraHeaders?: Record<string, string>,
): Promise<Reply> {
	const headers: Record<string, string> = { ...extraHeaders };
	if (token !== undefined) headers.authorization = `Bearer ${token}`;
	if (body !== undefined) headers["content-type"] = "application/json";
	const response = await fetch(`${base ?? daemon.url}${path}`, {
		method,
		headers,
		body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
	});
	const text = await response.text();
	const isJson = (response.headers.get("content-type") ?? "").includes("json");
	return { status: response.status, body: isJson ? JSON.parse(text) : text };
}

interface Snapshot {
	id: string;
	state: string;
	exitCode: number | null;
	stdout: string;
	nextStdoutOffset: number;
	cwd: string;
}

describe("authentication", () => {
	it("answers /healthz without a token and reveals nothing", async () => {
		expect(await call("GET", "/healthz")).toEqual({ status: 200, body: "ok" });
	});

	it("rejects a missing or wrong token", async () => {
		expect((await call("GET", "/v1/info")).status).toBe(401);
		expect((await call("GET", "/v1/info", "ra_not-a-real-token")).status).toBe(401);
	});

	it("rejects a revoked token on the next request", async () => {
		expect((await call("GET", "/v1/info", tokens.read)).status).toBe(200);
		const reader = store.list().find((record) => record.name === "reader");
		store.revoke(reader?.id ?? "");
		expect((await call("GET", "/v1/info", tokens.read)).status).toBe(401);
	});

	it("throttles repeated failures but still admits a valid token", async () => {
		for (let attempt = 0; attempt < 10; attempt++) {
			expect((await call("GET", "/v1/info", "ra_wrong")).status).toBe(401);
		}
		expect((await call("GET", "/v1/info", "ra_wrong")).status).toBe(429);
		expect((await call("GET", "/v1/info", tokens.read)).status).toBe(200);
	});

	it("ignores the client address header when clientAddressHeader is unset", async () => {
		for (let attempt = 0; attempt < 10; attempt++) {
			const reply = await call("GET", "/v1/info", "ra_wrong", undefined, undefined, {
				"x-forwarded-for": "198.51.100.1",
			});
			expect(reply.status).toBe(401);
		}
		const other = await call("GET", "/v1/info", "ra_wrong", undefined, undefined, {
			"x-forwarded-for": "198.51.100.2",
		});
		expect(other.status).toBe(429);
	});

	it("throttles per client address header using the last entry and still admits valid tokens", async () => {
		const proxied = await startDaemon({
			name: "proxied",
			version: "0.0.0",
			tokens: store,
			tasks,
			defaultCwd: workspace,
			clientAddressHeader: "x-forwarded-for",
			host: "127.0.0.1",
			port: 0,
		});
		try {
			for (let attempt = 0; attempt < 10; attempt++) {
				const reply = await call("GET", "/v1/info", "ra_wrong", undefined, proxied.url, {
					"x-forwarded-for": "198.51.100.10",
				});
				expect(reply.status).toBe(401);
			}
			// 11th failure for A is throttled, while B still gets 401.
			expect(
				(await call("GET", "/v1/info", "ra_wrong", undefined, proxied.url, { "x-forwarded-for": "198.51.100.10" }))
					.status,
			).toBe(429);
			expect(
				(await call("GET", "/v1/info", "ra_wrong", undefined, proxied.url, { "x-forwarded-for": "198.51.100.20" }))
					.status,
			).toBe(401);
			// A client-supplied leading entry does not bypass the counter for A.
			expect(
				(
					await call("GET", "/v1/info", "ra_wrong", undefined, proxied.url, {
						"x-forwarded-for": "spoofed, 198.51.100.10",
					})
				).status,
			).toBe(429);
			// A valid token still passes after its address is throttled.
			expect(
				(await call("GET", "/v1/info", tokens.read, undefined, proxied.url, { "x-forwarded-for": "198.51.100.10" }))
					.status,
			).toBe(200);
		} finally {
			await proxied.close();
		}
	});

	it("returns 404 for unknown routes", async () => {
		expect((await call("GET", "/nope")).status).toBe(404);
		expect((await call("GET", "/v1/nope", tokens.admin)).status).toBe(404);
	});
});

describe("info", () => {
	it("describes the node, the caller's scope and the seven tools", async () => {
		const reply = await call("GET", "/v1/info", tokens.write);
		expect(reply.status).toBe(200);
		expect(reply.body).toMatchObject({ name: "test-node", version: "0.0.0", scope: "write", cwd: workspace });
		const names = (reply.body as { tools: { name: string }[] }).tools.map((tool) => tool.name);
		expect(names).toEqual(["read", "write", "edit", "list", "glob", "grep", "bash"]);
	});
});

describe("tools", () => {
	it("reads a file relative to the node's working directory", async () => {
		writeFileSync(join(workspace, "a.txt"), "one\ntwo\n");
		const reply = await call("POST", "/v1/tools/read", tokens.read, { args: { path: "a.txt" } });
		expect(reply.status).toBe(200);
		expect((reply.body as { content: string }).content).toContain("1\tone");
	});

	it("resolves relative paths against the cwd named in the call", async () => {
		writeFileSync(join(root, "outside.txt"), "elsewhere\n");
		const reply = await call("POST", "/v1/tools/read", tokens.read, { args: { path: "outside.txt" }, cwd: root });
		expect((reply.body as { content: string }).content).toContain("1\telsewhere");
	});

	it("lets a write token write and refuses a read token", async () => {
		const body = { args: { path: "new.txt", content: "hello\n" } };
		const refused = await call("POST", "/v1/tools/write", tokens.read, body);
		expect(refused.status).toBe(403);
		expect(refused.body).toMatchObject({ error: { code: "forbidden" } });

		const allowed = await call("POST", "/v1/tools/write", tokens.write, body);
		expect(allowed.status).toBe(200);
		expect(readFileSync(join(workspace, "new.txt"), "utf8")).toBe("hello\n");
	});

	it("reports a missing argument as a tool error", async () => {
		const reply = await call("POST", "/v1/tools/read", tokens.read, { args: {} });
		expect(reply).toEqual({ status: 200, body: { content: "Missing required argument(s): path", isError: true } });
	});

	it("returns 404 for an unknown tool and 400 for a body that is not JSON", async () => {
		expect((await call("POST", "/v1/tools/teleport", tokens.admin, {})).status).toBe(404);
		expect((await call("POST", "/v1/tools/read", tokens.read, "{not json")).status).toBe(400);
	});

	it("rejects a body over the size limit", async () => {
		const small = await startDaemon({
			name: "small",
			version: "0.0.0",
			tokens: store,
			tasks,
			defaultCwd: workspace,
			host: "127.0.0.1",
			port: 0,
			maxBodyBytes: 64,
		});
		try {
			const body = { args: { path: "big.txt", content: "x".repeat(500) } };
			expect((await call("POST", "/v1/tools/write", tokens.write, body, small.url)).status).toBe(413);
		} finally {
			await small.close();
		}
	});
});

describe("tasks", () => {
	it("needs exec scope", async () => {
		expect((await call("POST", "/v1/tasks", tokens.read, { command: "true" })).status).toBe(403);
		expect((await call("POST", "/v1/tasks", tokens.write, { command: "true" })).status).toBe(403);
		expect((await call("GET", "/v1/tasks", tokens.write)).status).toBe(403);
	});

	it("runs a command and returns its output, exit code and final directory", async () => {
		const reply = await call("POST", "/v1/tasks", tokens.exec, { command: "echo hi; cd ..; exit 3" });
		expect(reply.status).toBe(200);
		expect(reply.body).toMatchObject({ state: "exited", exitCode: 3, stdout: "hi\n", timedOut: false, cwd: root });
	});

	it("returns while a command is still running and serves the rest by offset", async () => {
		const started = await call("POST", "/v1/tasks", tokens.exec, {
			command: "echo first; sleep 0.6; echo second",
			wait_ms: 250,
		});
		const early = started.body as Snapshot;
		expect(early.state).toBe("running");
		expect(early.stdout).toBe("first\n");

		const path = `/v1/tasks/${early.id}?stdout_offset=${early.nextStdoutOffset}&wait_ms=5000`;
		const late = (await call("GET", path, tokens.exec)).body as Snapshot;
		expect(late.state).toBe("exited");
		expect(late.stdout).toBe("second\n");
		expect(late.exitCode).toBe(0);
	});

	it("kills a command, lists tasks, and returns 404 for an unknown id", async () => {
		const started = (await call("POST", "/v1/tasks", tokens.exec, { command: "sleep 30", wait_ms: 0 }))
			.body as Snapshot;
		expect(started.state).toBe("running");

		const listed = (await call("GET", "/v1/tasks", tokens.exec)).body as { tasks: { id: string }[] };
		expect(listed.tasks.map((task) => task.id)).toContain(started.id);

		const killed = await call("DELETE", `/v1/tasks/${started.id}`, tokens.exec);
		expect(killed.body).toMatchObject({ id: started.id, state: "killed" });
		expect((await call("GET", "/v1/tasks/unknown", tokens.exec)).status).toBe(404);
	});

	it("rejects a start without a command", async () => {
		expect((await call("POST", "/v1/tasks", tokens.exec, {})).status).toBe(400);
	});
});

describe("protected files", () => {
	const SECRET = "sk-do-not-leak";

	function refused(reply: Reply): void {
		expect(reply.status).toBe(200);
		expect(reply.body).toMatchObject({ isError: true });
		expect(JSON.stringify(reply.body)).toContain("protected");
		expect(JSON.stringify(reply.body)).not.toContain(SECRET);
	}

	it("refuses to read, write or edit an env file, even with an admin token", async () => {
		writeFileSync(join(workspace, ".env"), `API_KEY=${SECRET}\n`);
		refused(await call("POST", "/v1/tools/read", tokens.admin, { args: { path: ".env" } }));
		refused(await call("POST", "/v1/tools/write", tokens.admin, { args: { path: ".env", content: "X=1\n" } }));
		refused(
			await call("POST", "/v1/tools/edit", tokens.admin, {
				args: { path: ".env", old_text: SECRET, new_text: "x" },
			}),
		);
		expect(readFileSync(join(workspace, ".env"), "utf8")).toBe(`API_KEY=${SECRET}\n`);
	});

	it("refuses a symlink to an env file, the configured env file and the token file", async () => {
		writeFileSync(join(workspace, ".env"), `API_KEY=${SECRET}\n`);
		writeFileSync(join(root, "keys.txt"), `API_KEY=${SECRET}\n`);
		symlinkSync(join(workspace, ".env"), join(workspace, "notes.txt"));
		refused(await call("POST", "/v1/tools/read", tokens.read, { args: { path: "notes.txt" } }));
		refused(await call("POST", "/v1/tools/read", tokens.read, { args: { path: join(root, "keys.txt") } }));
		refused(await call("POST", "/v1/tools/read", tokens.read, { args: { path: join(root, "state", "tokens.json") } }));
		refused(
			await call("POST", "/v1/tools/grep", tokens.read, { args: { pattern: "hash", path: join(root, "state") } }),
		);
	});

	it("leaves env files out of search results and still finds other files", async () => {
		writeFileSync(join(workspace, ".env"), `API_KEY=${SECRET}\n`);
		writeFileSync(join(workspace, "code.txt"), `uses ${SECRET} as a word\n`);
		const reply = await call("POST", "/v1/tools/grep", tokens.read, { args: { pattern: SECRET } });
		const content = (reply.body as { content: string }).content;
		expect(content).toContain("code.txt:1:");
		expect(content).not.toContain(".env");
		expect(content).not.toContain("API_KEY");
	});

	it("still reads an example env file", async () => {
		writeFileSync(join(workspace, ".env.example"), "API_KEY=your-key\n");
		const reply = await call("POST", "/v1/tools/read", tokens.read, { args: { path: ".env.example" } });
		expect((reply.body as { content: string }).content).toContain("API_KEY=your-key");
	});
});

const FAKE_AGENT = {
	agents: {
		echo: {
			description: "Prints its prompt and one variable",
			command: ["bash", "-c", 'printf \'prompt=[%s] key=[%s]\' "$1" "$FAKE_KEY"', "fake-agent", "{prompt}"],
		},
	},
};

function writeAgents(config: unknown): void {
	writeFileSync(join(root, "state", "agents.json"), typeof config === "string" ? config : JSON.stringify(config));
}

describe("agents", () => {
	it("lists agents without their commands, and none when no file exists", async () => {
		expect((await call("GET", "/v1/agents", tokens.exec)).body).toEqual({ agents: [] });
		writeAgents(FAKE_AGENT);
		expect((await call("GET", "/v1/agents", tokens.exec)).body).toEqual({
			agents: [{ name: "echo", description: "Prints its prompt and one variable" }],
		});
	});

	it("passes the prompt as one literal argument and gives the run the agent environment", async () => {
		writeAgents(FAKE_AGENT);
		const marker = join(root, "pwned");
		const prompt = `$(touch ${marker}); \`touch ${marker}\`; "double" 'single' && echo injected`;
		const reply = await call("POST", "/v1/agents/echo/runs", tokens.exec, { prompt, wait_ms: 5000 });
		expect(reply.status).toBe(200);
		expect(reply.body).toMatchObject({
			command: "agent:echo",
			state: "exited",
			exitCode: 0,
			stdout: `prompt=[${prompt}] key=[from-env-file]`,
		});
		expect(existsSync(marker)).toBe(false);
	});

	it("does not give the agent environment to shell commands", async () => {
		const reply = await call("POST", "/v1/tasks", tokens.exec, { command: "printf '[%s]' \"$FAKE_KEY\"" });
		expect(reply.body).toMatchObject({ stdout: "[]", exitCode: 0 });
	});

	it("returns at once by default and is read like any task", async () => {
		writeAgents({ agents: { slow: { command: ["bash", "-c", "sleep 0.4; printf '%s' \"$1\"", "slow", "{prompt}"] } } });
		const started = (await call("POST", "/v1/agents/slow/runs", tokens.exec, { prompt: "done" })).body as Snapshot;
		expect(started.state).toBe("running");
		const finished = (await call("GET", `/v1/tasks/${started.id}?wait_ms=5000`, tokens.exec)).body as Snapshot;
		expect(finished.state).toBe("exited");
		expect(finished.stdout).toBe("done");
	});

	it("needs exec scope, a known agent and a prompt", async () => {
		writeAgents(FAKE_AGENT);
		expect((await call("GET", "/v1/agents", tokens.write)).status).toBe(403);
		expect((await call("POST", "/v1/agents/echo/runs", tokens.write, { prompt: "x" })).status).toBe(403);
		expect((await call("POST", "/v1/agents/nope/runs", tokens.exec, { prompt: "x" })).status).toBe(404);
		expect((await call("POST", "/v1/agents/echo/runs", tokens.exec, {})).status).toBe(400);
	});

	it("reports an agent whose program is missing through the task", async () => {
		writeAgents({ agents: { ghost: { command: ["agentd-no-such-program", "{prompt}"] } } });
		const reply = await call("POST", "/v1/agents/ghost/runs", tokens.exec, { prompt: "x", wait_ms: 5000 });
		expect(reply.body).toMatchObject({ state: "exited", exitCode: null });
		expect((reply.body as { stderr: string }).stderr).toContain("Failed to run command");
	});

	it("answers 500 with the reason when the agents file is malformed", async () => {
		writeAgents("{not json");
		const reply = await call("GET", "/v1/agents", tokens.exec);
		expect(reply.status).toBe(500);
		expect(reply.body).toMatchObject({ error: { code: "bad_agent_config" } });
	});
});

describe("debug view", () => {
	it("serves the self-contained HTML page at /debug without auth and reveals no node data", async () => {
		const reply = await call("GET", "/debug");
		expect(reply.status).toBe(200);
		expect(typeof reply.body).toBe("string");
		const html = reply.body as string;
		expect(html).toContain("agentd /debug");
		expect(html).not.toContain("test-node");
		expect(html).not.toContain(workspace);
		// Every DOM element looked up by $("id") in the inline script must exist in the HTML.
		const referenced = [...html.matchAll(/\$\("([^"]+)"\)/g)].map((match) => match[1]);
		expect(referenced.length).toBeGreaterThan(0);
		for (const id of referenced) {
			expect(html).toContain(`id="${id}"`);
		}
	});

	it("serves the page with headers that confine it to this node and forbid framing", async () => {
		const response = await fetch(`${daemon.url}/debug`);
		const policy = response.headers.get("content-security-policy") ?? "";
		expect(policy.split("; ")).toEqual(
			expect.arrayContaining(["default-src 'none'", "connect-src 'self'", "frame-ancestors 'none'", "base-uri 'none'"]),
		);
		expect(policy).not.toContain("http");
		expect(response.headers.get("x-frame-options")).toBe("DENY");
		expect(response.headers.get("x-content-type-options")).toBe("nosniff");
		expect(response.headers.get("referrer-policy")).toBe("no-referrer");
		await response.text();
	});

	it("requires admin scope for /v1/debug/events", async () => {
		expect((await call("GET", "/v1/debug/events")).status).toBe(401);
		expect((await call("GET", "/v1/debug/events", tokens.read)).status).toBe(403);
		expect((await call("GET", "/v1/debug/events", tokens.write)).status).toBe(403);
		expect((await call("GET", "/v1/debug/events", tokens.exec)).status).toBe(403);
		expect((await call("GET", "/v1/debug/events", tokens.admin)).status).toBe(200);
	});

	it("records requests with caller, args, result, and supports polling and clearing", async () => {
		await call("GET", "/v1/info", "ra_bad_token");
		await call("POST", "/v1/tools/write", tokens.write, { args: { path: "note.txt", content: "hi" } });
		await call("POST", "/v1/tasks", tokens.exec, { command: "echo logged" });

		const first = await call("GET", "/v1/debug/events", tokens.admin);
		expect(first.status).toBe(200);
		const payload = first.body as {
			node: { name: string; version: string; cwd: string };
			tasks: Array<{ command: string }>;
			events: Array<{
				id: number;
				kind: string;
				action: string;
				status: number;
				caller: { name: string; scope: string } | null;
				request?: unknown;
				response?: unknown;
			}>;
			latestId: number;
		};
		expect(payload.node.name).toBe("test-node");
		expect(payload.tasks.some((t) => t.command === "echo logged")).toBe(true);
		expect(payload.events.map((e) => e.action)).toEqual(["auth:failed", "tool:write", "task:start"]);
		expect(payload.events[0]).toMatchObject({ status: 401, caller: null });
		expect(payload.events[1]).toMatchObject({
			status: 200,
			caller: { name: "writer", scope: "write" },
			request: { args: { path: "note.txt", content: "hi" } },
		});
		expect(payload.events[2]).toMatchObject({
			status: 200,
			caller: { name: "runner", scope: "exec" },
			request: { command: "echo logged" },
		});

		// Polling /v1/debug/events does not record itself.
		const pollEmpty = await call("GET", `/v1/debug/events?after=${payload.latestId}`, tokens.admin);
		expect((pollEmpty.body as { events: unknown[] }).events).toEqual([]);

		// Clearing empties the buffer.
		expect((await call("DELETE", "/v1/debug/events", tokens.admin)).status).toBe(200);
		const afterClear = await call("GET", "/v1/debug/events", tokens.admin);
		expect((afterClear.body as { events: unknown[] }).events).toEqual([]);
	});

	it("counts the bytes received and sent, leaving out the debug view's own requests", async () => {
		interface Bandwidth {
			receivedBytes: number;
			sentBytes: number;
			perSecond: { received: number[]; sent: number[] };
			perMinute: { received: number[]; sent: number[] };
		}
		const bandwidth = async () =>
			((await call("GET", "/v1/debug/events", tokens.admin)).body as { bandwidth: Bandwidth }).bandwidth;
		const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

		// So far only the debug view has called, and it is not counted.
		await call("GET", "/debug");
		expect(await bandwidth()).toMatchObject({ receivedBytes: 0, sentBytes: 0 });

		// A large request counts as received, its short answer as sent.
		await call("POST", "/v1/tools/write", tokens.write, { args: { path: "big.txt", content: "x".repeat(50_000) } });
		const uploaded = await bandwidth();
		expect(uploaded.receivedBytes).toBeGreaterThan(50_000);
		expect(uploaded.receivedBytes).toBeLessThan(60_000);
		expect(uploaded.sentBytes).toBeGreaterThan(0);
		expect(uploaded.sentBytes).toBeLessThan(2_000);

		// A short request with a large answer counts the other way round.
		await call("POST", "/v1/tasks", tokens.exec, { command: "printf '%040000d' 0" });
		const downloaded = await bandwidth();
		expect(downloaded.sentBytes - uploaded.sentBytes).toBeGreaterThan(40_000);
		expect(downloaded.sentBytes - uploaded.sentBytes).toBeLessThan(50_000);
		expect(downloaded.receivedBytes - uploaded.receivedBytes).toBeGreaterThan(0);
		expect(downloaded.receivedBytes - uploaded.receivedBytes).toBeLessThan(2_000);

		// Each window has sixty slots, and this soon after the start they hold everything.
		for (const slots of [downloaded.perSecond, downloaded.perMinute]) {
			expect(slots.received).toHaveLength(60);
			expect(slots.sent).toHaveLength(60);
			expect(sum(slots.received)).toBe(downloaded.receivedBytes);
			expect(sum(slots.sent)).toBe(downloaded.sentBytes);
		}

		// Watching the counts did not move them.
		expect(await bandwidth()).toMatchObject({
			receivedBytes: downloaded.receivedBytes,
			sentBytes: downloaded.sentBytes,
		});
	});

	it("returns 404 for /debug and /v1/debug/events when disabled", async () => {
		const quiet = await startDaemon({
			name: "quiet-node",
			version: "0.0.0",
			tokens: store,
			tasks,
			defaultCwd: workspace,
			eventLog: false,
			host: "127.0.0.1",
			port: 0,
		});
		try {
			expect((await call("GET", "/debug", undefined, undefined, quiet.url)).status).toBe(404);
			expect((await call("GET", "/v1/debug/events", tokens.admin, undefined, quiet.url)).status).toBe(404);
		} finally {
			await quiet.close();
		}
	});
});

describe("jtui page", () => {
	it("serves the terminal client HTML at /jtui and /jtui/ with security headers", async () => {
		for (const path of ["/jtui", "/jtui/"]) {
			const response = await fetch(`${daemon.url}${path}`);
			expect(response.status).toBe(200);
			expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
			expect(response.headers.get("cache-control")).toBe("no-store");
			expect(response.headers.get("x-frame-options")).toBe("DENY");
			expect(response.headers.get("content-security-policy")).toContain("connect-src 'self'");
			const body = await response.text();
			expect(body).toContain("agentd /jtui");
		}
	});
});

describe("home page", () => {
	it("serves the animated ASCII scene at / with security headers", async () => {
		const response = await fetch(`${daemon.url}/`);
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
		expect(response.headers.get("x-frame-options")).toBe("DENY");
		expect(await response.text()).toContain("Animated ASCII scene");
	});
});

describe("page password", () => {
	async function guarded(): Promise<RunningDaemon> {
		const password = new PagePassword(join(root, "state", "page-password"));
		password.set("correct horse");
		return await startDaemon({
			name: "guarded",
			version: "0.0.0",
			tokens: store,
			tasks,
			defaultCwd: workspace,
			eventLog: new EventLog(),
			pagePassword: password,
			maxAuthFailures: 2,
			host: "127.0.0.1",
			port: 0,
		});
	}
	const basic = (password: string, user = DEFAULT_PAGE_USER) =>
		`Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;

	it("asks for the password before serving /debug and /jtui", async () => {
		const node = await guarded();
		try {
			for (const path of ["/debug", "/jtui/"]) {
				const bare = await fetch(`${node.url}${path}`);
				expect(bare.status).toBe(401);
				expect(bare.headers.get("www-authenticate")).toContain("Basic");
				expect(await bare.text()).not.toContain("<html");
				const stranger = await fetch(`${node.url}${path}`, {
					headers: { authorization: basic("correct horse", `not-${DEFAULT_PAGE_USER}`) },
				});
				expect(stranger.status).toBe(401);
				await stranger.text();
				const right = await fetch(`${node.url}${path}`, { headers: { authorization: basic("correct horse") } });
				expect(right.status).toBe(200);
				expect(await right.text()).toContain("<html");
			}
			const home = await fetch(`${node.url}/`);
			expect(home.status).toBe(200);
			await home.text();
		} finally {
			await node.close();
		}
	});

	it("refuses a wrong password and throttles repeated failures", async () => {
		const node = await guarded();
		try {
			const statuses: number[] = [];
			for (let attempt = 0; attempt < 3; attempt++) {
				const reply = await fetch(`${node.url}/debug`, { headers: { authorization: basic("wrong horse") } });
				statuses.push(reply.status);
				await reply.text();
			}
			expect(statuses).toEqual([401, 401, 429]);
		} finally {
			await node.close();
		}
	});
});

describe("startDaemon", () => {
	it("refuses a non-loopback address while TLS is missing", async () => {
		await expect(
			startDaemon({
				name: "exposed",
				version: "0.0.0",
				tokens: store,
				tasks,
				defaultCwd: workspace,
				host: "0.0.0.0",
				port: 0,
			}),
		).rejects.toThrow("only loopback is allowed");
	});
});
