import { describe, expect, it } from "vitest";
import { AgentConfigError, buildArgv, parseAgents } from "../src/daemon/agents.ts";

function fileWith(agents: unknown): string {
	return JSON.stringify({ agents });
}

describe("parseAgents", () => {
	it("reads a valid file", () => {
		const text = fileWith({
			jtui: { description: "Coding agent", command: ["jtui", "-p", "{prompt}"], timeoutMs: 1000 },
		});
		expect(parseAgents(text)).toEqual([
			{ name: "jtui", description: "Coding agent", command: ["jtui", "-p", "{prompt}"], timeoutMs: 1000 },
		]);
	});

	it("defaults the description to empty", () => {
		expect(parseAgents(fileWith({ a: { command: ["run", "{prompt}"] } }))[0]?.description).toBe("");
	});

	const invalid: [string, string][] = [
		["text that is not JSON", "{not json"],
		["a file without an agents object", "{}"],
		["agents given as a list", fileWith([])],
		["a name with spaces or capitals", fileWith({ "Bad Name": { command: ["run", "{prompt}"] } })],
		["an agent that is not an object", fileWith({ a: "run {prompt}" })],
		["an empty command", fileWith({ a: { command: [] } })],
		["a command with a non-string part", fileWith({ a: { command: ["run", 1, "{prompt}"] } })],
		["a command with no placeholder", fileWith({ a: { command: ["run", "-p"] } })],
		["a placeholder in the program name", fileWith({ a: { command: ["{prompt}", "{prompt}"] } })],
		["a description that is not a string", fileWith({ a: { command: ["run", "{prompt}"], description: 1 } })],
		["a timeout that is not positive", fileWith({ a: { command: ["run", "{prompt}"], timeoutMs: 0 } })],
	];

	it.each(invalid)("rejects %s", (_label, text) => {
		expect(() => parseAgents(text)).toThrow(AgentConfigError);
	});
});

describe("buildArgv", () => {
	it("inserts the prompt as text, including dollar patterns, in every placeholder", () => {
		const [agent] = parseAgents(fileWith({ a: { command: ["run", "--task={prompt}", "{prompt}"] } }));
		if (!agent) throw new Error("the agent did not parse");
		expect(buildArgv(agent, "$& $1 `x`")).toEqual(["run", "--task=$& $1 `x`", "$& $1 `x`"]);
	});
});
