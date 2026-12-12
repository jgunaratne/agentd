import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentdClient } from "../src/client/client.ts";
import type { AgentDefinition } from "../src/daemon/agents.ts";
import { type RunningDaemon, startDaemon } from "../src/daemon/http.ts";
import {
	RevisionBusyError,
	RevisionManager,
	type RevisionRecord,
	ROLLBACK_NOTE,
	STAGED_BUILD,
} from "../src/daemon/revisions.ts";
import { TaskManager } from "../src/daemon/tasks.ts";
import { TokenStore } from "../src/daemon/tokens.ts";

const EDITOR: AgentDefinition = {
	name: "editor",
	description: "Appends a line and saves its prompt",
	command: ["bash", "-c", 'echo two >> a.txt; printf "%s" "$1" > prompt.txt', "x", "{prompt}"],
};
const IDLE: AgentDefinition = { name: "idle", description: "", command: ["bash", "-c", "true", "x", "{prompt}"] };
const BROKEN: AgentDefinition = { name: "broken", description: "", command: ["bash", "-c", "exit 3", "x", "{prompt}"] };
const SLOW: AgentDefinition = { name: "slow", description: "", command: ["bash", "-c", "sleep 0.5", "x", "{prompt}"] };
const PASSING = ["grep -q two a.txt", "mkdir -p dist && echo new > dist/cli.js"];

let root: string;
let source: string;
let directory: string;
let tasks: TaskManager;
let restarts: number;

function sh(cwd: string, command: string): string {
	return execFileSync("bash", ["-c", command], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function manager(verify: string[] = PASSING): RevisionManager {
	return new RevisionManager({
		sourceDir: source,
		directory,
		tasks,
		verify,
		requestRestart: () => {
			restarts += 1;
		},
	});
}

async function settle(revisions: RevisionManager, id: string): Promise<RevisionRecord> {
	for (let attempt = 0; attempt < 2500; attempt++) {
		const record = revisions.get(id);
		if (record && record.state !== "running") return record;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error("the revision did not settle");
}

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "agentd-revisions-")));
	source = join(root, "source");
	directory = join(root, "state", "revisions");
	mkdirSync(source);
	sh(
		source,
		[
			"git init -q -b main",
			"git config user.name Test && git config user.email test@example.invalid",
			"echo one > a.txt && mkdir dist && echo old > dist/cli.js",
			// Dependencies are ignored as a directory only, which does not cover the
			// link that a working copy gets.
			"mkdir node_modules && echo dep > node_modules/dep.txt",
			"printf 'node_modules/\\ndist/\\ndist.next/\\n.revision-*\\n' > .gitignore",
			"git add -A && git commit -q -m init",
		].join(" && "),
	);
	tasks = new TaskManager({ killGraceMs: 200 });
	restarts = 0;
});

afterEach(() => {
	tasks.dispose();
	rmSync(root, { recursive: true, force: true });
});

