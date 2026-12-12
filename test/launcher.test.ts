import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const LAUNCHER = fileURLToPath(new URL("../bin/agentd", import.meta.url));

/** A stand-in build: logs its label and arguments, then behaves as asked. */
function build(label: string, behaviour: "confirm" | "crash" | "hang" | "exit7"): string {
	const lines = [
		'const fs = require("node:fs");',
		'const path = require("node:path");',
		'const root = path.join(__dirname, "..");',
		`fs.appendFileSync(path.join(root, "log"), "${label} " + process.argv.slice(2).join(",") + "\\n");`,
	];
	if (behaviour === "crash") lines.push("process.exit(1);");
	if (behaviour === "exit7") lines.push("process.exit(7);");
	if (behaviour === "confirm") {
		lines.push("const trial = process.env.AGENTD_TRIAL_FILE;");
		lines.push("if (trial) fs.rmSync(trial, { force: true });");
	}
	if (behaviour === "confirm" || behaviour === "hang") {
		lines.push('process.on("SIGTERM", () => process.exit(0));');
		// A running build asks for a restart when a new one has been staged.
		lines.push('setInterval(() => { if (fs.existsSync(path.join(root, "dist.next"))) process.exit(75); }, 50);');
	}
	return `${lines.join("\n")}\n`;
}

let root: string;
let launcher: ChildProcess | undefined;

function install(directory: string, script: string): void {
	mkdirSync(join(root, directory), { recursive: true });
	writeFileSync(join(root, directory, "cli.js"), script);
}

function log(): string[] {
	return existsSync(join(root, "log")) ? readFileSync(join(root, "log"), "utf8").trim().split("\n") : [];
}

async function until(condition: () => boolean, what: string): Promise<void> {
	for (let attempt = 0; attempt < 400; attempt++) {
		if (condition()) return;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error(`timed out waiting for ${what}; log: ${log().join(" | ")}`);
}

function serve(): ChildProcess {
	launcher = spawn(join(root, "bin", "agentd"), ["serve", "--name", "n"], {
		env: { ...process.env, AGENTD_TRIAL_SECONDS: "1" },
		stdio: "ignore",
	});
	return launcher;
}

function stop(process: ChildProcess): Promise<number | null> {
	return new Promise((resolve) => {
		process.once("exit", (code) => resolve(code));
		process.kill("SIGTERM");
	});
}

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "agentd-launcher-")));
	mkdirSync(join(root, "bin"));
	copyFileSync(LAUNCHER, join(root, "bin", "agentd"));
	chmodSync(join(root, "bin", "agentd"), 0o755);
});

afterEach(async () => {
	if (launcher && launcher.exitCode === null) await stop(launcher);
	launcher = undefined;
	rmSync(root, { recursive: true, force: true });
});

describe("bin/agentd", () => {
	it("refuses to run before a build exists", () => {
		const result = spawnSync(join(root, "bin", "agentd"), ["serve"], { encoding: "utf8" });
		expect(result.status).toBe(1);
		expect(result.stderr).toContain("not built yet");
	});

	it("passes other commands straight through with their exit code", () => {
		install("dist", build("v1", "exit7"));
		const result = spawnSync(join(root, "bin", "agentd"), ["token", "list"], { encoding: "utf8" });
		expect(result.status).toBe(7);
		expect(log()).toEqual(["v1 token,list"]);
	});

	it("does not restart a node that exits for another reason", async () => {
		install("dist", build("v1", "exit7"));
		const exited = new Promise<number | null>((resolve) => serve().once("exit", (code) => resolve(code)));
		expect(await exited).toBe(7);
		expect(log()).toEqual(["v1 serve,--name,n"]);
	});

	it("swaps in a staged build, keeps the previous one, and stops cleanly", async () => {
		install("dist", build("v1", "confirm"));
		const running = serve();
		await until(() => log().length === 1, "v1 to start");

		install("dist.next", build("v2", "confirm"));
		await until(() => log().includes("v2 serve,--name,n"), "v2 to start");
		await until(() => !existsSync(join(root, ".revision-trial")), "the trial to be confirmed");
		expect(readFileSync(join(root, "dist", "cli.js"), "utf8")).toContain('"v2 "');
		expect(readFileSync(join(root, "dist.prev", "cli.js"), "utf8")).toContain('"v1 "');
		expect(existsSync(join(root, "dist.next"))).toBe(false);
		expect(existsSync(join(root, ".revision-rolled-back"))).toBe(false);

		expect(await stop(running)).toBe(0);
		expect(log()).toEqual(["v1 serve,--name,n", "v2 serve,--name,n"]);
	});

	it("puts the previous build back when the new one exits at once", async () => {
		install("dist", build("v1", "confirm"));
		serve();
		await until(() => log().length === 1, "v1 to start");

		install("dist.next", build("v2", "crash"));
		await until(() => log().length === 3, "v1 to come back");
		expect(log()).toEqual(["v1 serve,--name,n", "v2 serve,--name,n", "v1 serve,--name,n"]);
		expect(readFileSync(join(root, ".revision-rolled-back"), "utf8")).toBe("the revised build exited at once");
		expect(readFileSync(join(root, "dist", "cli.js"), "utf8")).toContain('"v1 "');
		expect(readFileSync(join(root, "dist.bad", "cli.js"), "utf8")).toContain('"v2 "');
		expect(existsSync(join(root, ".revision-trial"))).toBe(false);
	});

	it("puts the previous build back when the new one never confirms", async () => {
		install("dist", build("v1", "confirm"));
		serve();
		await until(() => log().length === 1, "v1 to start");

		install("dist.next", build("v2", "hang"));
		await until(() => log().length === 3, "v1 to come back");
		expect(log()[2]).toBe("v1 serve,--name,n");
		expect(readFileSync(join(root, ".revision-rolled-back"), "utf8")).toBe(
			"the revised build did not come up within 1 seconds",
		);
		expect(readFileSync(join(root, "dist", "cli.js"), "utf8")).toContain('"v1 "');
	});
});
