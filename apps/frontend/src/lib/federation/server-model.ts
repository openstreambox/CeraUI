import type { RelayProtocol, RelayValidateInput } from "@ceraui/rpc/schemas";
import { manualSaveEnabled } from "$lib/components/streaming/relay-validation";
import { isPortValid } from "$lib/components/streaming/ValidationAdapter";
import { hostPort } from "$lib/helpers/host-port";
import type { ReceiverDestinationChoice } from "$lib/streaming/receiver-experience";

export type ServerDraft = {
	destination_choice?: ReceiverDestinationChoice;
	srtla_addr?: string;
	srtla_port?: string;
	srt_streamid?: string;
	srt_latency?: number;
	relay_server?: string;
	relay_account?: string;
	relay_streamid?: string;
	selected_slot?: string;
};

type ProviderTagged = {
	readonly provider?: { readonly kind?: ReceiverDestinationChoice };
};

export function filterProviderEntries<T extends ProviderTagged>(
	entries: [string, T][],
	provider: ReceiverDestinationChoice,
): [string, T][] {
	return entries.filter(
		([, info]) => (info.provider?.kind ?? provider) === provider,
	);
}

export function relayEndpoint(
	info: { readonly addr?: string; readonly port?: number } | undefined,
) {
	return info?.addr && info.port ? hostPort(info.addr, info.port) : undefined;
}

export function buildRelayValidationInput(
	addr: string,
	port: number | undefined,
	streamId: string,
	protocol: RelayProtocol,
): RelayValidateInput {
	return {
		addr: addr.trim(),
		port: port ?? 0,
		...(streamId.trim() === "" ? {} : { streamid: streamId.trim() }),
		protocol,
	};
}

interface ServerSaveGate {
	readonly destination: "managed" | "custom";
	readonly isStreaming: boolean;
	readonly addr: string;
	readonly portStr: string;
	readonly hasPortError: boolean;
	readonly selectedManagedActive: boolean;
	readonly hasManagedSlots: boolean;
	readonly hasActiveSlot: boolean;
	readonly relayServer: string;
}

export function canSaveServer(input: ServerSaveGate): boolean {
	if (input.destination === "custom") {
		return manualSaveEnabled(input);
	}
	if (input.isStreaming || !input.selectedManagedActive) return false;
	return input.hasManagedSlots ? input.hasActiveSlot : input.relayServer !== "";
}

/**
 * A host name or IP address alone: the port has its own field, and a URL or an
 * IPv6 address in brackets never resolves.
 */
function isHostOnly(addr: string): boolean {
	const host = addr.trim();
	return !/[\s/?#@[\]]/.test(host) && !/^[^:]*:\d*$/.test(host);
}

export function serverEndpointErrors(input: {
	readonly destination: "managed" | "custom";
	readonly portStr: string;
	readonly port: number | undefined;
	readonly addr: string;
	readonly draftAddr: string | undefined;
	readonly portRangeMessage: string;
	readonly addressRequiredMessage: string;
	readonly addressFormatMessage: string;
}): { readonly port?: string; readonly address?: string } {
	const port =
		input.destination === "custom" &&
		input.portStr.trim() !== "" &&
		!isPortValid(input.port)
			? input.portRangeMessage
			: undefined;
	let address: string | undefined;
	if (input.destination === "custom") {
		if (input.draftAddr?.trim() === "") address = input.addressRequiredMessage;
		else if (!isHostOnly(input.addr)) address = input.addressFormatMessage;
	}
	return { port, address };
}
