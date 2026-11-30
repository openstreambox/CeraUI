// @vitest-environment jsdom

import type { RadioHealth, RadioMetric } from "@ceraui/rpc/schemas";
import { fireEvent, render } from "@testing-library/svelte";
import { tick } from "svelte";
import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import RadioHealthPanel from "./RadioHealthPanel.svelte";

const { getRadioHealth } = vi.hoisted(() => ({
	getRadioHealth: vi.fn<() => Promise<Record<string, RadioHealth>>>(),
}));
vi.mock("$lib/rpc", () => ({ rpc: { modems: { getRadioHealth } } }));
beforeEach(() => {
	getRadioHealth.mockReset();
	getRadioHealth.mockResolvedValue({});
});

// AppDialog picks Dialog vs Sheet through window.matchMedia, absent in jsdom.
beforeAll(() => {
	if (!window.matchMedia)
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
});

/** Opens the readings dialog and returns its body (portalled to document.body). */
async function openDetails(view: { getByTestId: (id: string) => HTMLElement }) {
	await fireEvent.click(view.getByTestId("radio-health-open"));
	// The newest dialog: a portalled one from an earlier test can linger.
	const details = Array.from(
		document.body.querySelectorAll<HTMLElement>(
			'[data-testid="radio-health-details"]',
		),
	).at(-1);
	if (!details) throw new Error("readings dialog did not open");
	const part = (id: string) =>
		details.querySelector<HTMLElement>(`[data-testid="${id}"]`);
	return { details, part };
}

/** Opens the dialog and its closed "Readings and sources" section. */
async function openSources(view: { getByTestId: (id: string) => HTMLElement }) {
	const opened = await openDetails(view);
	const toggle = opened.part("radio-health-sources-toggle");
	if (!toggle) throw new Error("no Readings and sources toggle");
	await fireEvent.click(toggle);
	await tick();
	return opened;
}

const at = 1_700_000_000_000;
const absent: RadioMetric = {
	value: null,
	source: "ModemManager",
	unit: "dB",
	technology: "unknown",
	capturedAt: 1000,
};
/** A slot nothing reported, the way the backend marks it. */
const notObserved = (unit = ""): RadioMetric => ({
	value: null,
	source: "not-observed",
	unit,
	technology: "unknown",
	capturedAt: 0,
	reason: "not-observed",
});
const known = (
	value: number | string,
	unit = "",
	source = "QENG servingcell",
): RadioMetric => ({ value, unit, source, technology: "lte", capturedAt: at });

function radio(overrides: Partial<RadioHealth> = {}): RadioHealth {
	return {
		capturedAt: at,
		registration: absent,
		layer: absent,
		band: absent,
		metrics: { sinr: absent },
		neighbours: [],
		usb: { available: false, events: [] },
		finding: { kind: "unknown", confidence: "unknown", evidence: [] },
		timeline: [],
		...overrides,
	};
}

const registered = {
	registration: known("home", "state", "ModemManager 3GPP"),
	layer: known("LTE + NR (NSA)", "", "QENG servingcell"),
	band: known("LTE B3 + NR n78", "band"),
	metrics: {
		"lte.rsrp": known(-95, "dBm"),
		"nr.rsrp": known(-112, "dBm"),
	},
	usb: { available: true, events: [] },
} satisfies Partial<RadioHealth>;

function show(record: RadioHealth, props: Record<string, unknown> = {}) {
	const view = render(RadioHealthPanel, {
		radio: record,
		id: "1",
		network: "Example",
		connected: true,
		...props,
	});
	const panel = view.getByTestId("radio-health");
	return {
		...view,
		panel,
		status: panel.dataset.status,
		chip: view.getByTestId("radio-health-status").textContent?.trim(),
		summary: view.getByTestId("radio-health-summary").textContent?.trim(),
		next: view.queryByTestId("radio-health-next")?.textContent?.trim(),
	};
}

