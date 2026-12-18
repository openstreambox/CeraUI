// @vitest-environment jsdom
/**
 * The warning that the backup system slot cannot be used sits in the closed
 * "Connection" fold. The fold opens by itself while there is such a warning,
 * and stays closed on a healthy device.
 */
import { render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import UpdatesDialog from "./UpdatesDialog.svelte";

beforeAll(() => {
	if (!window.matchMedia) {
		window.matchMedia = vi.fn().mockImplementation((query: string) => ({
			matches: true,
			media: query,
			onchange: null,
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
			addListener: vi.fn(),
			removeListener: vi.fn(),
			dispatchEvent: vi.fn(),
		}));
	}
});

vi.mock("$lib/rpc/client", () => {
	const clock = {
		lastAttemptAt: 1_000,
		lastSuccessAt: 1_000,
		nextAttemptAt: null,
	};
	const slot = (name: string, state: string) => ({
		name,
		bootname: name === "rootfs.0" ? "A" : "B",
		state,
		bootStatus: "good",
		version: "2026.12.1",
		lastSyncedAt: null,
	});
	return {
		rpc: {
			system: {
				getUpdateCapabilities: vi.fn(async () => ({
					mode: "capable",
					features: ["apt-all-packages", "rauc-verity-streaming", "slot-sync"],
				})),
				getUpdateSettings: vi.fn(async () => ({
					packagesAuto: true,
					systemAuto: true,
					schedule: { mode: "any-idle", start: "03:00", end: "05:00" },
					channel: "stable",
					allowPackagesOverCellular: true,
					allowSystemOverCellular: false,
				})),
				getUpdateDetails: vi.fn(async () => ({
					slots: [slot("rootfs.0", "booted"), slot("rootfs.1", "inactive")],
					os: { bootedVersion: "2026.12.1", staged: null, candidate: null },
					checks: { packages: clock, os: clock },
					pendingCellular: null,
					transport: null,
				})),
			},
		},
	};
});

const orchestrator = vi.hoisted(() => ({
	value: {} as Record<string, unknown>,
}));
vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getUpdateState: () => ({ kind: "idle", checked_at: 1_000 }),
	getUpdateOrchestratorState: () => orchestrator.value,
}));

vi.mock("$lib/rpc/async-operation.svelte", () => ({
	osCommand: vi.fn(async (opts: { rpc: () => Promise<unknown> }) => opts.rpc()),
	getOperationPhase: () => "idle",
	confirmOperation: vi.fn(),
}));

afterEach(() => {
	document.body.innerHTML = "";
	vi.clearAllMocks();
});

const foldToggle = () => screen.findByTestId("update-diagnostics-toggle");

describe("the backup slot warning", () => {
	it("opens its fold by itself", async () => {
		orchestrator.value = {
			phase: "idle",
			can_check_now: true,
			inactiveSlotUnavailable: true,
		};
		render(UpdatesDialog, { open: true });
		const toggle = await foldToggle();
		await waitFor(() =>
			expect(toggle.getAttribute("aria-expanded")).toBe("true"),
		);
		expect(screen.getByTestId("inactive-slot-unavailable")).not.toBeNull();
	});

	it("leaves the fold closed on a healthy device", async () => {
		orchestrator.value = { phase: "idle", can_check_now: true };
		render(UpdatesDialog, { open: true });
		const toggle = await foldToggle();
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(toggle.getAttribute("aria-expanded")).toBe("false");
		expect(screen.queryByTestId("inactive-slot-unavailable")).toBeNull();
	});
});
