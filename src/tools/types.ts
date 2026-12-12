/** Minimal JSON Schema shape used to describe tool arguments. */
export interface JsonSchema {
	type: "object";
	properties: Record<string, { type: string; description: string }>;
	required?: string[];
}

/** Text returned to the model. */
export interface TextContent {
	type: "text";
	text: string;
}

/** An image returned to the model as base64 data. */
export interface ImageContent {
	type: "image";
	data: string;
	mimeType: string;
}

export type ToolContent = TextContent | ImageContent;

/**
 * Decides whether a tool may touch a path. Returns the refusal to show the
 * caller, or undefined to allow it.
 */
export type PathGuard = (absolutePath: string) => Promise<string | undefined>;

/** Runtime context handed to a tool during execution. */
export interface ToolContext {
	/** Directory that relative paths resolve against. */
	cwd: string;
	/** Aborted when the caller gives up on the call. */
	signal: AbortSignal;
	/** Consulted before a tool reads or changes a file. */
	guard?: PathGuard;
}

/** What a tool returns. A plain string is text content. */
export interface ToolOutput {
	content: string | ToolContent[];
	isError?: boolean;
	/** Structured data for the caller's UI; never sent to the model. */
	details?: Record<string, unknown>;
}

/** Least privilege a caller needs before the server runs a tool. */
export type ToolScope = "read" | "write" | "exec";

export interface ToolDefinition<Args = Record<string, unknown>> {
	name: string;
	description: string;
	parameters: JsonSchema;
	scope: ToolScope;
	execute(args: Args, context: ToolContext): Promise<ToolOutput>;
}