test("readings nothing reported get no row, and nothing acts on the modem", () => {
	const { container, panel, status, chip, summary, queryByTestId } = show(
		radio(),
	);
	expect(status).toBe("unchecked");
	expect(chip).toBe("Not checked");
	expect(summary).toBe("Couldn’t check this time.");
	expect(panel.textContent).not.toContain("Unavailable");
	expect(queryByTestId("radio-health-readings")).toBeNull();
	// The one button opens the readings; nothing acts on the modem.
	expect(container.querySelectorAll("input,select").length).toBe(0);
	const buttons = container.querySelectorAll("button");
	expect(buttons.length).toBe(1);
	expect(buttons[0]?.dataset.testid).toBe("radio-health-open");
	expect(container.textContent).not.toContain("Weak signal");
});

describe("status first", () => {
	test("a registered modem without a finding reads OK with no next step", () => {
		const { status, chip, summary, next } = show(radio(registered));
		expect(status).toBe("ok");
		expect(chip).toBe("OK");
		// RSRP -95 dBm on LTE and -112 dBm on 5G: the best layer is fair.
		expect(summary).toBe("Connected. Signal fair.");
		expect(next).toBeUndefined();
	});

	test("the OK line says the signal in one word, or that there is none yet", () => {
		const line = (metrics: RadioHealth["metrics"]) => {
			const view = show(radio({ ...registered, metrics }));
			view.unmount();
			return view.summary;
		};
		expect(line({ "lte.rsrp": known(-80, "dBm") })).toBe(
			"Connected. Signal good.",
		);
		expect(line({ "lte.rsrp": known(-118, "dBm") })).toBe(
			"Connected. Signal poor.",
		);
		expect(line({ rsrp: absent })).toBe("Connected. No signal reading yet.");
	});

	test("no reading at all says so; a failed check says it could not check", () => {
		const none = show(radio({ capturedAt: 0 }));
		expect(none.summary).toBe("No reading yet.");
		none.unmount();
		expect(show(radio()).summary).toBe("Couldn’t check this time.");
	});

	test("a refused SIM names the network and the next step", () => {
		const { status, chip, summary, next } = show(
			radio({
				finding: {
					kind: "sim-account",
					confidence: "likely",
					evidence: ["home-network-refused-registration"],
				},
			}),
		);
		expect(status).toBe("sim-account");
		expect(chip).toBe("SIM refused");
		expect(summary).toBe("Example refuses this SIM.");
		expect(next).toContain("try the SIM in another modem");
	});

	test("a refused SIM without a carrier name still reads as a sentence", () => {
		const { summary } = show(
			radio({
				finding: { kind: "sim-account", confidence: "likely", evidence: [] },
			}),
			{ network: undefined },
		);
		expect(summary).toBe("The network refuses this SIM.");
	});

	test("a broken data path suggests a physical replug with its cost", () => {
		const { chip, summary, next } = show(
			radio({
				...registered,
				finding: { kind: "data-path", confidence: "likely", evidence: [] },
			}),
		);
		expect(chip).toBe("No data");
		expect(summary).toBe("Registered, but no data gets through.");
		expect(next).toContain("Unplug this modem and plug it back in");
		expect(next).toContain("about a minute");
	});

	test("possible interference names the other modem by its row label", () => {
		const { chip, summary } = show(
			radio({
				...registered,
				finding: {
					kind: "disturbed",
					confidence: "possible",
					neighbour: "2",
					evidence: [],
				},
			}),
			{ modemName: (id: string) => `Slot ${id}` },
		);
		expect(chip).toBe("Possible interference");
		expect(summary).toBe("May be affected while Slot 2 sends.");
	});

	test("no SIM leads, and the readings it cannot have are not listed", () => {
		const { status, chip, queryByTestId } = show(radio(), { noSim: true });
		expect(status).toBe("no-sim");
		expect(chip).toBe("No SIM");
		expect(queryByTestId("radio-health-readings")).toBeNull();
	});

	test("searching and refused registration are not registered, not a SIM verdict", () => {
		const searching = show(
			radio({ registration: known("searching", "state") }),
		);
		expect(searching.status).toBe("not-registered");
		expect(searching.summary).toBe("Searching for a network.");
		searching.unmount();
		const denied = show(radio({ registration: known("denied", "state") }));
		expect(denied.status).toBe("not-registered");
		expect(denied.summary).toContain("The cause is unknown");
		expect(denied.chip).not.toBe("SIM refused");
	});

	test("the status chip carries an icon and a word, not colour alone", () => {
		const { getByTestId } = show(radio(registered));
		const chip = getByTestId("radio-health-status");
		expect(chip.querySelector("svg")).not.toBeNull();
		expect(chip.textContent?.trim()).not.toBe("");
	});
});

