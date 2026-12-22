# pi-websearch

Web search and URL extraction tools for the [Pi](https://pi.dev) coding agent: `web_search` and `web_fetch`, 7 providers, automatic fallback, and direct API calls, so research costs the API price, not model tokens.

## Install

```sh
pi install npm:@thgilciffart/pi-websearch
```

Set a provider's environment variable before starting Pi, or configure one in `~/.pi/agent/web-search/config.json`. Run `/reload` after installation in an open session.

```sh
export BRAVE_SEARCH_API_KEY="your-key"
pi
```

## Commands

Typing `/websearch ` in Pi opens live autocomplete for every subcommand.

| Command | Effect |
| --- | --- |
| `/websearch` (or `/websearch status`) | Provider status report in four sections: `Current Default`, `[Available]`, `[Not configured]`, `[Disabled]`. Live credit usage is queried for Tavily, Firecrawl, and Context.dev. Every provider row carries a uniform clickable OSC 8 link — `usage ↗` in `[Available]`, `dashboard ↗` in `[Not configured]` — falling back to the raw URL on terminals without hyperlink support. Cooling-down providers are marked `(cooldown)`. |
| `/websearch config` | Interactive TUI dialog to toggle providers (`Space`), set default provider (`d`) or reset to `auto` (`a`), set API keys with masked input or SearXNG URL (`Enter`), and clear stored credentials (`x`). Writes `0o600` `~/.pi/agent/web-search/config.json` and hot-reloads immediately. |
| `/websearch reload` | Re-reads the config files, rebuilds providers, and clears the result cache and cooldown state. |
| `/websearch help` | Lists all `/websearch` subcommands and valid provider names. |
| `/websearch <query>` | Quick three-result test search with the default provider. |

## Providers

Automatic selection uses the first configured, enabled provider in this order:

| Provider | Environment variable | Live usage | Fetch / Extract |
| --- | --- | --- | --- |
| `tavily` | `TAVILY_API_KEY` | `/usage` | `/extract` |
| `firecrawl` | `FIRECRAWL_API_KEY` | `/v2/team/credit-usage` | `/v2/scrape` |
| `exa` | `EXA_API_KEY` | — | `/contents` |
| `brave` | `BRAVE_SEARCH_API_KEY`, alias `BRAVE_API_KEY` | — | `direct` HTTP fallback |
| `serper` | `SERPER_API_KEY` | — | `direct` HTTP fallback |
| `contextdev` | `CONTEXT_DEV_API_KEY`, alias `CONTEXT_API_KEY` | `/v1/org/usage` | `/v1/web/scrape` |
| `searxng` | `SEARXNG_URL`, the instance base URL | — | `direct` HTTP fallback |

Native extractors use the provider's own credit. `direct` is a zero-key HTTP fetcher with a lightweight HTML-to-readable-text converter, always available as the last fetch candidate.

## Configure providers

On first run, the extension creates `~/.pi/agent/web-search/config.json` with all providers listed. Existing files remain intact. Project settings in `.pi/web-search.json` override global settings field by field. Environment variables override credentials.

Config changes are hot-reloaded: edits to `~/.pi/agent/web-search/config.json` or `.pi/web-search.json` take effect on the next search without restarting Pi, and the cache is cleared when they do.

```json
{
	"defaultProvider": "brave",
	"maxResults": 8,
	"providers": {
		"brave": { "apiKey": "your-key" },
		"searxng": { "baseUrl": "http://localhost:8080" },
		"exa": { "enabled": false }
	}
}
```

| Setting | Effect |
| --- | --- |
| `defaultProvider` | Default provider ID. `"auto"` uses the first available provider. |
| `fallbackOrder` | Provider IDs to prioritize before the built-in order. |
| `maxResults` | Default result count. Defaults to 5, capped at 20. |
| `providers.<id>.enabled` | `false` prevents all use of that provider, including explicit requests. |
| `providers.<id>.apiKey` | Credential when no environment variable supplies one. |

Provider-specific options: `tavily.searchDepth`, `firecrawl.scrape`, `firecrawl.country`, `firecrawl.location`, `exa.type`, `exa.maxCharacters`, `serper.gl`, `serper.hl`, `contextdev.highlights`, `contextdev.highlightsMaxCharacters`, `searxng.baseUrl`, and `searxng.language`. SearXNG uses `baseUrl` instead of `apiKey`.

## Tool reference

### `web_search`

| Parameter | Meaning |
| --- | --- |
| `query` | Search text. Provide either `query` or `queries`. |
| `queries` | Up to 5 related queries run in parallel, with results merged and deduplicated. |
| `provider` | Provider ID. Only exposed when 2+ providers are configured. Omit for automatic selection and fallback. |
| `max_results` | Result count per query, 1 to 20. Defaults to the configured count. |
| `time_range` | `day`, `week`, `month`, or `year`. Support varies by provider. |
| `include_domains` | Array of domains to include. Bare hostnames and full URLs are normalized to hostnames automatically; Firecrawl uses native domain filters. |
| `exclude_domains` | Array of domains to exclude, normalized the same way; Firecrawl uses native domain filters. |
| `depth` | `fast` for quick snippets, `deep` for richer extraction. Support varies by provider. |
| `topic` | `general` (default) or `news`. Support varies by provider. |

An automatic search tries at most three providers if requests fail. Naming a provider disables fallback. Cancellation stops retry waits and further fallback requests.

Results include the answering provider and `structuredContent` with `provider`, `query`, and `results`. Each result carries `title`, `url`, `snippet`, and optionally `content`, `published`, and `score`.

### `web_fetch`

| Parameter | Meaning |
| --- | --- |
| `url` | Single URL to fetch. Provide either `url` or `urls`. |
| `urls` | Up to 5 URLs, fetched in parallel. |
| `provider` | A configured extractor (`tavily`, `firecrawl`, `exa`, `contextdev`) or `direct`. Only exposed when at least one extractor is configured. Omit for automatic selection and fallback. |
| `max_chars` | Extracted text per URL. Defaults to 12,000, capped at 50,000. |

- **Routing** — automatic fetches try up to two configured extractors, then the zero-key `direct` HTTP fetcher. Naming a provider disables fallback.
- **Direct-first for raw text** — when every requested URL is naturally plain text (`raw.githubusercontent.com`, `gist.githubusercontent.com`, `*.md` / `*.txt` / `*.json` / `*.yaml` / `*.toml`, `/llms.txt`, `/llms-full.txt`), `direct` runs first at zero credit cost, with extractors kept as fallback.
- **SSRF protection** — only `http`/`https` URLs at public hosts are fetched. Private and local addresses (`localhost`, `127.*`, `10.*`, `172.16-31.*`, `192.168.*`, `169.254.*`, `fc00::/7`, `fe80::/10`, `::1`) are blocked before the request and again after redirects. Direct fetches time out after 10 seconds and read at most 2 MB per page.
- **Output** — pages carry `url`, optional `title`, `content`, `truncated`, and `error`, plus `structuredContent` with `provider` and `pages`. Fetches share the search engine's TTL cache, in-flight deduplication, and fast failover.

## Performance and reliability

- **Parallel execution** — the tool runs with parallel execution mode, and `queries` fans out up to 5 searches at once.
- **Caching** — in-memory TTL result cache with LRU eviction, plus in-flight deduplication so identical concurrent searches share one request.
- **Fast failover** — a failed provider hands off to the next candidate immediately (no retry wait), with `Retry-After` respected when rate-limited. Only the last candidate retries.
- **Per-provider cooldowns** — auth/quota errors cool a provider down for 30 minutes, rate limits for at least 2 minutes, and repeated generic failures for 2 minutes; cooled-down providers are tried last.
- **URL hygiene** — tracking parameters (`utm_*`, `fbclid`, `gclid`, `mc_cid`, `mc_eid`, `msclkid`) are stripped and results are deduplicated by canonical URL.

## Develop

```sh
bun install
./scripts/link-pi-types.sh
bun run typecheck
bun test
pi -e ./src/index.ts
```

To add a provider, implement `SearchProvider` in `src/providers/` and register it in `src/providers/index.ts`.

[MIT license](LICENSE).
