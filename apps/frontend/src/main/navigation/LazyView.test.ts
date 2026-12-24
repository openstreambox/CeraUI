// @vitest-environment jsdom
/**
 * LazyView.svelte: a destination in a file of its own appears once it is there,
 * says so while it is not, and offers a way out when it cannot be fetched.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { tick } from "svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	type LazyDialogComponent,
	lazyDialog,
} from "$lib/components/dialogs/lazy-dialog.svelte";
import ViewStub from "../../tests/fixtures/DevicesSubpageStub.svelte";
import LazyView from "./LazyView.svelte";

const { reloadApp, deviceAnswers } = vi.hoisted(() => ({
	reloadApp: vi.fn(),
	deviceAnswers: vi.fn(),
}));
vi.mock("../settings/reload-app", () => ({ reloadApp }));
vi.mock("$lib/helpers/device-answers", () => ({ deviceAnswers }));

type Loaded = { default: LazyDialogComponent };
const loaded: Loaded = { default: ViewStub };

beforeEach(() => {
	vi.clearAllMocks();
	vi.spyOn(console, "error").mockImplementation(() => {});
});

const shown = () => screen.queryByTestId("devices-subpage-stub");

describe("LazyView", () => {
	it("fetches the view, shows a placeholder and then the view", async () => {
		const file = Promise.withResolvers<Loaded>();
		const load = vi.fn(() => file.promise);
		render(LazyView, { view: lazyDialog(load) });

		await screen.findByTestId("view-loading");
		expect(load).toHaveBeenCalledOnce();
		expect(shown()).toBeNull();

		file.resolve(loaded);
		await waitFor(() => expect(shown()).not.toBeNull());
		expect(screen.queryByTestId("view-loading")).toBeNull();
	});

	it("shows a view that was fetched ahead at once", async () => {
		const view = lazyDialog(() => Promise.resolve(loaded));
		view.request();
		await vi.waitFor(() => expect(view.current).toBeDefined());

		render(LazyView, { view });
		expect(shown()).not.toBeNull();
	});

	it("reloads a page whose file is gone while the device answers", async () => {
		const load = vi.fn(() => Promise.reject<Loaded>(new Error("404")));
		deviceAnswers.mockResolvedValue(true);
		render(LazyView, { view: lazyDialog(load) });

		await screen.findByTestId("view-failed");
		await fireEvent.click(screen.getByRole("button"));

		await waitFor(() => expect(reloadApp).toHaveBeenCalledOnce());
		expect(load).toHaveBeenCalledOnce();
	});

	it("keeps the page and tries again while the device does not answer", async () => {
		const load = vi
			.fn<() => Promise<Loaded>>()
			.mockRejectedValueOnce(new Error("offline"))
			.mockResolvedValue(loaded);
		deviceAnswers.mockResolvedValue(false);
		render(LazyView, { view: lazyDialog(load) });

		await screen.findByTestId("view-failed");
		await fireEvent.click(screen.getByRole("button"));

		await waitFor(() => expect(shown()).not.toBeNull());
		expect(reloadApp).not.toHaveBeenCalled();
	});

	it.each(["another view is open", "the page is gone"])(
		"does nothing when the device answers after %s",
		async (left) => {
			const answer = Promise.withResolvers<boolean>();
			deviceAnswers.mockReturnValue(answer.promise);
			const load = vi.fn(() => Promise.reject<Loaded>(new Error("404")));
			const page = render(LazyView, { view: lazyDialog(load) });

			await screen.findByTestId("view-failed");
			await fireEvent.click(screen.getByRole("button"));
			if (left === "the page is gone") page.unmount();
			else {
				await page.rerender({
					view: lazyDialog(() => Promise.resolve(loaded)),
				});
				await waitFor(() => expect(shown()).not.toBeNull());
			}

			answer.resolve(true);
			await answer.promise;
			await tick();
			expect(reloadApp).not.toHaveBeenCalled();
			expect(load).toHaveBeenCalledOnce();
		},
	);
});
