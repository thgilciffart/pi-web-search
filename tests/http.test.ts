import { afterEach, describe, expect, test } from "bun:test";
import { getEventListeners } from "node:events";
import { fetchJson, parseRetryAfterMs } from "../src/providers/http.js";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

describe("JSON HTTP requests", () => {
	test("does not fetch when the caller has already aborted", async () => {
		let calls = 0;
		globalThis.fetch = (async () => { calls++; return new Response('{"ok":true}'); }) as typeof fetch;
		const controller = new AbortController();
		controller.abort();
		await expect(fetchJson("test", { url: "https://example.test", signal: controller.signal })).rejects.toThrow("request aborted");
		expect(calls).toBe(0);
	});

	test("surfaces non-retryable errors without another request", async () => {
		let calls = 0;
		globalThis.fetch = (async () => {
			calls++;
			return new Response('{"message":"invalid key"}', { status: 401 });
		}) as typeof fetch;
		await expect(fetchJson("test", { url: "https://example.test" })).rejects.toMatchObject({
			provider: "test", status: 401, message: expect.stringContaining("invalid key"),
		});
		expect(calls).toBe(1);
	});

	test("releases the failed response before retrying and cleans up listeners", async () => {
		let calls = 0;
		let cancelled = false;
		const controller = new AbortController();
		globalThis.fetch = (async () => {
			if (++calls === 1) return new Response(new ReadableStream({
				cancel() { cancelled = true; },
			}), { status: 503 });
			expect(cancelled).toBe(true);
			return new Response('{"ok":true}');
		}) as typeof fetch;
		expect(await fetchJson("test", { url: "https://example.test", signal: controller.signal })).toEqual({ ok: true });
		expect(calls).toBe(2);
		expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
	});

	test("preserves the final HTTP status and error after retries fail", async () => {
		let calls = 0;
		globalThis.fetch = (async () => {
			calls++;
			return new Response("upstream unavailable", { status: 503 });
		}) as typeof fetch;
		await expect(fetchJson("test", { url: "https://example.test" })).rejects.toMatchObject({
			status: 503, message: expect.stringContaining("upstream unavailable"),
		});
		expect(calls).toBe(2);
	});

	test("aborts promptly during retry backoff without sending another request", async () => {
		let calls = 0;
		const controller = new AbortController();
		globalThis.fetch = (async () => {
			calls++;
			return new Response("retry", { status: 429 });
		}) as typeof fetch;
		const pending = fetchJson("test", { url: "https://example.test", signal: controller.signal });
		const timer = setTimeout(() => controller.abort(), 20);
		try {
			await expect(pending).rejects.toThrow("request aborted");
			expect(calls).toBe(1);
			expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
		} finally {
			clearTimeout(timer);
		}
	}, 700);

	test("retries: 0 performs a single attempt without retrying 503 or 429", async () => {
		for (const status of [503, 429]) {
			let calls = 0;
			globalThis.fetch = (async () => {
				calls++;
				return new Response("busy", { status });
			}) as typeof fetch;
			await expect(fetchJson("test", { url: "https://example.test", retries: 0 })).rejects.toMatchObject({
				provider: "test",
				status,
			});
			expect(calls).toBe(1);
		}
	});

	test("honors a short Retry-After header with the minimum retry delay", async () => {
		let calls = 0;
		globalThis.fetch = (async () => {
			calls++;
			if (calls === 1) return new Response("slow down", { status: 429, headers: { "Retry-After": "0" } });
			return new Response('{"ok":true}');
		}) as typeof fetch;
		const started = Date.now();
		expect(await fetchJson("test", { url: "https://example.test" })).toEqual({ ok: true });
		const elapsed = Date.now() - started;
		expect(calls).toBe(2);
		// "0" is clamped up to the 200 ms minimum retry delay.
		expect(elapsed).toBeGreaterThanOrEqual(150);
		expect(elapsed).toBeLessThan(2_000);
	});

	test("honors a one-second Retry-After header before retrying", async () => {
		let calls = 0;
		globalThis.fetch = (async () => {
			calls++;
			if (calls === 1) return new Response("slow down", { status: 503, headers: { "Retry-After": "1" } });
			return new Response('{"ok":true}');
		}) as typeof fetch;
		const started = Date.now();
		expect(await fetchJson("test", { url: "https://example.test" })).toEqual({ ok: true });
		const elapsed = Date.now() - started;
		expect(calls).toBe(2);
		expect(elapsed).toBeGreaterThanOrEqual(900);
		expect(elapsed).toBeLessThan(3_000);
	}, 3_000);

	test("long Retry-After fails over immediately without sleeping or retrying", async () => {
		let calls = 0;
		globalThis.fetch = (async () => {
			calls++;
			return new Response(JSON.stringify({ message: "backend overloaded" }), {
				status: 503,
				headers: { "Retry-After": "60" },
			});
		}) as typeof fetch;
		const started = Date.now();
		await expect(fetchJson("test", { url: "https://example.test" })).rejects.toMatchObject({
			provider: "test",
			status: 503,
			retryAfterMs: 60_000,
			message: expect.stringContaining("backend overloaded"),
		});
		const elapsed = Date.now() - started;
		expect(calls).toBe(1);
		expect(elapsed).toBeLessThan(1_000);
	});

	test("recognizes timeout cancellation even when fetch throws a different error type", async () => {
		let calls = 0;
		globalThis.fetch = ((_url, init) => {
			calls++;
			return new Promise((_resolve, reject) => {
				init!.signal!.addEventListener("abort", () => reject(new TypeError("fetch cancelled")), { once: true });
			});
		}) as typeof fetch;
		await expect(fetchJson("test", { url: "https://example.test", timeoutMs: 10 })).rejects.toThrow("request timed out after 10 ms");
		expect(calls).toBe(1);
	});
});

describe("parseRetryAfterMs", () => {
	test("parses integer delay-seconds", () => {
		expect(parseRetryAfterMs("0")).toBe(0);
		expect(parseRetryAfterMs("5")).toBe(5_000);
		expect(parseRetryAfterMs(" 3 ")).toBe(3_000);
	});

	test("parses future and past HTTP-date values", () => {
		const future = new Date(Date.now() + 5_000).toUTCString();
		const futureMs = parseRetryAfterMs(future);
		expect(futureMs).toBeDefined();
		expect(futureMs!).toBeGreaterThan(0);
		expect(futureMs!).toBeLessThanOrEqual(5_000);

		const past = new Date(Date.now() - 5_000).toUTCString();
		expect(parseRetryAfterMs(past)).toBe(0);
	});

	test("returns undefined for missing or invalid headers", () => {
		expect(parseRetryAfterMs(undefined)).toBeUndefined();
		expect(parseRetryAfterMs(null)).toBeUndefined();
		expect(parseRetryAfterMs("")).toBeUndefined();
		expect(parseRetryAfterMs("   ")).toBeUndefined();
		expect(parseRetryAfterMs("not-a-date")).toBeUndefined();
	});
});