// Each case runs git and a few shell steps, which can take seconds on a busy machine.
describe("RevisionManager", { timeout: 60_000 }, () => {
	it("stages a verified build and asks for a restart, leaving the source tree alone", async () => {
		const revisions = manager();
		const base = sh(source, "git rev-parse HEAD");
		const started = await revisions.start("Add a second line.", EDITOR);
		expect(started.state).toBe("running");
		const record = await settle(revisions, started.id);

		expect(record.state).toBe("restarting");
		expect(restarts).toBe(1);
		expect(record.steps.map((step) => step.name)).toEqual(["agent", ...PASSING]);
		expect(record.steps.every((step) => step.exitCode === 0)).toBe(true);
		expect(record.baseCommit).toBe(base);
		expect(record.commit).not.toBe(base);
		expect(record.diff).toContain("+two");
		expect(readFileSync(join(source, STAGED_BUILD, "cli.js"), "utf8")).toBe("new\n");
		expect(readFileSync(join(source, "dist", "cli.js"), "utf8")).toBe("old\n");
		expect(sh(source, "git rev-parse HEAD")).toBe(base);
		expect(readFileSync(join(source, "a.txt"), "utf8")).toBe("one\n");
		const prompt = sh(source, `git show ${record.commit}:prompt.txt`);
		expect(prompt).toContain("You are revising the source code of agentd");
		expect(prompt.endsWith("Add a second line.")).toBe(true);
		expect(sh(source, `git show --format= --name-only ${record.commit}`).split("\n").sort()).toEqual([
			"a.txt",
			"prompt.txt",
		]);
	});

	it("moves the source tree forward once the new build is running", async () => {
		const first = manager();
		const record = await settle(first, (await first.start("Add a second line.", EDITOR)).id);
		// What the launcher does on a successful trial.
		rmSync(join(source, "dist"), { recursive: true });
		renameSync(join(source, STAGED_BUILD), join(source, "dist"));

		const afterRestart = manager();
		await afterRestart.resume();
		expect(afterRestart.get(record.id)).toMatchObject({ state: "applied", commit: record.commit });
		expect(sh(source, "git rev-parse HEAD")).toBe(record.commit);
		expect(readFileSync(join(source, "a.txt"), "utf8")).toBe("one\ntwo\n");
		expect(sh(source, "git status --porcelain")).toBe("");
		expect(sh(source, "git worktree list | wc -l")).toBe("1");
	});

	it("records a rollback and leaves the source tree at the old commit", async () => {
		const first = manager();
		const base = sh(source, "git rev-parse HEAD");
		const record = await settle(first, (await first.start("Add a second line.", EDITOR)).id);
		// What the launcher does when the trial fails.
		rmSync(join(source, STAGED_BUILD), { recursive: true });
		writeFileSync(join(source, ROLLBACK_NOTE), "the revised build exited at once");

		const afterRestart = manager();
		await afterRestart.resume();
		const settled = afterRestart.get(record.id);
		expect(settled?.state).toBe("rolled_back");
		expect(settled?.reason).toContain("the revised build exited at once");
		expect(sh(source, "git rev-parse HEAD")).toBe(base);
		expect(existsSync(join(source, ROLLBACK_NOTE))).toBe(false);
	});

	it("fails a revision whose build was never swapped in, and removes the staged build", async () => {
		const first = manager();
		const record = await settle(first, (await first.start("Add a second line.", EDITOR)).id);
		const afterRestart = manager();
		await afterRestart.resume();
		expect(afterRestart.get(record.id)?.state).toBe("failed");
		expect(afterRestart.get(record.id)?.reason).toContain("bin/agentd serve");
		expect(existsSync(join(source, STAGED_BUILD))).toBe(false);
	});

	it("applies nothing when a verification command fails", async () => {
		const revisions = manager(["grep -q two a.txt", "false", "echo never"]);
		const record = await settle(revisions, (await revisions.start("Add a second line.", EDITOR)).id);
		expect(record.state).toBe("failed");
		expect(record.reason).toContain("`false` failed");
		expect(record.steps.map((step) => step.name)).toEqual(["agent", "grep -q two a.txt", "false"]);
		expect(restarts).toBe(0);
		expect(existsSync(join(source, STAGED_BUILD))).toBe(false);
		expect(sh(source, "git worktree list | wc -l")).toBe("1");
	});

	it("reports no changes, a failing agent, and a source tree with uncommitted changes", async () => {
		const revisions = manager();
		expect((await settle(revisions, (await revisions.start("Do nothing.", IDLE)).id)).state).toBe("no_changes");

		const failed = await settle(revisions, (await revisions.start("Break.", BROKEN)).id);
		expect(failed).toMatchObject({ state: "failed", reason: "The agent broken did not finish successfully." });

		writeFileSync(join(source, "a.txt"), "edited by hand\n");
		const dirty = await settle(revisions, (await revisions.start("Add a second line.", EDITOR)).id);
		expect(dirty.state).toBe("failed");
		expect(dirty.reason).toContain("uncommitted changes");
		expect(restarts).toBe(0);
	});

	it("runs one revision at a time", async () => {
		const revisions = manager();
		const first = await revisions.start("Take a while.", SLOW);
		await expect(revisions.start("Second.", IDLE)).rejects.toBeInstanceOf(RevisionBusyError);
		await settle(revisions, first.id);
		expect((await revisions.start("Third.", IDLE)).state).toBe("running");
	});

	it("fails a revision that was running when the node stopped", async () => {
		const first = manager();
		const started = await first.start("Take a while.", SLOW);
		const afterRestart = manager();
		await afterRestart.resume();
		expect(afterRestart.get(started.id)).toMatchObject({ state: "failed" });
		expect(afterRestart.get(started.id)?.reason).toContain("stopped while");
		await settle(first, started.id);
	});
});

