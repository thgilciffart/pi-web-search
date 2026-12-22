/**
 * Context.dev — https://docs.context.dev
 * POST https://api.context.dev/v1/search (Bearer auth)
 * POST https://api.context.dev/v1/web/scrape (Bearer auth)
 * GET  https://api.context.dev/v1/org/usage (Bearer auth)
 * Price API (pricing-page comparison across countries): https://price.context.dev
 */

import { fetchJson } from "./http.js";
import {
	ProviderError,
	applyDomainOperators,
	truncate,
	type FetchRequest,
	type FetchedPage,
	type ProviderConfig,
	type ProviderUsage,
	type SearchProvider,
	type SearchQuery,
	type WebResult,
} from "./types.js";

interface ContextDevResult {
	url?: string;
	title?: string;
	description?: string;
	published_at?: string | null;
	highlights?: string[];
}

interface ContextDevResponse {
	results?: ContextDevResult[];
	next_cursor?: string | null;
	request_id?: string;
}

interface ContextDevUsageResponse {
	credits_remaining?: number;
	period?: { start?: string; credits_used?: number } | null;
	next_refill?: { at?: string; credits?: number } | null;
	plan?: { name?: string } | null;
}

/** Per-output envelope: /v1/web/scrape reports each format's own success. */
interface ContextDevScrapeOutput {
	requested?: boolean;
	success?: boolean | null;
	data?: string | null;
	error_code?: string;
	message?: string;
}

interface ContextDevScrapeResponse {
	/** Final URL after redirects. */
	url?: string;
	markdown?: ContextDevScrapeOutput;
	metadata?: { title?: string } | null;
}

const SEARCH_URL = "https://api.context.dev/v1/search";
const SCRAPE_URL = "https://api.context.dev/v1/web/scrape";
const USAGE_API_URL = "https://api.context.dev/v1/org/usage";
const USAGE_URL = "https://www.context.dev/dashboard/usage";

const DEFAULT_MAX_CHARS = 12_000;

function formatNumber(value: number): string {
	return value.toLocaleString("en-US");
}

