import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentdClient } from "../src/client/client.ts";
import { type RunningDaemon, startDaemon } from "../src/daemon/http.ts";
import { MessageLog } from "../src/daemon/messages.ts";
import { PeerStore } from "../src/daemon/peers.ts";
import { TaskManager } from "../src/daemon/tasks.ts";
import { type Scope, TokenStore } from "../src/daemon/tokens.ts";
import { main, type Output } from "../src/main.ts";

interface Node {
	name: string;
	state: string;
	workspace: string;
	tokens: TokenStore;
	peers: PeerStore;
	daemon: RunningDaemon;
	issue(name: string, scope: Scope): string;
}

let root: string;
let tasks: TaskManager;
let a: Node;
let b: Node;

async function startNode(name: string): Promise<Node> {
	const state = join(root, name, "state");
	const workspace = join(root, name, "workspace");
	mkdirSync(workspace, { recursive: true });
	const tokens = new TokenStore(join(state, "tokens.json"));
	const peers = new PeerStore(join(state, "peers.json"));
	const daemon = await startDaemon({
		name,
		version: "0.0.0",
		tokens,
		tasks,
		defaultCwd: workspace,
		peers,
		messages: new MessageLog(),
		host: "127.0.0.1",
		port: 0,
	});
	return {
		name,
		state,
		workspace,
		tokens,
		peers,
		daemon,
		issue: (who, scope) => tokens.create({ name: who, scope }).token,
	};
}

async function until(condition: () => Promise<boolean>): Promise<void> {
	for (let attempt = 0; attempt < 200; attempt++) {
		if (await condition()) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error("condition was not met in time");
}

beforeEach(async () => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "agentd-peers-")));
	tasks = new TaskManager({ killGraceMs: 200 });
	a = await startNode("a");
	b = await startNode("b");
	// Each node holds a token the other issued to it.
	a.peers.add({ name: "b", url: b.daemon.url, token: b.issue("node-a", "exec"), scope: "exec" });
	b.peers.add({ name: "a", url: `${a.daemon.url}/`, token: a.issue("node-b", "exec"), scope: "exec" });
});

afterEach(async () => {
	tasks.dispose();
	await a.daemon.close();
	await b.daemon.close();
	rmSync(root, { recursive: true, force: true });
});

describe("PeerStore", () => {
	it("keeps peers in a file only the owner can read, and sees changes made elsewhere", () => {
		const path = join(root, "store", "peers.json");
		const first = new PeerStore(path);
		first.add({ name: "pi", url: "https://pi.example//", token: "ra_secret", scope: "exec" });
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(first.get("pi")).toEqual({ name: "pi", url: "https://pi.example", token: "ra_secret", scope: "exec" });

		const second = new PeerStore(path);
		second.add({ name: "pi", url: "https://new.example", token: "ra_other", scope: "read" });
		expect(first.list()).toEqual([{ name: "pi", url: "https://new.example", token: "ra_other", scope: "read" }]);
		expect(second.remove("pi")).toBe(true);
		expect(second.remove("pi")).toBe(false);
		expect(first.list()).toEqual([]);
		expect(() => first.add({ name: "Bad Name", url: "x", token: "t", scope: "read" })).toThrow("lowercase");
	});
});

describe("forwarding to a peer", () => {
	it("lists peers without their tokens", async () => {
		const client = new AgentdClient({ baseUrl: a.daemon.url, token: a.issue("user", "read") });
		const peers = await client.listPeers();
		expect(peers).toEqual([{ name: "b", url: b.daemon.url, scope: "exec" }]);
		expect(JSON.stringify(peers)).not.toContain("ra_");
	});

	it("carries out info, tools and commands on the peer", async () => {
		const onB = new AgentdClient({ baseUrl: a.daemon.url, token: a.issue("user", "exec") }).peer("b");
		expect(await onB.info()).toMatchObject({ name: "b", cwd: b.workspace, scope: "exec" });

		await onB.tool("write", { path: "made-on-b.txt", content: "hello\n" });
		expect(readFileSync(join(b.workspace, "made-on-b.txt"), "utf8")).toBe("hello\n");
		expect(existsSync(join(a.workspace, "made-on-b.txt"))).toBe(false);

		const result = await onB.run("pwd; sleep 0.3; echo done; exit 4", { waitMs: 100 }, { pollWaitMs: 100 });
		expect(result).toMatchObject({ state: "exited", exitCode: 4, stdout: `${b.workspace}\ndone\n` });
	});

	it("never gives a caller more than its own scope", async () => {
		const reader = new AgentdClient({ baseUrl: a.daemon.url, token: a.issue("reader", "read") }).peer("b");
		await expect(reader.info()).rejects.toMatchObject({ status: 403, code: "forbidden" });
		await expect(reader.run("true")).rejects.toMatchObject({ status: 403 });
	});

	it("refuses a second hop, routes that are not forwardable, and unknown peers", async () => {
		const token = a.issue("user", "admin");
		const call = async (
			path: string,
			headers: Record<string, string> = {},
		): Promise<{ status: number; code: string }> => {
			const response = await fetch(`${a.daemon.url}${path}`, {
				headers: { authorization: `Bearer ${token}`, ...headers },
			});
			const body = (await response.json()) as { error?: { code: string } };
			return { status: response.status, code: body.error?.code ?? "" };
		};
		expect(await call("/v1/peers/b/info", { "x-agentd-hops": "1" })).toEqual({ status: 400, code: "too_many_hops" });
		expect(await call("/v1/peers/b/peers/a/info")).toEqual({ status: 404, code: "not_forwardable" });
		expect(await call("/v1/peers/b/revisions")).toEqual({ status: 404, code: "not_forwardable" });
		expect(await call("/v1/peers/nobody/info")).toEqual({ status: 404, code: "unknown_peer" });
	});

	it("reports a peer that cannot be reached", async () => {
		a.peers.add({ name: "gone", url: "http://127.0.0.1:1", token: "ra_x", scope: "read" });
		const client = new AgentdClient({ baseUrl: a.daemon.url, token: a.issue("user", "exec") }).peer("gone");
		await expect(client.info()).rejects.toMatchObject({ status: 502, code: "peer_unreachable" });
	});

	it("passes the peer's own refusal back", async () => {
		a.peers.add({ name: "b", url: b.daemon.url, token: "ra_revoked", scope: "exec" });
		const client = new AgentdClient({ baseUrl: a.daemon.url, token: a.issue("user", "exec") }).peer("b");
		await expect(client.info()).rejects.toMatchObject({ status: 401, code: "unauthorized" });
	});
});

