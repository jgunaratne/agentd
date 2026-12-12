import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { type AgentDefinition, buildArgv } from "./agents.ts";
import type { TaskManager, TaskSnapshot } from "./tasks.ts";

const execFileAsync = promisify(execFile);

/**
 * Files in the installation directory that the launcher (bin/agentd) and the
 * node use to hand a new build over. Keep the names in step with the launcher.
 */
export const STAGED_BUILD = "dist.next";
export const TRIAL_MARKER = ".revision-trial";
export const ROLLBACK_NOTE = ".revision-rolled-back";
/** Exit code that asks the launcher to start the node again. */
export const RESTART_EXIT_CODE = 75;

export const DEFAULT_VERIFY_COMMANDS = ["npm run check", "npm test", "npm run build"];
const DEFAULT_AGENT_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_STEP_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_STEP_OUTPUT_CHARS = 4000;
const MAX_DIFF_CHARS = 60_000;

const PREAMBLE = [
	"You are revising the source code of agentd, the program in the current directory.",
	"Make the change described below in this directory only. Keep the existing code style,",
	"and add or update tests for what you change.",
	"Do not commit, push, build or restart anything: the node checks, tests, builds and",
	"applies your change itself. Do not read or change .env files or anything outside this directory.",
	"",
	"Change requested:",
	"",
].join("\n");

export type RevisionState = "running" | "restarting" | "applied" | "no_changes" | "failed" | "rolled_back";

export interface RevisionStep {
	/** `agent`, or the verification command. */
	name: string;
	state: string;
	exitCode: number | null;
	durationMs: number;
	/** The end of the step's output. */
	output: string;
}

export interface RevisionRecord {
	id: string;
	instruction: string;
	agent: string;
	state: RevisionState;
	/** Why the revision failed, was rolled back, or was only partly applied. */
	reason?: string;
	baseCommit: string;
	commit?: string;
	diff?: string;
	steps: RevisionStep[];
	createdAt: number;
	finishedAt?: number;
}

export interface RevisionManagerOptions {
	/** The installation: a git repository with its build in `dist/`. */
	sourceDir: string;
	/** Where records and working copies are kept. */
	directory: string;
	tasks: TaskManager;
	/** Variables given to the agent, as for any agent run. */
	agentEnv?: Record<string, string>;
	/** Commands that must all succeed in the working copy. The last must leave a build in `dist/`. */
	verify?: string[];
	/** Called once a verified build is staged and the node must restart into it. */
	requestRestart: () => void;
}

/** Another revision is still in progress. */
export class RevisionBusyError extends Error {}

async function git(cwd: string, ...args: string[]): Promise<string> {
	try {
		const { stdout } = await execFileAsync("git", args, { cwd, maxBuffer: 32 * 1024 * 1024 });
		return stdout.trim();
	} catch (error) {
		const stderr = (error as { stderr?: unknown }).stderr;
		const detail = typeof stderr === "string" && stderr.trim() ? stderr.trim() : String(error);
		throw new Error(`git ${args[0]} failed: ${detail}`);
	}
}

function tail(text: string, limit: number): string {
	return text.length <= limit ? text : `…${text.slice(-limit)}`;
}

/**
 * Lets a node change its own code.
 *
 * An agent edits a copy of the source. The copy must pass the verification
 * commands. Its build is then staged, and the node restarts into it through
 * the launcher, which puts the previous build back if the new one does not
 * come up. The source tree moves forward only after the new build is running.
 */
export class RevisionManager {
	private readonly sourceDir: string;
	private readonly directory: string;
	private readonly tasks: TaskManager;
	private readonly agentEnv: Record<string, string> | undefined;
	private readonly verify: string[];
	private readonly requestRestart: () => void;
	private readonly records = new Map<string, RevisionRecord>();
	private busy = false;

