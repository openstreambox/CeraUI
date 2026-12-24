import { clatTunForParent } from "../clat-translation.ts";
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
 * A translated modem has two records, its own interface's and its
 * translation's. IPv4 runs over the translation only, so that record speaks for
 * the modem as a client uplink and in the link count.
 */
const translated = (iface: string): boolean =>
	clatTunForParent(iface) !== undefined;

export function isUplinkClientSteeringEligible(iface: string): boolean {
	return !translated(iface) && engine.isClientSteeringEligible(iface);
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
				!translated(link.iface),
		).length,
		sending: null,
	};
}