describe("compact readings", () => {
	test("network type and band are short", () => {
		const { getByTestId } = show(radio(registered));
		expect(getByTestId("radio-health-readings").textContent).toContain(
			"5G NSA · B3 + n78",
		);
	});

	test("the card has no signal line; the row keeps the signal", () => {
		const { queryByTestId, getByTestId } = show(radio(registered));
		expect(queryByTestId("radio-health-signal")).toBeNull();
		expect(getByTestId("radio-health-readings").textContent).not.toContain(
			"dBm",
		);
	});

	test("USB events show only when there are some", () => {
		const none = show(radio(registered));
		expect(none.queryByTestId("radio-health-usb")).toBeNull();
		none.unmount();
		const some = show(
			radio({
				...registered,
				usb: { available: true, events: [{ at, kind: "reset" }] },
			}),
		);
		expect(some.getByTestId("radio-health-usb").textContent?.trim()).toBe("1");
	});
});

test("the card opens every raw reading and the history in a dialog", async () => {
	const view = show(
		radio({
			...registered,
			usb: { available: true, events: [{ at, kind: "reset" }] },
			timeline: [
				{
					at,
					finding: { kind: "unknown", confidence: "unknown", evidence: [] },
				},
			],
		}),
	);
	expect(
		document.body.querySelector('[data-testid="radio-health-details"]'),
	).toBeNull();
	const { part } = await openSources(view);
	expect(part("radio-health-raw")?.textContent).toContain("QENG servingcell");
	expect(part("radio-health-raw")?.textContent).toContain("LTE RSRP");
	expect(part("radio-health-history")?.textContent).toContain("USB reset");
});

test("an empty generic slot is dropped once a layer reports that metric", async () => {
	const view = show(
		radio({
			...registered,
			metrics: { rsrp: absent, ...registered.metrics },
		}),
	);
	const { part } = await openSources(view);
	const names = Array.from(
		part("radio-health-raw")?.querySelectorAll("dt") ?? [],
		(dt) => dt.textContent?.trim(),
	);
	expect(names).toContain("LTE RSRP");
	expect(names).not.toContain("RSRP");
});

test("the card's button says what it opens", () => {
	const { getByRole } = show(radio(registered));
	expect(
		getByRole("button", {
			name: "Show readings and history for Modem 1",
		}).getAttribute("aria-haspopup"),
	).toBe("dialog");
});

test("the panel is a named region with a screen-reader heading, chip first", () => {
	const { getByRole, getByTestId } = show(radio(registered));
	expect(getByRole("region", { name: "Radio health" })).toBe(
		getByTestId("radio-health"),
	);
	expect(getByRole("heading", { name: "Radio health" }).className).toContain(
		"sr-only",
	);
});

describe("round two: honest status", () => {
	test("registered without a data connection is not OK", () => {
		const { status, chip, summary } = show(radio(registered), {
			connected: false,
		});
		expect(status).toBe("registered");
		expect(chip).toBe("Registered");
		expect(summary).toBe("Registered, but no data connection yet.");
	});

	test("only the exact registered states count; unknown reads as not checked", () => {
		const statusOf = (value: string) => {
			const view = show(radio({ registration: known(value, "state") }));
			view.unmount();
			return view.status;
		};
		expect(statusOf("home-sms-only")).toBe("registered");
		expect(statusOf("roaming-csfb-not-preferred")).toBe("registered");
		expect(statusOf("unknown")).toBe("unchecked");
	});

	test("a missing SIM outranks a cached SIM finding", () => {
		const { status } = show(
			radio({
				finding: { kind: "sim-account", confidence: "likely", evidence: [] },
			}),
			{ noSim: true },
		);
		expect(status).toBe("no-sim");
	});

	test("the solid chip uses a status token pair", () => {
		const chip = show(
			radio({
				finding: { kind: "data-path", confidence: "likely", evidence: [] },
			}),
		).getByTestId("radio-health-status");
		expect(chip.className).toContain("bg-status-error");
		expect(chip.className).toContain("text-status-error-foreground");
	});
});

