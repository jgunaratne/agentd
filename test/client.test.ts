import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentdClient, AgentdError } from "../src/client/client.ts";
import { createRemoteTools } from "../src/client/tools.ts";
import { type RunningDaemon, startDaemon } from "../src/daemon/http.ts";
import { createPathGuard } from "../src/daemon/protect.ts";
import { TaskManager } from "../src/daemon/tasks.ts";
import { TokenStore } from "../src/daemon/tokens.ts";
import { main, type Output } from "../src/main.ts";

let root: string;
let workspace: string;
let tasks: TaskManager;
let daemon: RunningDaemon;
let execToken: string;
let readToken: string;
let client: AgentdClient;

beforeEach(async () => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "agentd-client-")));
	workspace = join(root, "workspace");
	mkdirSync(workspace);
	const store = new TokenStore(join(root, "state", "tokens.json"));
	execToken = store.create({ name: "runner", scope: "exec" }).token;
	readToken = store.create({ name: "reader", scope: "read" }).token;
	writeFileSync(
		join(root, "state", "agents.json"),
		JSON.stringify({
			agents: {
				echo: { description: "Prints its prompt", command: ["bash", "-c", "printf '%s' \"$1\"", "x", "{prompt}"] },
			},
		}),
	);
	tasks = new TaskManager({ killGraceMs: 200 });
	daemon = await startDaemon({
		name: "test-node",
		version: "0.0.0",
		tokens: store,
		tasks,
		defaultCwd: workspace,
		agentsPath: join(root, "state", "agents.json"),
		guard: createPathGuard({ stateDirectory: join(root, "state") }),
		host: "127.0.0.1",
		port: 0,
	});
	client = new AgentdClient({ baseUrl: `${daemon.url}/`, token: execToken });
});

afterEach(async () => {
	vi.unstubAllEnvs();
	tasks.dispose();
	await daemon.close();
	rmSync(root, { recursive: true, force: true });
});

describe("AgentdClient", () => {
	it("reads node info and the agent list", async () => {
		const info = await client.info();
		expect(info).toMatchObject({ name: "test-node", scope: "exec", cwd: workspace });
		expect(info.tools.map((tool) => tool.name)).toContain("bash");
		expect(await client.listAgents()).toEqual([{ name: "echo", description: "Prints its prompt" }]);
	});

	it("runs a file tool and passes a tool error through as a result", async () => {
		writeFileSync(join(workspace, "a.txt"), "one\n");
		expect((await client.tool("read", { path: "a.txt" })).content).toContain("1\tone");
		const refused = await client.tool("read", { path: join(root, "state", "tokens.json") });
		expect(refused.isError).toBe(true);
	});

	it("follows a command to the end, reporting output as it arrives", async () => {
		const chunks: string[] = [];
		const errors: string[] = [];
		const result = await client.run(
			"echo one; sleep 0.5; echo two; echo oops >&2; exit 3",
			{ waitMs: 100 },
			{ pollWaitMs: 100, onStdout: (text) => chunks.push(text), onStderr: (text) => errors.push(text) },
		);
		expect(result).toMatchObject({ state: "exited", exitCode: 3, stdout: "one\ntwo\n", stderr: "oops\n" });
		expect(chunks.join("")).toBe("one\ntwo\n");
		expect(chunks.length).toBeGreaterThanOrEqual(2);
		expect(errors.join("")).toBe("oops\n");
	});

	it("kills the remote task when the caller aborts", async () => {
		const controller = new AbortController();
		const startedAt = Date.now();
		setTimeout(() => controller.abort(), 300);
		const result = await client.run("echo started; sleep 30", { waitMs: 100 }, { signal: controller.signal });
		expect(result.state).toBe("killed");
		expect(result.stdout).toBe("started\n");
		expect(Date.now() - startedAt).toBeLessThan(5000);
		expect((await client.listTasks()).every((task) => task.state !== "running")).toBe(true);
	});

	it("runs an agent to the end", async () => {
		const result = await client.runAgent("echo", "hello agent", {}, { pollWaitMs: 100 });
		expect(result).toMatchObject({ command: "agent:echo", state: "exited", exitCode: 0, stdout: "hello agent" });
	});

	it("turns refusals into errors with the node's code", async () => {
		const stranger = new AgentdClient({ baseUrl: daemon.url, token: "ra_wrong" });
		await expect(stranger.info()).rejects.toMatchObject({ status: 401, code: "unauthorized" });
		const reader = new AgentdClient({ baseUrl: daemon.url, token: readToken });
		await expect(reader.run("true")).rejects.toMatchObject({ status: 403, code: "forbidden" });
		await expect(client.readTask("missing")).rejects.toBeInstanceOf(AgentdError);
	});

	it("reports an unreachable node and a reply that is not JSON", async () => {
		const nowhere = new AgentdClient({ baseUrl: "http://127.0.0.1:1", token: execToken });
		await expect(nowhere.info()).rejects.toMatchObject({ status: 0, code: "unreachable" });
		const gateway = new AgentdClient({
			baseUrl: "http://node.invalid",
			token: execToken,
			fetch: async () => new Response("<html>502 Bad Gateway</html>", { status: 502 }),
		});
		await expect(gateway.info()).rejects.toMatchObject({ status: 502, code: "bad_response" });
	});
});

