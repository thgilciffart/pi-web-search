/**
 * Search engine: provider selection with automatic fallback, result caching
 * with in-flight deduplication, a per-provider circuit breaker, batch search,
 * and usage lookups. Self-contained module with zero external dependencies.
 */

import type {
	ProviderUsage,
	SearchDepth,
	SearchProvider,
	SearchTopic,
	TimeRange,
	WebResult,
} from "./providers/types.js";
import { canonicalUrlKey, cleanUrl, ProviderError } from "./providers/types.js";
import type { ProviderName } from "./providers/index.js";

/** Options controlling cache sizes, TTLs, and the clock (injectable for tests). */
export interface SearchEngineOptions {
	/** TTL for cached search results. Default: 5 minutes. */
	cacheTtlMs?: number;
	/** Maximum number of cached search results (LRU eviction). Default: 100. */
	maxCacheEntries?: number;
	/** TTL for cached provider usage snapshots. Default: 2 minutes. */
	usageCacheTtlMs?: number;
	/** Injectable clock for tests. Default: Date.now. */
	now?: () => number;
}

/** A single search request. */
export interface RunSearchRequest {
	/** Explicit provider; when omitted the engine picks and falls back automatically. */
	provider?: ProviderName;
	query: string;
	maxResults: number;
	timeRange?: TimeRange;
	includeDomains?: string[];
	excludeDomains?: string[];
	depth?: SearchDepth;
	topic?: SearchTopic;
}

/** Result of a single search, possibly served from cache or a fallback provider. */
export interface RunSearchResult {
	provider: string;
	results: WebResult[];
	/** Provider that failed before falling back, when a fallback was used. */
	fallbackFrom?: string;
	cached?: boolean;
}

/** Per-query entry in a batch result. */
export interface BatchQueryResult {
	query: string;
	provider?: string;
	results: WebResult[];
	error?: string;
	fallbackFrom?: string;
	cached?: boolean;
}

/** Result of a batch search: per-query outcomes plus cross-query deduplicated results. */
export interface BatchSearchResult {
	results: BatchQueryResult[];
	mergedResults: WebResult[];
}

/** Resolved provider registry and fallback preferences passed in per call. */
export interface SearchContext {
	providerByName: Map<string, SearchProvider>;
	defaultProvider?: ProviderName;
	fallbackOrder: ProviderName[];
}

/** Per-call hooks: cancellation and progress reporting. */
export interface SearchHooks {
	signal?: AbortSignal;
	onProgress?: (message: string) => void;
}

export interface BatchSearchRequest extends Omit<RunSearchRequest, "query"> {
	queries: string[];
}

/** Circuit breaker / cooldown state tracked per provider. */
interface ProviderHealthState {
	cooledDownUntil: number;
	consecutiveFailures: number;
}

interface CacheEntry {
	entry: Omit<RunSearchResult, "cached">;
	expiresAt: number;
}

const DEFAULT_CACHE_TTL_MS = 5 * 60_000;
const DEFAULT_MAX_CACHE_ENTRIES = 100;
const DEFAULT_USAGE_CACHE_TTL_MS = 2 * 60_000;
/** Usage lookups are cheap but flaky; never let one hang. */
const USAGE_TIMEOUT_MS = 4_000;
/** Maximum providers tried for one search (primary + fallbacks). */
const MAX_CANDIDATES = 3;
/** Cooldown after auth/quota errors (bad key, out of credits). */
const AUTH_COOLDOWN_MS = 30 * 60_000;
/** Minimum cooldown after a rate-limit error. */
const RATE_LIMIT_COOLDOWN_MS = 2 * 60_000;
/** Consecutive failures before a generic cooldown. */
const FAILURE_THRESHOLD = 3;
/** Cooldown after repeated generic failures. */
const FAILURE_COOLDOWN_MS = 2 * 60_000;

function buildCacheKey(req: RunSearchRequest): string {
	return [
		req.provider ?? "auto",
		req.query.trim().toLowerCase(),
		String(req.maxResults),
		req.timeRange ?? "",
		(req.includeDomains ?? []).slice().sort().join(","),
		(req.excludeDomains ?? []).slice().sort().join(","),
		req.depth ?? "",
		req.topic ?? "",
	].join("|");
}

/** Cleans every result URL and deduplicates by canonical URL, keeping first seen. */
function cleanAndDedupe(results: WebResult[]): WebResult[] {
	const seen = new Set<string>();
	const cleaned: WebResult[] = [];
	for (const result of results) {
		const url = cleanUrl(result.url);
		const key = canonicalUrlKey(url);
		if (seen.has(key)) continue;
		seen.add(key);
		cleaned.push(url === result.url ? result : { ...result, url });
	}
	return cleaned;
}

/** Awaits `promise`, rejecting early with an abort error if `signal` fires. */
function raceAbortSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) return Promise.reject(new Error("request aborted"));
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(new Error("request aborted"));
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

/**
 * Creates a search engine instance. All state (caches, circuit breaker) is
 * per-instance and isolated from other engines.
 */
