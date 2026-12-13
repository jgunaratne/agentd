import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ClientTokenStore, lookupTokenInMap, normalizeServerKey, parseTokenFileContent } from "../src/client/tokens.ts";
import { startDaemon } from "../src/daemon/http.ts";
import { TaskManager } from "../src/daemon/tasks.ts";
import { TokenStore } from "../src/daemon/tokens.ts";
import { main, type Output } from "../src/main.ts";

let state: string;
let printed: { out: string; err: string };
let output: Output;

beforeEach(() => {
	state = mkdtempSync(join(tmpdir(), "agentd-client-tokens-"));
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

afterEach(() => {
	rmSync(state, { recursive: true, force: true });
});

function run(...argv: string[]): Promise<number> {
	return main([...argv, "--state-dir", state], output);
}

describe("normalizeServerKey and lookupTokenInMap", () => {
	it("normalizes scheme, host, default port, and trailing slashes", () => {
		expect(normalizeServerKey("HTTPS://Sea.Octo80.com:443///")).toBe("https://sea.octo80.com");
		expect(normalizeServerKey("http://localhost:80/api/")).toBe("http://localhost/api");
		expect(normalizeServerKey("sea.octo80.com/")).toBe("sea.octo80.com");
	});

	it("matches exact URL first, then origin, then host and hostname", () => {
		const entries = {
			"https://a.example/": "tok-a",
			"https://a.example/sub": "tok-a-sub",
			"b.example:8443": "tok-b-port",
			"c.example": "tok-c-host",
		};
		expect(lookupTokenInMap(entries, "https://a.example/sub/")).toBe("tok-a-sub");
		expect(lookupTokenInMap(entries, "https://a.example/other")).toBe("tok-a");
		expect(lookupTokenInMap(entries, "https://b.example:8443")).toBe("tok-b-port");
		expect(lookupTokenInMap(entries, "https://c.example:9443")).toBe("tok-c-host");
		expect(lookupTokenInMap(entries, "https://unknown.example")).toBeUndefined();
	});
});

describe("parseTokenFileContent", () => {
	it("supports plain single-token files", () => {
		expect(parseTokenFileContent("  ra_single_token\n", "https://any.example")).toBe("ra_single_token");
	});

	it("supports flat and wrapped JSON maps", () => {
		const flat = JSON.stringify({
			"https://one.example": "tok-one",
			"https://two.example/": "tok-two",
		});
		expect(parseTokenFileContent(flat, "https://one.example/")).toBe("tok-one");
		expect(parseTokenFileContent(flat, "https://two.example")).toBe("tok-two");
		expect(parseTokenFileContent(flat, "https://three.example")).toBeUndefined();

		const wrapped = JSON.stringify({
			tokens: {
				"https://one.example": "tok-one",
			},
		});
		expect(parseTokenFileContent(wrapped, "https://one.example")).toBe("tok-one");
	});

	it("throws on invalid JSON", () => {
		expect(() => parseTokenFileContent("{broken", "https://one.example")).toThrow(/invalid JSON/i);
	});
});

describe("ClientTokenStore", () => {
	it("stores, lists, looks up, and removes tokens per server with 0600 permissions", () => {
		const file = join(state, "client-tokens.json");
		const store = new ClientTokenStore(file);
		expect(store.list()).toEqual([]);

		expect(store.set("https://sea.octo80.com/", "tok-sea")).toBe("https://sea.octo80.com");
		expect(store.set("https://junius.servehttp.com", "tok-www")).toBe("https://junius.servehttp.com");
		expect(store.list()).toEqual(["https://junius.servehttp.com", "https://sea.octo80.com"]);
		expect(store.get("https://sea.octo80.com")).toBe("tok-sea");
		expect(store.get("https://junius.servehttp.com/")).toBe("tok-www");
		expect(statSync(file).mode & 0o777).toBe(0o600);

		expect(store.remove("https://sea.octo80.com/")).toBe(true);
		expect(store.get("https://sea.octo80.com")).toBeUndefined();
		expect(store.remove("https://sea.octo80.com")).toBe(false);
	});
});

describe("remote token CLI and multi-server connect", () => {
	it("manages tokens without printing secrets and authenticates against multiple daemons", async () => {
		const stateA = mkdtempSync(join(tmpdir(), "agentd-node-a-"));
		const stateB = mkdtempSync(join(tmpdir(), "agentd-node-b-"));
		const tokensA = new TokenStore(join(stateA, "tokens.json"));
		const tokensB = new TokenStore(join(stateB, "tokens.json"));
		const tasksA = new TaskManager();
		const tasksB = new TaskManager();
		const { token: tokA } = tokensA.create({ name: "client", scope: "read" });
		const { token: tokB } = tokensB.create({ name: "client", scope: "read" });
		const daemonA = await startDaemon({
			name: "alpha",
			version: "0.1.0",
			tokens: tokensA,
			tasks: tasksA,
			defaultCwd: stateA,
			host: "127.0.0.1",
			port: 0,
		});
		const daemonB = await startDaemon({
			name: "beta",
			version: "0.1.0",
			tokens: tokensB,
			tasks: tasksB,
			defaultCwd: stateB,
			host: "127.0.0.1",
			port: 0,
		});

		const prevUrl = process.env.AGENTD_URL;
		const prevToken = process.env.AGENTD_TOKEN;
		const prevTokenFile = process.env.AGENTD_TOKEN_FILE;
		delete process.env.AGENTD_URL;
		delete process.env.AGENTD_TOKEN;
		delete process.env.AGENTD_TOKEN_FILE;

		try {
			const fileA = join(state, "tok-a");
			const fileB = join(state, "tok-b");
			writeFileSync(fileA, `${tokA}\n`, { mode: 0o600 });
			writeFileSync(fileB, `${tokB}\n`, { mode: 0o600 });

			expect(await run("remote", "token", "set", "--url", daemonA.url, "--token-file", fileA)).toBe(0);
			expect(await run("remote", "token", "set", "--url", `${daemonB.url}/`, "--token-file", fileB)).toBe(0);
			expect(printed.out).not.toContain(tokA);
			expect(printed.out).not.toContain(tokB);

			printed.out = "";
			expect(await run("remote", "token", "list")).toBe(0);
			expect(printed.out).toContain(daemonA.url);
			expect(printed.out).toContain(daemonB.url);
			expect(printed.out).not.toContain(tokA);

			printed.out = "";
			expect(await run("remote", "info", "--url", daemonA.url)).toBe(0);
			expect(printed.out).toContain("alpha");

			printed.out = "";
			expect(await run("remote", "info", "--url", `${daemonB.url}/`)).toBe(0);
			expect(printed.out).toContain("beta");

			// Also works via --token-file pointing to a JSON map
			const mapFile = join(state, "map.json");
			writeFileSync(mapFile, JSON.stringify({ [daemonA.url]: tokA, [daemonB.url]: tokB }), { mode: 0o600 });
			printed.out = "";
			expect(await run("remote", "info", "--url", daemonB.url, "--token-file", mapFile)).toBe(0);
			expect(printed.out).toContain("beta");

			// Remove token for daemonA and verify it fails cleanly
			printed.out = "";
			printed.err = "";
			expect(await run("remote", "token", "remove", daemonA.url)).toBe(0);
			expect(await run("remote", "info", "--url", daemonA.url)).toBe(2);
			expect(printed.err).toContain("remote token set");
		} finally {
			if (prevUrl !== undefined) process.env.AGENTD_URL = prevUrl;
			if (prevToken !== undefined) process.env.AGENTD_TOKEN = prevToken;
			if (prevTokenFile !== undefined) process.env.AGENTD_TOKEN_FILE = prevTokenFile;
			tasksA.dispose();
			tasksB.dispose();
			await daemonA.close();
			await daemonB.close();
			rmSync(stateA, { recursive: true, force: true });
			rmSync(stateB, { recursive: true, force: true });
		}
	});
});
