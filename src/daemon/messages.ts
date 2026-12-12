export const MAX_MESSAGE_CHARS = 10_000;
const DEFAULT_MAX_ENTRIES = 500;

/** A note that agents and people on any node can read. */
export interface Message {
	/** Position in this node's log. Each node numbers its own copy. */
	id: number;
	timestamp: number;
	/** Name of the node the message was posted on. */
	node: string;
	/** Name of the token that posted it. */
	from: string;
	text: string;
}

/**
 * A bounded, memory-only log of messages. A node relays what is posted on it
 * to its peers, so every node ends up with the same messages, each in its own
 * order of arrival.
 */
export class MessageLog {
	private readonly maxEntries: number;
	private readonly entries: Message[] = [];
	private nextId = 1;

	constructor(maxEntries: number = DEFAULT_MAX_ENTRIES) {
		this.maxEntries = Math.max(1, maxEntries);
	}

	get latestId(): number {
		return this.nextId - 1;
	}

	post(input: { node: string; from: string; text: string; timestamp?: number }): Message {
		const message: Message = {
			id: this.nextId++,
			timestamp: input.timestamp ?? Date.now(),
			node: input.node,
			from: input.from,
			text: input.text,
		};
		this.entries.push(message);
		if (this.entries.length > this.maxEntries) this.entries.splice(0, this.entries.length - this.maxEntries);
		return message;
	}

	/** Messages with an id greater than `after`, oldest first. */
	list(after = 0): Message[] {
		return this.entries.filter((message) => message.id > after);
	}
}
