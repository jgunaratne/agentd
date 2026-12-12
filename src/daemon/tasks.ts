import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";

export type TaskState = "running" | "exited" | "killed" | "timed_out";

export interface TaskManagerOptions {
	/** Shell that runs commands. Defaults to bash. */
	shell?: string;
	/** Tasks allowed to run at once. */
	maxRunning?: number;
	/** Characters kept per output stream; later output is dropped. */
	maxOutputChars?: number;
	/** Finished tasks kept for later reads. */
	maxFinished?: number;
	/** How long a finished task stays readable. */
	retainMs?: number;
	/** Delay between SIGTERM and SIGKILL. */
	killGraceMs?: number;
}

/** A shell command. */
export interface StartTaskOptions {
	command: string;
	cwd: string;
	timeoutMs?: number;
}

/** A program started directly, with no shell between the caller's text and its arguments. */
export interface StartProcessOptions {
	/** Program, then its arguments. */
	argv: string[];
	/** Short name shown in snapshots in place of the argument list. */
	label: string;
	cwd: string;
	/** Variables added to the daemon's environment for this process only. */
	env?: Record<string, string>;
	timeoutMs?: number;
}

export interface OutputOffsets {
	stdoutOffset?: number;
	stderrOffset?: number;
}

/** A task's state plus the output produced since the given offsets. */
export interface TaskSnapshot {
	id: string;
	/** The shell command, or the label of a directly started program. */
	command: string;
	state: TaskState;
	/** Null while running, and when the task was killed by a signal. */
	exitCode: number | null;
	timedOut: boolean;
	stdout: string;
	stderr: string;
	/** Offsets, in characters, to pass to the next read. */
	nextStdoutOffset: number;
	nextStderrOffset: number;
	/** True when output exceeded the cap and some was dropped. */
	truncated: boolean;
	/** The shell's working directory when a command finished. */
	cwd: string;
	startedAt: number;
	endedAt: number | null;
}

export interface TaskSummary {
	id: string;
	command: string;
	state: TaskState;
	exitCode: number | null;
	startedAt: number;
	endedAt: number | null;
}

/** Thrown when starting a task would exceed the running limit. */
export class TaskLimitError extends Error {}

interface Task {
	id: string;
	command: string;
	child: ChildProcess;
	/** What the shell wrote to fd 3: its final working directory. */
	reportedCwd: string;
	state: TaskState;
	exitCode: number | null;
	stdout: string;
	stderr: string;
	truncated: boolean;
	cwd: string;
	startedAt: number;
	endedAt: number | null;
	done: Promise<void>;
	timer: NodeJS.Timeout | undefined;
	killTimer: NodeJS.Timeout | undefined;
	/** The final state to record once the process is gone. */
	ending: "killed" | "timed_out" | undefined;
}

interface Launch {
	label: string;
	file: string;
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	timeoutMs: number;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_PROCESS_TIMEOUT_MS = 60 * 60 * 1000;

/**
 * Runs shell commands and programs as tasks that belong to the daemon, not to
 * a connection.
 *
 * A caller starts a task, then reads its output by task id and offset. A
 * dropped connection does not affect the task.
 */
export class TaskManager {
	private readonly tasks = new Map<string, Task>();
	private readonly shell: string;
	private readonly maxRunning: number;
	private readonly maxOutputChars: number;
	private readonly maxFinished: number;
	private readonly retainMs: number;
	private readonly killGraceMs: number;

	constructor(options: TaskManagerOptions = {}) {
		this.shell = options.shell ?? "bash";
		this.maxRunning = options.maxRunning ?? 8;
		this.maxOutputChars = options.maxOutputChars ?? 2_000_000;
		this.maxFinished = options.maxFinished ?? 200;
		this.retainMs = options.retainMs ?? 24 * 60 * 60 * 1000;
		this.killGraceMs = options.killGraceMs ?? 2000;
	}

	/** Start a shell command. Throws TaskLimitError when too many tasks are running. */
	start(options: StartTaskOptions): TaskSnapshot {
		// Report the shell's final directory on fd 3 from an EXIT trap, so a caller
		// can keep `cd` working across commands. The trap also runs when the
		// command calls `exit`, leaves the exit status alone, and keeps the report
		// out of stdout.
		const wrapped = `trap '{ printf "%s" "$PWD" >&3; } 2>/dev/null' EXIT\n${options.command}`;
		return this.launch({
			label: options.command,
			file: this.shell,
			args: ["-c", wrapped],
			cwd: options.cwd,
			env: { ...process.env, GIT_PAGER: "cat", PAGER: "cat", TERM: "dumb" },
			timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
		});
	}

	/**
	 * Start a program with an explicit argument list. Nothing is interpreted by
	 * a shell, so text placed in an argument cannot run commands.
	 */
	startProcess(options: StartProcessOptions): TaskSnapshot {
		const [file, ...args] = options.argv;
		if (file === undefined || file.length === 0) throw new Error("argv needs a program to run.");
		return this.launch({
			label: options.label,
			file,
			args,
			cwd: options.cwd,
			env: { ...process.env, ...options.env },
			timeoutMs: options.timeoutMs ?? DEFAULT_PROCESS_TIMEOUT_MS,
		});
	}

	/** Resolve when the task ends or after waitMs, whichever comes first. */
	async wait(id: string, waitMs: number): Promise<void> {
		const task = this.tasks.get(id);
		if (task?.state !== "running" || waitMs <= 0) return;
		let timer: NodeJS.Timeout | undefined;
		const timeout = new Promise<void>((resolve) => {
			timer = setTimeout(resolve, waitMs);
		});
		await Promise.race([task.done, timeout]);
		clearTimeout(timer);
	}