test("registration in words keeps the page direction; the network reads left to right", () => {
	const { getByTestId } = show(radio(registered));
	const cells = getByTestId("radio-health-readings").querySelectorAll("dd");
	expect(cells[0]?.textContent?.trim()).toBe("Home network");
	expect(cells[0]?.getAttribute("dir")).toBeNull();
	expect(cells[1]?.querySelector('[dir="ltr"]')?.textContent).toBe(
		"5G NSA · B3 + n78",
	);
});

test("only the readings that were taken get a row on the card", () => {
	const view = show(
		radio({ registration: known("home", "state", "ModemManager 3GPP") }),
	);
	const terms = Array.from(
		view.getByTestId("radio-health-readings").querySelectorAll("dt"),
		(dt) => dt.textContent?.trim(),
	);
	expect(terms).toEqual(["Registration"]);
});

test("details keep neighbour band, source and time, and finding evidence", async () => {
	const view = show(
		radio({
			...registered,
			neighbours: [
				{
					id: "2",
					band: known("LTE B7", "band"),
					transmitting: "yes",
					source: "tx_bytes",
					capturedAt: at,
				},
			],
			timeline: [
				{
					at,
					finding: {
						kind: "data-path",
						confidence: "likely",
						evidence: ["two-failed-path-probes"],
					},
				},
			],
		}),
	);
	const { part } = await openSources(view);
	const neighbours = part("radio-health-neighbours")?.textContent ?? "";
	expect(neighbours).toContain("Modem 2");
	expect(neighbours).toContain("Sending · B7");
	expect(neighbours).not.toContain("tx_bytes");
	expect(part("radio-health-raw")?.textContent).toContain("tx_bytes");
	expect(part("radio-health-history")?.textContent).toContain(
		"two-failed-path-probes",
	);
});

describe("next reading countdown", () => {
	const nextFor = (capturedAt: number) => {
		const view = show(radio({ capturedAt }));
		const text = view.getByTestId("radio-health-next").textContent?.trim();
		view.unmount();
		return text;
	};

	test("counts down to the next poll, then says it is checking", () => {
		expect(nextFor(Date.now() - 10_000)).toContain("Next check in about 20 s.");
		expect(nextFor(Date.now() - 31_000)).toContain("Checking now…");
		expect(nextFor(0)).toContain("It updates with the next reading.");
	});

	test("the clock ticks while a countdown is shown", async () => {
		vi.useFakeTimers({ now: 1_800_000_000_000 });
		try {
			const view = show(radio({ capturedAt: Date.now() - 10_000 }));
			const next = () => view.getByTestId("radio-health-next").textContent;
			expect(next()).toContain("about 20 s");
			vi.advanceTimersByTime(5_000);
			await tick();
			expect(next()).toContain("about 15 s");
			// Ticking digits keep their width.
			expect(view.getByTestId("radio-health-next").className).toContain(
				"tabular-nums",
			);
		} finally {
			vi.useRealTimers();
		}
	});
});

test("the dialog leads with RSRP per layer, with bars and a word", async () => {
	const view = show(radio({ ...registered, capturedAt: Date.now() }));
	const { part } = await openDetails(view);
	const signal = part("radio-health-signal");
	expect(signal?.textContent).toContain("-95 dBm");
	expect(signal?.textContent).toContain("Fair");
	expect(signal?.textContent).toContain("-112 dBm");
	expect(signal?.textContent).toContain("Poor");
	expect(signal?.querySelectorAll("svg").length).toBe(2);
	expect(part("radio-health-timing")?.textContent).toContain("Last reading");
});

test("signal level cut-offs are inclusive at -90 and -105 dBm", async () => {
	const { signalGrade } = await import("./radio-health-view");
	expect(signalGrade(-90)).toBe("good");
	expect(signalGrade(-90.5)).toBe("fair");
	expect(signalGrade(-105)).toBe("fair");
	expect(signalGrade(-105.5)).toBe("poor");
});

