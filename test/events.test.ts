import { describe, expect, it } from "vitest";
import { EventLog } from "../src/daemon/events.ts";

describe("EventLog", () => {
	it("assigns sequential ids and bounds the buffer size", () => {
		const log = new EventLog({ maxEntries: 3 });
		for (let i = 0; i < 5; i++) {
			log.record({
				timestamp: 1000 + i,
				durationMs: i,
				method: "GET",
				path: `/v1/item/${i}`,
				status: 200,
				kind: "info",
				action: `item:${i}`,
				address: "127.0.0.1",
				caller: { id: "tok_1", name: "tester", scope: "read" },
			});
		}
		expect(log.latestId).toBe(5);
		expect(log.list().map((entry) => entry.id)).toEqual([3, 4, 5]);
		expect(log.list({ after: 3 }).map((entry) => entry.id)).toEqual([4, 5]);
		expect(log.list({ limit: 2 }).map((entry) => entry.id)).toEqual([4, 5]);
	});

	it("truncates oversized strings inside request and response payloads", () => {
		const log = new EventLog({ maxStringChars: 300 });
		const big = "x".repeat(1000);
		const entry = log.record({
			timestamp: 1,
			durationMs: 2,
			method: "POST",
			path: "/v1/tools/write",
			status: 200,
			kind: "tool",
			action: "tool:write",
			address: "127.0.0.1",
			caller: null,
			request: { args: { content: big } },
			response: { content: big },
		});
		const req = entry.request as { args: { content: string } };
		expect(req.args.content).toContain("truncated 700 chars");
		expect(req.args.content.length).toBeLessThan(400);
	});

	it("clears entries while preserving monotonic ids", () => {
		const log = new EventLog();
		log.record({
			timestamp: 1,
			durationMs: 1,
			method: "GET",
			path: "/v1/info",
			status: 200,
			kind: "info",
			action: "info",
			address: "127.0.0.1",
			caller: null,
		});
		log.clear();
		expect(log.list()).toEqual([]);
		expect(log.latestId).toBe(1);
		const next = log.record({
			timestamp: 2,
			durationMs: 1,
			method: "GET",
			path: "/v1/info",
			status: 200,
			kind: "info",
			action: "info",
			address: "127.0.0.1",
			caller: null,
		});
		expect(next.id).toBe(2);
	});
});
