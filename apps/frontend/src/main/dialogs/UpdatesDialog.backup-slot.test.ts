// @vitest-environment jsdom
/**
 * The warning that the backup system slot cannot be used sits in the closed
 * "Connection" fold. The fold opens by itself while there is such a warning,
 * and stays closed on a healthy device.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { en } from "../../tests/helpers/catalog";
import UpdatesDialog from "./UpdatesDialog.svelte";

const { slots } = en.settings.updates;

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
	const slot = (name: string, state: string, version = "2026.12.1") => ({
		name,
		bootname: name === "rootfs.0" ? "A" : "B",
		state,
		bootStatus: "good",
		version,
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
					slots: [
						slot("rootfs.0", "booted"),
						slot("rootfs.1", "inactive", details.otherVersion),
					],
					os: {
						bootedVersion: "2026.12.1",
						staged: details.staged,
						bootCheckFailed: details.failed,
						candidate: null,
					},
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
const details = vi.hoisted(() => ({
	failed: false,
	staged: null as { version: string; stagedAt: number } | null,
	otherVersion: "2026.12.1",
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
	details.staged = null;
	details.failed = false;
	details.otherVersion = "2026.12.1";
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

describe("the running slot during the check of a new version", () => {
	async function openSlots() {
		orchestrator.value = { phase: "os-verifying", can_check_now: false };
		render(UpdatesDialog, { open: true });
		const toggle = await foldToggle();
		if (toggle.getAttribute("aria-expanded") !== "true")
			await fireEvent.click(toggle);
		return screen.findByTestId("update-slot-A");
	}

	it("names a failed check without promising a restart", async () => {
		details.staged = { version: "2026.12.1", stagedAt: 1_000 };
		details.otherVersion = "2026.11.1";
		details.failed = true;
		const running = await openSlots();
		const note = "The new system version did not pass its startup check.";
		expect(screen.getByTestId("update-system-status").textContent).toContain(
			note,
		);
		expect(running.textContent).toContain(note);
		expect(running.textContent).not.toContain(slots.verifying);
		expect(screen.queryByTestId("update-slot-fallback-note")).toBeNull();
	});

	it("is being checked when it runs the installed version", async () => {
		details.staged = { version: "2026.12.1", stagedAt: 1_000 };
		details.otherVersion = "2026.11.1";
		const running = await openSlots();
		expect(running.textContent).toContain(slots.verifying);
		expect(screen.getByTestId("update-slot-fallback-note").textContent).toBe(
			slots.verifyingNote,
		);
	});

	it("is not being checked when the device came back to the old version", async () => {
		details.staged = { version: "2026.12.2", stagedAt: 1_000 };
		details.otherVersion = "2026.12.2";
		const running = await openSlots();
		expect(running.textContent).not.toContain(slots.verifying);
		expect(screen.queryByTestId("update-slot-fallback-note")).toBeNull();
	});
});
