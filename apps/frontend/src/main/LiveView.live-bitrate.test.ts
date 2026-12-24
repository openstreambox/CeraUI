// @vitest-environment jsdom
/**
 * The bitrate control of a running stream, with the real cockpit, adjuster and
 * slider. The picture dialog saves limits this slider cannot stand on: below its
 * 2 Mbps, or between two of its steps. The number, the two steppers and a change
 * made on another phone go by what the device has, not by where the thumb stands.
 */
import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import { installJsdomShims } from "../tests/fixtures/real-cockpit-harness";

const noop = vi.hoisted(
	() => async () =>
		({ default: (await import("../tests/fixtures/Noop.svelte")).default }) as {
			default: unknown;
		},
);
const setBitrate = vi.hoisted(() => vi.fn());
vi.mock("$lib/config", () => ({
	navElements: { network: { label: "Network" } },
}));
vi.mock("$lib/rpc", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	rpc: { streaming: { setBitrate } },
}));
vi.mock("$lib/components/preview/PreviewCanvas.svelte", noop);
vi.mock("$lib/components/custom/ComingSoon.svelte", noop);
vi.mock("$main/live/CapabilityTierBanner.svelte", noop);
vi.mock("$main/dialogs/ServerDialog.svelte", noop);
vi.mock("$main/dialogs/AudioDialog.svelte", noop);
vi.mock("$main/dialogs/EncoderDialog.svelte", noop);

import { resetState } from "$lib/rpc/subscriptions.svelte";
import { ingest } from "../tests/harness/device-loop";
import LiveView from "./LiveView.svelte";

beforeAll(() => {
	installJsdomShims(() => {});
});
beforeEach(() => {
	resetState();
	setBitrate.mockReset();
	// As the device does it: every page hears the new limit, then the reply comes.
	setBitrate.mockImplementation(({ max_br }: { max_br: number }) => {
		ingest("config", { pipeline: "hdmi", max_br });
		return Promise.resolve({ success: true, applied: max_br });
	});
});
afterEach(() => {
	vi.unstubAllGlobals();
	resetState();
});

/** A stream runs with this limit, on a page this wide. */
function live(max_br: number, { wide }: { wide: boolean }) {
	vi.stubGlobal("matchMedia", (query: string) =>
		Object.assign(new EventTarget(), {
			matches: wide && query === "(min-width: 640px)",
			media: query,
		}),
	);
	ingest("config", { pipeline: "hdmi", max_br });
	ingest("status", { is_streaming: true });
	render(LiveView);
	flushSync();
}
const control = async () =>
	within(
		await screen.findByLabelText("Adjust Bitrate", { selector: "section" }),
	);
const openSheet = async (now: string) => {
	await fireEvent.click(
		screen.getByRole("button", { name: `Change bitrate limit, now ${now}` }),
	);
	return control();
};
const less = (scope: { getByRole: typeof screen.getByRole }) =>
	fireEvent.click(scope.getByRole("button", { name: "-250 kbps" }));
const sent = () => setBitrate.mock.calls.map(([input]) => input.max_br);

describe("LiveView — the bitrate limit of a running stream", () => {
	it("goes down step by step, also below the end of the slider", async () => {
		live(2000, { wide: false });
		const sheet = await openSheet("2 Mbps");
		for (let taps = 0; taps < 3; taps++) {
			await less(sheet);
			await tick();
		}
		expect(sent()).toEqual([1750, 1500, 1250]);
		expect(sheet.getByText("1.3 Mbps")).toBeTruthy();
	});

	it("shows the limit the device has when it is below the slider, and lowers that", async () => {
		live(1500, { wide: false });
		const sheet = await openSheet("1.5 Mbps");
		await tick();
		expect(sheet.getByText("1.5 Mbps")).toBeTruthy();
		await less(sheet);
		expect(sent()).toEqual([1250]);
	});

	it("shows a limit between two steps as it is, and follows another phone", async () => {
		live(3300, { wide: true });
		const inline = await control();
		await tick();
		expect(inline.getByText("3.3 Mbps")).toBeTruthy();

		ingest("config", { pipeline: "hdmi", max_br: 4000 });
		await tick();
		expect(inline.getByText("4 Mbps")).toBeTruthy();
		expect(sent()).toEqual([]);
	});

	it.each([
		["lower a limit below the slider", 1500, "ArrowDown", "Home", "1.5 Mbps"],
		["raise a limit above the slider", 20000, "ArrowUp", "End", "20 Mbps"],
	])(
		"sends nothing when the keys %s",
		async (_, limit, key, toTheEnd, shown) => {
			live(limit, { wide: true });
			const inline = await control();
			const thumb = inline.getByRole("slider");
			await fireEvent.keyDown(thumb, { key });
			await fireEvent.keyDown(thumb, { key: toTheEnd });
			await tick();
			expect(sent()).toEqual([]);
			expect(inline.getByText(shown)).toBeTruthy();
		},
	);
});
