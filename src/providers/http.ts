/**
 * Minimal HTTP helper shared by all providers: global fetch, timeout, retries
 * on transient failures (with Retry-After awareness), and error bodies
 * surfaced through ProviderError.
 */

import { setTimeout as delay } from "node:timers/promises";
import { ProviderError } from "./types.js";

export interface HttpOptions {
	url: string;
	method?: "GET" | "POST";
	headers?: Record<string, string>;
	/** JSON body; sent as application/json. */
	body?: unknown;
	/** Request timeout in milliseconds. Default: 10s. */
	timeoutMs?: number;
	/** Caller abort signal (e.g. the tool execution signal). */
	signal?: AbortSignal;
	/**
	 * Number of retries on transient failures (429/5xx and network errors).
	 * `retries: 1` (default) means up to 2 total attempts; `retries: 0`
	 * performs a single attempt with no retry (used for fast failover).
	 */
	retries?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
/** Statuses whose Retry-After header is honored. */
const RETRY_AFTER_STATUS = new Set([429, 503]);
/** Retry-After values above this are treated as "give up now, fail over". */
const LONG_RETRY_AFTER_MS = 3_000;
const DEFAULT_RETRY_DELAY_MS = 1_200;
const MIN_RETRY_DELAY_MS = 200;

/**
 * Parses a Retry-After header value into milliseconds.
 * Supports delay-seconds (integer) and HTTP-date formats; returns undefined
 * for missing or unparseable values.
 */
export function parseRetryAfterMs(header: string | null | undefined): number | undefined {
	if (typeof header !== "string") return undefined;
	const value = header.trim();
	if (!value) return undefined;
	if (/^\d+$/.test(value)) return Number.parseInt(value, 10) * 1_000;
	const date = Date.parse(value);
	if (!Number.isNaN(date)) {
		const delta = date - Date.now();
		return delta > 0 ? delta : 0;
	}
	return undefined;
}

/** Combines a caller signal with a timeout into one abort signal, plus a cleanup function. */
function composeSignal(
	signal: AbortSignal | undefined,
	timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void } {
	const controller = new AbortController();
	const onAbort = () => controller.abort();
	if (signal) {
		if (signal.aborted) controller.abort();
		else signal.addEventListener("abort", onAbort, { once: true });
	}
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	const cleanup = () => {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
	};
	return { signal: controller.signal, cleanup };
}

async function waitForRetry(provider: string, signal: AbortSignal | undefined, delayMs: number): Promise<void> {
	try {
		await delay(delayMs, undefined, { signal });
	} catch (error) {
		if (signal?.aborted) throw new ProviderError(provider, "request aborted");
		throw error;
	}
}

async function readErrorBody(response: Response): Promise<string> {
	try {
		const text = await response.text();
		return text.slice(0, 500).replace(/\s+/g, " ").trim();
	} catch {
		return "";
	}
}

async function extractMessage(response: Response): Promise<string> {
	const body = await readErrorBody(response);
	if (!body) return response.statusText || `HTTP ${response.status}`;
	try {
		const parsed = JSON.parse(body) as Record<string, unknown>;
		for (const key of ["detail", "message", "error", "error_message"]) {
			const value = parsed[key];
			if (typeof value === "string" && value) return value;
			if (value && typeof value === "object") {
				const nested = value as Record<string, unknown>;
				if (typeof nested.error === "string" && nested.error) return nested.error;
				if (typeof nested.message === "string" && nested.message) return nested.message;
			}
		}
	} catch {
		// Not JSON; return raw body.
	}
	return body;
}

/**
 * Performs an HTTP request and parses the JSON response.
 * Retries transient failures (429/5xx, network errors) up to `options.retries`
 * times (default 1). On 429/503 the Retry-After header is honored: short waits
 * (<= 3s) are slept before retrying, long waits throw immediately so callers
 * can fail over to another provider. Throws ProviderError on failure.
 */
export async function fetchJson<T>(provider: string, options: HttpOptions): Promise<T> {
	const {
		url,
		method = "GET",
		headers = {},
		body,
		timeoutMs = DEFAULT_TIMEOUT_MS,
		signal,
		retries = 1,
	} = options;

	const totalAttempts = Math.max(0, retries) + 1;

	const headersWithAccept = {
		Accept: "application/json",
		...headers,
		...(body !== undefined ? { "Content-Type": "application/json" } : {}),
	};

	let lastError: ProviderError | undefined;
	let pendingRetryDelayMs = DEFAULT_RETRY_DELAY_MS;

	for (let attempt = 0; attempt < totalAttempts; attempt++) {
		if (signal?.aborted) throw new ProviderError(provider, "request aborted");
		if (attempt > 0) {
			await waitForRetry(provider, signal, pendingRetryDelayMs);
		}

		const composed = composeSignal(signal, timeoutMs);
		try {
			const response = await fetch(url, {
				method,
				headers: headersWithAccept,
				body: body !== undefined ? JSON.stringify(body) : undefined,
				signal: composed.signal,
			});

			if (!response.ok) {
				const retryAfterMs = RETRY_AFTER_STATUS.has(response.status)
					? parseRetryAfterMs(response.headers.get("retry-after"))
					: undefined;
				const isLastAttempt = attempt === totalAttempts - 1;

				if (RETRYABLE_STATUS.has(response.status) && !isLastAttempt) {
					// Long Retry-After: do not sleep/retry; fail over immediately.
					if (retryAfterMs !== undefined && retryAfterMs > LONG_RETRY_AFTER_MS) {
						const message = await extractMessage(response);
						throw new ProviderError(
							provider,
							`HTTP ${response.status}: ${message}`,
							response.status,
							retryAfterMs,
						);
					}
					// Short Retry-After: honor it (>= 200 ms) instead of the fixed delay.
					pendingRetryDelayMs =
						retryAfterMs !== undefined
							? Math.max(MIN_RETRY_DELAY_MS, retryAfterMs)
							: DEFAULT_RETRY_DELAY_MS;
					lastError = new ProviderError(provider, `HTTP ${response.status}`, response.status, retryAfterMs);
					await response.body?.cancel();
					continue;
				}

				const message = await extractMessage(response);
				throw new ProviderError(
					provider,
					`HTTP ${response.status}: ${message}`,
					response.status,
					retryAfterMs,
				);
			}

			return (await response.json()) as T;
		} catch (error) {
			if (composed.signal.aborted) {
				throw new ProviderError(
					provider,
					signal?.aborted ? "request aborted" : `request timed out after ${timeoutMs} ms`,
				);
			}
			if (error instanceof ProviderError) {
				if (error.message === "request aborted") throw error;
				// Long Retry-After failure: already decided to fail over immediately.
				if (error.retryAfterMs !== undefined && error.retryAfterMs > LONG_RETRY_AFTER_MS) throw error;
				lastError = error;
				if (error.status && !RETRYABLE_STATUS.has(error.status)) throw error;
				continue;
			}
			if (error instanceof Error && error.name === "AbortError") {
				throw new ProviderError(
					provider,
					signal?.aborted ? "request aborted" : `request timed out after ${timeoutMs} ms`,
				);
			}
			lastError = new ProviderError(provider, error instanceof Error ? error.message : String(error));
			continue;
		} finally {
			composed.cleanup();
		}
	}

	throw lastError ?? new ProviderError(provider, "request failed");
}
