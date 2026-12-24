/**
 * The rows of modems the running stream lost. The sender reports nothing for
 * them any more, so the backend names them (`lost_links`) and their state is
 * the one their Network row shows.
 */

import { resolveMessageKey } from "@ceraui/i18n/svelte";
import type { LostLinkEntry, ModemList } from "@ceraui/rpc/schemas";
import { interfaceLabel, type LinkNames } from "$lib/helpers/link-names";
import {
	isSimlessModem,
	resolveClassBand,
	resolveRowState,
	stateLabelKey,
} from "$main/network/cellular-row";
import type { IngestLink } from "./ingest-link-view";

export interface LostLink {
	readonly key: string;
	readonly iface: string;
	readonly label: string;
	readonly state: string;
}

function stateKey(
	{ iface, gone }: LostLinkEntry,
	modems: ModemList | undefined,
): string {
	const modem = Object.values(modems ?? {}).find(
		({ ifname }) => ifname === iface,
	);
	const state =
		modem &&
		(isSimlessModem(modem)
			? "no-sim"
			: resolveRowState(modem, resolveClassBand(modem.device_class)));
	// A modem that restarts or stopped answering can be off the bus.
	if (state === "restarting" || state === "not-responding")
		return stateLabelKey(state);
	if (gone) return "network.devices.state.unplugged";
	if (state === undefined) return "network.view.disconnected";
	// The radio's own word would say that the link is fine.
	return stateLabelKey(
		state === "connected" || state === "router-up" ? "no-data" : state,
	);
}

/** Remembers the name each row had, by the sender's link id. */
export function createLostLinkProjection() {
	const shown = new Map<string, string>();
	return (
		lost: readonly LostLinkEntry[] | undefined,
		rows: readonly IngestLink[],
		names: LinkNames | undefined,
		modems: ModemList | undefined,
	): LostLink[] => {
		for (const row of rows) {
			const name =
				row.kind === undefined && !row.unconfirmed
					? row.label
					: row.observedLabel;
			if (name) shown.set(row.key, name);
		}
		return (lost ?? []).map((link) => ({
			key: link.link_id,
			iface: link.iface,
			label:
				shown.get(link.link_id) ??
				// Another device can have the name of one that is gone.
				(!link.gone && names?.inventoryKind?.(link.iface)
					? names.label(link.iface)
					: undefined) ??
				link.name ??
				interfaceLabel(link.iface),
			state: resolveMessageKey(stateKey(link, modems)),
		}));
	};
}