	constructor(options: RevisionManagerOptions) {
		this.sourceDir = options.sourceDir;
		this.directory = options.directory;
		this.tasks = options.tasks;
		this.agentEnv = options.agentEnv;
		this.verify = options.verify ?? DEFAULT_VERIFY_COMMANDS;
		this.requestRestart = options.requestRestart;
		if (existsSync(this.directory)) {
			for (const entry of readdirSync(this.directory)) {
				const path = join(this.directory, entry, "record.json");
				if (!existsSync(path)) continue;
				const record = JSON.parse(readFileSync(path, "utf8")) as RevisionRecord;
				this.records.set(record.id, record);
			}
		}
	}

	list(): RevisionRecord[] {
		return [...this.records.values()].sort((a, b) => a.createdAt - b.createdAt);
	}

	get(id: string): RevisionRecord | undefined {
		return this.records.get(id);
	}

	/** Start a revision. It continues in the background; read it with `get`. */
	async start(instruction: string, agent: AgentDefinition): Promise<RevisionRecord> {
		if (this.busy || this.list().some((record) => record.state === "running" || record.state === "restarting")) {
			throw new RevisionBusyError("Another revision is still in progress.");
		}
		// Guards the moment before the record exists. After that, the record's
		// own state is what makes the node busy.
		this.busy = true;
		try {
			const record: RevisionRecord = {
				id: randomBytes(4).toString("hex"),
				instruction,
				agent: agent.name,
				state: "running",
				baseCommit: await git(this.sourceDir, "rev-parse", "HEAD"),
				steps: [],
				createdAt: Date.now(),
			};
			this.records.set(record.id, record);
			this.save(record);
			void this.run(record, agent);
			return record;
		} finally {
			this.busy = false;
		}
	}

	/**
	 * Settle revisions left open by a restart. Call once, after the node is
	 * listening again.
	 */
	async resume(): Promise<void> {
		const note = join(this.sourceDir, ROLLBACK_NOTE);
		const staged = join(this.sourceDir, STAGED_BUILD);
		for (const record of this.list()) {
			if (record.state === "running") {
				await this.finish(record, "failed", "The node stopped while the revision was running.");
				continue;
			}
			if (record.state !== "restarting") continue;
			if (existsSync(note)) {
				const reason = readFileSync(note, "utf8").trim() || "the revised build did not come up";
				await this.finish(record, "rolled_back", `The previous build was restored: ${reason}.`);
				continue;
			}
			if (existsSync(staged)) {
				rmSync(staged, { recursive: true, force: true });
				await this.finish(
					record,
					"failed",
					"The node did not restart into the new build. Start it with `bin/agentd serve` so that it can.",
				);
				continue;
			}
			try {
				await git(this.sourceDir, "merge", "--ff-only", record.commit ?? "");
				await this.finish(record, "applied");
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				await this.finish(
					record,
					"applied",
					`The new build is running, but the source tree could not be moved to ${record.commit}: ${message}`,
				);
			}
		}
		rmSync(note, { force: true });
	}

