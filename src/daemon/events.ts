import type { Scope } from "./tokens.ts";

export type EventKind = "info" | "tool" | "task" | "agent" | "auth" | "other";

export interface EventCaller {
	id: string;
	name: string;
	scope: Scope;
}

export interface EventRecord {
	id: number;
	timestamp: number;
	durationMs: number;
	method: string;
	path: string;
	status: number;
	kind: EventKind;
	action: string;
	address: string;
	caller: EventCaller | null;
	request?: unknown;
	response?: unknown;
}

export interface EventLogOptions {
	/** Maximum number of recent events kept in memory. */
	maxEntries?: number;
	/** Maximum string length preserved inside recorded request/response payloads. */
	maxStringChars?: number;
}

const DEFAULT_MAX_ENTRIES = 500;
const DEFAULT_MAX_STRING_CHARS = 32_000;
const MAX_DEPTH = 8;

function sanitizeValue(value: unknown, maxStringChars: number, depth: number): unknown {
	if (value === null || value === undefined) return value;
	if (typeof value === "string") {
		if (value.length <= maxStringChars) return value;
		const dropped = value.length - maxStringChars;
		return `${value.slice(0, maxStringChars)}\n... [truncated ${dropped} chars]`;
	}
	if (typeof value === "number" || typeof value === "boolean") return value;
	if (depth >= MAX_DEPTH) return "[max depth]";
	if (Array.isArray(value)) {
		return value.map((item) => sanitizeValue(item, maxStringChars, depth + 1));
	}
	if (typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
			out[key] = sanitizeValue(item, maxStringChars, depth + 1);
		}
		return out;
	}
	return String(value);
}

/**
 * Bounded, memory-only log of recent requests handled by a node.
 *
 * Nothing is written to disk. Entries are numbered sequentially so a live
 * viewer can poll with `after=<lastId>`.
 */
export class EventLog {
	private readonly maxEntries: number;
	private readonly maxStringChars: number;
	private readonly entries: EventRecord[] = [];
	private nextId = 1;

	constructor(options: EventLogOptions = {}) {
		this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_ENTRIES);
		this.maxStringChars = Math.max(256, options.maxStringChars ?? DEFAULT_MAX_STRING_CHARS);
	}

	get latestId(): number {
		return this.nextId - 1;
	}

	record(input: Omit<EventRecord, "id">): EventRecord {
		const entry: EventRecord = {
			...input,
			id: this.nextId++,
			request: input.request === undefined ? undefined : sanitizeValue(input.request, this.maxStringChars, 0),
			response: input.response === undefined ? undefined : sanitizeValue(input.response, this.maxStringChars, 0),
		};
		this.entries.push(entry);
		if (this.entries.length > this.maxEntries) {
			this.entries.splice(0, this.entries.length - this.maxEntries);
		}
		return entry;
	}

	list(options: { after?: number; limit?: number } = {}): EventRecord[] {
		const after = options.after ?? 0;
		const filtered = after > 0 ? this.entries.filter((entry) => entry.id > after) : this.entries.slice();
		if (options.limit !== undefined && options.limit > 0 && filtered.length > options.limit) {
			return filtered.slice(filtered.length - options.limit);
		}
		return filtered;
	}

	clear(): void {
		this.entries.length = 0;
	}
}
