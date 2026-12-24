import { configure, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";

import LazyDialog from "./LazyDialog.svelte";
import {
	LAZY_DIALOG_FALLBACK_DELAY_MS,
	type LazyDialogComponent,
	lazyDialog,
} from "./lazy-dialog.svelte";

// The sheet shows only after its delay, and a busy machine adds to that.
configure({ asyncUtilTimeout: 15_000 });

const reloadApp = vi.hoisted(() => vi.fn());
vi.mock("$main/settings/reload-app", () => ({ reloadApp }));

const STUB = (() => undefined) as unknown as LazyDialogComponent;

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	reloadApp.mockClear();
});

describe("lazyDialog", () => {
	it("fetches nothing until the dialog is first requested", async () => {
		const load = vi.fn(async () => ({ default: STUB }));
		const registration = lazyDialog(load);

		expect(load).not.toHaveBeenCalled();
		expect(registration.current).toBeUndefined();
		expect(registration.pending).toBe(false);
		expect(registration.failed).toBe(false);
	});

	it("resolves the component on request", async () => {
		const load = vi.fn(async () => ({ default: STUB }));
		const registration = lazyDialog(load);

		registration.request();
		await vi.waitFor(() => expect(registration.current).toBe(STUB));
		expect(load).toHaveBeenCalledTimes(1);
	});

	// The second open of a dialog must cost nothing — an inline `{#await import()}`
	// at the mount site would re-fetch, which is why the registry exists.
	it("fetches once however many times it is requested", async () => {
		const load = vi.fn(async () => ({ default: STUB }));
		const registration = lazyDialog(load);

		registration.request();
		registration.request();
		await vi.waitFor(() => expect(registration.current).toBe(STUB));
		registration.request();

		expect(load).toHaveBeenCalledTimes(1);
	});

	it("shows no loading chrome for a chunk that lands inside the delay", async () => {
		vi.useFakeTimers();
		const load = vi.fn(async () => ({ default: STUB }));
		const registration = lazyDialog(load);

		registration.request();
		await vi.advanceTimersByTimeAsync(LAZY_DIALOG_FALLBACK_DELAY_MS - 1);

		expect(registration.current).toBe(STUB);
		expect(registration.pending).toBe(false);
	});

	it("shows loading chrome once a chunk outlives the delay", async () => {
		vi.useFakeTimers();
		let release:
			| ((module: { default: LazyDialogComponent }) => void)
			| undefined;
		const registration = lazyDialog(
			() =>
				new Promise<{ default: LazyDialogComponent }>((resolve) => {
					release = resolve;
				}),
		);

		registration.request();
		await vi.advanceTimersByTimeAsync(LAZY_DIALOG_FALLBACK_DELAY_MS);
		expect(registration.pending).toBe(true);
		expect(registration.current).toBeUndefined();

		release?.({ default: STUB });
		await vi.waitFor(() => expect(registration.current).toBe(STUB));
		expect(registration.pending).toBe(false);
	});

	// A chunk that cannot be fetched must state so rather than leave the operator
	// clicking a button that does nothing.
	it("surfaces a failed fetch and recovers on retry", async () => {
		const load = vi
			.fn<() => Promise<{ default: LazyDialogComponent }>>()
			.mockRejectedValueOnce(new Error("offline"))
			.mockResolvedValueOnce({ default: STUB });
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const registration = lazyDialog(load);

		registration.request();
		await vi.waitFor(() => expect(registration.failed).toBe(true));
		expect(registration.pending).toBe(true);
		expect(registration.current).toBeUndefined();

		registration.retry();
		await vi.waitFor(() => expect(registration.current).toBe(STUB));
		expect(registration.failed).toBe(false);
		expect(load).toHaveBeenCalledTimes(2);

		expect(reloadApp).not.toHaveBeenCalled();
		errorSpy.mockRestore();
	});

	// An update replaces every file name, so a page from before it can never fetch
	// a dialog it has not opened yet: only a new page knows the new names.
	it("gets a new page when the file is still missing on retry and the device answers", async () => {
		const load = vi.fn(async () => {
			throw new Error("not a script");
		});
		vi.stubGlobal("fetch", async () => new Response("<html></html>"));
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const registration = lazyDialog(load);

		registration.request();
		await vi.waitFor(() => expect(registration.failed).toBe(true));
		expect(reloadApp).not.toHaveBeenCalled();

		registration.retry();
		await vi.waitFor(() => expect(reloadApp).toHaveBeenCalledOnce());
		expect(load).toHaveBeenCalledTimes(2);

		errorSpy.mockRestore();
	});

	// By then a reload would take away what the operator has begun meanwhile.
	it.each([
		["taps", () => fireEvent.click(document.body)],
		["types", () => fireEvent.input(document.body)],
		["goes back", () => fireEvent.popState(window)],
	])(
		"keeps the page when the operator %s before the device answers",
		async (_, act) => {
			const answer = Promise.withResolvers<Response>();
			const probe = vi.fn(() => answer.promise);
			vi.stubGlobal("fetch", probe);
			const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
			const registration = lazyDialog(async () => {
				throw new Error("not a script");
			});

			registration.request();
			await vi.waitFor(() => expect(registration.failed).toBe(true));
			registration.retry();
			await vi.waitFor(() => expect(probe).toHaveBeenCalledOnce());
			await act();
			answer.resolve(new Response("<html></html>"));
			await vi.waitFor(() => expect(registration.failed).toBe(true));
			expect(reloadApp).not.toHaveBeenCalled();

			errorSpy.mockRestore();
		},
	);

	it("keeps the page when the loading sheet is closed before the file fails again", async () => {
		const second = Promise.withResolvers<{ default: LazyDialogComponent }>();
		const load = vi
			.fn<() => Promise<{ default: LazyDialogComponent }>>()
			.mockRejectedValueOnce(new Error("not a script"))
			.mockReturnValueOnce(second.promise);
		vi.stubGlobal("fetch", async () => new Response("<html></html>"));
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const registration = lazyDialog(load);
		render(LazyDialog, { dialog: registration, open: true });

		await fireEvent.click(
			await screen.findByRole("button", { name: "Try again" }),
		);
		await screen.findByRole("dialog", { name: "Loading..." });
		await fireEvent.click(screen.getByTestId("app-dialog-close"));
		second.reject(new Error("not a script"));
		await vi.waitFor(() => expect(registration.failed).toBe(true));
		expect(reloadApp).not.toHaveBeenCalled();

		errorSpy.mockRestore();
	});

	it("keeps the page when the device does not answer, and can be retried", async () => {
		const load = vi
			.fn<() => Promise<{ default: LazyDialogComponent }>>()
			.mockRejectedValueOnce(new Error("offline"))
			.mockRejectedValueOnce(new Error("offline"))
			.mockResolvedValueOnce({ default: STUB });
		vi.stubGlobal("fetch", async () => {
			throw new TypeError("Failed to fetch");
		});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const registration = lazyDialog(load);

		registration.request();
		await vi.waitFor(() => expect(registration.failed).toBe(true));
		registration.retry();
		expect(registration.failed).toBe(false);
		await vi.waitFor(() => expect(registration.failed).toBe(true));
		expect(registration.pending).toBe(true);
		expect(reloadApp).not.toHaveBeenCalled();

		registration.retry();
		await vi.waitFor(() => expect(registration.current).toBe(STUB));

		errorSpy.mockRestore();
	});
});
