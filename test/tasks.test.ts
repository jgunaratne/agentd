import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TaskLimitError, TaskManager, type TaskSnapshot } from "../src/daemon/tasks.ts";

let workspace: string;
let manager: TaskManager;

beforeEach(() => {
	workspace = realpathSync(mkdtempSync(join(tmpdir(), "remote-agent-tasks-")));
	manager = new TaskManager({ killGraceMs: 200 });
});

afterEach(() => {
	manager.dispose();
	rmSync(workspace, { recursive: true, force: true });
});

/** Start a command and wait for it to finish. */
async function run(command: string, timeoutMs?: number): Promise<TaskSnapshot> {
	const started = manager.start({ command, cwd: workspace, timeoutMs });
	await manager.wait(started.id, 10_000);
	const snapshot = manager.snapshot(started.id);
	if (!snapshot) throw new Error("task disappeared");
	return snapshot;
}

describe("TaskManager", () => {
	it("captures stdout, stderr and a zero exit code separately", async () => {
		const result = await run("echo out; echo err >&2");
		expect(result.state).toBe("exited");
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toBe("out\n");
		expect(result.stderr).toBe("err\n");
		expect(result.timedOut).toBe(false);
	});

	it("reports the command's own exit status, not the wrapper's", async () => {
		expect((await run("false")).exitCode).toBe(1);
		expect((await run("exit 7")).exitCode).toBe(7);
	});

	it("reports the directory the shell ended in and keeps it out of stdout", async () => {
		mkdirSync(join(workspace, "sub"));
		const result = await run("cd sub; echo here");
		expect(result.cwd).toBe(join(workspace, "sub"));
		expect(result.stdout).toBe("here\n");
	});

	it("still reports the directory and the status when the command calls exit", async () => {
		mkdirSync(join(workspace, "sub"));
		const result = await run("cd sub; exit 4");
		expect(result.cwd).toBe(join(workspace, "sub"));
		expect(result.exitCode).toBe(4);
	});

	it("returns while a command is still running, then only the new output", async () => {
		const started = manager.start({ command: "echo first; sleep 0.6; echo second", cwd: workspace });
		await manager.wait(started.id, 250);
		const early = manager.snapshot(started.id);
		expect(early?.state).toBe("running");
		expect(early?.stdout).toBe("first\n");
		expect(early?.exitCode).toBeNull();

		await manager.wait(started.id, 10_000);
		const late = manager.snapshot(started.id, { stdoutOffset: early?.nextStdoutOffset });
		expect(late?.state).toBe("exited");
		expect(late?.stdout).toBe("second\n");
		expect(late?.exitCode).toBe(0);
	});

	it("kills the whole command tree on timeout and says it timed out", async () => {
		const startedAt = Date.now();
		const result = await run("sleep 30 & sleep 30; wait", 200);
		expect(result.state).toBe("timed_out");
		expect(result.timedOut).toBe(true);
		expect(Date.now() - startedAt).toBeLessThan(5000);
	});

	it("kills a running command on request", async () => {
		const started = manager.start({ command: "sleep 30", cwd: workspace });
		expect(manager.kill(started.id)).toBe(true);
		await manager.wait(started.id, 10_000);
		expect(manager.snapshot(started.id)?.state).toBe("killed");
		expect(manager.kill("unknown")).toBe(false);
	});

	it("refuses to exceed the running limit", () => {
		const limited = new TaskManager({ maxRunning: 1 });
		try {
			limited.start({ command: "sleep 30", cwd: workspace });
			expect(() => limited.start({ command: "true", cwd: workspace })).toThrow(TaskLimitError);
		} finally {
			limited.dispose();
		}
	});

	it("drops output beyond the cap and flags it", async () => {
		const capped = new TaskManager({ maxOutputChars: 10 });
		try {
			const started = capped.start({ command: "printf '%s' 0123456789ABCDEFGHIJ >&2", cwd: workspace });
			await capped.wait(started.id, 10_000);
			const result = capped.snapshot(started.id);
			expect(result?.stderr).toBe("0123456789");
			expect(result?.stdout).toBe("");
			expect(result?.truncated).toBe(true);
		} finally {
			capped.dispose();
		}
	});

	it("reports a command that cannot start", async () => {
		const started = manager.start({ command: "true", cwd: join(workspace, "missing") });
		await manager.wait(started.id, 10_000);
		const result = manager.snapshot(started.id);
		expect(result?.state).toBe("exited");
		expect(result?.exitCode).toBeNull();
		expect(result?.stderr).toContain("Failed to run command");
	});

	it("returns undefined for an unknown task", () => {
		expect(manager.snapshot("unknown")).toBeUndefined();
	});
});

describe("startProcess", () => {
	it("runs a program with literal arguments, extra variables and a label", async () => {
		const started = manager.startProcess({
			argv: ["bash", "-c", 'printf \'%s|%s\' "$1" "$EXTRA"', "program", "$(echo no) ; *"],
			label: "agent:test",
			cwd: workspace,
			env: { EXTRA: "value" },
		});
		await manager.wait(started.id, 10_000);
		expect(manager.snapshot(started.id)).toMatchObject({
			command: "agent:test",
			state: "exited",
			exitCode: 0,
			stdout: "$(echo no) ; *|value",
		});
	});

	it("rejects an empty argument list", () => {
		expect(() => manager.startProcess({ argv: [], label: "x", cwd: workspace })).toThrow("argv needs a program");
	});
});
