import { existsSync, readFileSync } from "node:fs";

/** Where the caller's prompt goes in an agent's argument list. */
export const PROMPT_PLACEHOLDER = "{prompt}";
export const MAX_PROMPT_CHARS = 100_000;
const AGENT_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** A program this node can start for a caller, such as a coding agent CLI. */
export interface AgentDefinition {
	name: string;
	/** Program, then its arguments. At least one argument contains the placeholder. */
	command: string[];
	description: string;
	timeoutMs?: number;
}

/** The agents file exists but cannot be used. */
export class AgentConfigError extends Error {}

function parseAgent(name: string, value: unknown): AgentDefinition {
	if (!AGENT_NAME.test(name)) {
		throw new AgentConfigError(`Agent name "${name}" must be lowercase letters, digits, "-" or "_".`);
	}
	if (typeof value !== "object" || value === null) throw new AgentConfigError(`Agent "${name}" must be an object.`);
	const entry = value as Record<string, unknown>;
	const command = entry.command;
	if (!Array.isArray(command) || command.length === 0 || !command.every((part) => typeof part === "string")) {
		throw new AgentConfigError(`Agent "${name}" needs "command": a non-empty list of strings.`);
	}
	const parts = command as string[];
	// The caller's text must never choose which program runs.
	if ((parts[0] ?? "").includes(PROMPT_PLACEHOLDER)) {
		throw new AgentConfigError(`Agent "${name}": the program name must not contain ${PROMPT_PLACEHOLDER}.`);
	}
	if (!parts.slice(1).some((part) => part.includes(PROMPT_PLACEHOLDER))) {
		throw new AgentConfigError(`Agent "${name}": one argument must contain ${PROMPT_PLACEHOLDER}.`);
	}
	if (entry.description !== undefined && typeof entry.description !== "string") {
		throw new AgentConfigError(`Agent "${name}": "description" must be a string.`);
	}
	if (entry.timeoutMs !== undefined && (typeof entry.timeoutMs !== "number" || !(entry.timeoutMs > 0))) {
		throw new AgentConfigError(`Agent "${name}": "timeoutMs" must be a positive number.`);
	}
	return {
		name,
		command: parts,
		description: typeof entry.description === "string" ? entry.description : "",
		timeoutMs: typeof entry.timeoutMs === "number" ? entry.timeoutMs : undefined,
	};
}

/** Parse the text of an agents file: `{"agents": {"name": {"command": [...]}}}`. */
export function parseAgents(text: string): AgentDefinition[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new AgentConfigError("The agents file is not valid JSON.");
	}
	const agents = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>).agents : undefined;
	if (typeof agents !== "object" || agents === null || Array.isArray(agents)) {
		throw new AgentConfigError('The agents file needs an "agents" object.');
	}
	return Object.entries(agents).map(([name, value]) => parseAgent(name, value));
}

/** The agents this node offers, or none when the file does not exist. */
export function loadAgents(path: string): AgentDefinition[] {
	if (!existsSync(path)) return [];
	return parseAgents(readFileSync(path, "utf8"));
}

/** The argument list for one run. The prompt is inserted as text and never parsed. */
export function buildArgv(agent: AgentDefinition, prompt: string): string[] {
	return agent.command.map((part) => part.split(PROMPT_PLACEHOLDER).join(prompt));
}
