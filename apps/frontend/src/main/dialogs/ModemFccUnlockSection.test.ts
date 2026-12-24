// @vitest-environment jsdom
/**
 * ModemFccUnlockSection — the switch shows what the modem has, not what was
 * tapped: the owner reports a refused change beside it, and until the modem
 * says otherwise the next tap must ask for the same change again.
 */
import { render, screen } from "@testing-library/svelte";
import { tick } from "svelte";
import { expect, it, vi } from "vitest";

import ModemFccUnlockSection from "./ModemFccUnlockSection.svelte";

it("stays where the modem is while a tap has changed nothing", async () => {
	const onToggle = vi.fn();
	render(ModemFccUnlockSection, {
		props: {
			claim: "capable",
			state: {
				key: "2c7c:0801",
				coverage: "present",
				enabled: false,
				model_wide: true,
				requires_reprobe: true,
			},
			onToggle,
		},
	});
	const toggle = screen.getByTestId("modem-fcc-unlock-toggle");

	toggle.click();
	await tick();
	expect(toggle.getAttribute("aria-checked")).toBe("false");
	toggle.click();
	await tick();

	expect(onToggle.mock.calls).toEqual([[true], [true]]);
});
