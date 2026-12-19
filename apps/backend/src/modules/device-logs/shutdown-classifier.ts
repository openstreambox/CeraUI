import type { DeviceEvent, LogBootInfo } from "@ceraui/rpc/schemas";
import { journalTextBeforeCut, type RawJournalRecord } from "./parse.ts";

const SHUTDOWN_INITIATED = "98268866d1d54a499c4e98921d93bc40";
const SHUTDOWN_CANCELLED = "249f6fb9e6e2428c96f3f0875681ffa3";
const UNIT_STOPPING = "de5b426a63be47a7b6ac3eaac82e2f6f";
const UNIT_STARTING = "7d4958e842da4a758f6c1cdc7b36dcc5";
const UNIT_STARTED = "39f53479d3a045ac8e11786248231fbf";

function hasShutdownHandoff(tail: readonly RawJournalRecord[]): boolean {
	// On a separate /var/log mount, PID 1 stops the flush unit before
	// journald switches to /run. The later shutdown records are then volatile.
	const flush = tail.findIndex(
		(record) =>
			record.pid === 1 &&
			record.unitField === "systemd-journal-flush.service" &&
			(record.messageId === UNIT_STOPPING ||
				record.messageId === UNIT_STARTING ||
				record.messageId === UNIT_STARTED),
	);
	if (tail[flush]?.messageId !== UNIT_STOPPING) return false;
	// A manual flush stop alone is not evidence of system shutdown. Use the
	// latest logind decision from its trusted unit and require journal order.
	const decision = tail.findIndex(
		(record) =>
			(record.messageId === SHUTDOWN_INITIATED ||
				record.messageId === SHUTDOWN_CANCELLED) &&
			journalTextBeforeCut(record)?.unit === "systemd-logind.service",
	);
	return decision > flush && tail[decision]?.messageId === SHUTDOWN_INITIATED;
}

export function classifyBoot(input: {
	readonly isCurrent: boolean;
	/** Newest first, in journal traversal order, never sorted by timestamps. */
	readonly tail: readonly RawJournalRecord[];
	readonly nextBootHead: readonly RawJournalRecord[];
	readonly storeEvents: readonly DeviceEvent[];
}): Pick<LogBootInfo, "shutdown" | "evidence"> {
	if (input.isCurrent) return { shutdown: "current", evidence: [] };
	if (
		input.tail.some(
			(record) =>
				record.pid === 1 &&
				[
					"shutdown.target",
					"reboot.target",
					"poweroff.target",
					"final.target",
				].includes(record.unitField ?? ""),
		)
	)
		return { shutdown: "clean", evidence: ["shutdown_target"] };
	const lifecycle = input.tail.find(
		(record) =>
			record.messageId === "d93fb3c9c24d451a97cea615ce59c00b" ||
			record.messageId === "f77379a8490b408bbe5f6940505a777b",
	);
	if (lifecycle?.messageId === "d93fb3c9c24d451a97cea615ce59c00b")
		return { shutdown: "clean", evidence: ["journal_stopped"] };
	if (
		input.nextBootHead.some(
			(record) =>
				journalTextBeforeCut(record)?.unit === "systemd-journald.service" &&
				(record.message.includes("uncleanly shut down") ||
					record.message.includes("corrupted")),
		)
	)
		return { shutdown: "unclean", evidence: ["next_boot_unclean_journal"] };
	// Nothing after the hand-off reaches the disk. A requested power-off that
	// got this far is reported as orderly, as image 10 does.
	if (hasShutdownHandoff(input.tail))
		return { shutdown: "clean", evidence: ["journal_relinquished"] };
	if (input.tail.length >= 20)
		return {
			shutdown: "unknown",
			evidence: [
				"no_shutdown_markers",
				...(input.storeEvents.some(
					(event) => event.code === "shutdown_requested",
				)
					? ["shutdown_requested_event"]
					: []),
			],
		};
	return {
		shutdown: "unknown",
		evidence: [input.tail.length === 0 ? "no_entries" : "too_few_entries"],
	};
}
