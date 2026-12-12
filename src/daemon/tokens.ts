import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Scopes from least to most privileged. Each one includes those before it. */
export const SCOPES = ["read", "write", "exec", "admin"] as const;
export type Scope = (typeof SCOPES)[number];

export const DEFAULT_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const MAX_TOKEN_TTL_MS = 365 * 24 * 60 * 60 * 1000;
const TOKEN_PREFIX = "ra_";

export function isScope(value: unknown): value is Scope {
	return typeof value === "string" && (SCOPES as readonly string[]).includes(value);
}

/** Whether a token with `granted` may do something that needs `needed`. */
export function scopeAllows(granted: Scope, needed: Scope): boolean {
	return SCOPES.indexOf(granted) >= SCOPES.indexOf(needed);
}

/** What the server keeps about a token. The token itself is never stored. */
export interface TokenRecord {
	id: string;
	name: string;
	scope: Scope;
	/** SHA-256 of the token, hex. */
	hash: string;
	createdAt: number;
	expiresAt: number;
}

export interface CreateTokenOptions {
	name: string;
	scope: Scope;
	ttlMs?: number;
}

export interface CreatedToken {
	/** Shown once to the operator. */
	token: string;
	record: TokenRecord;
}

function digest(token: string): Buffer {
	return createHash("sha256").update(token, "utf8").digest();
}

function isRecord(value: unknown): value is TokenRecord {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as Record<string, unknown>;
	return (
		typeof candidate.id === "string" &&
		typeof candidate.name === "string" &&
		isScope(candidate.scope) &&
		typeof candidate.hash === "string" &&
		typeof candidate.createdAt === "number" &&
		typeof candidate.expiresAt === "number"
	);
}

/**
 * Tokens on disk, as hashes, in one JSON file readable only by its owner.
 *
 * The file is re-read whenever it changes, so a revocation made by another
 * process takes effect on the next check without a restart.
 */
export class TokenStore {
	private readonly path: string;
	private records: TokenRecord[] = [];
	private fingerprint = "";

	constructor(path: string) {
		this.path = path;
		this.reload();
	}

	create(options: CreateTokenOptions, now: number = Date.now()): CreatedToken {
		this.reload();
		const token = TOKEN_PREFIX + randomBytes(32).toString("base64url");
		const ttlMs = Math.min(Math.max(1, options.ttlMs ?? DEFAULT_TOKEN_TTL_MS), MAX_TOKEN_TTL_MS);
		const record: TokenRecord = {
			id: randomBytes(4).toString("hex"),
			name: options.name,
			scope: options.scope,
			hash: digest(token).toString("hex"),
			createdAt: now,
			expiresAt: now + ttlMs,
		};
		this.records.push(record);
		this.save();
		return { token, record };
	}

	/** The record for a valid, unexpired token, or undefined. */
	verify(token: string, now: number = Date.now()): TokenRecord | undefined {
		this.reload();
		const presented = digest(token);
		let match: TokenRecord | undefined;
		// Compare against every record so timing does not depend on which matched.
		for (const record of this.records) {
			const stored = Buffer.from(record.hash, "hex");
			if (stored.length === presented.length && timingSafeEqual(stored, presented)) match = record;
		}
		if (!match || match.expiresAt <= now) return undefined;
		return match;
	}

	/** Remove a token by id. Returns false when the id is unknown. */
	revoke(id: string): boolean {
		this.reload();
		const remaining = this.records.filter((record) => record.id !== id);
		if (remaining.length === this.records.length) return false;
		this.records = remaining;
		this.save();
		return true;
	}

	list(): TokenRecord[] {
		this.reload();
		return [...this.records];
	}

	private stamp(): string {
		try {
			const info = statSync(this.path);
			return `${info.mtimeMs}:${info.size}`;
		} catch {
			return "";
		}
	}

	private reload(): void {
		const stamp = this.stamp();
		if (stamp === this.fingerprint) return;
		this.fingerprint = stamp;
		if (stamp === "") {
			this.records = [];
			return;
		}
		const parsed: unknown = JSON.parse(readFileSync(this.path, "utf8"));
		const list = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>).tokens : undefined;
		this.records = Array.isArray(list) ? list.filter(isRecord) : [];
	}

	private save(): void {
		mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
		const temporary = `${this.path}.${randomBytes(6).toString("hex")}.tmp`;
		writeFileSync(temporary, `${JSON.stringify({ tokens: this.records }, null, "\t")}\n`, { mode: 0o600 });
		renameSync(temporary, this.path);
		this.fingerprint = this.stamp();
	}
}
