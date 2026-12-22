/**
 * pi-web-search — web search and URL extraction tools for the pi coding agent.
 *
 * Registers `web_search` and `web_fetch` backed by seven providers
 * (Tavily, Firecrawl, Exa, Brave, Serper, Context.dev, SearXNG) plus direct
 * HTTP extraction and a `/websearch` status & management command.
 *
 * Configuration: environment variables per provider, or a JSON config file at
 * ~/.pi/agent/web-search/config.json (or .pi/web-search.json in a project).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { getCapabilities, Text, type AutocompleteItem } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
	clearProviderCredential,
	configFilesFingerprint,
	disabledProviderNames,
	effectiveFallbackOrder,
	ensureConfigFile,
	globalConfigPath,
	inspectProviderCredentials,
	pickDefaultProvider,
	resolveSettings,
	setDefaultProvider,
	setProviderCredential,
	setProviderEnabled,
	type WebSearchSettings,
} from "./config.js";
import { WebSearchConfigureDialog, type ConfigureSnapshot } from "./configure-ui.js";
import {
	createFetchEngine,
	DEFAULT_FETCH_MAX_CHARS,
	MAX_FETCH_CHARS_CAP,
	MAX_FETCH_URLS,
} from "./fetch-engine.js";
import {
	buildFetchToolDescription,
	buildToolDescription,
	formatBatchResultsForModel,
	formatFetchedPagesForModel,
	formatResultsForModel,
} from "./format.js";
import {
	buildProviders,
	PROVIDER_ENV_VARS,
	PROVIDER_ORDER,
	PROVIDER_USAGE_URLS,
	type ProviderName,
} from "./providers/index.js";
import {
	normalizeDomains,
	ProviderError,
	truncate,
	type FetchedPage,
	type SearchDepth,
	type SearchProvider,
	type SearchTopic,
	type TimeRange,
	type WebResult,
} from "./providers/types.js";
import { createSearchEngine } from "./search-engine.js";
import { formatStatusReport, formatUsageLink } from "./status.js";

const MAX_RESULTS_HARD_CAP = 20;
const MAX_BATCH_QUERIES = 5;

interface WebSearchToolDetails {
	provider: string;
	query: string;
	queries?: string[];
	resultCount: number;
	results: Array<Pick<WebResult, "title" | "url" | "snippet" | "published">>;
	fallbackFrom?: string;
	cached?: boolean;
	progress?: string;
}

interface WebFetchToolDetails {
	provider: string;
	urls: string[];
	pageCount: number;
	pages: Array<{ url: string; title?: string; chars: number; truncated?: boolean; error?: string }>;
	fallbackFrom?: string;
	cached?: boolean;
	progress?: string;
}

interface SearchToolParams {
	query?: string;
	queries?: string[];
	provider?: ProviderName;
	max_results?: number;
	time_range?: TimeRange;
	include_domains?: string[];
	exclude_domains?: string[];
	depth?: SearchDepth;
	topic?: SearchTopic;
}

interface FetchToolParams {
	url?: string;
	urls?: string[];
	provider?: ProviderName | "direct";
	max_chars?: number;
}

interface RuntimeState {
	fingerprint: string;
	settings: WebSearchSettings;
	providers: SearchProvider[];
	providerByName: Map<string, SearchProvider>;
	configuredNames: Set<string>;
	disabledNames: Set<string>;
	defaultProvider?: ProviderName;
	fallbackOrder: ProviderName[];
}

export interface RegisterOptions {
	/** Override global config path (for isolated tests). */
	globalPath?: string;
	/** Override initial working directory (for isolated tests). */
	cwd?: string;
}