	/** The task's state and its output since the given offsets, or undefined if unknown. */
	snapshot(id: string, offsets: OutputOffsets = {}): TaskSnapshot | undefined {
		const task = this.tasks.get(id);
		return task ? this.toSnapshot(task, offsets) : undefined;
	}

	/** Ask a running task to stop. Returns false when the id is unknown. */
	kill(id: string): boolean {
		const task = this.tasks.get(id);
		if (!task) return false;
		this.terminate(task, "killed");
		return true;
	}

	list(): TaskSummary[] {
		return [...this.tasks.values()].map((task) => ({
			id: task.id,
			command: task.command,
			state: task.state,
			exitCode: task.exitCode,
			startedAt: task.startedAt,
			endedAt: task.endedAt,
		}));
	}

	/** Kill every running task at once. For shutdown. */
	dispose(): void {
		for (const task of this.tasks.values()) {
			if (task.state !== "running") continue;
			task.ending = "killed";
			clearTimeout(task.timer);
			clearTimeout(task.killTimer);
			this.signal(task, "SIGKILL");
		}
	}

	private launch(launch: Launch): TaskSnapshot {
		this.evict();
		const running = [...this.tasks.values()].filter((task) => task.state === "running").length;
		if (running >= this.maxRunning) {
			throw new TaskLimitError(`${running} tasks are already running (limit ${this.maxRunning}).`);
		}

		const child = spawn(launch.file, launch.args, {
			cwd: launch.cwd,
			env: launch.env,
			// Own process group, so a kill reaches the task's children too.
			detached: true,
			stdio: ["ignore", "pipe", "pipe", "pipe"],
		});

		let finish: () => void = () => {};
		const done = new Promise<void>((resolve) => {
			finish = resolve;
		});
		const task: Task = {
			id: randomBytes(6).toString("hex"),
			command: launch.label,
			child,
			reportedCwd: "",
			state: "running",
			exitCode: null,
			stdout: "",
			stderr: "",
			truncated: false,
			cwd: launch.cwd,
			startedAt: Date.now(),
			endedAt: null,
			done,
			timer: undefined,
			killTimer: undefined,
			ending: undefined,
		};
		this.tasks.set(task.id, task);

		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => {
			task.stdout = this.append(task, task.stdout, chunk);
		});
		child.stderr?.on("data", (chunk: string) => {
			task.stderr = this.append(task, task.stderr, chunk);
		});
		const report = child.stdio[3];
		if (report instanceof Readable) {
			report.on("data", (chunk: Buffer) => {
				task.reportedCwd += chunk.toString("utf8");
			});
		}

		const settle = (code: number | null): void => {
			if (task.state !== "running") return;
			clearTimeout(task.timer);
			clearTimeout(task.killTimer);
			if (task.reportedCwd) task.cwd = task.reportedCwd;
			task.state = task.ending ?? "exited";
			task.exitCode = code;
			task.endedAt = Date.now();
			finish();
		};
		child.on("error", (error) => {
			task.stderr = this.append(task, task.stderr, `Failed to run command: ${error.message}`);
			settle(null);
		});
		child.on("close", (code) => settle(code));

		task.timer = setTimeout(() => this.terminate(task, "timed_out"), launch.timeoutMs);
		return this.toSnapshot(task, {});
	}

	private append(task: Task, current: string, chunk: string): string {
		const room = this.maxOutputChars - current.length;
		if (chunk.length <= room) return current + chunk;
		task.truncated = true;
		return room > 0 ? current + chunk.slice(0, room) : current;
	}

	private signal(task: Task, signal: NodeJS.Signals): void {
		const pid = task.child.pid;
		if (pid === undefined) return;
		try {
			process.kill(-pid, signal);
		} catch {
			// The group is already gone, or was never created.
			task.child.kill(signal);
		}
	}

	private terminate(task: Task, ending: "killed" | "timed_out"): void {
		if (task.state !== "running" || task.ending !== undefined) return;
		task.ending = ending;
		this.signal(task, "SIGTERM");
		task.killTimer = setTimeout(() => this.signal(task, "SIGKILL"), this.killGraceMs);
	}

	private toSnapshot(task: Task, offsets: OutputOffsets): TaskSnapshot {
		const stdoutOffset = Math.min(Math.max(0, offsets.stdoutOffset ?? 0), task.stdout.length);
		const stderrOffset = Math.min(Math.max(0, offsets.stderrOffset ?? 0), task.stderr.length);
		return {
			id: task.id,
			command: task.command,
			state: task.state,
			exitCode: task.exitCode,
			timedOut: task.state === "timed_out",
			stdout: task.stdout.slice(stdoutOffset),
			stderr: task.stderr.slice(stderrOffset),
			nextStdoutOffset: task.stdout.length,
			nextStderrOffset: task.stderr.length,
			truncated: task.truncated,
			cwd: task.cwd,
			startedAt: task.startedAt,
			endedAt: task.endedAt,
		};
	}

	/** Drop finished tasks that are too old, then the oldest beyond the cap. */
	private evict(): void {
		const now = Date.now();
		const finished = [...this.tasks.values()]
			.filter((task) => task.endedAt !== null)
			.sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0));
		const excess = Math.max(0, finished.length - this.maxFinished);
		finished.forEach((task, index) => {
			if (index < excess || now - (task.endedAt ?? now) > this.retainMs) this.tasks.delete(task.id);
		});
	}
}
