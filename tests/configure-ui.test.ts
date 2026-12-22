import { describe, expect, test } from "bun:test";
import {
	formatCredentialBadge,
	maskSecret,
	WebSearchConfigureDialog,
	type ConfigureDialogCallbacks,
	type ConfigureSnapshot,
} from "../src/configure-ui.js";
import { PROVIDER_ORDER, type ProviderName } from "../src/providers/index.js";

function makeHarness(overrides: Partial<ConfigureSnapshot> = {}) {
	let defaultSetting = overrides.defaultSetting ?? "auto";
	const enabled = new Map<ProviderName, boolean>(PROVIDER_ORDER.map((n) => [n, true]));
	const configValues = new Map<ProviderName, string>();
	const envVars = new Map<ProviderName, string>([["tavily", "TAVILY_API_KEY"]]);
	configValues.set("exa", "exa-secret-key-9876");
	enabled.set("serper", false);

	let closed = false;
	let renders = 0;

	const getSnapshot = (): ConfigureSnapshot => {
		const isConfigured = (name: ProviderName) =>
			enabled.get(name) !== false && Boolean(envVars.get(name) || configValues.get(name));
		const activeDefault =
			defaultSetting !== "auto" && isConfigured(defaultSetting as ProviderName)
				? (defaultSetting as ProviderName)
				: PROVIDER_ORDER.find((n) => isConfigured(n));

		return {
			defaultProvider: activeDefault,
			defaultSetting,
			rows: PROVIDER_ORDER.map((name) => ({
				name,
				enabled: enabled.get(name) !== false,
				configured: isConfigured(name),
				isDefault: activeDefault === name,
				envVar: envVars.get(name),
				configValue: configValues.get(name),
			})),
		};
	};

	const callbacks: ConfigureDialogCallbacks = {
		getSnapshot,
		onToggleEnabled: (provider, next) => {
			enabled.set(provider, next);
			return `${next ? "Enabled" : "Disabled"} ${provider}.`;
		},
		onSetDefault: (target) => {
			defaultSetting = target;
			return `Default set to ${target}.`;
		},
		onSetCredential: (provider, value) => {
			if (provider === "searxng" && !/^https?:\/\//.test(value)) {
				throw new Error("Invalid SearXNG URL");
			}
			configValues.set(provider, value);
			return `Saved ${provider} credential.`;
		},
		onClearCredential: (provider) => {
			configValues.delete(provider);
			return `Cleared ${provider} credential.`;
		},
		onDone: () => {
			closed = true;
		},
		requestRender: () => {
			renders += 1;
		},
	};

	const dialog = new WebSearchConfigureDialog(callbacks);
	return {
		dialog,
		getSnapshot,
		get closed() {
			return closed;
		},
		get renders() {
			return renders;
		},
		configValues,
		enabled,
		get defaultSetting() {
			return defaultSetting;
		},
	};
}

describe("configure-ui helpers", () => {
	test("maskSecret hides everything except the last 4 characters", () => {
		expect(maskSecret("tvly-dev-abcdef1234")).toBe("••••1234");
		expect(maskSecret("abcd")).toBe("••••");
		expect(maskSecret("ab")).toBe("••");
		expect(maskSecret("   ")).toBe("");
	});

	test("formatCredentialBadge shows env, masked key, searxng URL, or not set", () => {
		expect(
			formatCredentialBadge({
				name: "tavily",
				enabled: true,
				configured: true,
				isDefault: true,
				envVar: "TAVILY_API_KEY",
				configValue: "tvly-ignored",
			}),
		).toBe("key: env (TAVILY_API_KEY)");

		expect(
			formatCredentialBadge({
				name: "exa",
				enabled: true,
				configured: true,
				isDefault: false,
				configValue: "exa-12345678",
			}),
		).toBe("key: ••••5678");

		expect(
			formatCredentialBadge({
				name: "searxng",
				enabled: true,
				configured: true,
				isDefault: false,
				configValue: "http://localhost:8080",
			}),
		).toBe("url: http://localhost:8080");

		expect(
			formatCredentialBadge({
				name: "brave",
				enabled: true,
				configured: false,
				isDefault: false,
			}),
		).toBe("key: not set");
	});
});

