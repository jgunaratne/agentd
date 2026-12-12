import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isScope, type Scope } from "./tokens.ts";

const PEER_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Another node this one can call. */
export interface Peer {
	name: string;
	/** Base URL of the peer, without a trailing slash. */
	url: string;
	/** A token that the peer issued to this node. */
	token: string;
	/** The scope of that token, as the peer reported it when the peer was added. */
	scope: Scope;
}

export function isPeerName(name: string): boolean {
	return PEER_NAME.test(name);
}

function isPeer(value: unknown): value is Peer {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as Record<string, unknown>;
	return (
		typeof candidate.name === "string" &&
		isPeerName(candidate.name) &&
		typeof candidate.url === "string" &&
		typeof candidate.token === "string" &&
		isScope(candidate.scope)
	);
}

/**
 * The peers a node knows, in one JSON file readable only by its owner. The
 * file holds tokens for other nodes, so it lives in the state directory, which
 * the file tools refuse to read.
 *
 * It is re-read whenever it changes, so a peer added from the command line is
 * known to a running node at once.
 */
export class PeerStore {
	private readonly path: string;
	private peers: Peer[] = [];
	private fingerprint = "";

	constructor(path: string) {
		this.path = path;
		this.reload();
	}

	list(): Peer[] {
		this.reload();
		return [...this.peers];
	}

	get(name: string): Peer | undefined {
		return this.list().find((peer) => peer.name === name);
	}

	/** Add a peer, replacing one with the same name. */
	add(peer: Peer): void {
		if (!isPeerName(peer.name))
			throw new Error(`Peer name "${peer.name}" must be lowercase letters, digits, "-" or "_".`);
		this.reload();
		const url = peer.url.replace(/\/+$/, "");
		this.peers = [...this.peers.filter((existing) => existing.name !== peer.name), { ...peer, url }];
		this.save();
	}

	/** Remove a peer by name. Returns false when the name is unknown. */
	remove(name: string): boolean {
		this.reload();
		const remaining = this.peers.filter((peer) => peer.name !== name);
		if (remaining.length === this.peers.length) return false;
		this.peers = remaining;
		this.save();
		return true;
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
			this.peers = [];
			return;
		}
		const parsed: unknown = JSON.parse(readFileSync(this.path, "utf8"));
		const list = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>).peers : undefined;
		this.peers = Array.isArray(list) ? list.filter(isPeer) : [];
	}

	private save(): void {
		mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
		const temporary = `${this.path}.${randomBytes(6).toString("hex")}.tmp`;
		writeFileSync(temporary, `${JSON.stringify({ peers: this.peers }, null, "\t")}\n`, { mode: 0o600 });
		renameSync(temporary, this.path);
		this.fingerprint = this.stamp();
	}
}
