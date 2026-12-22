/**
 * Tavily — https://docs.tavily.com
 * POST https://api.tavily.com/search (Bearer auth)
 * POST https://api.tavily.com/extract (Bearer auth)
 */

import { fetchJson } from "./http.js";
import {
	canonicalUrlKey,
	ProviderError,
	type FetchRequest,
	type FetchedPage,
	type ProviderConfig,
	type ProviderUsage,
	type SearchProvider,
	type SearchQuery,
	type WebResult,
} from "./types.js";

interface TavilyResult {
	title?: string;
	url?: string;
	content?: string;
	raw_content?: string | null;
	score?: number;
	published_date?: string | null;
}

interface TavilyResponse {
	results?: TavilyResult[];
	answer?: string;
}

interface TavilyUsageResponse {
	key?: { usage?: number; limit?: number | null };
	account?: {
		current_plan?: string;
		plan?: string;
		plan_usage?: number;
		plan_limit?: number | null;
	};
}

interface TavilyExtractResult {
	url?: string;
	title?: string;
	raw_content?: string | null;
}

interface TavilyFailedResult {
	url?: string;
	error?: string;
}

interface TavilyExtractResponse {
	results?: TavilyExtractResult[];
	failed_results?: TavilyFailedResult[];
}

const SEARCH_URL = "https://api.tavily.com/search";
const EXTRACT_URL = "https://api.tavily.com/extract";
const USAGE_URL = "https://app.tavily.com/home";

const DEFAULT_MAX_CHARS = 12_000;

function formatNumber(value: number): string {
	return value.toLocaleString("en-US");
}

/** Caps extracted content at `maxChars` (default 12,000) and flags the cut. */
function limitContent(
	content: string,
	maxChars?: number,
): { content: string; truncated: boolean } {
	const max = maxChars ?? DEFAULT_MAX_CHARS;
	if (content.length <= max) return { content, truncated: false };
	return { content: content.slice(0, max), truncated: true };
}

export function createTavilyProvider(config: ProviderConfig): SearchProvider {
	const apiKey = config.apiKey;
	if (!apiKey) {
		throw new ProviderError("tavily", "missing API key");
	}

	return {
		name: "tavily",
		label: "Tavily",
		envVars: ["TAVILY_API_KEY"],
		usageUrl: USAGE_URL,

		isConfigured() {
			return Boolean(apiKey);
		},

		async search(query: SearchQuery, signal?: AbortSignal): Promise<WebResult[]> {
			const searchDepth =
				query.depth === "deep"
					? "advanced"
					: query.depth === "fast"
						? "basic"
						: typeof config.searchDepth === "string"
							? config.searchDepth
							: "basic";
			const body: Record<string, unknown> = {
				query: query.query,
				max_results: Math.min(query.maxResults, 20),
				search_depth: searchDepth,
				include_published_date: true,
			};
			if (query.topic === "news") body.topic = "news";
			if (query.timeRange) body.time_range = query.timeRange;
			if (query.includeDomains?.length) body.include_domains = query.includeDomains;
			if (query.excludeDomains?.length) body.exclude_domains = query.excludeDomains;

			const response = await fetchJson<TavilyResponse>("tavily", {
				url: SEARCH_URL,
				method: "POST",
				headers: { Authorization: `Bearer ${apiKey}` },
				body,
				signal,
				...(query.timeoutMs !== undefined ? { timeoutMs: query.timeoutMs } : {}),
				...(query.retries !== undefined ? { retries: query.retries } : {}),
			});

			return (response.results ?? []).map((result) => ({
				title: result.title ?? "",
				url: result.url ?? "",
				snippet: result.content ?? "",
				content: result.raw_content ?? undefined,
				published: result.published_date ?? undefined,
				score: result.score,
			}));
		},

		async fetch(req: FetchRequest, signal?: AbortSignal): Promise<FetchedPage[]> {
			if (!req.urls.length) return [];

			const response = await fetchJson<TavilyExtractResponse>("tavily", {
				url: EXTRACT_URL,
				method: "POST",
				headers: { Authorization: `Bearer ${apiKey}` },
				body: { urls: req.urls, format: "markdown" },
				timeoutMs: req.timeoutMs ?? 15_000,
				...(req.retries !== undefined ? { retries: req.retries } : {}),
				signal,
			});

			const succeeded = new Map<string, TavilyExtractResult>();
			for (const result of response.results ?? []) {
				if (result.url) {
					succeeded.set(result.url, result);
					succeeded.set(canonicalUrlKey(result.url), result);
				}
			}
			const failed = new Map<string, string>();
			for (const failure of response.failed_results ?? []) {
				if (failure.url) {
					const msg = failure.error ?? "extract failed";
					failed.set(failure.url, msg);
					failed.set(canonicalUrlKey(failure.url), msg);
				}
			}

			// Preserve the caller's URL order across results and failures.
			const pages = req.urls.map((url): FetchedPage => {
				const key = canonicalUrlKey(url);
				const result = succeeded.get(url) ?? succeeded.get(key);
				const raw = result?.raw_content ?? "";
				if (result && raw.trim()) {
					const { content, truncated } = limitContent(raw, req.maxChars);
					return {
						url,
						...(result.title ? { title: result.title } : {}),
						content,
						...(truncated ? { truncated: true } : {}),
					};
				}
				return {
					url,
					content: "",
					error: failed.get(url) ?? failed.get(key) ?? (result ? "empty content" : "extract failed"),
				};
			});

			// Nothing extracted: throw so the fetch engine can fail over.
			if (pages.every((page) => page.error !== undefined)) {
				const details = pages.map((page) => `${page.url}: ${page.error}`).join("; ");
				throw new ProviderError("tavily", `extract failed for all URLs (${details})`);
			}

			return pages;
		},

		async checkUsage(signal?: AbortSignal): Promise<ProviderUsage | null> {
			try {
				const response = await fetchJson<TavilyUsageResponse>("tavily", {
					url: "https://api.tavily.com/usage",
					headers: { Authorization: `Bearer ${apiKey}` },
					timeoutMs: 4_000,
					retries: 0,
					signal,
				});

				const plan = response.account?.current_plan ?? response.account?.plan;
				const planLimit = response.account?.plan_limit;
				const useAccount = typeof planLimit === "number" && planLimit > 0;
				const usage = useAccount ? response.account?.plan_usage : response.key?.usage;
				const limit = useAccount ? planLimit : response.key?.limit;

				if (typeof usage !== "number") return null;

				let summary: string;
				if (typeof limit === "number" && limit > 0) {
					summary = `${formatNumber(usage)} / ${formatNumber(limit)} credits (${formatNumber(Math.max(0, limit - usage))} left)`;
				} else {
					summary = `${formatNumber(usage)} credits used`;
				}
				if (plan) summary += ` · ${plan}`;

				return { summary, url: USAGE_URL };
			} catch {
				return null;
			}
		},
	};
}
