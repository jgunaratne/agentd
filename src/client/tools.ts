import { type JsonSchema, type ToolOutput, truncateOutput } from "../tools/index.ts";
import type { AgentdClient } from "./client.ts";

const DEFAULT_BASH_TIMEOUT_MS = 120_000;
const MAX_BASH_TIMEOUT_MS = 600_000;

export interface RemoteToolContext {
	/** Aborting stops the call; a running command is killed on the node. */
	signal?: AbortSignal;
}

/** A tool that an agent on this machine calls and a node executes. */
export interface RemoteTool {
	name: string;
	description: string;
	parameters: JsonSchema;
	execute(args: Record<string, unknown>, context?: RemoteToolContext): Promise<ToolOutput>;
}

export interface RemoteToolsOptions {
	/** Directory on the node for relative paths and for the first command. */
	cwd?: string;
}

/**
 * Build the node's tools for an agent loop on this machine.
 *
 * Names, arguments and result text match jtui's local tools, so an agent can
 * use them without a prompt change. `bash` is one blocking call whose working
 * directory persists between calls, although the command runs as a task on
 * the node and is polled over short requests.
 */
export async function createRemoteTools(client: AgentdClient, options: RemoteToolsOptions = {}): Promise<RemoteTool[]> {
	const info = await client.info();
	let shellCwd = options.cwd;

	async function bash(args: Record<string, unknown>, context?: RemoteToolContext): Promise<ToolOutput> {
		const command = args.command;
		if (typeof command !== "string" || command.length === 0) {
			return { content: "Missing required argument(s): command", isError: true };
		}
		const requested = typeof args.timeout_ms === "number" ? args.timeout_ms : DEFAULT_BASH_TIMEOUT_MS;
		const timeoutMs = Math.min(Math.max(1, requested), MAX_BASH_TIMEOUT_MS);
		const result = await client.run(command, { cwd: shellCwd, timeoutMs }, { signal: context?.signal });
		shellCwd = result.cwd;

		if (result.state === "killed") return { content: "Command was interrupted by the user.", isError: true };
		if (result.timedOut) {
			return {
				content: truncateOutput(`Command timed out after ${timeoutMs}ms.\n${result.stdout}${result.stderr}`),
				isError: true,
			};
		}
		const sections: string[] = [];
		if (result.stdout.trim()) sections.push(result.stdout.trimEnd());
		if (result.stderr.trim()) sections.push(`stderr:\n${result.stderr.trimEnd()}`);
		if (result.exitCode !== 0) sections.push(`Exit code: ${result.exitCode}`);
		return {
			content: truncateOutput(sections.join("\n\n") || "(no output)"),
			isError: result.exitCode !== 0,
			details: { exitCode: result.exitCode, cwd: result.cwd },
		};
	}

	return info.tools.map((tool) => ({
		name: tool.name,
		description: tool.description,
		parameters: tool.parameters,
		execute: (args, context) =>
			tool.name === "bash" ? bash(args, context) : client.tool(tool.name, args, options.cwd, context?.signal),
	}));
}
