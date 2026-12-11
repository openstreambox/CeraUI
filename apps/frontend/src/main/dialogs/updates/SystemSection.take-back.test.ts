// @vitest-environment jsdom
/**
 * A staged system image that still waits for its restart can be taken back
 * from the System section, after a confirmation, and the section says by when
 * the device takes it back on its own.
 */
import {
	OS_STAGED_WAIT_MS,
	type UpdateDetails,
	type UpdateOrchestratorPhase,
} from "@ceraui/rpc/schemas";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatUpdateTime } from "$lib/updates/update-view";
import { en } from "../../../tests/helpers/catalog";

import SystemSection from "./SystemSection.svelte";

const system = en.settings.updates.system;
const STAGED_AT = Date.UTC(2026, 11, 3, 9, 30);

function details(staged: UpdateDetails["os"]["staged"]): UpdateDetails {
	return {
		slots: null,
		os: { bootedVersion: "2026.10.70", staged, candidate: null },
		checks: {
			packages: {
				lastAttemptAt: 1_000,
				lastSuccessAt: 1_000,
				nextAttemptAt: null,
			},
			os: { lastAttemptAt: 1_000, lastSuccessAt: 1_000, nextAttemptAt: null },
		},
		pendingCellular: null,
		transport: null,
	};
}

const WAITING = details({
	version: "2026.10.76",
	stagedAt: STAGED_AT,
	selected: false,
});

function renderSection(
	value: UpdateDetails,
	phase: UpdateOrchestratorPhase,
	options: { takingBack?: boolean; onTakeBack?: () => Promise<void> } = {},
) {
	return render(SystemSection, {
		wire: {
			schema: 1,
			phase,
			progress: null,
			failure_reason: null,
			cellular_override_id: null,
		},
		details: value,
		channel: "stable",
		checking: false,
		installing: false,
		takingBack: options.takingBack ?? false,
		nothingNewer: false,
		onCheck: () => undefined,
		onInstall: () => undefined,
		onTakeBack: options.onTakeBack ?? (async () => undefined),
	});
}

afterEach(cleanup);

describe("a staged image waiting for its restart", () => {
	it.each(["os-staged", "os-activation-armed"] as const)(
		"offers the take-back and its deadline in %s",
		(phase) => {
			renderSection(WAITING, phase);

			expect(
				screen.getByTestId("update-system-take-back").textContent,
			).toContain(system.takeBack);
			const deadline = formatUpdateTime(STAGED_AT + OS_STAGED_WAIT_MS, "en");
			expect(
				screen
					.getByTestId("update-system-take-back-deadline")
					.textContent?.trim(),
			).toBe(system.takeBackDeadline.replace("{time}", deadline));
		},
	);

	it("takes it back only after the owner confirms", async () => {
		const onTakeBack = vi.fn(async () => undefined);
		renderSection(WAITING, "os-staged", { onTakeBack });

		await fireEvent.click(screen.getByTestId("update-system-take-back"));
		expect(onTakeBack).not.toHaveBeenCalled();
		expect(
			await screen.findByText(
				system.takeBackTitle.replace("{version}", "2026.10.76"),
			),
		).toBeTruthy();

		await fireEvent.click(
			screen.getByRole("button", { name: system.takeBackConfirm }),
		);
		expect(onTakeBack).toHaveBeenCalledTimes(1);
	});

	it("cannot be pressed twice while the take-back runs", () => {
		renderSection(WAITING, "os-staged", { takingBack: true });
		const trigger = screen.getByTestId("update-system-take-back");
		expect(trigger.textContent).toContain(system.takingBack);
		expect((trigger as HTMLButtonElement).disabled).toBe(true);
	});
});

describe("nothing to take back", () => {
	it.each([
		["idle", details(null)],
		["os-available", details(null)],
		// Once the device runs the image, it is no longer waiting.
		["os-verifying", WAITING],
		// RAUC is busy or its status is unreadable.
		["os-staged", details({ version: "2026.10.76", stagedAt: STAGED_AT })],
		// The boot loader already points at the image, so the next restart runs it.
		[
			"os-activation-armed",
			details({ version: "2026.10.76", stagedAt: STAGED_AT, selected: true }),
		],
	] as const)("offers no take-back in %s", (phase, value) => {
		renderSection(value, phase);
		expect(screen.queryByTestId("update-system-take-back")).toBeNull();
		expect(screen.queryByTestId("update-system-take-back-deadline")).toBeNull();
	});
});
