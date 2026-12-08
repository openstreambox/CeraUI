// @vitest-environment jsdom

import { updateSettingsSchema } from "@ceraui/rpc/schemas";
import { fireEvent, render, screen } from "@testing-library/svelte";
import { expect, it, vi } from "vitest";

import AutomationSection from "./AutomationSection.svelte";

const APPLIED_ADDRESS = "https://updates.example.invalid/channel-123";
const DRAFT_ADDRESS = "https://updates.example.invalid/channel-456";

it("masks the address until explicitly revealed and marks it private for app screenshots", async () => {
	const onSave = vi.fn(async () => true);
	render(AutomationSection, {
		settings: updateSettingsSchema.parse({ channelUrl: APPLIED_ADDRESS }),
		system: true,
		saving: false,
		onSave,
	});
	const input = screen.getByLabelText<HTMLInputElement>(
		"Image channel address",
	);
	expect(input.type).toBe("password");
	expect(input.value).toBe(APPLIED_ADDRESS);
	expect(input.hasAttribute("data-screenshot-private")).toBe(true);

	await fireEvent.click(
		screen.getByRole("button", { name: "Show update address" }),
	);
	expect(input.type).toBe("text");
	expect(input.value).toBe(APPLIED_ADDRESS);
	expect(input.hasAttribute("data-screenshot-private")).toBe(true);

	await fireEvent.input(input, { target: { value: DRAFT_ADDRESS } });
	await fireEvent.click(
		screen.getByRole("button", { name: "Hide update address" }),
	);
	expect(input.type).toBe("password");
	expect(input.value).toBe(DRAFT_ADDRESS);
	expect(onSave).not.toHaveBeenCalled();
});

it("saves an explicit channel address without applying the draft locally", async () => {
	const onSave = vi.fn(async () => true);
	render(AutomationSection, {
		settings: updateSettingsSchema.parse({ channelUrl: APPLIED_ADDRESS }),
		system: true,
		saving: false,
		onSave,
	});
	const input = screen.getByTestId("update-channel-url");
	expect((input as HTMLInputElement).value).toBe(APPLIED_ADDRESS);
	await fireEvent.input(input, {
		target: { value: DRAFT_ADDRESS },
	});
	await fireEvent.click(screen.getByTestId("update-channel-url-save"));
	expect(onSave).toHaveBeenCalledWith({
		channelUrl: DRAFT_ADDRESS,
	});
});