	private async run(record: RevisionRecord, agent: AgentDefinition): Promise<void> {
		const source = this.sourceDir;
		const tree = this.treeOf(record);
		// The working copy borrows the installation's dependencies through a
		// link. This exclude file keeps that link from ever counting as a change,
		// whatever the repository's own ignore rules say.
		const exclude = join(this.directory, record.id, "exclude");
		const inTree = (...args: string[]): Promise<string> => git(tree, "-c", `core.excludesFile=${exclude}`, ...args);
		try {
			if ((await git(source, "status", "--porcelain")) !== "") {
				return await this.finish(
					record,
					"failed",
					"The source tree has uncommitted changes. Commit or discard them first.",
				);
			}
			mkdirSync(join(this.directory, record.id), { recursive: true });
			writeFileSync(exclude, "/node_modules\n");
			await git(source, "worktree", "add", "--detach", tree, record.baseCommit);
			if (existsSync(join(source, "node_modules"))) {
				symlinkSync(join(source, "node_modules"), join(tree, "node_modules"), "dir");
			}

			const edited = await this.step(record, "agent", () =>
				this.tasks.startProcess({
					argv: buildArgv(agent, PREAMBLE + record.instruction),
					label: `revision:${record.id}:agent`,
					cwd: tree,
					env: this.agentEnv,
					timeoutMs: agent.timeoutMs ?? DEFAULT_AGENT_TIMEOUT_MS,
				}),
			);
			if (edited.state !== "exited" || edited.exitCode !== 0) {
				return await this.finish(record, "failed", `The agent ${agent.name} did not finish successfully.`);
			}
			if ((await inTree("status", "--porcelain")) === "") {
				return await this.finish(record, "no_changes");
			}

			for (const command of this.verify) {
				const result = await this.step(record, command, () =>
					this.tasks.start({ command, cwd: tree, timeoutMs: DEFAULT_STEP_TIMEOUT_MS }),
				);
				if (result.state !== "exited" || result.exitCode !== 0) {
					return await this.finish(record, "failed", `\`${command}\` failed, so nothing was applied.`);
				}
			}

			const subject = `Self-revision: ${record.instruction.split("\n")[0]?.slice(0, 60) ?? ""}`.trimEnd();
			await inTree("add", "-A");
			await git(tree, "commit", "-q", "-m", subject, "-m", record.instruction);
			record.commit = await git(tree, "rev-parse", "HEAD");
			record.diff = tail(await git(tree, "diff", record.baseCommit, record.commit), MAX_DIFF_CHARS);

			if (!existsSync(join(tree, "dist"))) {
				return await this.finish(record, "failed", "The checks passed but left no build in dist/.");
			}
			rmSync(join(source, STAGED_BUILD), { recursive: true, force: true });
			cpSync(join(tree, "dist"), join(source, STAGED_BUILD), { recursive: true });
			record.state = "restarting";
			this.save(record);
			this.requestRestart();
		} catch (error) {
			await this.finish(record, "failed", error instanceof Error ? error.message : String(error));
		}
	}

	/** Run one task to its end and record it as a step. */
	private async step(record: RevisionRecord, name: string, start: () => TaskSnapshot): Promise<TaskSnapshot> {
		const startedAt = Date.now();
		const started = start();
		let snapshot = started;
		while (snapshot.state === "running") {
			await this.tasks.wait(started.id, 60_000);
			const latest = this.tasks.snapshot(started.id);
			if (!latest) break;
			snapshot = latest;
		}
		const output = snapshot.stderr ? `${snapshot.stdout}\n${snapshot.stderr}` : snapshot.stdout;
		record.steps.push({
			name,
			state: snapshot.state,
			exitCode: snapshot.exitCode,
			durationMs: Date.now() - startedAt,
			output: tail(output.trimEnd(), MAX_STEP_OUTPUT_CHARS),
		});
		this.save(record);
		return snapshot;
	}

	private async finish(record: RevisionRecord, state: RevisionState, reason?: string): Promise<void> {
		// Remove the working copy first: once the final state is visible, a
		// caller may start the next revision at once.
		const tree = this.treeOf(record);
		if (existsSync(tree)) {
			await git(this.sourceDir, "worktree", "remove", "--force", tree).catch(() => {
				rmSync(tree, { recursive: true, force: true });
			});
		}
		record.state = state;
		record.reason = reason;
		record.finishedAt = Date.now();
		this.save(record);
	}

	private treeOf(record: RevisionRecord): string {
		return join(this.directory, record.id, "tree");
	}

	private save(record: RevisionRecord): void {
		const directory = join(this.directory, record.id);
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		const temporary = join(directory, `record.${randomBytes(4).toString("hex")}.tmp`);
		writeFileSync(temporary, `${JSON.stringify(record, null, "\t")}\n`, { mode: 0o600 });
		renameSync(temporary, join(directory, "record.json"));
	}
}
