/**
 * Firecrawl — https://docs.firecrawl.dev
 * POST https://api.firecrawl.dev/v2/search (Bearer auth)
 * POST https://api.firecrawl.dev/v2/scrape (Bearer auth)
 * GET  https://api.firecrawl.dev/v2/team/credit-usage (Bearer auth)
 */

import { fetchJson } from "./http.js";
import {
	ProviderError,
	truncate,
	type FetchRequest,
	type FetchedPage,
	type ProviderConfig,
	type ProviderUsage,
	type SearchProvider,
	type SearchQuery,
	type WebResult,
} from "./types.js";

interface FirecrawlItem {
	url?: string;
	title?: string;
	/** Web results use `description`; news results use `snippet`. */
	description?: string;
	snippet?: string;
	markdown?: string | null;
	date?: string;
	publishedDate?: string;
}

interface FirecrawlSourceResults {
	web?: FirecrawlItem[];
	news?: FirecrawlItem[];
}

interface FirecrawlResponse {
	success?: boolean;
	/** v2 returns `{ web, news }`; older/defensive shapes may return a flat array. */
	data?: FirecrawlSourceResults | FirecrawlItem[];
}

interface FirecrawlCreditUsage {
	remainingCredits?: number;
	planCredits?: number;
	remaining_credits?: number;
	plan_credits?: number;
	billingPeriodStart?: string | null;
	billingPeriodEnd?: string | null;
}

interface FirecrawlUsageResponse {
	success?: boolean;
	data?: FirecrawlCreditUsage;
}

interface FirecrawlScrapeResponse {
	success?: boolean;
	data?: {
		markdown?: string | null;
		metadata?: {
			title?: string;
			sourceURL?: string;
		};
	};
}

const SEARCH_URL = "https://api.firecrawl.dev/v2/search";
const SCRAPE_URL = "https://api.firecrawl.dev/v2/scrape";
const USAGE_API_URL = "https://api.firecrawl.dev/v2/team/credit-usage";
const USAGE_URL = "https://www.firecrawl.dev/app/usage";

const DEFAULT_MAX_CHARS = 12_000;

const TBS: Record<string, string> = {
	day: "qdr:d",
	week: "qdr:w",
	month: "qdr:m",
	year: "qdr:y",
};

function formatNumber(value: number): string {
	return value.toLocaleString("en-US");
}