export function createSearchEngine(options: SearchEngineOptions = {}): {
	search: (ctx: SearchContext, req: RunSearchRequest, hooks?: SearchHooks) => Promise<RunSearchResult>;
	searchBatch: (
		ctx: SearchContext,
		req: BatchSearchRequest,
		hooks?: SearchHooks,
	) => Promise<BatchSearchResult>;
	fetchUsage: (providers: SearchProvider[], signal?: AbortSignal) => Promise<Map<string, ProviderUsage>>;
	clearCache: () => void;
	getProviderHealth: (name: string) => { cooledDownUntil?: number; consecutiveFailures: number };
} {
	const now = options.now ?? Date.now;
	const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
	const maxCacheEntries = options.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES;
	const usageCacheTtlMs = options.usageCacheTtlMs ?? DEFAULT_USAGE_CACHE_TTL_MS;

	const cache = new Map<string, CacheEntry>();
	const inFlight = new Map<string, { promise: Promise<RunSearchResult>; signal?: AbortSignal }>();
	const providerHealth = new Map<string, ProviderHealthState>();
	let usageCache: { value: Map<string, ProviderUsage>; expiresAt: number } | undefined;

	function getHealthState(name: string): ProviderHealthState {
		let state = providerHealth.get(name);
		if (!state) {
			state = { cooledDownUntil: 0, consecutiveFailures: 0 };
			providerHealth.set(name, state);
		}
		return state;
	}

	function isCoolingDown(name: string): boolean {
		return (providerHealth.get(name)?.cooledDownUntil ?? 0) > now();
	}

	/** Records a provider failure, extending its cooldown as appropriate. */
	function recordFailure(name: string, error: unknown): void {
		const state = getHealthState(name);
		if (error instanceof ProviderError) {
			if (error.status === 401 || error.status === 402) {
				state.cooledDownUntil = Math.max(state.cooledDownUntil, now() + AUTH_COOLDOWN_MS);
				return;
			}
			if (error.status === 429) {
				state.cooledDownUntil = Math.max(
					state.cooledDownUntil,
					now() + Math.max(error.retryAfterMs ?? 0, RATE_LIMIT_COOLDOWN_MS),
				);
				return;
			}
		}
		state.consecutiveFailures += 1;
		if (state.consecutiveFailures >= FAILURE_THRESHOLD) {
			state.cooledDownUntil = Math.max(state.cooledDownUntil, now() + FAILURE_COOLDOWN_MS);
		}
	}

	/** Clears breaker state after a successful search. */
	function recordSuccess(name: string): void {
		const state = getHealthState(name);
		state.consecutiveFailures = 0;
		state.cooledDownUntil = 0;
	}

	function setCache(key: string, entry: Omit<RunSearchResult, "cached">): void {
		cache.delete(key);
		cache.set(key, { entry, expiresAt: now() + cacheTtlMs });
		while (cache.size > maxCacheEntries) {
			const oldest = cache.keys().next().value;
			if (oldest === undefined) break;
			cache.delete(oldest);
		}
	}

	/**
	 * Builds the candidate chain (max 3): the explicit provider (if any) first
	 * — always honored, even during cooldown — otherwise the default provider
	 * and fallback order, with cooled-down providers moved to the end.
	 */
	function buildCandidates(ctx: SearchContext, req: RunSearchRequest): SearchProvider[] {
		// Explicit provider: honor it strictly without falling back to other providers.
		if (req.provider) {
			const explicit = ctx.providerByName.get(req.provider);
			return explicit && explicit.isConfigured() ? [explicit] : [];
		}

		const names: ProviderName[] = [];
		if (ctx.defaultProvider) names.push(ctx.defaultProvider);
		for (const name of ctx.fallbackOrder) {
			if (!names.includes(name)) names.push(name);
		}

		const resolved = names
			.map((name) => ctx.providerByName.get(name))
			.filter((provider): provider is SearchProvider => !!provider && provider.isConfigured());

		const healthy = resolved.filter((provider) => !isCoolingDown(provider.name));
		const cooling = resolved.filter((provider) => isCoolingDown(provider.name));
		// Cooled-down providers go last; if every provider is cooling down, still try them.
		const ordered = healthy.length > 0 ? [...healthy, ...cooling] : cooling;
		return ordered.slice(0, MAX_CANDIDATES);
	}

	/** Runs the search against the candidate chain with fast failover. */
	async function runSearch(
		ctx: SearchContext,
		req: RunSearchRequest,
		hooks?: SearchHooks,
	): Promise<Omit<RunSearchResult, "cached">> {
		const candidates = buildCandidates(ctx, req);
		if (candidates.length === 0) {
			throw new Error("no configured search provider available");
		}

		let fallbackFrom: string | undefined;
		let lastError: unknown;

		for (let i = 0; i < candidates.length; i++) {
			const candidate = candidates[i];
			const hasMoreFallbacks = i < candidates.length - 1;

			if (hooks?.signal?.aborted) throw new Error("request aborted");

			try {
				const raw = await candidate.search(
					{
						query: req.query,
						maxResults: req.maxResults,
						timeRange: req.timeRange,
						includeDomains: req.includeDomains,
						excludeDomains: req.excludeDomains,
						depth: req.depth,
						topic: req.topic,
						// Fail over immediately when a fallback is waiting; only the
						// last candidate gets an HTTP retry.
						retries: hasMoreFallbacks ? 0 : 1,
					},
					hooks?.signal,
				);
				if (hooks?.signal?.aborted) throw new Error("request aborted");
				recordSuccess(candidate.name);
				const result: Omit<RunSearchResult, "cached"> = {
					provider: candidate.name,
					results: cleanAndDedupe(raw),
				};
				if (fallbackFrom !== undefined) result.fallbackFrom = fallbackFrom;
				return result;
			} catch (error) {
				if (hooks?.signal?.aborted) throw error;
				recordFailure(candidate.name, error);
				lastError = error;
				if (hasMoreFallbacks) {
					fallbackFrom ??= candidate.name;
					hooks?.onProgress?.(`${candidate.name} failed, falling back to ${candidates[i + 1].name}…`);
					continue;
				}
			}
		}

		throw lastError instanceof Error ? lastError : new Error(String(lastError));
	}

	async function search(
		ctx: SearchContext,
		req: RunSearchRequest,
		hooks?: SearchHooks,
	): Promise<RunSearchResult> {
		if (hooks?.signal?.aborted) throw new Error("request aborted");

		const key = buildCacheKey(req);

		const cached = cache.get(key);
		if (cached && cached.expiresAt > now()) {
			// Refresh LRU order.
			cache.delete(key);
			cache.set(key, cached);
			return { ...cached.entry, cached: true };
		}

		// Coalesce identical in-flight requests (unless the original was aborted).
		const existing = inFlight.get(key);
		if (existing && !existing.signal?.aborted) {
			return raceAbortSignal(existing.promise, hooks?.signal);
		}

		const promise = runSearch(ctx, req, hooks)
			.then((entry) => {
				setCache(key, entry);
				return entry as RunSearchResult;
			})
			.finally(() => {
				inFlight.delete(key);
			});
		inFlight.set(key, { promise, signal: hooks?.signal });
		return promise;
	}

	async function searchBatch(
		ctx: SearchContext,
		req: BatchSearchRequest,
		hooks?: SearchHooks,
	): Promise<BatchSearchResult> {
		const queries = [
			...new Set(req.queries.map((query) => query.trim()).filter((query) => query.length > 0)),
		];

		const results = await Promise.all(
			queries.map(async (query): Promise<BatchQueryResult> => {
				try {
					const result = await search(ctx, { ...req, query }, hooks);
					return {
						query,
						provider: result.provider,
						results: result.results,
						fallbackFrom: result.fallbackFrom,
						cached: result.cached,
					};
				} catch (error) {
					return {
						query,
						results: [],
						error: error instanceof Error ? error.message : String(error),
					};
				}
			}),
		);

		const seen = new Set<string>();
		const mergedResults: WebResult[] = [];
		for (const result of results) {
			for (const webResult of result.results) {
				const key = canonicalUrlKey(cleanUrl(webResult.url));
				if (seen.has(key)) continue;
				seen.add(key);
				mergedResults.push(webResult);
			}
		}

		return { results, mergedResults };
	}

	async function fetchUsage(
		providers: SearchProvider[],
		signal?: AbortSignal,
	): Promise<Map<string, ProviderUsage>> {
		if (usageCache && usageCache.expiresAt > now()) {
			return new Map(usageCache.value);
		}

		const entries = await Promise.all(
			providers
				.filter((provider) => typeof provider.checkUsage === "function")
				.map(async (provider): Promise<[string, ProviderUsage] | undefined> => {
					const controller = new AbortController();
					const onAbort = () => controller.abort();
					if (signal) {
						if (signal.aborted) controller.abort();
						else signal.addEventListener("abort", onAbort, { once: true });
					}
					const timer = setTimeout(() => controller.abort(), USAGE_TIMEOUT_MS);
					try {
						const usage = await provider.checkUsage?.(controller.signal);
						return usage ? [provider.name, usage] : undefined;
					} catch {
						// Usage is best-effort; omit failures.
						return undefined;
					} finally {
						clearTimeout(timer);
						signal?.removeEventListener("abort", onAbort);
					}
				}),
		);

		const value = new Map(entries.filter((entry): entry is [string, ProviderUsage] => entry !== undefined));
		usageCache = { value, expiresAt: now() + usageCacheTtlMs };
		return new Map(value);
	}

	function clearCache(): void {
		cache.clear();
		inFlight.clear();
		usageCache = undefined;
		providerHealth.clear();
	}

	function getProviderHealth(name: string): {
		cooledDownUntil?: number;
		consecutiveFailures: number;
	} {
		const state = providerHealth.get(name);
		if (!state) return { consecutiveFailures: 0 };
		return {
			cooledDownUntil: state.cooledDownUntil > 0 ? state.cooledDownUntil : undefined,
			consecutiveFailures: state.consecutiveFailures,
		};
	}

	return { search, searchBatch, fetchUsage, clearCache, getProviderHealth };
}
