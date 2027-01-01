// @vitest-environment jsdom
/**
 * ServerDialog — destination-first, latency-only model (receiver-coherence).
 *
 * The destination IS the provider (CeraLive / BELABOX / Custom). SRTLA is the
 * only transport; latency is the only knob. This suite locks: the three tiles and
 * the per-branch endpoint surface (custom form / managed selector / add-key
 * prompt), the honest transport row (no protocol radiogroup), latency-only tuning
 * (no FEC/recovery/presets), the streaming lock, and field-lock coverage — the
 * set locked via `markPending` BEFORE the RPC equals the set actually sent.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
	buildServerSetConfig,
	type ManagedIngestAccount,
	type ServerSetDerived,
	type ServerSetDraft,
} from "$lib/streaming/receiver-experience";
import ServerDialog from "./ServerDialog.svelte";

type ServerInfo = {
	name: string;
	rtt?: number;
	default?: true;
	addr?: string;
	port?: number;
	protocol?: string;
};

const state = vi.hoisted(() => ({
	config: undefined as
		| {
				relay_server?: string;
				relay_account?: string;
				relay_streamid_override_configured?: boolean;
				srtla_addr?: string;
				srtla_port?: number;
				srt_streamid_configured?: boolean;
				srt_latency?: number;
				remote_provider?: string;
				selected_ingest_endpoint?: string;
		  }
		| undefined,
	slots: [] as ManagedIngestAccount[],
	relays: undefined as
		| {
				accounts: Record<string, { name: string; disabled?: true }>;
				servers: Record<string, ServerInfo>;
		  }
		| undefined,
	isStreaming: false,
	capabilities: undefined as { transports?: string[] } | undefined,
}));

const setConfig = vi.hoisted(() => vi.fn());
const relayValidate = vi.hoisted(() => vi.fn());
const markPending = vi.hoisted(() => vi.fn());
const onRpcResolved = vi.hoisted(() => vi.fn());
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));

const noop = vi.hoisted(
	() => async () =>
		({
			default: (await import("../../tests/fixtures/Noop.svelte")).default,
		}) as {
			default: unknown;
		},
);
vi.mock("./CloudRemoteDialog.svelte", noop);

vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getConfig: () => state.config,
	getRelays: () => state.relays,
	getIsStreaming: () => state.isStreaming,
	getCapabilities: () => state.capabilities,
	getManagedIngestAccounts: () => state.slots,
	getSelectedIngestEndpoint: () => state.config?.selected_ingest_endpoint,
}));

vi.mock("$lib/rpc", () => ({
	rpc: { streaming: { setConfig }, relay: { validate: relayValidate } },
}));

vi.mock("$lib/rpc/dirty-registry.svelte", () => ({
	markPending,
	onRpcResolved,
}));

vi.mock("svelte-sonner", () => ({ toast }));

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

beforeEach(() => {
	state.config = undefined;
	state.relays = undefined;
	state.slots = [];
	state.isStreaming = false;
	state.capabilities = undefined;
	setConfig.mockReset();
	setConfig.mockResolvedValue({ success: true, applied: {} });
	relayValidate.mockReset();
	relayValidate.mockResolvedValue({ valid: true, stage: "probe" });
	markPending.mockReset();
	onRpcResolved.mockReset();
	toast.success.mockReset();
	toast.error.mockReset();
});

const lockedFields = (fn: ReturnType<typeof vi.fn>): string[] =>
	fn.mock.calls.map((call) => call[0] as string).sort();

const saveButton = () =>
	screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;

async function typeInto(id: string, value: string) {
	const el = document.getElementById(id) as HTMLInputElement;
	await fireEvent.input(el, { target: { value } });
}

function draftOf(overrides: Partial<ServerSetDraft> = {}): ServerSetDraft {
	return {
		latency: 2000,
		protocol: "srtla",
		addr: "",
		portStr: "",
		streamId: "",
		relayStreamId: "",
		relayServer: "",
		relayAccount: "",
		...overrides,
	};
}

// Every case below mounts the WHOLE ServerDialog, so this file is render/transform-bound
// rather than assertion-bound: wall-clock tracks machine load, not what is asserted. The
// first mount pays a one-time cost the later cases reuse — locally ~181 ms against ~30 ms
// siblings, but 5208 ms on a CPU-contended runner with no persisted transform cache, which
// is already past vitest's 5000 ms default. File-scoped because every case here does the
// same work.
vi.setConfig({ testTimeout: 15000 });

describe("ServerDialog — destination tiles + transport row", () => {
	it("shows the transport row per-provider: CeraLive + Custom yes, BeLABOX no", async () => {
		render(ServerDialog, { props: { open: true } });
		expect(screen.getByTestId("destination-ceralive")).toBeTruthy();
		expect(screen.getByTestId("destination-belabox")).toBeTruthy();
		expect(screen.getByTestId("destination-custom")).toBeTruthy();

		// Managed default (ceralive): the honest transport row IS shown — CeraLive
		// has a RIST/SRT roadmap (SRTLA active + RIST/SRT coming-soon pills).
		expect(screen.queryByTestId("transport-row")).not.toBeNull();
		expect(screen.getByTestId("transport-srtla")).toBeTruthy();
		expect(screen.getByTestId("transport-rist")).toBeTruthy();
		expect(screen.getByTestId("transport-srt")).toBeTruthy();

		// BeLABOX: SRTLA-only receiver, no RIST/SRT roadmap → the row is hidden.
		await fireEvent.click(screen.getByTestId("destination-belabox"));
		await waitFor(() =>
			expect(screen.queryByTestId("transport-row")).toBeNull(),
		);
		expect(screen.queryByTestId("transport-srtla")).toBeNull();
		expect(screen.queryByTestId("transport-rist")).toBeNull();
		expect(screen.queryByTestId("transport-srt")).toBeNull();

		// Custom: the honest transport row appears again (SRTLA active + RIST/SRT pills).
		await fireEvent.click(screen.getByTestId("destination-custom"));
		await waitFor(() =>
			expect(screen.queryByTestId("transport-row")).not.toBeNull(),
		);
		expect(screen.getByTestId("transport-srtla")).toBeTruthy();
		expect(screen.getByTestId("transport-rist")).toBeTruthy();
		expect(screen.getByTestId("transport-srt")).toBeTruthy();
	});

	it("has no protocol radiogroup and no stream-tuning card", async () => {
		render(ServerDialog, { props: { open: true } });
		expect(screen.queryByTestId("transport-protocol")).toBeNull();
		expect(screen.queryByTestId("stream-tuning")).toBeNull();
		expect(document.querySelector('[role="radio"][data-protocol]')).toBeNull();
		expect(screen.getByTestId("latency-section")).toBeTruthy();

		// Even with the row visible on Custom, there is no protocol radiogroup.
		await fireEvent.click(screen.getByTestId("destination-custom"));
		await waitFor(() =>
			expect(screen.queryByTestId("transport-row")).not.toBeNull(),
		);
		expect(screen.queryByTestId("transport-protocol")).toBeNull();
		expect(document.querySelector('[role="radio"][data-protocol]')).toBeNull();
	});

	it("shows the add-key prompt when picking a cloud the device has no key for", async () => {
		state.config = { remote_provider: "ceralive" };
		state.relays = { accounts: {}, servers: { fra: { name: "Frankfurt" } } };
		render(ServerDialog, { props: { open: true } });

		await fireEvent.click(screen.getByTestId("destination-belabox"));
		await waitFor(() =>
			expect(screen.queryByTestId("destination-needs-key")).not.toBeNull(),
		);
		expect(screen.getByTestId("destination-add-key")).toBeTruthy();
		expect(saveButton().disabled).toBe(true);
	});
});

describe("ServerDialog — latency-only save + field-lock coverage", () => {
	it("custom: locks EXACTLY the keys buildServerSetConfig sends (no fec/recovery)", async () => {
		render(ServerDialog, { props: { open: true } });

		await fireEvent.click(screen.getByTestId("destination-custom"));
		await typeInto("srtla-addr", "custom.example");
		await typeInto("srtla-port", "5000");

		await waitFor(() => expect(saveButton().disabled).toBe(false));
		await fireEvent.click(saveButton());
		await waitFor(() => expect(setConfig).toHaveBeenCalledTimes(1));

		const derived: ServerSetDerived = { destination: "custom" };
		const expected = buildServerSetConfig(
			draftOf({ addr: "custom.example", portStr: "5000" }),
			derived,
		);
		const expectedKeys = Object.keys(expected)
			.filter((key) => key !== "srt_streamid")
			.sort();
		const sent = setConfig.mock.calls[0]?.[0] as Record<string, unknown>;

		expect(expected).not.toHaveProperty("fec_enabled");
		expect(expected).not.toHaveProperty("recovery_mode");
		expect(lockedFields(markPending)).toEqual(expectedKeys);
		expect(Object.keys(sent).sort()).toEqual(expectedKeys);
		expect(lockedFields(onRpcResolved)).toEqual(expectedKeys);
	});

	it("custom: a receiver that needs no Stream ID is saved with an empty one, not with none", async () => {
		state.config = { srt_streamid_configured: false };
		render(ServerDialog, { props: { open: true } });

		await fireEvent.click(screen.getByTestId("destination-custom"));
		await typeInto("srtla-addr", "custom.example");
		await typeInto("srtla-port", "5000");
		await fireEvent.click(saveButton());
		await waitFor(() => expect(setConfig).toHaveBeenCalledTimes(1));

		// The device refuses to start towards a receiver whose ID was never stated.
		expect(setConfig.mock.calls[0]?.[0]).toHaveProperty("srt_streamid", "");
	});

	it.each([
		"srtla://relay.example.com:5000?streamid=abc",
		"relay.example.com:5000",
		"relay.example.com/live",
		"relay example.com",
		"[2001:db8::1]",
		"[2001:db8::1]:5000",
	])("custom: %j is no address, Save waits for one", async (value) => {
		render(ServerDialog, { props: { open: true } });

		await fireEvent.click(screen.getByTestId("destination-custom"));
		await typeInto("srtla-addr", value);
		await typeInto("srtla-port", "5000");

		expect(
			screen.getByText(
				"Only the name or IP address, without srtla:// and port.",
			),
		).toBeTruthy();
		expect(saveButton().disabled).toBe(true);
		// "You can save anyway" would be wrong here.
		expect(
			document.querySelector<HTMLButtonElement>("#relay-validate")?.disabled,
		).toBe(true);
	});

	it.each([
		"relay.example.com",
		" relay-1.example.com\n",
		"192.0.2.10",
		"2001:db8::1",
	])("custom: %j is an address", async (value) => {
		render(ServerDialog, { props: { open: true } });

		await fireEvent.click(screen.getByTestId("destination-custom"));
		await typeInto("srtla-addr", value);
		await typeInto("srtla-port", "5000");

		await waitFor(() => expect(saveButton().disabled).toBe(false));
	});

	it("managed relay (keyed cloud): saves the relay field set + clears any stale slot", async () => {
		state.relays = {
			accounts: {},
			servers: { "srv-eu": { name: "EU West", default: true } },
		};
		state.config = { remote_provider: "ceralive", relay_server: "srv-eu" };

		render(ServerDialog, { props: { open: true } });

		await waitFor(() => expect(saveButton().disabled).toBe(false));
		await fireEvent.click(saveButton());
		await waitFor(() => expect(setConfig).toHaveBeenCalledTimes(1));

		const sent = setConfig.mock.calls[0]?.[0] as Record<string, unknown>;
		expect(sent.relay_server).toBe("srv-eu");
		expect(sent.relay_protocol).toBe("srtla");
		expect(sent.selected_ingest_endpoint).toBe("");
		expect(sent).not.toHaveProperty("srtla_addr");
		expect(sent).not.toHaveProperty("relay_streamid_override");
		// A relay saved without an account keeps the Stream ID saved for it.
		expect(sent).not.toHaveProperty("relay_account");
		expect(sent).not.toHaveProperty("srt_streamid");
	});

	it("own receiver to cloud: the server comes with an account, not with the own receiver's Stream ID", async () => {
		state.relays = {
			accounts: {
				old: { name: "Old", disabled: true },
				main: { name: "Main account" },
			},
			servers: { "srv-eu": { name: "EU West", default: true } },
		};
		state.config = {
			remote_provider: "ceralive",
			srtla_addr: "custom.example",
			srtla_port: 5000,
			srt_streamid_configured: true,
		};
		render(ServerDialog, { props: { open: true } });

		await fireEvent.click(screen.getByTestId("destination-ceralive"));
		await waitFor(() => expect(screen.getByText("Main account")).toBeTruthy());
		await fireEvent.click(saveButton());
		await waitFor(() => expect(setConfig).toHaveBeenCalledTimes(1));

		const sent = setConfig.mock.calls[0]?.[0] as Record<string, unknown>;
		expect(sent.relay_server).toBe("srv-eu");
		expect(sent.relay_account).toBe("main");
	});

	it("own receiver to a cloud without a usable account: its Stream ID does not go along", async () => {
		state.relays = {
			accounts: { old: { name: "Old", disabled: true } },
			servers: { "srv-eu": { name: "EU West", default: true } },
		};
		state.config = {
			remote_provider: "ceralive",
			srtla_addr: "custom.example",
			srtla_port: 5000,
			srt_streamid_configured: true,
		};
		render(ServerDialog, { props: { open: true } });

		await fireEvent.click(screen.getByTestId("destination-ceralive"));
		await waitFor(() => expect(saveButton().disabled).toBe(false));
		await fireEvent.click(saveButton());
		await waitFor(() => expect(setConfig).toHaveBeenCalledTimes(1));

		const sent = setConfig.mock.calls[0]?.[0] as Record<string, unknown>;
		expect(sent.relay_server).toBe("srv-eu");
		expect(sent).not.toHaveProperty("relay_account");
		// Left out, the device keeps the saved one and sends it to the cloud.
		expect(sent).toHaveProperty("srt_streamid", "");
	});

	it("managed slots: a save that changes no slot keeps the saved one, not the platform's default", async () => {
		const slot = (endpointId: string, isDefault: boolean) => ({
			endpointId,
			host: `${endpointId}.example`,
			port: 5000,
			protocol: "srtla",
			key: `key-${endpointId}`,
			label: endpointId,
			default: isDefault,
		});
		state.slots = [slot("main", true), slot("second", false)];
		state.config = {
			remote_provider: "ceralive",
			srtla_addr: "second.example",
			srtla_port: 5000,
			srt_streamid_configured: true,
			selected_ingest_endpoint: "second",
		};
		render(ServerDialog, { props: { open: true } });

		expect(
			screen.getByTestId("ingest-slot-second").getAttribute("aria-checked"),
		).toBe("true");
		await fireEvent.click(saveButton());
		await waitFor(() => expect(setConfig).toHaveBeenCalledTimes(1));

		const sent = setConfig.mock.calls[0]?.[0] as Record<string, unknown>;
		expect(sent.selected_ingest_endpoint).toBe("second");
		expect(sent.srtla_addr).toBe("second.example");
	});
});

describe("ServerDialog — the receiver check is advice", () => {
	const validateButton = () =>
		document.getElementById("relay-validate") as HTMLButtonElement;

	/** An own receiver, typed in, with a check whose answer the test decides. */
	async function checkOwnReceiver() {
		let answer!: (result: unknown) => void;
		relayValidate.mockImplementationOnce(
			() => new Promise((resolve) => (answer = resolve)),
		);
		render(ServerDialog, { props: { open: true } });
		await fireEvent.click(screen.getByTestId("destination-custom"));
		await typeInto("srtla-addr", "custom.example");
		await typeInto("srtla-port", "5000");
		await waitFor(() => expect(validateButton().disabled).toBe(false));
		await fireEvent.click(validateButton());
		await waitFor(() => expect(relayValidate).toHaveBeenCalledTimes(1));
		return (result: unknown) => answer(result);
	}

	it("keeps Save available while a check runs and after it failed", async () => {
		const answer = await checkOwnReceiver();
		expect(screen.getByTestId("validate-stages")).toBeTruthy();
		expect(saveButton().disabled).toBe(false);

		answer({ valid: false, stage: "probe", reason: "timeout" });
		await screen.findByRole("alert");
		expect(saveButton().disabled).toBe(false);
		await fireEvent.click(saveButton());
		await waitFor(() => expect(setConfig).toHaveBeenCalledTimes(1));
	});

	it("does not show the answer about an address that was changed meanwhile", async () => {
		const answer = await checkOwnReceiver();
		await typeInto("srtla-addr", "other.example");
		answer({ valid: false, stage: "probe", reason: "timeout" });
		await new Promise((resolve) => setTimeout(resolve, 20));

		expect(screen.queryByRole("alert")).toBeNull();
		expect(screen.queryByTestId("validate-stages")).toBeNull();
	});
});

