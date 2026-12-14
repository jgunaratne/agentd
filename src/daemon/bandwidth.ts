/** Each window keeps this many slots: a minute of seconds, an hour of minutes. */
const SLOT_COUNT = 60;

export interface BandwidthSlots {
	/** Bytes received in each slot, oldest first. The last slot is still filling. */
	received: number[];
	/** Bytes sent in each slot, in the same order. */
	sent: number[];
}

export interface BandwidthSnapshot {
	/** Bytes received since the node started. */
	receivedBytes: number;
	/** Bytes sent since the node started. */
	sentBytes: number;
	/** The last minute, one slot per second. */
	perSecond: BandwidthSlots;
	/** The last hour, one slot per minute. */
	perMinute: BandwidthSlots;
}

/** A row of equal time slots that follows the clock: the oldest slot leaves as a new one starts. */
class SlotWindow {
	private readonly slotMs: number;
	private readonly received: number[] = new Array<number>(SLOT_COUNT).fill(0);
	private readonly sent: number[] = new Array<number>(SLOT_COUNT).fill(0);
	/** The slot that is filling, counted in slot lengths since 1970. */
	private current: number | undefined;

	constructor(slotMs: number) {
		this.slotMs = slotMs;
	}

	add(now: number, received: number, sent: number): void {
		this.moveTo(now);
		const last = SLOT_COUNT - 1;
		this.received[last] = (this.received[last] ?? 0) + received;
		this.sent[last] = (this.sent[last] ?? 0) + sent;
	}

	read(now: number): BandwidthSlots {
		this.moveTo(now);
		return { received: [...this.received], sent: [...this.sent] };
	}

	private moveTo(now: number): void {
		const slot = Math.floor(now / this.slotMs);
		if (this.current === undefined) this.current = slot;
		// A clock that was set back keeps filling the current slot.
		const passed = Math.min(slot - this.current, SLOT_COUNT);
		for (let step = 0; step < passed; step++) {
			this.received.shift();
			this.received.push(0);
			this.sent.shift();
			this.sent.push(0);
		}
		if (passed > 0) this.current = slot;
	}
}

/**
 * Counts the bytes a node receives and sends, for the debug view.
 *
 * It keeps two running totals, sixty one-second slots and sixty one-minute
 * slots, all in memory. It holds counts only, never what was transferred.
 */
export class BandwidthMeter {
	private receivedBytes = 0;
	private sentBytes = 0;
	private readonly seconds = new SlotWindow(1000);
	private readonly minutes = new SlotWindow(60_000);

	/** Adds bytes received and sent at `now`. A count that is not a positive number adds nothing. */
	record(received: number, sent: number, now: number = Date.now()): void {
		const receivedBytes = countOf(received);
		const sentBytes = countOf(sent);
		this.receivedBytes += receivedBytes;
		this.sentBytes += sentBytes;
		this.seconds.add(now, receivedBytes, sentBytes);
		this.minutes.add(now, receivedBytes, sentBytes);
	}

	snapshot(now: number = Date.now()): BandwidthSnapshot {
		return {
			receivedBytes: this.receivedBytes,
			sentBytes: this.sentBytes,
			perSecond: this.seconds.read(now),
			perMinute: this.minutes.read(now),
		};
	}
}

function countOf(value: number): number {
	return Number.isFinite(value) && value > 0 ? value : 0;
}
