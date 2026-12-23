// @vitest-environment jsdom
import type { UpdateSlotStatus } from "@ceraui/rpc/schemas";
import { cleanup, render, screen, within } from "@testing-library/svelte";
import { afterEach, describe, expect, it } from "vitest";

import { en } from "../../../tests/helpers/catalog";
import SlotsSection from "./SlotsSection.svelte";

const slotsCopy = en.settings.updates.slots;

function slot(overrides: Partial<UpdateSlotStatus>): UpdateSlotStatus {
	return {
		name: "rootfs.0",
		bootname: "A",
		state: "booted",
		bootStatus: "good",
		version: "2026.10.100",
		lastSyncedAt: null,
		...overrides,
	};
}

afterEach(() => {
	cleanup();
});

describe("SlotsSection", () => {
	it("shows the backup warning independently of the slot table and clears it on new status", async () => {
		const view = render(SlotsSection, { slots: [slot({})], unavailable: true });
		expect(
			screen.getByTestId("inactive-slot-unavailable").textContent,
		).toContain(slotsCopy.backupUnavailable);
		expect(screen.getByTestId("update-slot-A")).toBeTruthy();
		await view.rerender({ slots: [slot({})], unavailable: undefined });
		expect(screen.queryByTestId("inactive-slot-unavailable")).toBeNull();
	});
	it("says that the details are away while a new system version is being prepared", async () => {
		const view = render(SlotsSection, { slots: null, installing: true });
		expect(
			screen.getByTestId("update-slots-installing").textContent?.trim(),
		).toBe(slotsCopy.installing);
		expect(screen.queryByTestId("update-slots-unavailable")).toBeNull();

		// With no install running, a status that cannot be read is still a fault.
		await view.rerender({ slots: null, installing: false });
		expect(
			screen.getByTestId("update-slots-unavailable").textContent?.trim(),
		).toBe(slotsCopy.unavailable);
		expect(screen.queryByTestId("update-slots-installing")).toBeNull();
	});

	it("omits the booted slot mirror line when it has never synced", () => {
		render(SlotsSection, {
			slots: [
				slot({ name: "rootfs.0", state: "booted", version: "2026.10.100" }),
				slot({
					name: "rootfs.1",
					bootname: "B",
					state: "inactive",
					version: null,
				}),
			],
		});

		const booted = within(screen.getByTestId("update-slot-A"));
		const standby = within(screen.getByTestId("update-slot-B"));
		expect(booted.queryByText(slotsCopy.neverSynced)).toBeNull();
		expect(standby.getByText(slotsCopy.neverSynced)).not.toBeNull();
	});

	it("names the earlier system a flashed standby slot holds, until that slot is written", async () => {
		const props = {
			slots: [
				slot({ version: "2026.12.1" }),
				slot({
					name: "rootfs.1",
					bootname: "B",
					state: "inactive",
					version: null,
					holdsEarlierSystem: true,
				}),
			],
		};
		const view = render(SlotsSection, props);

		const standby = within(screen.getByTestId("update-slot-B"));
		expect(standby.getByText(slotsCopy.earlierSystem)).not.toBeNull();
		expect(standby.queryByText(slotsCopy.versionUnknown)).toBeNull();
		expect(standby.queryByText(slotsCopy.neverSynced)).toBeNull();

		// The same rows, read before the write began.
		await view.rerender({ ...props, standbyWriting: true });
		expect(standby.queryByText(slotsCopy.earlierSystem)).toBeNull();
		expect(standby.getByText(slotsCopy.versionUnknown)).not.toBeNull();
	});

	it("keeps the last-synced line for a booted slot with a timestamp", () => {
		render(SlotsSection, {
			slots: [
				slot({
					lastSyncedAt: "2026-11-08T00:00:00Z",
				}),
			],
		});

		const bootedText = screen.getByTestId("update-slot-A").textContent ?? "";
		expect(bootedText).toContain("Mirrored");
		expect(bootedText).not.toContain(slotsCopy.neverSynced);
	});

	describe("a new system that is still being checked", () => {
		const running = slot({ name: "rootfs.1", bootname: "B" });
		const standby = slot({
			state: "inactive",
			version: null,
			holdsEarlierSystem: true,
		});

		it("is not called healthy before its check has passed", async () => {
			const view = render(SlotsSection, {
				slots: [standby, running],
				verifying: true,
			});
			const row = within(screen.getByTestId("update-slot-B"));
			expect(row.getByText(slotsCopy.verifying)).not.toBeNull();
			expect(row.queryByText(slotsCopy.healthy)).toBeNull();
			expect(row.getByText(slotsCopy.verifyingNote)).not.toBeNull();
			const other = within(screen.getByTestId("update-slot-A"));
			expect(other.getByText(slotsCopy.healthy)).not.toBeNull();
			expect(other.queryByText(slotsCopy.verifyingNote)).toBeNull();

			await view.rerender({ slots: [standby, running], verifying: false });
			expect(row.getByText(slotsCopy.healthy)).not.toBeNull();
			expect(row.queryByText(slotsCopy.verifying)).toBeNull();
			expect(row.queryByText(slotsCopy.verifyingNote)).toBeNull();
		});

		it("says that a slot marked bad gives way to the previous version", () => {
			render(SlotsSection, {
				slots: [standby, { ...running, bootStatus: "bad" }],
				verifying: true,
			});
			const row = within(screen.getByTestId("update-slot-B"));
			expect(row.getByText(slotsCopy.bad)).not.toBeNull();
			expect(row.getByText(slotsCopy.badNote)).not.toBeNull();
			expect(row.queryByText(slotsCopy.verifyingNote)).toBeNull();
		});
	});

	it.each([
		["the other slot is bad too", { bootStatus: "bad", version: "2026.9.1" }],
		[
			"the other slot's health is unknown",
			{ bootStatus: null, version: "2026.9.1" },
		],
		["the other slot mirrors the same version", {}],
		["the other slot's version is unknown", { version: null }],
	])("promises no way back when %s", (_, other) => {
		render(SlotsSection, {
			slots: [
				slot({ bootStatus: "bad" }),
				slot({ name: "rootfs.1", bootname: "B", state: "inactive", ...other }),
			],
		});
		expect(screen.queryByText(slotsCopy.badNote)).toBeNull();
	});

	it("says nothing about going back beside a bad standby slot", () => {
		render(SlotsSection, {
			slots: [
				slot({}),
				slot({
					name: "rootfs.1",
					bootname: "B",
					state: "inactive",
					bootStatus: "bad",
					version: "2026.9.1",
				}),
			],
		});
		expect(screen.queryByText(slotsCopy.badNote)).toBeNull();
	});
});
