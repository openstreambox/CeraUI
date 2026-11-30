// @vitest-environment jsdom
/**
 * The last package check's address family is a neutral detail of the Update
 * connection section: one muted line when only one family answered, nothing
 * when both did or the device reported no verdict, and never a warning look.
 */
import type { AptReachability } from "@ceraui/rpc/schemas";
import { cleanup, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it } from "vitest";
import ConnectionSection from "./ConnectionSection.svelte";

afterEach(cleanup);

describe("ConnectionSection: which family reached the repositories", () => {
	it.each([
		[
			{ ipv4: "ok", ipv6: "no_route", used: "ipv4" },
			"Package repositories reached over IPv4",
		],
		[
			{ ipv4: "blocked", ipv6: "ok", used: "ipv6" },
			"Package repositories reached over IPv6",
		],
	] as const)(
		"states a single-family answer in an info tone",
		(reachability, line) => {
			render(ConnectionSection, { transport: null, reachability });
			const reached = screen.getByTestId("update-connection-reached-over");
			expect(reached.textContent?.trim()).toBe(line);
			expect(reached.className).toContain("text-muted-foreground");
			expect(reached.className).not.toMatch(/warning|destructive/);
			expect(reached.closest('[role="status"], [role="alert"]')).toBeNull();
		},
	);

	it.each<[string, AptReachability | undefined]>([
		["both families answered", { ipv4: "ok", ipv6: "ok", used: "any" }],
		["neither answered", { ipv4: "blocked", ipv6: "blocked", used: "none" }],
		["no verdict", undefined],
	])("says nothing when %s", (_label, reachability) => {
		render(ConnectionSection, { transport: null, reachability });
		expect(screen.queryByTestId("update-connection-reached-over")).toBeNull();
	});
});
