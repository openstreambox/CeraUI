// @vitest-environment jsdom
/**
 * CustomEndpointForm — SRTLA-only minimal endpoint (receiver-coherence).
 *
 * SRTLA is the only egress transport, so the custom receiver is always an SRTLA
 * endpoint: address + port + optional stream id + validate.
 * This suite locks that the SRTLA fields render and the removed RIST even-port
 * hint is gone.
 */
import { m } from "@ceraui/i18n/svelte";
import { render } from "@testing-library/svelte";
import { describe, expect, it } from "vitest";

import type { Validation } from "$lib/components/streaming/relay-validation";

import CustomEndpointForm from "./CustomEndpointForm.svelte";

function baseProps() {
	return {
		isStreaming: false,
		addr: "fra.example",
		portStr: "5000",
		streamId: undefined,
		port: { min: 1, max: 65535 },
		validation: { state: "idle" } as Validation,
		canValidate: true,
		onAddr: () => {},
		onPort: () => {},
		onStreamId: () => {},
		onValidate: () => {},
	};
}

describe("CustomEndpointForm — SRTLA-only minimal endpoint", () => {
	it("renders the SRTLA address/port/streamid + validate, SRTLA-named labels", () => {
		const { container } = render(CustomEndpointForm, { props: baseProps() });

		expect(container.querySelector("#srtla-addr")).not.toBeNull();
		expect(container.querySelector("#srtla-port")).not.toBeNull();
		expect(container.querySelector("#srt-streamid")).not.toBeNull();
		expect(container.querySelector("#relay-validate")).not.toBeNull();

		const addrLabel = container.querySelector('label[for="srtla-addr"]');
		expect(addrLabel?.textContent?.trim()).toBe(
			m["settings.srtlaServerAddress"](),
		);
	});

	it("asks for nothing the device neither keeps nor sends", () => {
		const { container } = render(CustomEndpointForm, { props: baseProps() });

		expect([...container.querySelectorAll("input")].map((i) => i.id)).toEqual([
			"srtla-addr",
			"srtla-port",
			"srt-streamid",
		]);
	});

	it("never shows the RIST even-port hint (RIST is coming-soon, not selectable here)", () => {
		const { container } = render(CustomEndpointForm, { props: baseProps() });
		expect(
			container.querySelector('[data-testid="rist-even-port-hint"]'),
		).toBeNull();
	});
});

for (const family of ["IPv4", "IPv6"]) {
	it(`shows ${family} as the family that answered`, () => {
		const { container } = render(CustomEndpointForm, {
			props: {
				...baseProps(),
				validation: { state: "pass", stage: "probe", reason: family },
			},
		});
		expect(container.querySelector('[role="status"]')?.textContent).toContain(
			`(${family})`,
		);
	});
}

describe("CustomEndpointForm — a failed check", () => {
	const alertOf = (validation: Validation) =>
		render(CustomEndpointForm, {
			props: { ...baseProps(), validation },
		})
			.container.querySelector('[role="alert"]')
			?.textContent?.replace(/\s+/g, " ")
			.trim();

	for (const reason of ["timeout", "refused"]) {
		it(`says that the receiver did not answer and that saving is possible (${reason})`, () => {
			expect(alertOf({ state: "fail", stage: "probe", reason })).toBe(
				"The relay server or receiver didn't answer. Check it's running and the address is right. You can still save.",
			);
		});
	}

	it("says that the address was not found", () => {
		expect(
			alertOf({ state: "fail", stage: "dns", reason: "getaddrinfo ENOTFOUND" }),
		).toBe(
			"The device can't find this address. Check the spelling and the device's internet connection. You can still save.",
		);
	});

	it("does not blame the receiver or print a raw error when the check never reached the device", () => {
		expect(
			alertOf({
				state: "fail",
				stage: "endpoint",
				reason: "WebSocket not connected",
			}),
		).toBe("Validation failed");
	});
});