function extractItems(data: FirecrawlResponse["data"]): FirecrawlItem[] {
	if (!data) return [];
	if (Array.isArray(data)) return data;
	return [...(data.web ?? []), ...(data.news ?? [])];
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

export function createFirecrawlProvider(config: ProviderConfig): SearchProvider {
	const apiKey = config.apiKey;
	if (!apiKey) {
		throw new ProviderError("firecrawl", "missing API key");
	}

	return {
		name: "firecrawl",
		label: "Firecrawl",
		envVars: ["FIRECRAWL_API_KEY"],
		usageUrl: USAGE_URL,

		isConfigured() {
			return Boolean(apiKey);
		},

		async search(query: SearchQuery, signal?: AbortSignal): Promise<WebResult[]> {
			// /v2/search accepts top-level includeDomains/excludeDomains (hostnames only,
			// the API applies site:/-site: internally), so the query stays clean.
			// Listing the same domain in both arrays is rejected with 400; include wins.
			const include = query.includeDomains?.filter(Boolean);
			const exclude = query.excludeDomains?.filter(
				(domain) => !include?.includes(domain),
			);

			const body: Record<string, unknown> = {
				query: query.query,
				limit: Math.min(query.maxResults, 20),
				sources: query.topic === "news" ? ["news"] : ["web"],
			};
			if (include?.length) body.includeDomains = include;
			if (exclude?.length) body.excludeDomains = exclude;
			if (query.timeRange) body.tbs = TBS[query.timeRange];

			// Scraping every result costs far more than a plain search (2 credits / 10 results),
			// so only request markdown when the caller asked for depth (or opted in via config).
			const shouldScrape =
				query.depth === "deep" || (config.scrape === true && query.depth !== "fast");
			if (shouldScrape) {
				body.scrapeOptions = { formats: ["markdown"], onlyMainContent: true };
			}

			if (typeof config.location === "string" && config.location) body.location = config.location;
			if (typeof config.country === "string" && config.country) body.country = config.country;

			const response = await fetchJson<FirecrawlResponse>("firecrawl", {
				url: SEARCH_URL,
				method: "POST",
				headers: { Authorization: `Bearer ${apiKey}` },
				body,
				signal,
				...(query.timeoutMs !== undefined ? { timeoutMs: query.timeoutMs } : {}),
				...(query.retries !== undefined ? { retries: query.retries } : {}),
			});

			return extractItems(response.data).map((item) => {
				const rawSnippet = item.description ?? item.snippet ?? "";
				const markdown = item.markdown ?? "";
				const primary = rawSnippet || markdown;
				return {
					title: item.title ?? "",
					url: item.url ?? "",
					snippet: truncate(primary, 500),
					// Carry the full markdown only when it adds something beyond the snippet.
					content: markdown && markdown.length > 500 ? markdown : undefined,
					published: item.date ?? item.publishedDate ?? undefined,
				};
			});
		},

		async fetch(req: FetchRequest, signal?: AbortSignal): Promise<FetchedPage[]> {
			if (!req.urls.length) return [];
			const timeoutMs = req.timeoutMs ?? 15_000;
			const retries = req.retries ?? 0;

			const outcomes = await Promise.all(
				req.urls.map(async (
					url,
				): Promise<{ page: FetchedPage } | { url: string; error: unknown }> => {
					try {
						const response = await fetchJson<FirecrawlScrapeResponse>("firecrawl", {
							url: SCRAPE_URL,
							method: "POST",
							headers: { Authorization: `Bearer ${apiKey}` },
							body: { url, formats: ["markdown"], onlyMainContent: true },
							timeoutMs,
							retries,
							signal,
						});

						if (response.success === false || !response.data) {
							throw new ProviderError("firecrawl", "scrape failed");
						}

						const data = response.data;
						const markdown = data.markdown ?? "";
						if (!markdown.trim()) {
							throw new ProviderError("firecrawl", "scrape returned empty content");
						}
						const { content, truncated } = limitContent(markdown, req.maxChars);
						return {
							page: {
								url: data.metadata?.sourceURL || url,
								...(data.metadata?.title ? { title: data.metadata.title } : {}),
								content,
								...(truncated ? { truncated: true } : {}),
							},
						};
					} catch (error) {
						// A caller abort applies to the whole batch, not a single URL.
						if (error instanceof ProviderError && error.message === "request aborted") throw error;
						return { url, error };
					}
				}),
			);

			// Every URL failed: fail over to the next extractor (rethrow the first error
			// to preserve its HTTP status and Retry-After context).
			const failures = outcomes.filter(
				(outcome): outcome is { url: string; error: unknown } => "error" in outcome,
			);
			if (failures.length === outcomes.length) {
				const first = failures[0]?.error;
				if (first instanceof ProviderError) throw first;
				throw new ProviderError(
					"firecrawl",
					first instanceof Error ? first.message : String(first ?? "scrape failed"),
				);
			}

			return outcomes.map((outcome) =>
				"page" in outcome
					? outcome.page
					: {
						url: outcome.url,
						content: "",
						error:
							outcome.error instanceof Error
								? outcome.error.message
								: String(outcome.error),
					},
			);
		},

		async checkUsage(signal?: AbortSignal): Promise<ProviderUsage | null> {
			try {
				const response = await fetchJson<FirecrawlUsageResponse>("firecrawl", {
					url: USAGE_API_URL,
					headers: { Authorization: `Bearer ${apiKey}` },
					timeoutMs: 4_000,
					retries: 0,
					signal,
				});

				const data = response.data;
				const remaining =
					typeof data?.remainingCredits === "number"
						? data.remainingCredits
						: data?.remaining_credits;
				const plan =
					typeof data?.planCredits === "number" ? data.planCredits : data?.plan_credits;

				if (typeof remaining !== "number") return null;

				let summary: string;
				if (typeof plan === "number" && plan > 0) {
					const used = Math.max(0, plan - remaining);
					summary = `${formatNumber(used)} / ${formatNumber(plan)} credits (${formatNumber(remaining)} left)`;
				} else {
					summary = `${formatNumber(remaining)} credits left`;
				}

				return { summary, url: USAGE_URL };
			} catch {
				return null;
			}
		},
	};
}