describe("revision routes", { timeout: 60_000 }, () => {
	let daemon: RunningDaemon;
	let adminToken: string;
	let execToken: string;

	async function serve(revisions: RevisionManager | undefined): Promise<void> {
		mkdirSync(join(root, "state"), { recursive: true });
		const store = new TokenStore(join(root, "state", "tokens.json"));
		adminToken = store.create({ name: "operator", scope: "admin" }).token;
		execToken = store.create({ name: "runner", scope: "exec" }).token;
		writeFileSync(
			join(root, "state", "agents.json"),
			JSON.stringify({ agents: { editor: { command: EDITOR.command } } }),
		);
		daemon = await startDaemon({
			name: "test-node",
			version: "0.0.0",
			tokens: store,
			tasks,
			defaultCwd: source,
			agentsPath: join(root, "state", "agents.json"),
			revisions,
			host: "127.0.0.1",
			port: 0,
		});
	}

	afterEach(async () => {
		await daemon.close();
	});

	it("needs admin scope and says so when the node cannot revise itself", async () => {
		await serve(undefined);
		const runner = new AgentdClient({ baseUrl: daemon.url, token: execToken });
		await expect(runner.startRevision("x")).rejects.toMatchObject({ status: 403, code: "forbidden" });
		const operator = new AgentdClient({ baseUrl: daemon.url, token: adminToken });
		await expect(operator.startRevision("x")).rejects.toMatchObject({ status: 409, code: "not_available" });
	});

	it("runs a revision for a client and reports each step and the outcome", async () => {
		await serve(manager(["grep -q two a.txt", "false"]));
		const operator = new AgentdClient({ baseUrl: daemon.url, token: adminToken });
		const states: string[] = [];
		const steps: string[] = [];
		const final = await operator.revise("Add a second line.", {
			pollMs: 30,
			onState: (state) => states.push(state),
			onStep: (step) => steps.push(`${step.name}:${step.exitCode}`),
		});
		expect(final.state).toBe("failed");
		expect(states).toEqual(["running", "failed"]);
		expect(steps).toEqual(["agent:0", "grep -q two a.txt:0", "false:1"]);

		const listed = await operator.listRevisions();
		expect(listed).toHaveLength(1);
		expect(listed[0]).toMatchObject({ id: final.id, state: "failed" });
		expect(listed[0]).not.toHaveProperty("steps");
		await expect(operator.readRevision("missing")).rejects.toMatchObject({ status: 404 });
		await expect(operator.startRevision("  ")).rejects.toMatchObject({ status: 400 });
		await expect(operator.startRevision("x", "nobody")).rejects.toMatchObject({ status: 400 });
	});

	it("refuses a second revision while one is running", async () => {
		writeFileSync(join(root, "slow.json"), "");
		await serve(manager());
		const operator = new AgentdClient({ baseUrl: daemon.url, token: adminToken });
		writeFileSync(join(root, "state", "agents.json"), JSON.stringify({ agents: { slow: { command: SLOW.command } } }));
		const first = await operator.startRevision("Take a while.");
		await expect(operator.startRevision("Second.")).rejects.toMatchObject({ status: 409, code: "busy" });
		for (let attempt = 0; attempt < 200; attempt++) {
			if ((await operator.readRevision(first.id)).state !== "running") break;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		expect((await operator.readRevision(first.id)).state).toBe("no_changes");
	});
});
