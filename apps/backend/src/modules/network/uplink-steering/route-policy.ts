import type { UplinkRoutePlan } from "./applier.ts";
import {
	FWMARK_RULE_PRIORITY,
	OWN_NETWORKS_CIDR,
	OWN_NETWORKS_RULE_PRIORITY,
	SOURCE_ROUTE_RULE_PRIORITY,
	SRT_LISTENER_PORT,
	UPLINK_MARK_MASK,
} from "./contracts.ts";
import { isManagedUplinkTable } from "./mark-layout.ts";
import { routeUnavailable } from "./route-errors.ts";

export interface OwnedFwmarkRule {
	readonly mark: number;
	readonly table: string;
}

export interface ManagedSourceRule {
	readonly sourceAddress: string;
	readonly priority: number;
}

export function hasFwmarkRule(output: string, plan: UplinkRoutePlan): boolean {
	const mark = `${hexMark(plan.mark)}/${hexMark(UPLINK_MARK_MASK)}`;
	return output.split("\n").some((line) => {
		const match = line.match(
			/^\s*(\d+):\s+from\s+all\s+fwmark\s+(\S+)\s+(?:lookup|table)\s+(\S+)\s*$/,
		);
		return (
			match !== null &&
			Number(match[1]) === FWMARK_RULE_PRIORITY &&
			match[2] === mark &&
			match[3] === plan.table
		);
	});
}

export function hasForeignFwmarkPriorityRule(output: string): boolean {
	return output.split("\n").some((line) => {
		if (rulePriority(line) !== FWMARK_RULE_PRIORITY) return false;
		return parseOwnedFwmarkRules(line).length !== 1;
	});
}

export function parseOwnedFwmarkRules(output: string): OwnedFwmarkRule[] {
	const rules: OwnedFwmarkRule[] = [];
	for (const line of output.split("\n")) {
		if (rulePriority(line) !== FWMARK_RULE_PRIORITY) continue;
		const match = line.match(
			/^\s*\d+:\s+from\s+all\s+fwmark\s+(0xca[0-9a-f]{6})\/0xffffff00\s+(?:lookup|table)\s+(\S+)\s*$/i,
		);
		if (!match?.[1] || !match[2]) continue;
		rules.push({ mark: Number.parseInt(match[1], 16) >>> 0, table: match[2] });
	}
	return rules;
}

export function findManagedSourceRule(
	output: string,
	table: string,
): ManagedSourceRule | undefined {
	for (const line of output.split("\n")) {
		const match = line.match(
			/^\s*(\d+):\s+from\s+(\S+)\s+(?:lookup|table)\s+(\S+)\s*$/,
		);
		if (
			!match?.[1] ||
			!match[2] ||
			match[3] !== table ||
			!/^(?:\d{1,3}\.){3}\d{1,3}(?:\/32)?$/.test(match[2])
		)
			continue;
		const priority = Number.parseInt(match[1], 10);
		if (priority !== SOURCE_ROUTE_RULE_PRIORITY) continue;
		return {
			sourceAddress: match[2].replace(/\/32$/, ""),
			priority,
		};
	}
	return undefined;
}

export function parseSteeringSourceRules(
	output: string,
): (ManagedSourceRule & { readonly table: string })[] {
	const rules: (ManagedSourceRule & { readonly table: string })[] = [];
	for (const line of output.split("\n")) {
		const match = line.match(
			/^\s*100:\s+from\s+(\d+(?:\.\d+){3})(?:\/32)?\s+lookup\s+(\S+)\s*$/,
		);
		if (!match?.[1] || !match[2] || !isManagedUplinkTable(match[2])) continue;
		rules.push({
			sourceAddress: match[1],
			table: match[2],
			priority: SOURCE_ROUTE_RULE_PRIORITY,
		});
	}
	return rules;
}

export function assertFwmarkPriorityAvailable(
	output: string,
	ifname: string,
): void {
	if (!hasForeignFwmarkPriorityRule(output)) return;
	throw routeUnavailable(
		ifname,
		`priority ${FWMARK_RULE_PRIORITY} is occupied by a foreign rule`,
	);
}

/**
 * A managed table holds only its uplink's default route, so a source rule alone
 * sends the answer to a hotspot or shared-port client out through that uplink's
 * gateway. TCP and the SRT listener therefore use the main table first, except for
 * its default routes. Only clients in the networks the device shares: two uplinks
 * can hold the same subnet, and there the source rule names the right one. The
 * sender's links are UDP from other ports and must not match, a relay can sit in a
 * shared network too. Protocol names need /etc/protocols, numbers do not.
 */
const OWN_NETWORKS_SELECTORS = [
	{ argv: ["ipproto", "6"], shown: "ipproto (?:tcp|ipproto-6)" },
	{
		argv: ["ipproto", "17", "sport", String(SRT_LISTENER_PORT)],
		shown: `ipproto (?:udp|ipproto-17) sport ${SRT_LISTENER_PORT}`,
	},
] as const;

/** The `ip` arguments for each of these rules that the output does not list. */
export function missingOwnNetworksRules(output: string): string[][] {
	return OWN_NETWORKS_SELECTORS.filter(
		({ shown }) =>
			!new RegExp(
				`^${OWN_NETWORKS_RULE_PRIORITY}:\\s+from all to ${OWN_NETWORKS_CIDR} iif lo ${shown} lookup main suppress_prefixlength 0\\s*$`,
				"m",
			).test(output),
	).map(({ argv }) => [
		"rule",
		"add",
		"priority",
		String(OWN_NETWORKS_RULE_PRIORITY),
		"to",
		OWN_NETWORKS_CIDR,
		"iif",
		"lo",
		...argv,
		"lookup",
		"main",
		"suppress_prefixlength",
		"0",
	]);
}

export function hasSourceRule(output: string, plan: UplinkRoutePlan): boolean {
	if (plan.sourceRulePriority === undefined) return false;
	return output.split("\n").some((line) => {
		const match = line.match(
			/^\s*(\d+):\s+from\s+(\S+)\s+(?:lookup|table)\s+(\S+)\s*$/,
		);
		return (
			match !== null &&
			Number(match[1]) === plan.sourceRulePriority &&
			(match[2] === plan.sourceAddress ||
				match[2] === `${plan.sourceAddress}/32`) &&
			match[3] === plan.table
		);
	});
}

export function fwmarkRuleArgv(
	action: "add" | "del",
	plan: UplinkRoutePlan,
): string[] {
	return [
		"rule",
		action,
		"priority",
		String(FWMARK_RULE_PRIORITY),
		"fwmark",
		`${hexMark(plan.mark)}/${hexMark(UPLINK_MARK_MASK)}`,
		"lookup",
		plan.table,
	];
}

export function sourceRuleArgv(
	action: "add" | "del",
	plan: UplinkRoutePlan,
): string[] {
	if (plan.sourceRulePriority === undefined) {
		throw routeUnavailable(plan.ifname, "managed source rule has no priority");
	}
	return [
		"rule",
		action,
		"priority",
		String(plan.sourceRulePriority),
		"from",
		`${plan.sourceAddress}/32`,
		"lookup",
		plan.table,
	];
}

function rulePriority(line: string): number {
	return Number.parseInt(line.trimStart().split(":", 1)[0] ?? "", 10);
}

function hexMark(mark: number): string {
	return `0x${(mark >>> 0).toString(16).padStart(8, "0")}`;
}