function buildSearchParams(availableProviders: ProviderName[], defaultMaxResults = 5) {
	return Type.Object({
		query: Type.Optional(Type.String()),
		queries: Type.Optional(
			Type.Array(Type.String(), {
				minItems: 1,
				maxItems: MAX_BATCH_QUERIES,
			}),
		),
		...(availableProviders.length > 1
			? {
					provider: Type.Optional(
						StringEnum(availableProviders as [ProviderName, ...ProviderName[]]),
					),
				}
			: {}),
		max_results: Type.Optional(
			Type.Number({
				minimum: 1,
				maximum: MAX_RESULTS_HARD_CAP,
				description: `Default ${defaultMaxResults}.`,
			}),
		),
		time_range: Type.Optional(StringEnum(["day", "week", "month", "year"] as const)),
		include_domains: Type.Optional(Type.Array(Type.String())),
		exclude_domains: Type.Optional(Type.Array(Type.String())),
		depth: Type.Optional(
			StringEnum(["fast", "deep"] as const, {
				description: "Default fast.",
			}),
		),
		topic: Type.Optional(StringEnum(["general", "news"] as const)),
	});
}

function buildFetchParams(extractors: ProviderName[]) {
	const providerChoices: readonly (ProviderName | "direct")[] = [...extractors, "direct"];
	return Type.Object({
		url: Type.Optional(Type.String()),
		urls: Type.Optional(
			Type.Array(Type.String(), {
				minItems: 1,
				maxItems: MAX_FETCH_URLS,
			}),
		),
		...(extractors.length > 0
			? {
					provider: Type.Optional(StringEnum(providerChoices)),
				}
			: {}),
		max_chars: Type.Optional(
			Type.Number({
				minimum: 500,
				maximum: MAX_FETCH_CHARS_CAP,
				description: `Default ${DEFAULT_FETCH_MAX_CHARS}.`,
			}),
		),
	});
}

const SearchOutput = Type.Object({
	provider: Type.String(),
	query: Type.String(),
	results: Type.Array(
		Type.Object({
			title: Type.String(),
			url: Type.String(),
			snippet: Type.String(),
			content: Type.Optional(Type.String()),
			published: Type.Optional(Type.String()),
			score: Type.Optional(Type.Number()),
		}),
	),
});

const FetchOutput = Type.Object({
	provider: Type.String(),
	pages: Type.Array(
		Type.Object({
			url: Type.String(),
			title: Type.Optional(Type.String()),
			content: Type.String(),
			truncated: Type.Optional(Type.Boolean()),
			error: Type.Optional(Type.String()),
		}),
	),
});

function toStructuredResults(results: WebResult[]) {
	return results.map((r) => {
		const item: {
			title: string;
			url: string;
			snippet: string;
			content?: string;
			published?: string;
			score?: number;
		} = {
			title: r.title,
			url: r.url,
			snippet: truncate(r.snippet, 1_000),
		};
		if (r.content) item.content = truncate(r.content, 2_000);
		if (r.published) item.published = r.published;
		if (typeof r.score === "number") item.score = r.score;
		return item;
	});
}

function toDetailResults(results: WebResult[]) {
	return results.map((r) => ({
		title: r.title,
		url: r.url,
		snippet: truncate(r.snippet, 300),
		published: r.published,
	}));
}

function toStructuredPages(pages: FetchedPage[]) {
	return pages.map((page) => {
		const item: {
			url: string;
			title?: string;
			content: string;
			truncated?: boolean;
			error?: string;
		} = {
			url: page.url,
			content: page.content,
		};
		if (page.title) item.title = page.title;
		if (page.truncated) item.truncated = true;
		if (page.error) item.error = page.error;
		return item;
	});
}

function toDetailPages(pages: FetchedPage[]) {
	return pages.map((page) => ({
		url: page.url,
		title: page.title,
		chars: page.content.length,
		truncated: page.truncated,
		error: page.error,
	}));
}

function buildRuntimeState(cwd?: string, globalPath?: string): RuntimeState {
	const fingerprint = configFilesFingerprint(cwd, globalPath);
	const settings = resolveSettings(cwd, globalPath);
	const providers = buildProviders(settings.providers);
	const providerByName = new Map(providers.map((p) => [p.name, p]));
	const configuredNames = new Set(providers.map((p) => p.name));
	const disabledNames = disabledProviderNames(settings);
	const defaultProvider = pickDefaultProvider(settings, [...configuredNames]);
	const fallbackOrder = effectiveFallbackOrder(settings);
	return {
		fingerprint,
		settings,
		providers,
		providerByName,
		configuredNames,
		disabledNames,
		defaultProvider,
		fallbackOrder,
	};
}

