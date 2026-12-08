/**
 * Pure view model for the client uplink policy control.
 *
 * The backend policy keeps one number per uplink kind (0-100). Steering uses
 * only two facts about those numbers: which kind has the lowest one, and which
 * kinds are equal (equal kinds share new client connections). The control
 * therefore shows them as an ordered list cut into groups (links in one group
 * are used together), and writes the numbers back as tiers 0, 10, 20.
 */
import type { SharingPolicy } from "@ceraui/rpc/schemas";

import { interfaceLabel } from "$lib/helpers/link-names";

export type UplinkKind = keyof SharingPolicy["priorities"];
export type SharingMode = SharingPolicy["mode"];

/** Display order for equal numbers. Steering does not rank equal kinds; they share. */
export const KIND_ORDER: readonly UplinkKind[] = ["wired", "wifi", "cellular"];
const TIER_STEP = 10;

export interface PolicyOrder {
	/** Kinds, most preferred first. */
	readonly kinds: readonly UplinkKind[];
	/** sharesWithAbove[i]: kinds[i] has the same priority as kinds[i - 1]. Index 0 is always false. */
	readonly sharesWithAbove: readonly boolean[];
}

export interface PolicyDraft extends PolicyOrder {
	readonly mode: SharingMode;
	/** Interfaces clients must not use (administratively down). Sorted. */
	readonly down: readonly string[];
}

export function orderFromPriorities(
	priorities: SharingPolicy["priorities"],
): PolicyOrder {
	const kinds = [...KIND_ORDER].sort(
		(a, b) =>
			priorities[a] - priorities[b] ||
			KIND_ORDER.indexOf(a) - KIND_ORDER.indexOf(b),
	);
	return {
		kinds,
		sharesWithAbove: kinds.map((kind, i) => {
			const above = kinds[i - 1];
			return above !== undefined && priorities[kind] === priorities[above];
		}),
	};
}

export function prioritiesFromOrder(
	order: PolicyOrder,
): SharingPolicy["priorities"] {
	const priorities = { wired: 0, cellular: 0, wifi: 0 };
	let tier = 0;
	order.kinds.forEach((kind, i) => {
		if (i > 0 && !order.sharesWithAbove[i]) tier += 1;
		priorities[kind] = tier * TIER_STEP;
	});
	return priorities;
}

export function draftFromPolicy(policy: SharingPolicy): PolicyDraft {
	return {
		mode: policy.mode,
		...orderFromPriorities(policy.priorities),
		down: [...new Set(policy.administrativelyDown)].sort(),
	};
}

export function policyFromDraft(draft: PolicyDraft): SharingPolicy {
	return {
		mode: draft.mode,
		priorities: prioritiesFromOrder(draft),
		administrativelyDown: [...draft.down],
	};
}

/** Two drafts that steer clients the same way. Number values that differ only in spacing are equal. */
export function sameDraft(a: PolicyDraft, b: PolicyDraft): boolean {
	const pa = prioritiesFromOrder(a);
	const pb = prioritiesFromOrder(b);
	return (
		a.mode === b.mode &&
		KIND_ORDER.every((kind) => pa[kind] === pb[kind]) &&
		a.down.length === b.down.length &&
		a.down.every((iface, i) => iface === b.down[i])
	);
}

/**
 * Moves the kind at `from` to `to`. Groups are slots in the list: the group
 * boundaries stay where they are and the kinds move through them, so moving a
 * kind up into the first group makes it used first, and the kind it passed
 * takes its old slot.
 */
export function moveKind(
	order: PolicyOrder,
	from: number,
	to: number,
): PolicyOrder {
	const last = order.kinds.length - 1;
	const target = Math.max(0, Math.min(last, to));
	if (from === target || from < 0 || from > last) return order;
	const kinds = [...order.kinds];
	const [kind] = kinds.splice(from, 1);
	if (kind === undefined) return order;
	kinds.splice(target, 0, kind);
	return { kinds, sharesWithAbove: order.sharesWithAbove };
}

export function setShare(
	order: PolicyOrder,
	index: number,
	shares: boolean,
): PolicyOrder {
	if (index <= 0 || index >= order.kinds.length) return order;
	const sharesWithAbove = [...order.sharesWithAbove];
	sharesWithAbove[index] = shares;
	return { kinds: order.kinds, sharesWithAbove };
}

/** Groups of kinds that share a place, most preferred group first. */
export function orderGroups(order: PolicyOrder): UplinkKind[][] {
	const groups: UplinkKind[][] = [];
	order.kinds.forEach((kind, i) => {
		const current = groups.at(-1);
		if (current && i > 0 && order.sharesWithAbove[i]) current.push(kind);
		else groups.push([kind]);
	});
	return groups;
}

export type SummaryKind = "all" | "ordered" | "wired-only" | "cellular-only";

export interface PolicySummary {
	readonly kind: SummaryKind;
	/** For 'ordered': the groups, most preferred first. */
	readonly groups: UplinkKind[][];
	readonly down: readonly string[];
}

export function summarize(draft: PolicyDraft): PolicySummary {
	const groups = orderGroups(draft);
	const kind: SummaryKind =
		draft.mode !== "automatic"
			? draft.mode
			: groups.length === 1
				? "all"
				: "ordered";
	return { kind, groups, down: draft.down };
}

/** Every interface the control lists: the live ones, plus any already switched off but gone. */
export function listedInterfaces(
	live: readonly string[],
	down: readonly string[],
): string[] {
	return [...new Set([...live, ...down])];
}

/**
 * Index the dragged row should move to: the number of other rows whose
 * vertical midpoint lies above the pointer. `midpoints` are in list order and
 * include the dragged row, which is skipped.
 */
export function dropIndex(
	pointerY: number,
	midpoints: readonly number[],
	dragged: number,
): number {
	return midpoints.filter((mid, i) => i !== dragged && mid < pointerY).length;
}

export interface Tier {
	/** List index of the tier's first kind. */
	readonly start: number;
	readonly kinds: readonly UplinkKind[];
}

/** The groups as slots of the list, with their start index. */
export function tiers(order: PolicyOrder): Tier[] {
	const out: { start: number; kinds: UplinkKind[] }[] = [];
	order.kinds.forEach((kind, i) => {
		const current = out.at(-1);
		if (current && i > 0 && order.sharesWithAbove[i]) current.kinds.push(kind);
		else out.push({ start: i, kinds: [kind] });
	});
	return out;
}

/**
 * The name a link goes by on every surface, or undefined when nothing better
 * than the kernel name is known. The shared link-name projection (carrier and
 * model, Wi-Fi network) wins, so this card names a link as the status bar and
 * the other Network sections do; a device name from the uplink record comes
 * next; the generic "Modem 1" style label is the last resort.
 */
export function resolveLinkName(
	iface: string,
	linkName?: (ifname: string) => string,
	displayName?: string,
): string | undefined {
	const shared = linkName?.(iface);
	if (shared && shared !== iface && shared !== interfaceLabel(iface))
		return shared;
	if (displayName) return displayName;
	return shared && shared !== iface ? shared : undefined;
}