test("limited registrations are named, never OK and never not registered", () => {
	const smsOnly = show(
		radio({ registration: known("home-sms-only", "state") }),
	);
	expect(smsOnly.chip).toBe("Registered");
	expect(smsOnly.summary).toBe("Registered for SMS only, so no data.");
	expect(smsOnly.getByTestId("radio-health-readings").textContent).toContain(
		"SMS only",
	);
	smsOnly.unmount();
	const csfb = show(
		radio({ registration: known("home-csfb-not-preferred", "state") }),
	);
	expect(csfb.status).toBe("registered");
	expect(csfb.summary).toBe("Registered and connected.");
});

test("the dialog body takes keyboard focus so a long list can scroll", async () => {
	const view = show(radio(registered));
	const { details } = await openDetails(view);
	expect(details.getAttribute("tabindex")).toBe("0");
	expect(details.tagName).toBe("SECTION");
	expect(details.getAttribute("aria-label")).toBe("Readings and history");
});

test("the dialog shows the retained history, not only the broadcast sample", async () => {
	const sample = (offset: number) => ({
		at: at - offset,
		finding: {
			kind: "unknown" as const,
			confidence: "unknown" as const,
			evidence: [],
		},
	});
	getRadioHealth.mockResolvedValue({
		"1": radio({
			...registered,
			timeline: [sample(90_000), sample(60_000), sample(30_000)],
		}),
	});
	const view = show(radio({ ...registered, timeline: [sample(30_000)] }));
	const { part } = await openDetails(view);
	await vi.waitFor(() =>
		expect(part("radio-health-history")?.querySelectorAll("li").length).toBe(3),
	);
	expect(getRadioHealth).toHaveBeenCalled();
});

test("a reset record never shows the previous identity's retained history", async () => {
	const sample = (offset: number) => ({
		at: at - offset,
		finding: {
			kind: "unknown" as const,
			confidence: "unknown" as const,
			evidence: [],
		},
	});
	// The retained store still holds the swapped-out SIM's history until the
	// next poll; the broadcast already carries the reset.
	getRadioHealth.mockResolvedValue({
		"1": radio({
			...registered,
			timeline: [sample(90_000), sample(60_000), sample(30_000)],
		}),
	});
	const view = show(radio({ capturedAt: 0 }));
	const { part } = await openDetails(view);
	await tick();
	await Promise.resolve();
	expect(getRadioHealth).not.toHaveBeenCalled();
	expect(part("radio-health-history")?.querySelectorAll("li").length ?? 0).toBe(
		0,
	);
});

test("a swap while the dialog is open drops the history it already showed", async () => {
	const sample = (offset: number) => ({
		at: at - offset,
		finding: {
			kind: "unknown" as const,
			confidence: "unknown" as const,
			evidence: [],
		},
	});
	getRadioHealth.mockResolvedValue({
		"1": radio({
			...registered,
			timeline: [sample(90_000), sample(60_000), sample(30_000)],
		}),
	});
	const open = show(radio({ ...registered, timeline: [sample(30_000)] }));
	const opened = await openDetails(open);
	await vi.waitFor(() =>
		expect(
			opened.part("radio-health-history")?.querySelectorAll("li").length,
		).toBe(3),
	);
	getRadioHealth.mockClear();
	await open.rerender({ radio: radio({ capturedAt: 0 }) });
	await tick();
	await Promise.resolve();
	expect(getRadioHealth).not.toHaveBeenCalled();
	expect(
		opened.part("radio-health-history")?.querySelectorAll("li").length ?? 0,
	).toBe(0);
});

test("a serving-cell read the lease refused names its reason in words", async () => {
	const view = show(
		radio({
			...registered,
			metrics: {
				...registered.metrics,
				servingCell: {
					value: null,
					source: "QENG servingcell · not available: not-released",
					unit: "",
					technology: "unknown",
					capturedAt: at,
					reason: "not-available",
				},
			},
		}),
	);
	const { part } = await openSources(view);
	const raw = part("radio-health-raw")?.textContent ?? "";
	expect(raw).toContain(
		"Unavailable: the modem's second AT port isn't released",
	);
	// The reason is said once, in words; the source keeps its capture time.
	expect(raw).toContain("QENG servingcell · ");
	expect(raw).not.toContain("not-released");
});