function startDateFor(timeRange: string): string {
	const now = Date.now();
	const days = timeRange === "day" ? 1 : timeRange === "week" ? 7 : timeRange === "month" ? 30 : 365;
	return new Date(now - days * 24 * 60 * 60 * 1000).toISOString().split("T")[0];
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

export function createContextDevProvider(config: ProviderConfig): SearchProvider {
	const apiKey = config.apiKey;
	if (!apiKey) {
		throw new ProviderError("contextdev", "missing API key");
	}

	return {
		name: "contextdev",
		label: "Context.dev",
		envVars: ["CONTEXT_DEV_API_KEY", "CONTEXT_API_KEY"],
		usageUrl: USAGE_URL,

		isConfigured() {
			return Boolean(apiKey);
		},

		async search(query: SearchQuery, signal?: AbortSignal): Promise<WebResult[]> {
			const isNews = query.topic === "news";
			const index: Record<string, unknown> = { id: isNews ? "news" : "web" };
			let q = query.query;

			if (isNews) {
				// The news index accepts up to 3 includeDomains and has no excludeDomains filter.
				const include = query.includeDomains ?? [];
				if (include.length > 3) {
					q = applyDomainOperators(q, include, undefined);
				} else if (include.length) {
					index.includeDomains = include;
				}
				if (query.excludeDomains?.length) {
					q = applyDomainOperators(q, undefined, query.excludeDomains);
				}
			} else {
				if (query.includeDomains?.length) index.includeDomains = query.includeDomains.slice(0, 100);
				if (query.excludeDomains?.length) index.excludeDomains = query.excludeDomains.slice(0, 100);
			}

			if (query.timeRange) index.date = { from: startDateFor(query.timeRange) };

			// Highlights are the only way /v1/search returns page content (and cost extra),
			// so only request them for deep searches or explicit config opt-in.
			const wantHighlights =
				query.depth === "deep" || (config.highlights === true && query.depth !== "fast");
			if (wantHighlights) {
				const maxCharacters =
					typeof config.highlightsMaxCharacters === "number"
						? config.highlightsMaxCharacters
						: undefined;
				index.highlights = maxCharacters !== undefined ? { maxCharacters } : {};
			}

			const body: Record<string, unknown> = {
				query: q,
				index,
				limit: Math.max(1, Math.min(query.maxResults, 100)),
			};

			const response = await fetchJson<ContextDevResponse>("contextdev", {
				url: SEARCH_URL,
				method: "POST",
				headers: { Authorization: `Bearer ${apiKey}` },
				body,
				signal,
				...(query.timeoutMs !== undefined ? { timeoutMs: query.timeoutMs } : {}),
				...(query.retries !== undefined ? { retries: query.retries } : {}),
			});

			return (response.results ?? []).map((result) => {
				const description = result.description ?? "";
				const highlights = (result.highlights ?? []).filter(
					(passage): passage is string => typeof passage === "string" && passage.trim().length > 0,
				);
				const highlightText = highlights.join("\n\n");

				let snippet: string;
				let content: string | undefined;
				if (description) {
					snippet = truncate(description, 500);
					if (highlightText && highlightText !== description && !description.includes(highlightText)) {
						content = highlightText;
					}
				} else {
					snippet = truncate(highlightText, 500);
					if (highlightText.length > 500) content = highlightText;
				}

				return {
					title: result.title ?? "",
					url: result.url ?? "",
					snippet,
					content,
					published: result.published_at ?? undefined,
				};
			});
		},

		async fetch(req: FetchRequest, signal?: AbortSignal): Promise<FetchedPage[]> {
			if (!req.urls.length) return [];
			const timeoutMs = req.timeoutMs ?? 15_000;
			const retries = req.retries ?? 0;

			// /v1/web/scrape takes one URL per request (markdown is 1 credit per page),
			// so scrape all URLs in parallel and merge partial failures.
			const outcomes = await Promise.all(
				req.urls.map(async (
					url,
				): Promise<{ page: FetchedPage } | { url: string; error: unknown }> => {
					try {
						const response = await fetchJson<ContextDevScrapeResponse>("contextdev", {
							url: SCRAPE_URL,
							method: "POST",
							headers: { Authorization: `Bearer ${apiKey}` },
							body: {
								url,
								formats: { markdown: true },
								sharedParams: { mainContentOnly: true },
							},
							timeoutMs,
							retries,
							signal,
						});

						// Each output reports its own success even on HTTP 200.
						const markdown = response.markdown;
						if (!markdown || markdown.success !== true) {
							const reason = markdown?.message
								? markdown.error_code
									? `${markdown.error_code}: ${markdown.message}`
									: markdown.message
								: (markdown?.error_code ?? "scrape failed");
							return { url, error: new ProviderError("contextdev", reason) };
						}

						const rawMarkdown = markdown.data ?? "";
						if (!rawMarkdown.trim()) {
							return { url, error: new ProviderError("contextdev", "scrape returned empty content") };
						}
						const { content, truncated } = limitContent(rawMarkdown, req.maxChars);
						return {
							page: {
								url: response.url || url,
								...(response.metadata?.title ? { title: response.metadata.title } : {}),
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
					"contextdev",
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
				const response = await fetchJson<ContextDevUsageResponse>("contextdev", {
					url: USAGE_API_URL,
					headers: { Authorization: `Bearer ${apiKey}` },
					timeoutMs: 4_000,
					retries: 0,
					signal,
				});

				const remaining = response.credits_remaining;
				if (typeof remaining !== "number") return null;

				const used = response.period?.credits_used;
				const plan = response.plan?.name;

				let summary: string;
				if (typeof used === "number") {
					const total = used + remaining;
					summary = `${formatNumber(used)} / ${formatNumber(total)} credits (${formatNumber(remaining)} left)`;
				} else {
					summary = `${formatNumber(remaining)} credits left`;
				}
				if (plan) summary += ` · ${plan}`;

				return { summary, url: USAGE_URL };
			} catch {
				return null;
			}
		},
	};
}