export function registerWebSearchExtension(pi: ExtensionAPI, options: RegisterOptions = {}) {
	const resolvedGlobalPath = options.globalPath ?? globalConfigPath();
	// Create the global config file with every provider pre-populated on first run.
	ensureConfigFile(resolvedGlobalPath);

	const searchEngine = createSearchEngine();
	const fetchEngine = createFetchEngine();
	let runtime = buildRuntimeState(options.cwd, resolvedGlobalPath);

	/** Auto-reloads settings & providers whenever config files or cwd change. */
	const refreshRuntime = (cwd?: string, force = false): RuntimeState => {
		const effectiveCwd = cwd ?? options.cwd;
		const nextFingerprint = configFilesFingerprint(effectiveCwd, resolvedGlobalPath);
		if (force || nextFingerprint !== runtime.fingerprint) {
			runtime = buildRuntimeState(effectiveCwd, resolvedGlobalPath);
			searchEngine.clearCache();
			fetchEngine.clearCache();
		}
		return runtime;
	};

	const availableAtLoad = PROVIDER_ORDER.filter((name) => runtime.configuredNames.has(name));
	const extractorsAtLoad = PROVIDER_ORDER.filter((name) => {
		const provider = runtime.providerByName.get(name);
		return typeof provider?.fetch === "function";
	});
	const defaultExtractorAtLoad =
		runtime.defaultProvider && extractorsAtLoad.includes(runtime.defaultProvider)
			? runtime.defaultProvider
			: extractorsAtLoad[0];

	pi.registerTool({
		name: "web_search",
		label: "Web Search",
		description: buildToolDescription(runtime.configuredNames, runtime.defaultProvider),
		promptSnippet: "Search the web for current information.",
		parameters: buildSearchParams(availableAtLoad, runtime.settings.maxResults ?? 5),
		outputSchema: SearchOutput,
		executionMode: "parallel",
		annotations: {
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: false,
			openWorldHint: true,
		},

		async execute(_toolCallId, rawParams, signal, onUpdate, ctx) {
			const params = rawParams as SearchToolParams;
			const state = refreshRuntime(ctx?.cwd);

			// Collect normalized queries from `query` and/or `queries`.
			const rawQueries: string[] = [];
			if (typeof params.query === "string" && params.query.trim()) {
				rawQueries.push(params.query.trim());
			}
			if (Array.isArray(params.queries)) {
				for (const q of params.queries) {
					if (typeof q === "string" && q.trim()) rawQueries.push(q.trim());
				}
			}
			const uniqueQueries = [...new Set(rawQueries)].slice(0, MAX_BATCH_QUERIES);

			if (uniqueQueries.length === 0) {
				return {
					content: [
						{ type: "text", text: "Error: provide a non-empty `query` or `queries` array." },
					],
					details: { provider: "none", query: "", resultCount: 0, results: [] } as WebSearchToolDetails,
					isError: true,
				};
			}

			// Explicitly requesting a disabled or unconfigured provider is a setup
			// problem, not a search failure: tell the model how to fix it.
			if (params.provider && !state.providerByName.has(params.provider)) {
				if (state.disabledNames.has(params.provider)) {
					return {
						content: [
							{
								type: "text",
								text:
									`Provider "${params.provider}" is disabled in the web search config file. ` +
									`Run /websearch config or edit ${resolvedGlobalPath}. ` +
									`Configured providers: ${[...state.configuredNames].join(", ") || "none"}.`,
							},
						],
						details: {
							provider: params.provider,
							query: uniqueQueries[0],
							resultCount: 0,
							results: [],
						} as WebSearchToolDetails,
						isError: true,
					};
				}
				const envHint = PROVIDER_ENV_VARS[params.provider];
				const disabledHint = state.disabledNames.size
					? ` Disabled in config: ${[...state.disabledNames].join(", ")}.`
					: "";
				return {
					content: [
						{
							type: "text",
							text:
								`Provider "${params.provider}" is not configured. ` +
								(envHint?.length
									? `Set ${envHint.join(" or ")}, or configure the provider in ${resolvedGlobalPath}. `
									: "") +
								`Configured providers: ${[...state.configuredNames].join(", ") || "none"}.${disabledHint}`,
						},
					],
					details: {
						provider: params.provider,
						query: uniqueQueries[0],
						resultCount: 0,
						results: [],
					} as WebSearchToolDetails,
					isError: true,
				};
			}

			const maxResults = Math.min(
				Math.max(1, Math.floor(params.max_results ?? state.settings.maxResults ?? 5)),
				MAX_RESULTS_HARD_CAP,
			);
			const includeDomains = normalizeDomains(params.include_domains);
			const excludeDomains = normalizeDomains(params.exclude_domains);

			const searchCtx = {
				providerByName: state.providerByName,
				defaultProvider: state.defaultProvider,
				fallbackOrder: state.fallbackOrder,
			};

			const onProgress = onUpdate
				? (message: string) => {
						onUpdate({
							content: [{ type: "text", text: message }],
							details: {
								provider: params.provider ?? state.defaultProvider ?? "auto",
								query: uniqueQueries[0],
								queries: uniqueQueries.length > 1 ? uniqueQueries : undefined,
								resultCount: 0,
								results: [],
								progress: message,
							} as WebSearchToolDetails,
						});
					}
				: undefined;

			try {
				if (uniqueQueries.length > 1) {
					const batch = await searchEngine.searchBatch(
						searchCtx,
						{
							provider: params.provider,
							queries: uniqueQueries,
							maxResults,
							timeRange: params.time_range,
							includeDomains,
							excludeDomains,
							depth: params.depth,
							topic: params.topic,
						},
						{ signal, onProgress },
					);

					const succeeded = batch.results.filter((r) => !r.error);
					if (succeeded.length === 0) {
						const summary = batch.results.map((r) => `"${r.query}": ${r.error}`).join("; ");
						throw new ProviderError(params.provider ?? state.defaultProvider ?? "web-search", summary);
					}

					const providersUsed = [...new Set(succeeded.map((r) => r.provider).filter(Boolean))];
					const providerLabel = providersUsed.join(", ") || state.defaultProvider || "unknown";
					const displayQuery = uniqueQueries.join(" | ");
					const details: WebSearchToolDetails = {
						provider: providerLabel,
						query: displayQuery,
						queries: uniqueQueries,
						resultCount: batch.mergedResults.length,
						results: toDetailResults(batch.mergedResults),
						cached: succeeded.every((r) => r.cached),
					};

					return {
						content: [{ type: "text", text: formatBatchResultsForModel(batch) }],
						structuredContent: {
							provider: providerLabel,
							query: displayQuery,
							results: toStructuredResults(batch.mergedResults),
						},
						details,
					};
				}

				const query = uniqueQueries[0];
				const { provider, results, fallbackFrom, cached } = await searchEngine.search(
					searchCtx,
					{
						provider: params.provider,
						query,
						maxResults,
						timeRange: params.time_range,
						includeDomains,
						excludeDomains,
						depth: params.depth,
						topic: params.topic,
					},
					{ signal, onProgress },
				);

				const notice = fallbackFrom
					? `Note: provider ${fallbackFrom} failed. Fell back to ${provider}.`
					: undefined;

				const details: WebSearchToolDetails = {
					provider,
					query,
					resultCount: results.length,
					results: toDetailResults(results),
					fallbackFrom,
					cached,
				};

				return {
					content: [
						{
							type: "text",
							text: formatResultsForModel(provider, query, results, { notice, cached }),
						},
					],
					structuredContent: {
						provider,
						query,
						results: toStructuredResults(results),
					},
					details,
				};
			} catch (error) {
				const message =
					error instanceof ProviderError
						? error.message
						: error instanceof Error
							? error.message
							: String(error);
				return {
					content: [
						{
							type: "text",
							text: `Web search failed. ${message}\nTry a different provider, or run /websearch to check configured providers and API keys.`,
						},
					],
					details: {
						provider: params.provider ?? state.defaultProvider ?? "unknown",
						query: uniqueQueries[0],
						queries: uniqueQueries.length > 1 ? uniqueQueries : undefined,
						resultCount: 0,
						results: [],
					} as WebSearchToolDetails,
					isError: true,
				};
			}
		},

		renderCall(rawArgs, theme) {
			const args = rawArgs as SearchToolParams;
			const label =
				args.queries && args.queries.length > 1
					? `${args.queries.length} queries: "${args.queries[0]}", …`
					: `"${args.query ?? args.queries?.[0] ?? ""}"`;
			let text = theme.fg("toolTitle", theme.bold("web_search ")) + theme.fg("muted", label);
			if (args.provider) text += ` ${theme.fg("accent", `[${args.provider}]`)}`;
			const tags = [args.topic === "news" ? "news" : undefined, args.depth, args.time_range].filter(
				Boolean,
			);
			if (tags.length > 0) text += ` ${theme.fg("dim", `(${tags.join(", ")})`)}`;
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded }, theme) {
			const details = result.details as WebSearchToolDetails | undefined;
			if (!details) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "", 0, 0);
			}
			if (details.progress) {
				return new Text(theme.fg("dim", details.progress), 0, 0);
			}
			if (result.isError) {
				const text = result.content[0];
				return new Text(theme.fg("error", text?.type === "text" ? text.text : "Web search failed"), 0, 0);
			}
			if (details.resultCount === 0) {
				return new Text(theme.fg("warning", "No results"), 0, 0);
			}

			let text =
				theme.fg("success", "✓ ") +
				theme.fg("muted", `${details.resultCount} result(s) via `) +
				theme.fg("accent", details.provider);
			if (details.cached) {
				text += theme.fg("dim", " (cached)");
			}
			if (details.fallbackFrom) {
				text += theme.fg("dim", ` (fallback from ${details.fallbackFrom})`);
			}

			const display = expanded ? details.results : details.results.slice(0, 3);
			for (const item of display) {
				text += `\n${theme.fg("text", `• ${item.title || item.url}`)}`;
				if (item.snippet) {
					text += `\n  ${theme.fg("dim", truncate(item.snippet, 200))}`;
				}
			}
			if (!expanded && details.results.length > 3) {
				text += `\n${theme.fg("dim", `… ${details.results.length - 3} more`)}`;
			}
			return new Text(text, 0, 0);
		},
	});

	pi.registerTool({
		name: "web_fetch",
		label: "Web Fetch",
		description: buildFetchToolDescription(new Set(extractorsAtLoad), defaultExtractorAtLoad),
		promptSnippet: "Fetch and extract readable content from web URLs.",
		parameters: buildFetchParams(extractorsAtLoad),
		outputSchema: FetchOutput,
		executionMode: "parallel",
		annotations: {
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: true,
		},

		async execute(_toolCallId, rawParams, signal, onUpdate, ctx) {
			const params = rawParams as FetchToolParams;
			const state = refreshRuntime(ctx?.cwd);

			const rawUrls: string[] = [];
			if (typeof params.url === "string" && params.url.trim()) {
				rawUrls.push(params.url.trim());
			}
			if (Array.isArray(params.urls)) {
				for (const u of params.urls) {
					if (typeof u === "string" && u.trim()) rawUrls.push(u.trim());
				}
			}
			const uniqueUrls = [...new Set(rawUrls)].slice(0, MAX_FETCH_URLS);

			if (uniqueUrls.length === 0) {
				return {
					content: [{ type: "text", text: "Error: provide a non-empty `url` or `urls` array." }],
					details: { provider: "none", urls: [], pageCount: 0, pages: [] } as WebFetchToolDetails,
					isError: true,
				};
			}

			if (params.provider && params.provider !== "direct" && !state.providerByName.has(params.provider)) {
				if (state.disabledNames.has(params.provider)) {
					return {
						content: [
							{
								type: "text",
								text:
									`Provider "${params.provider}" is disabled in the web search config file. ` +
									`Run /websearch config or use provider "direct".`,
							},
						],
						details: {
							provider: params.provider,
							urls: uniqueUrls,
							pageCount: 0,
							pages: [],
						} as WebFetchToolDetails,
						isError: true,
					};
				}
				const envHint = PROVIDER_ENV_VARS[params.provider];
				return {
					content: [
						{
							type: "text",
							text:
								`Provider "${params.provider}" is not configured. ` +
								(envHint?.length ? `Set ${envHint.join(" or ")}, or ` : "") +
								`use provider "direct" (no API key required).`,
						},
					],
					details: {
						provider: params.provider,
						urls: uniqueUrls,
						pageCount: 0,
						pages: [],
					} as WebFetchToolDetails,
					isError: true,
				};
			}

			const onProgress = onUpdate
				? (message: string) => {
						onUpdate({
							content: [{ type: "text", text: message }],
							details: {
								provider: params.provider ?? "auto",
								urls: uniqueUrls,
								pageCount: 0,
								pages: [],
								progress: message,
							} as WebFetchToolDetails,
						});
					}
				: undefined;

			try {
				const { provider, pages, fallbackFrom, cached } = await fetchEngine.fetch(
					{
						providerByName: state.providerByName,
						defaultProvider: state.defaultProvider,
						fallbackOrder: state.fallbackOrder,
					},
					{
						provider: params.provider,
						urls: uniqueUrls,
						maxChars: params.max_chars,
					},
					{ signal, onProgress },
				);

				const notice = fallbackFrom
					? `Note: extractor ${fallbackFrom} failed. Fell back to ${provider}.`
					: undefined;

				const details: WebFetchToolDetails = {
					provider,
					urls: uniqueUrls,
					pageCount: pages.length,
					pages: toDetailPages(pages),
					fallbackFrom,
					cached,
				};

				const allFailed = pages.length > 0 && pages.every((page) => page.error !== undefined);
				return {
					content: [
						{
							type: "text",
							text: formatFetchedPagesForModel(provider, pages, { notice, cached }),
						},
					],
					structuredContent: {
						provider,
						pages: toStructuredPages(pages),
					},
					details,
					...(allFailed ? { isError: true } : {}),
				};
			} catch (error) {
				const message =
					error instanceof ProviderError
						? error.message
						: error instanceof Error
							? error.message
							: String(error);
				return {
					content: [{ type: "text", text: `Web fetch failed. ${message}` }],
					details: {
						provider: params.provider ?? state.defaultProvider ?? "direct",
						urls: uniqueUrls,
						pageCount: 0,
						pages: [],
					} as WebFetchToolDetails,
					isError: true,
				};
			}
		},

		renderCall(rawArgs, theme) {
			const args = rawArgs as FetchToolParams;
			const label =
				args.urls && args.urls.length > 1
					? `${args.urls.length} URLs: ${args.urls[0]}, …`
					: (args.url ?? args.urls?.[0] ?? "");
			let text = theme.fg("toolTitle", theme.bold("web_fetch ")) + theme.fg("muted", label);
			if (args.provider) text += ` ${theme.fg("accent", `[${args.provider}]`)}`;
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded }, theme) {
			const details = result.details as WebFetchToolDetails | undefined;
			if (!details) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "", 0, 0);
			}
			if (details.progress) {
				return new Text(theme.fg("dim", details.progress), 0, 0);
			}
			if (result.isError) {
				const text = result.content[0];
				return new Text(theme.fg("error", text?.type === "text" ? text.text : "Web fetch failed"), 0, 0);
			}

			let text =
				theme.fg("success", "✓ ") +
				theme.fg("muted", `${details.pageCount} page(s) via `) +
				theme.fg("accent", details.provider);
			if (details.cached) text += theme.fg("dim", " (cached)");
			if (details.fallbackFrom) text += theme.fg("dim", ` (fallback from ${details.fallbackFrom})`);

			const display = expanded ? details.pages : details.pages.slice(0, 3);
			for (const page of display) {
				const status = page.error
					? theme.fg("error", `(${page.error})`)
					: theme.fg("dim", `(${page.chars.toLocaleString("en-US")} chars${page.truncated ? ", truncated" : ""})`);
				text += `\n${theme.fg("text", `• ${page.title || page.url}`)} ${status}`;
			}
			if (!expanded && details.pages.length > 3) {
				text += `\n${theme.fg("dim", `… ${details.pages.length - 3} more`)}`;
			}
			return new Text(text, 0, 0);
		},
	});

	const buildConfigureSnapshot = (cwd?: string): ConfigureSnapshot => {
		const state = refreshRuntime(cwd);
		const creds = inspectProviderCredentials(cwd ?? options.cwd, resolvedGlobalPath);
		return {
			defaultProvider: state.defaultProvider,
			defaultSetting: state.settings.defaultProvider ?? "auto",
			rows: PROVIDER_ORDER.map((name) => ({
				name,
				enabled: !state.disabledNames.has(name),
				configured: state.configuredNames.has(name),
				isDefault: state.defaultProvider === name,
				envVar: creds[name].envVar,
				configValue: creds[name].configValue,
			})),
		};
	};

	const formatHelpText = (): string =>
		[
			"Web search commands:",
			"  /websearch           Show provider status, live credit usage, and config",
			"  /websearch status    Same as /websearch",
			"  /websearch config    Interactive setup: toggle providers, set API keys & default",
			"  /websearch reload    Reload config files and clear cache/cooldowns",
			"  /websearch help      Show this command list",
			"  /websearch <query>   Run a quick 3-result test search",
			"",
			`Providers: ${PROVIDER_ORDER.join(", ")}`,
		].join("\n");

	pi.registerCommand("websearch", {
		description: "Web search status, interactive config (providers/keys/default), reload, or test query",
		getArgumentCompletions(argumentPrefix): AutocompleteItem[] | null {
			const hasTrailingSpace = /\s$/.test(argumentPrefix);
			const trimmed = argumentPrefix.trimStart();

			// Only complete the first subcommand token; free-form queries return null.
			if (/\s/.test(trimmed) || (trimmed && hasTrailingSpace)) return null;

			const prefix = trimmed.toLowerCase();
			const commands: AutocompleteItem[] = [
				{
					value: "status",
					label: "status",
					description: "Show providers, live credit usage, and config",
				},
				{
					value: "config",
					label: "config",
					description: "Interactive setup: enable/disable providers, set API keys & default",
				},
				{
					value: "reload",
					label: "reload",
					description: "Reload config files and clear cache",
				},
				{
					value: "help",
					label: "help",
					description: "Show available /websearch commands",
				},
			];

			const matches = prefix
				? commands.filter((item) => item.value.startsWith(prefix))
				: commands;
			return matches.length > 0 ? matches : null;
		},
		handler: async (args, ctx) => {
			const raw = (args ?? "").trim();
			const report = (message: string, level: "info" | "error" = "info") => {
				if (ctx.hasUI) {
					ctx.ui.notify(message, level);
				} else {
					console.log(message);
				}
			};

			const parts = raw ? raw.split(/\s+/) : [];
			const subcmd = parts[0]?.toLowerCase();

			if ((subcmd === "help" || subcmd === "-h" || subcmd === "--help") && parts.length === 1) {
				report(formatHelpText());
				return;
			}

			if (subcmd === "reload" && parts.length === 1) {
				const state = refreshRuntime(ctx.cwd, true);
				report(
					`Reloaded web_search config (${state.configuredNames.size} available, default: ${state.defaultProvider ?? "none"}). Cache cleared.`,
				);
				return;
			}

			if ((subcmd === "configure" || subcmd === "config") && parts.length === 1) {
				if (!ctx.hasUI || typeof ctx.ui.custom !== "function") {
					report(
						`Interactive configuration requires UI mode. Edit ${resolvedGlobalPath} or set provider env vars, then run /websearch reload.`,
					);
					return;
				}

				await ctx.ui.custom<void>(
					(tui, theme, _keybindings, done) =>
						new WebSearchConfigureDialog(
							{
								getSnapshot: () => buildConfigureSnapshot(ctx.cwd),
								onToggleEnabled: (provider, enabled) => {
									setProviderEnabled(provider, enabled, resolvedGlobalPath);
									const next = refreshRuntime(ctx.cwd, true);
									const hint =
										enabled && !next.configuredNames.has(provider)
											? ` (press Enter to set ${provider === "searxng" ? "URL" : "API key"})`
											: "";
									return `${enabled ? "Enabled" : "Disabled"} ${provider}.${hint}`;
								},
								onSetDefault: (target) => {
									setDefaultProvider(target, resolvedGlobalPath);
									const next = refreshRuntime(ctx.cwd, true);
									if (target === "auto") {
										return `Default set to auto (active: ${next.defaultProvider ?? "none"}).`;
									}
									const note = !next.configuredNames.has(target)
										? next.disabledNames.has(target)
											? " (disabled — press Space to enable)"
											: " (no key yet — press Enter to set)"
										: "";
									return `Default set to ${target}.${note}`;
								},
								onSetCredential: (provider, value) => {
									setProviderCredential(provider, value, resolvedGlobalPath);
									const next = refreshRuntime(ctx.cwd, true);
									const creds = inspectProviderCredentials(ctx.cwd, resolvedGlobalPath);
									const label = provider === "searxng" ? "base URL" : "API key";
									const envNote = creds[provider].envVar
										? ` (${creds[provider].envVar} in env overrides config)`
										: next.disabledNames.has(provider)
											? " (disabled — press Space to enable)"
											: "";
									return `Saved ${provider} ${label}.${envNote}`;
								},
								onClearCredential: (provider) => {
									clearProviderCredential(provider, resolvedGlobalPath);
									refreshRuntime(ctx.cwd, true);
									const creds = inspectProviderCredentials(ctx.cwd, resolvedGlobalPath);
									const label = provider === "searxng" ? "base URL" : "API key";
									const envNote = creds[provider].envVar
										? ` (${creds[provider].envVar} in env is still active)`
										: "";
									return `Cleared ${provider} ${label}.${envNote}`;
								},
								onDone: () => done(),
								requestRender: () => tui.requestRender(),
							},
							theme,
						),
				);

				refreshRuntime(ctx.cwd, true);
				return;
			}

			const state = refreshRuntime(ctx.cwd);

			if (!raw || (subcmd === "status" && parts.length === 1)) {
				const usageByProvider = await searchEngine.fetchUsage(state.providers);
				const usageUrls: Partial<Record<string, string>> = { ...PROVIDER_USAGE_URLS };
				for (const provider of state.providers) {
					if (provider.usageUrl) usageUrls[provider.name] = provider.usageUrl;
				}
				const healthByProvider = new Map<string, { cooledDownUntil?: number }>();
				for (const name of state.configuredNames) {
					healthByProvider.set(name, searchEngine.getProviderHealth(name));
				}

				const output = formatStatusReport({
					defaultProvider: state.defaultProvider,
					configuredNames: state.configuredNames,
					disabledNames: state.disabledNames,
					configFiles: state.settings.configFiles,
					usageByProvider,
					usageUrls,
					healthByProvider,
					theme: ctx.hasUI ? ctx.ui.theme : undefined,
					hyperlinks: ctx.hasUI ? getCapabilities().hyperlinks : false,
				});
				report(output);
				return;
			}

			// Quick test search with the default provider.
			try {
				const { provider, results, cached } = await searchEngine.search(
					{
						providerByName: state.providerByName,
						defaultProvider: state.defaultProvider,
						fallbackOrder: state.fallbackOrder,
					},
					{ query: raw, maxResults: 3 },
				);
				const useLinks = ctx.hasUI ? getCapabilities().hyperlinks : false;
				const theme = ctx.hasUI ? ctx.ui.theme : undefined;
				const summary = results
					.map((r, i) => {
						const link = formatUsageLink(r.url, { hyperlinks: useLinks, theme, label: r.url });
						return `${i + 1}. ${r.title}\n   ${link}`;
					})
					.join("\n");
				const tag = cached ? `${provider}, cached` : provider;
				report(
					results.length
						? `[${tag}] ${results.length} result(s):\n${summary}`
						: `[${tag}] No results`,
				);
			} catch (error) {
				report(
					`Search failed: ${error instanceof Error ? error.message : String(error)}`,
					"error",
				);
			}
		},
	});
}

export default function (pi: ExtensionAPI) {
	registerWebSearchExtension(pi);
}
