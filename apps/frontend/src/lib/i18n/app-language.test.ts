// @vitest-environment jsdom
import { resolveInitialLocale } from "@ceraui/i18n";
import { LOCALES } from "@ceraui/i18n/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { en } from "../../tests/helpers/catalog";

import { chooseLanguage, loadBootLanguage } from "./app-language";

/** Files per language: a promise the test settles, or one that is there at once. */
const files = vi.hoisted(() => new Map<string, () => Promise<void>>());
const active = vi.hoisted(() => ({ code: "en" }));
/** What the operator chose earlier; no code: never chose. */
const saved = vi.hoisted((): { code: string | undefined } => ({ code: "en" }));
const toastError = vi.hoisted(() => vi.fn());
const reloadOnce = vi.hoisted(() => vi.fn<(error: unknown) => boolean>());

vi.mock("svelte-sonner", () => ({ toast: { error: toastError } }));
vi.mock("./reload-once", () => ({ reloadOnceAfterFetchFailure: reloadOnce }));
vi.mock("$lib/stores/locale.svelte", () => ({
	getLocale: () => (saved.code === undefined ? undefined : saved),
	setLocale: ({ code }: { code: string }) => {
		saved.code = code;
	},
}));
vi.mock(
	"@ceraui/i18n/svelte",
	async (
		importOriginal: () => Promise<typeof import("@ceraui/i18n/svelte")>,
	) => {
		let latest = 0;
		const switchLocale = async (code: string) => {
			const request = ++latest;
			await files.get(code)?.();
			if (request === latest) active.code = code;
			return active.code;
		};
		return {
			...(await importOriginal()),
			switchLocale,
			initLocale: (options: { saved?: string }) =>
				switchLocale(
					resolveInitialLocale(options.saved, navigator.language).locale,
				),
		};
	},
);

const gone = new TypeError("Failed to fetch dynamically imported module: x");
const missing = () => Promise.reject(gone);
const reload = vi.fn();
const fetchMock =
	vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();

beforeEach(() => {
	files.clear();
	active.code = "en";
	saved.code = "en";
	reload.mockReset();
	toastError.mockReset();
	reloadOnce.mockReset().mockReturnValue(false);
	fetchMock.mockReset();
	vi.stubGlobal("fetch", fetchMock);
	vi.stubGlobal("location", { reload });
	vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("language at startup", () => {
	it("is the saved one", async () => {
		saved.code = "de";
		await loadBootLanguage();
		expect(active.code).toBe("de");
	});

	it("does not mount while the one reload is on its way", async () => {
		saved.code = "de";
		files.set("de", missing);
		reloadOnce.mockReturnValue(true);
		await expect(loadBootLanguage()).rejects.toBe(gone);
		expect(active.code).toBe("en");
		expect(reloadOnce).toHaveBeenCalledExactlyOnceWith(gone);
	});

	it("is English for this visit when the reload did not help, and the choice stays saved", async () => {
		saved.code = "de";
		files.set("de", missing);
		await loadBootLanguage();
		expect(active.code).toBe("en");
		expect(saved.code).toBe("de");
	});

	it("leaves a missing English file to the boot watchdog", async () => {
		files.set("en", missing);
		await expect(loadBootLanguage()).rejects.toBe(gone);
	});

	it("leaves the page to the boot watchdog when English is missing as well", async () => {
		saved.code = "de";
		files.set("de", missing);
		files.set("en", missing);
		await expect(loadBootLanguage()).rejects.toBe(gone);
	});
});

describe("language at startup when nobody chose one yet", () => {
	const phone = (language: string) =>
		vi.spyOn(navigator, "language", "get").mockReturnValue(language);

	beforeEach(() => {
		saved.code = undefined;
	});

	it("is the phone's own", async () => {
		phone("de-DE");
		await loadBootLanguage();
		expect(active.code).toBe("de");
		expect(saved.code).toBeUndefined();
	});

	it("is English for this visit when that file does not arrive", async () => {
		phone("de-DE");
		files.set("de", missing);
		await loadBootLanguage();
		expect(active.code).toBe("en");
		expect(saved.code).toBeUndefined();
	});

	it("leaves a missing English file to the boot watchdog", async () => {
		phone("en-US");
		files.set("en", missing);
		await expect(loadBootLanguage()).rejects.toBe(gone);
	});
});

describe("choosing another language", () => {
	it.each(LOCALES.map(({ code }) => code))(
		"switches to %s and saves it",
		async (code) => {
			await chooseLanguage(code);
			expect(active.code).toBe(code);
			expect(saved.code).toBe(code);
			expect(fetchMock).not.toHaveBeenCalled();
		},
	);

	it("keeps and saves the current language until the file is there", async () => {
		const file = Promise.withResolvers<void>();
		files.set("de", () => file.promise);
		const choice = chooseLanguage("de");
		expect(active.code).toBe("en");
		expect(saved.code).toBe("en");
		file.resolve();
		await choice;
		expect(saved.code).toBe("de");
	});

	it("saves the last of two overlapping choices", async () => {
		const slow = Promise.withResolvers<void>();
		files.set("de", () => slow.promise);
		const first = chooseLanguage("de");
		await chooseLanguage("fr");
		slow.resolve();
		await first;
		expect(active.code).toBe("fr");
		expect(saved.code).toBe("fr");
	});

	it("ignores an earlier choice that fails after a newer one worked", async () => {
		const slow = Promise.withResolvers<void>();
		files.set("de", () => slow.promise);
		fetchMock.mockResolvedValue(new Response("page"));
		const first = chooseLanguage("de");
		await chooseLanguage("fr");
		slow.reject(gone);
		await first;
		expect(saved.code).toBe("fr");
		expect(toastError).not.toHaveBeenCalled();
	});

	it("says so and changes nothing when the device does not answer", async () => {
		files.set("de", missing);
		fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
		await chooseLanguage("de");
		expect(active.code).toBe("en");
		expect(saved.code).toBe("en");
		expect(toastError).toHaveBeenCalledExactlyOnceWith(
			en.offline.unreachableTitle,
		);
		expect(reload).not.toHaveBeenCalled();
	});

	it("asks for a reload, and never reloads by itself, when the device answers but no longer has the file", async () => {
		files.set("de", missing);
		fetchMock.mockResolvedValue(new Response("page"));
		await chooseLanguage("de");
		expect(reload).not.toHaveBeenCalled();
		expect(active.code).toBe("en");
		expect(saved.code).toBe("en");
		expect(toastError).toHaveBeenCalledExactlyOnceWith(
			en.notifications.uiOutOfDate,
		);
		// Past the HTTP cache and past the service worker's copy of the page
		const [url, init] = fetchMock.mock.calls[0] ?? [];
		expect(url).toBe("/?reachable");
		expect(init?.cache).toBe("no-store");
	});
});