describe("messages", () => {
	it("relays a message to peers once, with where and who it came from", async () => {
		const onA = new AgentdClient({ baseUrl: a.daemon.url, token: a.issue("alice", "exec") });
		const onB = new AgentdClient({ baseUrl: b.daemon.url, token: b.issue("bob", "exec") });

		const posted = await onA.postMessage("build is green");
		expect(posted).toMatchObject({ id: 1, node: "a", from: "alice", text: "build is green" });
		await until(async () => (await onB.listMessages()).length === 1);
		expect((await onB.listMessages())[0]).toMatchObject({ node: "a", from: "alice", text: "build is green" });

		await onB.postMessage("deploying");
		await until(async () => (await onA.listMessages()).length === 2);
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect((await onA.listMessages()).map((message) => `${message.from}@${message.node}`)).toEqual([
			"alice@a",
			"bob@b",
		]);
		expect(await onB.listMessages()).toHaveLength(2);
		expect((await onA.listMessages(1)).map((message) => message.text)).toEqual(["deploying"]);
	});

	it("needs exec scope to post and rejects an empty message", async () => {
		const reader = new AgentdClient({ baseUrl: a.daemon.url, token: a.issue("reader", "read") });
		await expect(reader.postMessage("hi")).rejects.toMatchObject({ status: 403 });
		expect(await reader.listMessages()).toEqual([]);
		const writer = new AgentdClient({ baseUrl: a.daemon.url, token: a.issue("writer", "exec") });
		await expect(writer.postMessage("   ")).rejects.toMatchObject({ status: 400 });
	});
});

describe("agentd peer and remote --node", () => {
	let printed: { out: string; err: string };
	let output: Output;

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
	});

	it("adds a peer after checking its token, lists it, and removes it", async () => {
		const state = join(root, "cli-state");
		const tokenFile = join(root, "b-token");
		writeFileSync(tokenFile, `${b.issue("cli", "write")}\n`);
		const run = (...argv: string[]): Promise<number> => main([...argv, "--state-dir", state], output);

		expect(await run("peer", "add", "pi", "--url", b.daemon.url, "--token-file", tokenFile)).toBe(0);
		expect(printed.out).toContain('Added peer pi: node "b"');
		expect(printed.out).toContain("scope write");
		expect(new PeerStore(join(state, "peers.json")).get("pi")).toMatchObject({ url: b.daemon.url, scope: "write" });

		printed.out = "";
		expect(await run("peer", "list")).toBe(0);
		expect(printed.out).toBe(`pi  write  ${b.daemon.url}\n`);
		expect(printed.out).not.toContain("ra_");

		writeFileSync(tokenFile, "ra_wrong\n");
		expect(await run("peer", "add", "bad", "--url", b.daemon.url, "--token-file", tokenFile)).toBe(1);
		expect(printed.err).toContain("could not add bad");
		expect(await run("peer", "add", "Bad Name", "--url", b.daemon.url, "--token-file", tokenFile)).toBe(2);
		expect(await run("peer", "remove", "pi")).toBe(0);
		expect(await run("peer", "remove", "pi")).toBe(1);
	});

	it("runs a remote command on a peer and exchanges messages", async () => {
		const tokenFile = join(root, "a-token");
		writeFileSync(tokenFile, a.issue("laptop", "exec"));
		const remote = (...argv: string[]): Promise<number> =>
			main(["remote", ...argv, "--url", a.daemon.url, "--token-file", tokenFile], output);

		expect(await remote("peers")).toBe(0);
		expect(printed.out).toBe(`b  exec   ${b.daemon.url}\n`);
		printed.out = "";
		expect(await remote("exec", "pwd", "--node", "b")).toBe(0);
		expect(printed.out).toBe(`${b.workspace}\n`);
		printed.out = "";
		expect(await remote("info", "--node", "b")).toBe(0);
		expect(printed.out).toContain("b  agentd 0.0.0");

		printed.out = "";
		expect(await remote("say", "hello from the laptop")).toBe(0);
		expect(printed.out).toBe("posted as laptop on a\n");
		printed.out = "";
		expect(await remote("messages")).toBe(0);
		expect(printed.out).toMatch(/^1 {2}\S+ {2}laptop@a: hello from the laptop\n$/);
		expect(await remote("say")).toBe(2);
	});
});
