/**
 * Formatting helpers for LLM-facing tool results and the lean tool description.
 * Kept free of Pi-TUI runtime imports for direct unit testing.
 */

import { PROVIDER_HINTS, PROVIDER_ORDER, type ProviderName } from "./providers/index.js";
import { truncate, type FetchedPage, type WebResult } from "./providers/types.js";
import type { BatchSearchResult } from "./search-engine.js";

export const SNIPPET_LIMIT = 500;
export const CONTENT_LIMIT = 1_200;

function normalizeWhitespace(text: string): string {
	return text.replace(/\s*\n\s*/g, " ").replace(/\s{2,}/g, " ").trim();
}

/**
 * Renders one search result in the benchmark-winning compact flat format:
 *   [1] Title | https://... | 2026-01-15
 *   snippet / content
 *
 * Avoids 4-space indentation bloat, Markdown-link paren breakage, and XML/JSON
 * escaping overhead while preserving verbatim code/markup in snippets.
 */
function formatResultBlock(index: number, result: WebResult): string[] {
	const headerParts = [result.title || "(untitled)", result.url];
	if (result.published) headerParts.push(result.published);

	const lines: string[] = [`[${index + 1}] ${headerParts.join(" | ")}`];
	const snippet = result.snippet ? normalizeWhitespace(result.snippet) : "";
	const content = result.content ? normalizeWhitespace(result.content) : "";

	if (content) {
		const snippetCore = snippet.endsWith("…") ? snippet.slice(0, -1).trimEnd() : snippet;
		const contentSupersedesSnippet = !snippetCore || content.startsWith(snippetCore);
		if (contentSupersedesSnippet) {
			lines.push(truncate(content, CONTENT_LIMIT));
		} else {
			if (snippet) lines.push(truncate(snippet, SNIPPET_LIMIT));
			lines.push(`content: ${truncate(content, CONTENT_LIMIT)}`);
		}
	} else if (snippet) {
		lines.push(truncate(snippet, SNIPPET_LIMIT));
	}
	return lines;
}

/** Formats single-query search results for the LLM. */
export function formatResultsForModel(
	provider: string,
	query: string,
	results: WebResult[],
	options: { notice?: string; cached?: boolean } = {},
): string {
	const lines: string[] = [];
	if (options.notice) lines.push(options.notice);
	if (results.length === 0) {
		lines.push(`No results for "${query}" (provider=${provider}).`);
		lines.push("Try different keywords, a wider time range, or fewer domain filters.");
		return lines.join("\n");
	}

	const header = [
		`provider=${provider}`,
		`results=${results.length}`,
		...(options.cached ? ["cached"] : []),
	].join(" ");
	lines.push(header);
	for (let i = 0; i < results.length; i++) {
		lines.push(...formatResultBlock(i, results[i]));
	}
	return lines.join("\n");
}

/** Formats multi-query batch search results (deduplicated across queries) for the LLM. */
export function formatBatchResultsForModel(batch: BatchSearchResult): string {
	const lines: string[] = [];
	const succeeded = batch.results.filter((entry) => !entry.error);
	const failed = batch.results.filter((entry) => entry.error);

	const providersUsed = [...new Set(succeeded.map((entry) => entry.provider).filter(Boolean))];
	const querySummary = batch.results.map((entry) => `"${entry.query}"`).join(" | ");

	if (batch.mergedResults.length === 0) {
		lines.push(`No results for queries ${querySummary}.`);
		for (const entry of failed) {
			lines.push(`Note: query "${entry.query}" failed (${entry.error}).`);
		}
		lines.push("Try different keywords, a wider time range, or fewer domain filters.");
		return lines.join("\n");
	}

	const providerLabel = providersUsed.length ? providersUsed.join(",") : "unknown";
	lines.push(`provider=${providerLabel} results=${batch.mergedResults.length} queries=${querySummary}`);
	for (const entry of failed) {
		lines.push(`Note: query "${entry.query}" failed (${entry.error}).`);
	}
	for (let i = 0; i < batch.mergedResults.length; i++) {
		lines.push(...formatResultBlock(i, batch.mergedResults[i]));
	}
	return lines.join("\n");
}

/**
 * Builds an ultra-lean LLM-facing tool description validated against blind
 * tool-use evals: omits unconfigured/disabled providers, avoids flattering
 * depth prose that triggers over-calling, and includes the omit-defaults cue
 * that eliminates parameter hesitation.
 */
export function buildToolDescription(
	configured: Set<string>,
	defaultProvider?: ProviderName,
): string {
	const available = PROVIDER_ORDER.filter((name) => configured.has(name));
	const base =
		"Search the web with concise keywords. Pass `query` or `queries` (max 5). Omit optional fields unless clearly needed. Filters apply to all queries.";

	if (available.length === 0) {
		return `${base}\nNo providers configured. Run /websearch.`;
	}

	if (available.length === 1) {
		const only = available[0];
		return `${base}\nProvider: ${only} (${PROVIDER_HINTS[only]}).`;
	}

	const entries = available.map((name) =>
		name === defaultProvider ? `${name}=default` : `${name}=${PROVIDER_HINTS[name]}`,
	);
	return `${base}\nProviders: ${entries.join(", ")}.`;
}

/**
 * Builds the ultra-lean LLM-facing description for `web_fetch`: lists only the
 * configured extractors in priority order and always mentions the direct HTTP
 * fallback so the model knows fetching still works without extractors.
 */
export function buildFetchToolDescription(
	extractors: Set<string>,
	defaultExtractor?: ProviderName,
): string {
	const base =
		"Fetch and extract readable content from 1-5 public web URLs. Omit optional fields unless clearly needed.";
	const available = PROVIDER_ORDER.filter((name) => extractors.has(name));

	if (available.length === 0) {
		return `${base}\nExtractor: direct (HTTP).`;
	}

	const entries = available.map((name) =>
		name === defaultExtractor ? `${name}=default` : name,
	);
	return `${base}\nExtractors: ${entries.join(", ")}, direct (HTTP fallback).`;
}

/**
 * Formats fetched pages in the compact flat format: a one-line header followed
 * by one block per page, separated by a single blank line so multi-URL
 * boundaries stay clear even with multi-paragraph Markdown content.
 */
export function formatFetchedPagesForModel(
	provider: string,
	pages: FetchedPage[],
	options: { cached?: boolean; notice?: string } = {},
): string {
	const lines: string[] = [];
	if (options.notice) lines.push(options.notice);
	lines.push(`provider=${provider} pages=${pages.length}${options.cached ? " cached" : ""}`);

	for (let i = 0; i < pages.length; i++) {
		const page = pages[i];
		if (i > 0) lines.push("");
		const headerParts = [page.title || "(untitled)", page.url];
		if (page.truncated) headerParts.push("truncated");
		lines.push(`[${i + 1}] ${headerParts.join(" | ")}`);
		if (page.error) {
			lines.push(`error: ${page.error}`);
		} else if (page.content.trim()) {
			lines.push(page.content.trim());
		} else {
			lines.push("(empty content)");
		}
	}
	return lines.join("\n");
}