describe("WebSearchConfigureDialog", () => {
	test("renders Pi-native inline panel with all 7 providers, masked keys, detail row, and footer", () => {
		const { dialog } = makeHarness();
		const lines = dialog.render(90);
		const output = lines.join("\n");

		// Full-width top and bottom rules, no floating box characters.
		expect(lines[0]).toBe("─".repeat(90));
		expect(lines.at(-1)).toBe("─".repeat(90));
		expect(output).not.toContain("╭");
		expect(output).not.toContain("╰");

		expect(output).toContain("Web Search Configuration");
		expect(output).toContain("Default: tavily (auto)");
		for (const name of PROVIDER_ORDER) {
			expect(output).toContain(name);
		}
		expect(output).toContain("→ ✓ tavily [default] (key: env (TAVILY_API_KEY))");
		expect(output).toContain("  ✓ exa (key: ••••9876)");
		expect(output).not.toContain("exa-secret-key-9876");
		expect(output).toContain("    serper [disabled]");
		expect(output).toContain("tavily · general · TAVILY_API_KEY · https://app.tavily.com/home");
		expect(output).toContain("Space toggle · d default · a auto · Enter key · x clear · Esc close · 6/7 enabled");
		for (const line of lines) {
			expect(line.length).toBeLessThanOrEqual(90);
		}
	});

	test("navigates with arrows/jk, toggles with Space, and sets default with d / a", () => {
		const h = makeHarness();

		// Move down twice (tavily -> firecrawl -> exa) and press `d` to pin default to exa.
		h.dialog.handleInput("\x1b[B");
		h.dialog.handleInput("j");
		h.dialog.handleInput("d");
		expect(h.defaultSetting).toBe("exa");
		expect(h.dialog.render(80).join("\n")).toContain("Default: exa (pinned: exa)");

		// Press `a` to reset default to auto.
		h.dialog.handleInput("a");
		expect(h.defaultSetting).toBe("auto");
		expect(h.dialog.render(80).join("\n")).toContain("Default: tavily (auto)");

		// Press Space on exa to disable it, then Space again to re-enable.
		h.dialog.handleInput(" ");
		expect(h.enabled.get("exa")).toBe(false);
		h.dialog.handleInput("\x1b[32u"); // Kitty CSI-u space
		expect(h.enabled.get("exa")).toBe(true);

		// Wrap up from index 0 to the last provider (searxng).
		h.dialog.handleInput("\x1b[A");
		h.dialog.handleInput("k");
		h.dialog.handleInput("\x1b[A");
		h.dialog.handleInput(" ");
		expect(h.enabled.get("searxng")).toBe(false);
	});

	test("edits API keys with masking, bracketed paste, backspace, Ctrl+U, and clear", () => {
		const h = makeHarness();

		// Move to firecrawl (index 1) and press Enter to edit key.
		h.dialog.handleInput("\x1b[B");
		h.dialog.handleInput("\r");

		// Empty Enter shows validation error without leaving edit mode.
		h.dialog.handleInput("\r");
		expect(h.dialog.render(80).join("\n")).toContain("API key cannot be empty.");

		// Type characters + Backspace + Ctrl+U + bracketed paste.
		h.dialog.handleInput("abc");
		h.dialog.handleInput("\x7f"); // backspace -> "ab"
		const maskedFrame = h.dialog.render(80).join("\n");
		expect(maskedFrame).toContain("••");
		expect(maskedFrame).not.toContain("ab");

		h.dialog.handleInput("\x15"); // Ctrl+U clears buffer
		h.dialog.handleInput("\x1b[200~fc-live-key-4321\n\x1b[201~");
		const pastedFrame = h.dialog.render(80).join("\n");
		expect(pastedFrame).toContain("•".repeat("fc-live-key-4321".length));
		expect(pastedFrame).not.toContain("fc-live-key-4321");

		// Enter saves and returns to list view showing masked badge.
		h.dialog.handleInput("\r");
		expect(h.configValues.get("firecrawl")).toBe("fc-live-key-4321");
		const listFrame = h.dialog.render(80).join("\n");
		expect(listFrame).toContain("Saved firecrawl credential.");
		expect(listFrame).toContain("key: ••••4321");

		// Press `x` to clear stored key.
		h.dialog.handleInput("x");
		expect(h.configValues.get("firecrawl")).toBeUndefined();
		expect(h.dialog.render(80).join("\n")).toContain("Cleared firecrawl credential.");
	});

	test("SearXNG editor shows URL unmasked, surfaces validation errors, and Esc cancels/closes", () => {
		const h = makeHarness();

		// Wrap up from tavily (0) to searxng (last).
		h.dialog.handleInput("\x1b[A");
		h.dialog.handleInput("\r");

		// Invalid URL shows error and stays in edit mode.
		h.dialog.handleInput("not-a-url");
		expect(h.dialog.render(80).join("\n")).toContain("not-a-url");
		h.dialog.handleInput("\r");
		expect(h.dialog.render(80).join("\n")).toContain("Invalid SearXNG URL");

		// Esc cancels edit mode back to list (does not close dialog).
		h.dialog.handleInput("\x1b");
		expect(h.closed).toBe(false);
		expect(h.dialog.render(80).join("\n")).toContain("Cancelled.");

		// Esc in list mode closes the dialog.
		h.dialog.handleInput("\x1b");
		expect(h.closed).toBe(true);
	});
});
