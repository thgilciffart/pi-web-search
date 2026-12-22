import { describe, expect, test } from "bun:test";
import { setTimeout as delay } from "node:timers/promises";
import { createSearchEngine, type SearchContext } from "../src/search-engine.js";
import type { ProviderName } from "../src/providers/index.js";
import {
	ProviderError,
	type ProviderUsage,
	type SearchProvider,
	type SearchQuery,
	type WebResult,
} from "../src/providers/types.js";

function result(url: string, title = url): WebResult {
	return { title, url, snippet: `snippet for ${url}` };
}

function fakeProvider(
	name: string,
	searchImpl: (query: SearchQuery, signal?: AbortSignal) => Promise<WebResult[]>,
	extra: Partial<SearchProvider> = {},
): SearchProvider {
	return {
		name,
		label: name,
		envVars: [],
		isConfigured: () => true,
		search: searchImpl,
		...extra,
	};
}

function makeContext(
	providers: SearchProvider[],
	defaultProvider?: string,
	fallbackOrder?: string[],
): SearchContext {
	return {
		providerByName: new Map(providers.map((provider) => [provider.name, provider])),
		defaultProvider: defaultProvider as ProviderName | undefined,
		fallbackOrder: (fallbackOrder ?? providers.map((provider) => provider.name)) as ProviderName[],
	};
}

