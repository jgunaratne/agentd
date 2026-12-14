import { describe, expect, it } from "vitest";
import { BandwidthMeter } from "../src/daemon/bandwidth.ts";

/** Noon on a whole minute, so that the slot arithmetic below is easy to follow. */
const NOON = Date.UTC(2026, 0, 1, 12, 0, 0);
const SECOND = 1000;
const MINUTE = 60 * SECOND;

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

describe("BandwidthMeter", () => {
	it("starts with empty totals and sixty empty slots in each window", () => {
		const snapshot = new BandwidthMeter().snapshot(NOON);
		expect(snapshot.receivedBytes).toBe(0);
		expect(snapshot.sentBytes).toBe(0);
		for (const slots of [snapshot.perSecond, snapshot.perMinute]) {
			expect(slots.received).toEqual(new Array(60).fill(0));
			expect(slots.sent).toEqual(new Array(60).fill(0));
		}
	});

	it("adds bytes to the totals and to the slots that are filling", () => {
		const meter = new BandwidthMeter();
		meter.record(100, 1000, NOON);
		meter.record(20, 300, NOON + 400);
		meter.record(5, 70, NOON + 2 * SECOND);
		const snapshot = meter.snapshot(NOON + 2 * SECOND + 500);
		expect(snapshot.receivedBytes).toBe(125);
		expect(snapshot.sentBytes).toBe(1370);
		expect(snapshot.perSecond.received.slice(-3)).toEqual([120, 0, 5]);
		expect(snapshot.perSecond.sent.slice(-3)).toEqual([1300, 0, 70]);
		expect(snapshot.perMinute.received.slice(-2)).toEqual([0, 125]);
		expect(snapshot.perMinute.sent.slice(-2)).toEqual([0, 1370]);
	});

	it("moves bytes back through each window and drops them at its end, keeping the totals", () => {
		const meter = new BandwidthMeter();
		meter.record(10, 20, NOON);
		// 59 seconds on, the bytes are in the oldest second.
		const stillThere = meter.snapshot(NOON + 59 * SECOND);
		expect(stillThere.perSecond.received[0]).toBe(10);
		expect(sum(stillThere.perSecond.received)).toBe(10);
		// A second later they have left the last minute, and belong to the minute before this one.
		const minuteLater = meter.snapshot(NOON + MINUTE);
		expect(sum(minuteLater.perSecond.received)).toBe(0);
		expect(sum(minuteLater.perSecond.sent)).toBe(0);
		expect(minuteLater.perMinute.received.slice(-2)).toEqual([10, 0]);
		expect(minuteLater.perMinute.sent.slice(-2)).toEqual([20, 0]);
		// After an hour they are in no window, but still in the totals.
		const hourLater = meter.snapshot(NOON + 60 * MINUTE);
		expect(sum(hourLater.perMinute.received)).toBe(0);
		expect(sum(hourLater.perMinute.sent)).toBe(0);
		expect(hourLater.receivedBytes).toBe(10);
		expect(hourLater.sentBytes).toBe(20);
	});

	it("keeps filling the current slot when the clock is set back", () => {
		const meter = new BandwidthMeter();
		meter.record(1, 1, NOON + 10 * SECOND);
		meter.record(2, 2, NOON);
		const snapshot = meter.snapshot(NOON + 10 * SECOND);
		expect(snapshot.perSecond.received.slice(-2)).toEqual([0, 3]);
		expect(sum(snapshot.perSecond.received)).toBe(3);
	});

	it("adds nothing for a count that is not a positive number", () => {
		const meter = new BandwidthMeter();
		meter.record(Number.NaN, -5, NOON);
		meter.record(Number.POSITIVE_INFINITY, 7, NOON);
		const snapshot = meter.snapshot(NOON);
		expect(snapshot.receivedBytes).toBe(0);
		expect(snapshot.sentBytes).toBe(7);
		expect(snapshot.perSecond.sent.at(-1)).toBe(7);
	});
});