describe("createRemoteTools", () => {
	it("offers the node's tools under the same names", async () => {
		const tools = await createRemoteTools(client);
		expect(tools.map((tool) => tool.name)).toEqual(["read", "write", "edit", "list", "glob", "grep", "bash"]);
	});

	it("runs file tools on the node", async () => {
		const tools = await createRemoteTools(client);
		const write = tools.find((tool) => tool.name === "write");
		const read = tools.find((tool) => tool.name === "read");
		await write?.execute({ path: "new.txt", content: "remote\n" });
		expect((await read?.execute({ path: "new.txt" }))?.content).toContain("1\tremote");
	});

	it("gives bash a working directory that persists, and jtui's result text", async () => {
		mkdirSync(join(workspace, "sub"));
		const bash = (await createRemoteTools(client)).find((tool) => tool.name === "bash");
		if (!bash) throw new Error("no bash tool");

		expect(await bash.execute({ command: "cd sub" })).toMatchObject({ content: "(no output)", isError: false });
		expect((await bash.execute({ command: "pwd" })).content).toBe(join(workspace, "sub"));

		const failed = await bash.execute({ command: "echo out; echo err >&2; exit 2" });
		expect(failed).toMatchObject({ content: "out\n\nstderr:\nerr\n\nExit code: 2", isError: true });

		const slow = await bash.execute({ command: "sleep 30", timeout_ms: 200 });
		expect(slow.isError).toBe(true);
		expect(slow.content).toContain("Command timed out after 200ms.");

		expect(await bash.execute({})).toMatchObject({ isError: true });
	});
});

describe("agentd remote", () => {
	let printed: { out: string; err: string };
	let output: Output;
	let tokenFile: string;

	beforeEach(() => {
		printed = { out: "", err: "" };
		output = {
			out: (text) => {
				printed.out += text;
			},
			err: (text) => {
				printed.err += text;
			},
		};
		tokenFile = join(root, "client-token");
		writeFileSync(tokenFile, `${execToken}\n`, { mode: 0o600 });
	});

	function remote(...argv: string[]): Promise<number> {
		return main(["remote", ...argv, "--url", daemon.url, "--token-file", tokenFile], output);
	}

	it("prints node info and agents", async () => {
		expect(await remote("info")).toBe(0);
		expect(printed.out).toContain("test-node  agentd 0.0.0");
		expect(printed.out).toContain("scope: exec");
		printed.out = "";
		expect(await remote("agents")).toBe(0);
		expect(printed.out).toBe("echo  Prints its prompt\n");
	});

	it("runs a command, prints both streams and exits with the remote code", async () => {
		expect(await remote("exec", "echo hi; echo warn >&2; exit 3")).toBe(3);
		expect(printed.out).toBe("hi\n");
		expect(printed.err).toBe("warn\n");
	});

	it("runs a command in the directory named by --cwd and reports a timeout as 124", async () => {
		mkdirSync(join(workspace, "sub"));
		expect(await remote("exec", "pwd", "--cwd", "sub")).toBe(0);
		expect(printed.out).toBe(`${join(workspace, "sub")}\n`);
		expect(await remote("exec", "sleep 30", "--timeout-ms", "200")).toBe(124);
	});

	it("runs an agent and a tool", async () => {
		expect(await remote("agent", "echo", "from the cli")).toBe(0);
		expect(printed.out).toBe("from the cli");
		printed.out = "";
		writeFileSync(join(workspace, "a.txt"), "one\n");
		expect(await remote("tool", "read", '{"path":"a.txt"}')).toBe(0);
		expect(printed.out).toContain("1\tone");
		expect(await remote("tool", "read", '{"path":"missing.txt"}')).toBe(1);
		expect(printed.err).toContain("File not found");
	});

	it("reports a refused token and exits 1", async () => {
		writeFileSync(tokenFile, "ra_wrong\n");
		expect(await remote("info")).toBe(1);
		expect(printed.err).toContain("unauthorized, HTTP 401");
	});

	it("rejects bad usage with exit code 2", async () => {
		expect(await remote("teleport")).toBe(2);
		expect(await remote("exec")).toBe(2);
		expect(await remote("tool", "read", "not json")).toBe(2);
		vi.stubEnv("AGENTD_URL", "");
		expect(await main(["remote", "info", "--token-file", tokenFile], output)).toBe(2);
		expect(printed.err).toContain("--url or $AGENTD_URL");
		expect(await main(["remote", "info", "--url", daemon.url, "--token-file", join(root, "nope")], output)).toBe(2);
	});

	it("takes the address and token from the environment", async () => {
		vi.stubEnv("AGENTD_URL", daemon.url);
		vi.stubEnv("AGENTD_TOKEN", execToken);
		vi.stubEnv("AGENTD_TOKEN_FILE", "");
		expect(await main(["remote", "exec", "echo env"], output)).toBe(0);
		expect(printed.out).toBe("env\n");
	});
});
