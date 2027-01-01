import {
	clatTranslationForTun,
	clatTunForParent,
	isClatTunName,
} from "../clat-translation.ts";
import { onNetdevRetired } from "../netdev-lifetime.ts";
import { UplinkHealthEngine, type UplinkHealthRecord } from "./model.ts";

let engine = new UplinkHealthEngine();
const listeners = new Set<(records: readonly UplinkHealthRecord[]) => void>();

onNetdevRetired((iface) => engine.forget(iface));

export function getUplinkHealthEngine(): UplinkHealthEngine {
	return engine;
}

export function getUplinksMessage(): readonly UplinkHealthRecord[] {
	return engine.list();
}

/**
 * The list as the pages and the event log show it: a translated modem is one
 * entry, under its own name, with the state of the translation its stream uses.
 */
export function publishedUplinks(
	records: readonly UplinkHealthRecord[] = engine.list(),
): readonly UplinkHealthRecord[] {
	const byName = new Map(records.map((record) => [record.iface, record]));
	return records.flatMap((record) => {
		const parent = clatTranslationForTun(record.iface)?.parent;
		if (parent !== undefined && byName.has(parent)) return [];
		const tun = clatTunForParent(record.iface);
		const translated = tun === undefined ? undefined : byName.get(tun);
		if (!translated) return [record];
		const { displayName: _, ...health } = translated;
		const { iface, kind, displayName } = record;
		return [
			{
				...health,
				iface,
				kind,
				...(displayName === undefined ? {} : { displayName }),
			},
		];
	});
}

type Addresses = { readonly ip?: string; readonly ipv6?: string };
let interfaces: () => Record<string, Addresses | undefined> = () => ({});

/** The runtime hands the interface list in; importing it here would cycle. */
export function setUplinkInterfaceSource(source: typeof interfaces): void {
	interfaces = source;
}

/**
 * A translated modem has two records, its own interface's and its
 * translation's. IPv4 runs over the translation only, so that record speaks for
 * the modem as a client uplink and in the link count, also in a moment without
 * a translation. An interface with no address at all is left to its own record.
 */
function withoutIpv4(iface: string): boolean {
	const { ip, ipv6 } = interfaces()[iface] ?? {};
	return clatTunForParent(iface) !== undefined || (!ip && ipv6 !== undefined);
}

export function isUplinkClientSteeringEligible(iface: string): boolean {
	return !withoutIpv4(iface) && engine.isClientSteeringEligible(iface);
}

export function onUplinkHealthChange(
	listener: (records: readonly UplinkHealthRecord[]) => void,
): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export function notifyUplinkHealthChange(
	records: readonly UplinkHealthRecord[],
): void {
	for (const listener of [...listeners]) listener(records);
}

export function setUplinkHealthEngineForTest(
	next: UplinkHealthEngine | null,
): void {
	engine = next ?? new UplinkHealthEngine();
}

export function getPhoneLinkCounts() {
	return {
		ready: getUplinksMessage().filter(
			(link) =>
				link.state === "up" &&
				link.staleAt > Date.now() &&
				!withoutIpv4(link.iface) &&
				(!isClatTunName(link.iface) ||
					clatTranslationForTun(link.iface) !== undefined),
		).length,
		sending: null,
	};
}
