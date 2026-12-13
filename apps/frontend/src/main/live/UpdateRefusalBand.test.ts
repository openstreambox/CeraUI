// @vitest-environment jsdom
import { fireEvent, render } from "@testing-library/svelte";
import { expect, it, vi } from "vitest";
import UpdateRefusalBand from "./UpdateRefusalBand.svelte";

it("keeps the past update progress without presenting its estimate as current", () => {
	const { getByText, queryByTestId } = render(UpdateRefusalBand, {
		refusal: {
			source: "refusal",
			phase: "committing",
			percent: 42,
			etaMinutes: 2,
		},
	});

	expect(getByText("42%")).toBeDefined();
	expect(queryByTestId("update-refusal-eta")).toBeNull();
});

it("asks for a restart instead of showing progress when only a restart ends the refusal", async () => {
	const onRestart = vi.fn();
	const { getByTestId, getByText, queryByText } = render(UpdateRefusalBand, {
		onRestart,
		refusal: {
			source: "live",
			phase: "os-activation-armed",
			percent: 0,
			restartRequired: true,
		},
	});

	expect(getByText("Restart to finish the system update")).toBeDefined();
	expect(queryByText("0%")).toBeNull();
	await fireEvent.click(getByTestId("update-refusal-restart"));
	expect(onRestart).toHaveBeenCalledOnce();
});