function deferred<T>(): {
	promise: Promise<T>;
	resolve: (value: T) => void;
	reject: (error: unknown) => void;
} {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

describe("search cache", () => {
	test("serves cached results within TTL and expires at the TTL boundary", async () => {
		let clock = 1_000_000;
		let calls = 0;
		const provider = fakeProvider("tavily", async () => {
			calls++;
			return [result(`https://example.com/${calls}`)];
		});
		const engine = createSearchEngine({ cacheTtlMs: 1_000, now: () => clock });
		const ctx = makeContext([provider], "tavily");
		const req = { query: "cache me", maxResults: 5 };

		const first = await engine.search(ctx, req);
		expect(first.cached).toBeUndefined();
		expect(calls).toBe(1);

		const second = await engine.search(ctx, req);
		expect(second.cached).toBe(true);
		expect(second.results).toEqual(first.results);
		expect(calls).toBe(1);

		// expiresAt === now() means expired.
		clock += 1_000;
		const third = await engine.search(ctx, req);
		expect(third.cached).toBeUndefined();
		expect(calls).toBe(2);
	});

	test("evicts the least recently used entry when maxCacheEntries is exceeded", async () => {
		const clock = 1_000_000;
		const calls = new Map<string, number>();
		const provider = fakeProvider("tavily", async (query) => {
			calls.set(query.query, (calls.get(query.query) ?? 0) + 1);
			return [result(`https://example.com/${query.query}`)];
		});
		const engine = createSearchEngine({
			cacheTtlMs: 60_000,
			maxCacheEntries: 2,
			now: () => clock,
		});
		const ctx = makeContext([provider], "tavily");
		const search = (query: string) => engine.search(ctx, { query, maxResults: 5 });

		await search("q1");
		await search("q2");
		// Refresh q1 so q2 becomes the least recently used entry.
		expect((await search("q1")).cached).toBe(true);

		await search("q3");
		expect((await search("q1")).cached).toBe(true);
		expect(calls.get("q1")).toBe(1);

		expect((await search("q2")).cached).toBeUndefined();
		expect(calls.get("q2")).toBe(2);
	});
});

describe("in-flight request coalescing", () => {
	test("deduplicates identical concurrent requests into one provider call", async () => {
		let calls = 0;
		const gate = deferred<WebResult[]>();
		const provider = fakeProvider("tavily", () => {
			calls++;
			return gate.promise;
		});
		const engine = createSearchEngine();
		const ctx = makeContext([provider], "tavily");
		const req = { query: "same", maxResults: 5 };

		const first = engine.search(ctx, req);
		const second = engine.search(ctx, req);
		expect(calls).toBe(1);

		const expected = [result("https://example.com/coalesced")];
		gate.resolve(expected);
		const [r1, r2] = await Promise.all([first, second]);
		expect(r1.results).toEqual(expected);
		expect(r2.results).toEqual(expected);
		expect(r1.provider).toBe("tavily");
		expect(r2.provider).toBe("tavily");
		expect(calls).toBe(1);
	});

	test("a coalesced caller's own AbortSignal rejects independently", async () => {
		let calls = 0;
		const gate = deferred<WebResult[]>();
		const provider = fakeProvider("tavily", () => {
			calls++;
			return gate.promise;
		});
		const engine = createSearchEngine();
		const ctx = makeContext([provider], "tavily");
		const req = { query: "shared", maxResults: 5 };

		const first = engine.search(ctx, req);
		const controller = new AbortController();
		const second = engine.search(ctx, req, { signal: controller.signal });
		expect(calls).toBe(1);

		controller.abort();
		await expect(second).rejects.toThrow("request aborted");

		const expected = [result("https://example.com/still-running")];
		gate.resolve(expected);
		const firstResult = await first;
		expect(firstResult.results).toEqual(expected);
		expect(calls).toBe(1);
	});
});

describe("failover and explicit providers", () => {
	test("passes retries: 0 to fallback candidates and retries: 1 to the final candidate", async () => {
		const seen: Array<{ name: string; retries: number | undefined }> = [];
		const progress: string[] = [];
		const failing = (name: string) =>
			fakeProvider(name, async (query) => {
				seen.push({ name, retries: query.retries });
				throw new ProviderError(name, "boom", 500);
			});
		const tavily = failing("tavily");
		const brave = failing("brave");
		const serper = fakeProvider("serper", async (query) => {
			seen.push({ name: "serper", retries: query.retries });
			return [result("https://serper.example/1")];
		});
		const engine = createSearchEngine();
		const ctx = makeContext([tavily, brave, serper], "tavily", ["tavily", "brave", "serper"]);

		const outcome = await engine.search(
			ctx,
			{ query: "failover", maxResults: 5 },
			{ onProgress: (message) => progress.push(message) },
		);

		expect(outcome.provider).toBe("serper");
		expect(outcome.fallbackFrom).toBe("tavily");
		expect(outcome.results.map((item) => item.url)).toEqual(["https://serper.example/1"]);
		expect(seen).toEqual([
			{ name: "tavily", retries: 0 },
			{ name: "brave", retries: 0 },
			{ name: "serper", retries: 1 },
		]);
		expect(progress).toEqual([
			"tavily failed, falling back to brave…",
			"brave failed, falling back to serper…",
		]);
	});

	test("explicit provider gets retries: 1 and never falls back to other providers", async () => {
		let tavilyCalls = 0;
		let braveCalls = 0;
		let tavilyRetries: number | undefined;
		const tavily = fakeProvider("tavily", async (query) => {
			tavilyCalls++;
			tavilyRetries = query.retries;
			throw new ProviderError("tavily", "bad key", 401);
		});
		const brave = fakeProvider("brave", async () => {
			braveCalls++;
			return [result("https://brave.example/1")];
		});
		const engine = createSearchEngine();
		const ctx = makeContext([tavily, brave], "tavily", ["tavily", "brave"]);

		await expect(
			engine.search(ctx, { provider: "tavily", query: "explicit failure", maxResults: 5 }),
		).rejects.toMatchObject({ provider: "tavily", status: 401 });
		expect(tavilyCalls).toBe(1);
		expect(tavilyRetries).toBe(1);
		expect(braveCalls).toBe(0);

		// A different explicit provider is used without touching the default.
		const explicitBrave = await engine.search(ctx, {
			provider: "brave",
			query: "explicit success",
			maxResults: 5,
		});
		expect(explicitBrave.provider).toBe("brave");
		expect(braveCalls).toBe(1);
		expect(tavilyCalls).toBe(1);
	});
});

describe("circuit breaker cooldowns", () => {
	test("401 and 402 impose a 30 minute cooldown", async () => {
		for (const status of [401, 402]) {
			const clock = 1_000_000;
			const provider = fakeProvider("tavily", async () => {
				throw new ProviderError("tavily", `HTTP ${status}`, status);
			});
			const engine = createSearchEngine({ now: () => clock });
			const ctx = makeContext([provider], "tavily", ["tavily"]);
			await expect(
				engine.search(ctx, { query: `auth-${status}`, maxResults: 5 }),
			).rejects.toMatchObject({ status });
			expect(engine.getProviderHealth("tavily")).toEqual({
				cooledDownUntil: clock + 30 * 60_000,
				consecutiveFailures: 0,
			});
		}
	});

	test("429 uses max(retryAfterMs, 2 minutes) for the cooldown", async () => {
		const clock = 1_000_000;

		const longWait = fakeProvider("tavily", async () => {
			throw new ProviderError("tavily", "rate limited", 429, 5 * 60_000);
		});
		const engineLong = createSearchEngine({ now: () => clock });
		await expect(
			engineLong.search(makeContext([longWait], "tavily", ["tavily"]), {
				query: "long",
				maxResults: 5,
			}),
		).rejects.toMatchObject({ status: 429 });
		expect(engineLong.getProviderHealth("tavily").cooledDownUntil).toBe(clock + 5 * 60_000);

		const shortWait = fakeProvider("tavily", async () => {
			throw new ProviderError("tavily", "rate limited", 429, 30_000);
		});
		const engineShort = createSearchEngine({ now: () => clock });
		await expect(
			engineShort.search(makeContext([shortWait], "tavily", ["tavily"]), {
				query: "short",
				maxResults: 5,
			}),
		).rejects.toMatchObject({ status: 429 });
		expect(engineShort.getProviderHealth("tavily").cooledDownUntil).toBe(clock + 2 * 60_000);
	});

	test("three consecutive generic failures trigger a 2 minute cooldown and success resets health", async () => {
		const clock = 1_000_000;
		let failing = true;
		const provider = fakeProvider("tavily", async () => {
			if (failing) throw new Error("network down");
			return [result("https://example.com/recovered")];
		});
		const engine = createSearchEngine({ now: () => clock });
		const ctx = makeContext([provider], "tavily", ["tavily"]);

		for (let attempt = 1; attempt <= 3; attempt++) {
			await expect(
				engine.search(ctx, { query: `generic-${attempt}`, maxResults: 5 }),
			).rejects.toThrow("network down");
			const health = engine.getProviderHealth("tavily");
			expect(health.consecutiveFailures).toBe(attempt);
			if (attempt < 3) expect(health.cooledDownUntil).toBeUndefined();
			else expect(health.cooledDownUntil).toBe(clock + 2 * 60_000);
		}

		failing = false;
		const recovered = await engine.search(ctx, { query: "generic-recovery", maxResults: 5 });
		expect(recovered.provider).toBe("tavily");
		expect(engine.getProviderHealth("tavily")).toEqual({
			cooledDownUntil: undefined,
			consecutiveFailures: 0,
		});
	});

	test("still attempts providers when every candidate is cooling down", async () => {
		const clock = 1_000_000;
		const calls = { tavily: 0, brave: 0 };
		let fail = true;
		const makeProvider = (name: "tavily" | "brave") =>
			fakeProvider(name, async () => {
				calls[name]++;
				if (fail) throw new ProviderError(name, "bad key", 401);
				return [result(`https://${name}.example/ok`)];
			});
		const engine = createSearchEngine({ now: () => clock });
		const ctx = makeContext(
			[makeProvider("tavily"), makeProvider("brave")],
			"tavily",
			["tavily", "brave"],
		);

		// Cool down both providers via explicit calls.
		await expect(
			engine.search(ctx, { provider: "tavily", query: "cool-a", maxResults: 5 }),
		).rejects.toMatchObject({ status: 401 });
		await expect(
			engine.search(ctx, { provider: "brave", query: "cool-b", maxResults: 5 }),
		).rejects.toMatchObject({ status: 401 });
		expect(engine.getProviderHealth("tavily").cooledDownUntil).toBe(clock + 30 * 60_000);
		expect(engine.getProviderHealth("brave").cooledDownUntil).toBe(clock + 30 * 60_000);

		fail = false;
		const outcome = await engine.search(ctx, { query: "all-cooled", maxResults: 5 });
		expect(outcome.provider).toBe("tavily");
		expect(outcome.results.map((item) => item.url)).toEqual(["https://tavily.example/ok"]);
		expect(calls).toEqual({ tavily: 2, brave: 1 });
		expect(engine.getProviderHealth("tavily")).toEqual({
			cooledDownUntil: undefined,
			consecutiveFailures: 0,
		});
	});
});

describe("searchBatch", () => {
	test("runs queries in parallel and deduplicates merged results across tracking params", async () => {
		let active = 0;
		let maxActive = 0;
		const provider = fakeProvider("tavily", async (query) => {
			active++;
			maxActive = Math.max(maxActive, active);
			await delay(15);
			active--;
			if (query.query === "one") {
				return [
					result("https://example.com/page?id=1&utm_source=newsletter", "One"),
					result("https://shared.com/x", "Shared"),
				];
			}
			if (query.query === "two") {
				return [
					result("https://example.com/page?id=1&fbclid=tracking", "Two"),
					result("https://shared.com/x/#fragment", "Shared fragment"),
					result("https://other.com/y/", "Other"),
				];
			}
			return [];
		});
		const engine = createSearchEngine();
		const ctx = makeContext([provider], "tavily");

		const batch = await engine.searchBatch(ctx, {
			queries: ["one", "two"],
			maxResults: 5,
		});

		expect(maxActive).toBe(2);
		expect(batch.results).toHaveLength(2);
		expect(batch.results.every((entry) => !entry.error)).toBe(true);
		expect(batch.mergedResults.map((item) => item.title)).toEqual(["One", "Shared", "Other"]);
		expect(batch.mergedResults.map((item) => item.url)).toEqual([
			"https://example.com/page?id=1",
			"https://shared.com/x",
			"https://other.com/y/",
		]);
		for (const item of batch.mergedResults) {
			expect(item.url).not.toContain("utm_source");
			expect(item.url).not.toContain("fbclid");
		}
	});

	test("returns partial results when some queries fail", async () => {
		const provider = fakeProvider("tavily", async (query) => {
			if (query.query === "bad") throw new Error("upstream exploded");
			return [result("https://good.example/1", "Good")];
		});
		const engine = createSearchEngine();
		const ctx = makeContext([provider], "tavily");

		const batch = await engine.searchBatch(ctx, {
			queries: ["good", "bad", "   ", "good"],
			maxResults: 5,
		});

		// Duplicate and blank queries are removed.
		expect(batch.results.map((entry) => entry.query)).toEqual(["good", "bad"]);
		const good = batch.results.find((entry) => entry.query === "good")!;
		const bad = batch.results.find((entry) => entry.query === "bad")!;
		expect(good.error).toBeUndefined();
		expect(good.results).toHaveLength(1);
		expect(bad.results).toEqual([]);
		expect(bad.error).toContain("upstream exploded");
		expect(batch.mergedResults.map((item) => item.url)).toEqual(["https://good.example/1"]);
	});
});

describe("fetchUsage and clearCache", () => {
	test("calls checkUsage in parallel, caches for usageCacheTtlMs, and omits failures", async () => {
		let clock = 1_000_000;
		let active = 0;
		let maxActive = 0;
		const counts = { a: 0, b: 0, c: 0 };
		const usageProvider = (
			name: string,
			impl: (signal?: AbortSignal) => Promise<ProviderUsage | null>,
		): SearchProvider =>
			fakeProvider(name, async () => [], {
				checkUsage: (signal) => {
					counts[name as keyof typeof counts]++;
					return impl(signal);
				},
			});

		const a = usageProvider("a", async () => {
			active++;
			maxActive = Math.max(maxActive, active);
			await delay(15);
			active--;
			return { summary: "A 1 / 10", url: "https://a.example/usage" };
		});
		const b = usageProvider("b", async () => {
			active++;
			maxActive = Math.max(maxActive, active);
			await delay(15);
			active--;
			return { summary: "B 2 / 20" };
		});
		const c = usageProvider("c", async () => {
			throw new Error("usage endpoint down");
		});
		const noUsage = fakeProvider("d", async () => []);

		const engine = createSearchEngine({ usageCacheTtlMs: 5_000, now: () => clock });
		const first = await engine.fetchUsage([a, b, c, noUsage]);
		expect(maxActive).toBe(2);
		expect([...first.keys()]).toEqual(["a", "b"]);
		expect(first.get("a")).toEqual({ summary: "A 1 / 10", url: "https://a.example/usage" });
		expect(first.get("b")).toEqual({ summary: "B 2 / 20" });
		expect(counts).toEqual({ a: 1, b: 1, c: 1 });

		// Served from cache before the TTL elapses.
		const second = await engine.fetchUsage([a, b, c, noUsage]);
		expect(second.size).toBe(2);
		expect(counts).toEqual({ a: 1, b: 1, c: 1 });

		clock += 5_000;
		await engine.fetchUsage([a, b, c, noUsage]);
		expect(counts).toEqual({ a: 2, b: 2, c: 2 });
	});

	test("clearCache resets search cache, usage cache, and provider health", async () => {
		let clock = 1_000_000;
		let searchCalls = 0;
		let usageCalls = 0;
		let failing = false;
		const provider = fakeProvider(
			"tavily",
			async () => {
				searchCalls++;
				if (failing) throw new Error("temporary failure");
				return [result("https://example.com/reset")];
			},
			{
				checkUsage: async () => {
					usageCalls++;
					return { summary: "usage" };
				},
			},
		);
		const engine = createSearchEngine({
			cacheTtlMs: 60_000,
			usageCacheTtlMs: 60_000,
			now: () => clock,
		});
		const ctx = makeContext([provider], "tavily");
		const req = { query: "clear me", maxResults: 5 };

		await engine.search(ctx, req);
		expect((await engine.search(ctx, req)).cached).toBe(true);
		expect(searchCalls).toBe(1);

		await engine.fetchUsage([provider]);
		await engine.fetchUsage([provider]);
		expect(usageCalls).toBe(1);

		failing = true;
		await expect(
			engine.search(ctx, { provider: "tavily", query: "health failure", maxResults: 5 }),
		).rejects.toThrow("temporary failure");
		expect(engine.getProviderHealth("tavily").consecutiveFailures).toBe(1);

		engine.clearCache();
		expect(engine.getProviderHealth("tavily")).toEqual({ consecutiveFailures: 0 });

		failing = false;
		const afterReset = await engine.search(ctx, req);
		expect(afterReset.cached).toBeUndefined();
		expect(searchCalls).toBe(3);

		await engine.fetchUsage([provider]);
		expect(usageCalls).toBe(2);
	});
});
