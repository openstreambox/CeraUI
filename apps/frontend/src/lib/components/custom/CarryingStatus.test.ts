import { render, screen } from "@testing-library/svelte";
import { describe, expect, it } from "vitest";
import CarryingStatus from "./CarryingStatus.svelte";

const ACTIVE = "Active · client traffic through this box";
const CHECKING = "Checking · client traffic through this box";

describe("client traffic status", () => {
	it("says client traffic through the box is active", () => {
		render(CarryingStatus, { carrying: { state: "streaming" } });
		expect(screen.getByTestId("carrying-status").textContent?.trim()).toBe(
			ACTIVE,
		);
	});
	it("keeps unknown distinct from confirmed no client", () => {
		render(CarryingStatus, { carrying: { state: "unknown" } });
		expect(screen.getByTestId("carrying-status").textContent?.trim()).toBe(
			CHECKING,
		);
	});
	it("does not claim idle about the phone itself", () => {
		render(CarryingStatus, { carrying: { state: "idle" } });
		expect(screen.getByTestId("carrying-status").textContent).toContain(
			"through this box",
		);
	});
	it("renders no client claim for an older backend", () => {
		render(CarryingStatus, {});
		expect(screen.queryByTestId("carrying-status")).toBeNull();
	});
});

it("follows status changes while mounted", async () => {
	const view = render(CarryingStatus, { carrying: { state: "idle" } });
	await view.rerender({ carrying: { state: "streaming" } });
	expect(screen.getByTestId("carrying-status").textContent?.trim()).toBe(
		ACTIVE,
	);
	await view.rerender({ carrying: { state: "unknown" } });
	expect(screen.getByTestId("carrying-status").textContent?.trim()).toBe(
		CHECKING,
	);
});