describe("ServerDialog — streaming lock", () => {
	it("locks the dialog and disables Save while streaming", () => {
		state.config = { srtla_addr: "custom.example", srtla_port: 5000 };
		state.isStreaming = true;
		render(ServerDialog, { props: { open: true } });
		expect(saveButton().disabled).toBe(true);
		const slider = screen.getByTestId("latency-slider") as HTMLInputElement;
		expect(slider.disabled).toBe(true);
	});
});

describe("ServerDialog — write-only saved ID", () => {
	it("retains an untouched stored ID without returning it to the field", async () => {
		state.config = {
			srtla_addr: "custom.example",
			srtla_port: 5000,
			srt_streamid_configured: true,
		};
		render(ServerDialog, { props: { open: true } });
		await waitFor(() => expect(saveButton().disabled).toBe(false));
		const input = document.getElementById("srt-streamid") as HTMLInputElement;
		expect(input.value).toBe("");
		expect(input.type).toBe("password");
		await fireEvent.click(saveButton());
		await waitFor(() => expect(setConfig).toHaveBeenCalledTimes(1));
		expect(setConfig.mock.calls[0]?.[0]).not.toHaveProperty("srt_streamid");
	});
	it("sends a typed replacement and never stores a secret in the echo-lock registry", async () => {
		state.config = {
			srtla_addr: "custom.example",
			srtla_port: 5000,
			srt_streamid_configured: true,
		};
		render(ServerDialog, { props: { open: true } });
		await typeInto("srt-streamid", "dummy-replacement");
		await fireEvent.click(saveButton());
		await waitFor(() => expect(setConfig).toHaveBeenCalledTimes(1));
		expect(setConfig.mock.calls[0]?.[0]).toHaveProperty(
			"srt_streamid",
			"dummy-replacement",
		);
		expect(lockedFields(markPending)).not.toContain("srt_streamid");
	});
	it("retains the stored ID when the field was typed into and emptied again", async () => {
		state.config = {
			srtla_addr: "custom.example",
			srtla_port: 5000,
			srt_streamid_configured: true,
		};
		render(ServerDialog, { props: { open: true } });
		await typeInto("srt-streamid", "x");
		await typeInto("srt-streamid", "");
		await fireEvent.click(saveButton());
		await waitFor(() => expect(setConfig).toHaveBeenCalledTimes(1));
		expect(setConfig.mock.calls[0]?.[0]).not.toHaveProperty("srt_streamid");
	});
	it("sends an explicit clear only after Clear and Save", async () => {
		state.config = {
			srtla_addr: "custom.example",
			srtla_port: 5000,
			srt_streamid_configured: true,
		};
		render(ServerDialog, { props: { open: true } });
		await fireEvent.click(
			screen.getByRole("button", { name: "Clear Stream ID" }),
		);
		expect(setConfig).not.toHaveBeenCalled();
		await fireEvent.click(saveButton());
		await waitFor(() => expect(setConfig).toHaveBeenCalledTimes(1));
		expect(setConfig.mock.calls[0]?.[0]).toHaveProperty("srt_streamid", "");
	});
	it.each([
		{
			receiver: "own receiver",
			config: {
				srtla_addr: "custom.example",
				srtla_port: 5000,
				srt_streamid_configured: true,
			},
			destination: "custom",
			other: "ceralive",
			field: "srt_streamid",
		},
		{
			receiver: "cloud",
			config: {
				relay_server: "srv-eu",
				relay_streamid_override_configured: true,
			},
			destination: "ceralive",
			other: "custom",
			field: "relay_streamid_override",
		},
	])(
		"$receiver: still says that Save clears the ID after a look at another destination",
		async ({ config, destination, other, field }) => {
			const clearing = "The Stream ID will be cleared when you save.";
			state.config = { remote_provider: "ceralive", ...config };
			state.relays = {
				accounts: {},
				servers: { "srv-eu": { name: "EU West", default: true } },
			};
			render(ServerDialog, { props: { open: true } });
			await fireEvent.click(
				screen.getByRole("button", { name: "Clear Stream ID" }),
			);
			expect(screen.getByText(clearing)).toBeTruthy();

			await fireEvent.click(screen.getByTestId(`destination-${other}`));
			await waitFor(() => expect(screen.queryByText(clearing)).toBeNull());
			await fireEvent.click(screen.getByTestId(`destination-${destination}`));

			expect(await screen.findByText(clearing)).toBeTruthy();
			await fireEvent.click(saveButton());
			await waitFor(() => expect(setConfig).toHaveBeenCalledTimes(1));
			expect(setConfig.mock.calls[0]?.[0]).toHaveProperty(field, "");
		},
	);
});

it("keeps all write-only credentials out of pending and resolved caches", async () => {
	const { saveServerConfig } = await import("./server/server-dialog-commands");
	await saveServerConfig({
		input: {
			srt_passphrase: "dummy-passphrase",
			srt_streamid: "dummy-id",
			relay_streamid_override: "dummy-relay",
			srt_latency: 2000,
		},
		savedMessage: "Saved",
		failedMessage: "Failed",
		onSaved() {},
	});
	for (const field of [
		"srt_passphrase",
		"srt_streamid",
		"relay_streamid_override",
	]) {
		expect(lockedFields(markPending)).not.toContain(field);
		expect(onRpcResolved.mock.calls.flat()).not.toContain(field);
	}
	expect(lockedFields(markPending)).toContain("srt_latency");
});