test("every lease and read reason reads as words, never a bare token", async () => {
	const tokens = [
		"owned-by-modemmanager",
		"native-unavailable",
		"repeated-timeouts",
		"device-changed",
		"timeout",
		"modem-unreadable",
	];
	for (const token of tokens) {
		const view = show(
			radio({
				...registered,
				metrics: {
					servingCell: {
						value: null,
						source: `QENG servingcell · no reading: ${token}`,
						unit: "",
						technology: "unknown",
						capturedAt: at,
					},
				},
			}),
		);
		const { part } = await openSources(view);
		const row = Array.from(
			part("radio-health-raw")?.querySelectorAll("dt") ?? [],
		).find((dt) => dt.textContent?.trim() === "Serving cell")?.parentElement;
		const shown = row?.querySelector("dd > span")?.textContent;
		expect(shown).toMatch(/^Unavailable: [a-zA-Z]/);
		expect(shown).not.toContain(token);
		expect(shown).not.toContain("the read failed");
		view.unmount();
		document.body.innerHTML = "";
	}
});

test("two sources with the same label both list, keyed by their metric id", async () => {
	const view = show(
		radio({
			...registered,
			metrics: {
				"unknown.rsrq": known(-11, "dB", "QMI NAS signal-info"),
				"mm.rsrq": known(-12, "dB", "ModemManager Signal rsrq"),
			},
		}),
	);
	const { part } = await openSources(view);
	const rows = [
		...(part("radio-health-raw")?.querySelectorAll("dt") ?? []),
	].map((dt) => dt.textContent?.trim());
	expect(rows.filter((name) => name === "RSRQ")).toHaveLength(2);
	const raw = part("radio-health-raw")?.textContent ?? "";
	expect(raw).toContain("-11 dB");
	expect(raw).toContain("-12 dB");
});

describe("the dialog in plain words", () => {
	// Portalled dialogs from earlier tests stay in the body; start clean.
	beforeEach(() => {
		document.body.innerHTML = "";
	});
	const nsa = {
		...registered,
		metrics: {
			rsrp: absent,
			lteTxPower: known(9, "dBm", "QMI NAS tx-rx-info"),
			"lte.rsrp": known(-89, "dBm"),
			"lte.rsrq": known(-10, "dB"),
			"lte.sinr": known(17, "raw"),
			"nr.rsrp": known(-97, "dBm"),
			"nr.sinr": known(14, "dB"),
		},
		neighbours: [
			{
				id: "2",
				band: absent,
				transmitting: "unknown" as const,
				source: "interface tx_bytes delta; zero payload is not radio silence",
				capturedAt: at,
			},
		],
	} satisfies Partial<RadioHealth>;

	test("signal, quality and transmit power carry units, a word and the layer", async () => {
		const view = show(radio(nsa));
		const { part } = await openDetails(view);
		const signal = part("radio-health-signal")?.textContent ?? "";
		expect(signal).toContain("-89 dBm");
		expect(signal).toContain("Good");
		expect(signal).toContain("-97 dBm");
		expect(signal).toContain("Fair");
		// LTE SINR is raw here, so LTE quality falls back to RSRQ.
		const quality = part("radio-health-quality")?.textContent ?? "";
		expect(quality).toMatch(/-10 dB\s*Good\s*LTE/);
		expect(quality).toMatch(/14 dB\s*Good\s*5G/);
		expect(quality).not.toContain("raw");
		expect(part("radio-health-tx")?.textContent).toContain("9 dBm");
		for (const raw of ["RSRP", "RSRQ", "SINR", "LTE TX"])
			expect(signal).not.toContain(raw);
	});

	test("the body names no source until Readings and sources opens", async () => {
		const view = show(radio(nsa));
		const { part } = await openDetails(view);
		// Closed content is either not rendered or rendered hidden.
		const hidden = () => {
			const raw = part("radio-health-raw");
			return raw === null || raw.closest("[hidden]") !== null;
		};
		const toggle = part("radio-health-sources-toggle");
		expect(toggle?.getAttribute("aria-expanded")).toBe("false");
		expect(hidden()).toBe(true);
		for (const id of ["radio-health-signal", "radio-health-network"])
			expect(part(id)?.textContent).not.toContain("QENG");
		if (toggle) await fireEvent.click(toggle);
		await tick();
		expect(toggle?.getAttribute("aria-expanded")).toBe("true");
		expect(hidden()).toBe(false);
		expect(part("radio-health-raw")?.textContent).toContain("QENG servingcell");
	});

	test("an other modem with nothing seen is not listed, and no internal note shows", async () => {
		const view = show(radio(nsa));
		const { details, part } = await openSources(view);
		expect(part("radio-health-neighbours")).toBeNull();
		expect(details.textContent).not.toContain("zero payload");
		expect(details.textContent).not.toContain("Unknown");
		expect(part("radio-health-raw-neighbour")).toBeNull();
		expect(part("radio-health-not-reported")).toBeNull();
	});

	test("readings nothing reported are named once, not listed as rows", async () => {
		const view = show(
			radio({
				registration: known("home", "state", "ModemManager 3GPP"),
				layer: notObserved(),
				band: notObserved("band"),
				metrics: { rsrq: notObserved("dB"), lteTxPower: notObserved("dBm") },
			}),
		);
		const { details, part } = await openSources(view);
		expect(details.textContent).not.toContain("Unavailable");
		const rows = Array.from(
			part("radio-health-raw")?.querySelectorAll("dt") ?? [],
			(dt) => dt.textContent?.trim(),
		);
		expect(rows).toEqual(["Registration"]);
		expect(part("radio-health-not-reported")?.textContent).toBe(
			"Not reported this time: Network type, Band, RSRQ, LTE TX.",
		);
		expect(part("radio-health-signal")).toBeNull();
		expect(part("radio-health-history")).toBeNull();
	});

	test("a read that ran and returned nothing keeps its source and time", async () => {
		const view = show(
			radio({
				...registered,
				metrics: {
					...registered.metrics,
					lteTxPower: {
						value: null,
						source: "QMI NAS tx-rx-info",
						unit: "dBm",
						technology: "lte",
						capturedAt: at,
					},
				},
			}),
		);
		const { part } = await openSources(view);
		expect(part("radio-health-tx")).toBeNull();
		const row = Array.from(
			part("radio-health-raw")?.querySelectorAll("dt") ?? [],
		).find((dt) => dt.textContent?.trim() === "LTE TX")?.parentElement;
		expect(row?.textContent).toContain("Unavailable");
		expect(row?.textContent).toMatch(/QMI NAS tx-rx-info · \S/);
		expect(part("radio-health-not-reported")).toBeNull();
	});

	test("a neighbour's band and sending each keep their own source", async () => {
		const view = show(
			radio({
				...registered,
				neighbours: [
					{
						id: "2",
						band: known("LTE B7", "band", "QENG servingcell"),
						transmitting: "yes",
						source:
							"interface tx_bytes delta; zero payload is not radio silence",
						capturedAt: at,
					},
				],
			}),
		);
		const { part } = await openSources(view);
		const facts = Array.from(
			part("radio-health-raw-neighbour")?.querySelectorAll("dd > span") ?? [],
			(span) => span.textContent?.replace(/\s+/g, " ").trim(),
		);
		expect(facts).toHaveLength(2);
		expect(facts[0]).toMatch(/^LTE B7 QENG servingcell · /);
		expect(facts[1]).toMatch(/^Sending interface tx_bytes delta · /);
		expect(facts.join(" ")).not.toContain("zero payload");
	});

	test("each opening of the dialog starts with the sources closed", async () => {
		const view = show(radio(registered));
		const first = await openSources(view);
		const toggle = () => first.part("radio-health-sources-toggle");
		expect(toggle()?.getAttribute("aria-expanded")).toBe("true");
		// Reopen from the card: the stretched button sits above the dialog.
		await fireEvent.click(view.getByTestId("radio-health-open"));
		await tick();
		const again = Array.from(
			document.body.querySelectorAll<HTMLElement>(
				'[data-testid="radio-health-sources-toggle"]',
			),
		).at(-1);
		expect(again?.getAttribute("aria-expanded")).toBe("false");
	});
});
