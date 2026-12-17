import type { EventParams } from "@ceraui/rpc/events";
import { run } from "../../helpers/run.ts";
import { previousJournalBoot } from "../device-logs/classified-boots.ts";
import { collectVersionContext } from "../system/version-context.ts";
import { emitDeviceEvent } from "./device-emit.ts";
import { appendBoot } from "./store.ts";

async function clockSynchronized(): Promise<boolean> {
	try {
		const status = await run(
			"busctl",
			[
				"--system",
				"get-property",
				"org.freedesktop.timedate1",
				"/org/freedesktop/timedate1",
				"org.freedesktop.timedate1",
				"NTPSynchronized",
			],
			{ timeout: 500, maxBuffer: 1024, quiet: true },
		);
		return status.trim() === "b true";
	} catch {
		return false;
	}
}

export async function recordDeviceStart(): Promise<void> {
	const versions = await collectVersionContext();
	const { bootId, ...flat } = versions;
	let previous: Awaited<ReturnType<typeof previousJournalBoot>>;
	let previousShutdown: EventParams<"device_started">["previousShutdown"] =
		null;
	try {
		previous = await previousJournalBoot();
		previousShutdown = previous
			? previous.shutdown === "current"
				? "unknown"
				: previous.shutdown
			: "not_retained";
	} catch {
		// Journal availability must not prevent keeping this boot's versions.
	}
	const clock = (await clockSynchronized())
		? {}
		: { timeProvisional: true as const };
	try {
		appendBoot({ bootId, startedAt: Date.now(), versions });
	} catch {
		// A failed boot append must not suppress the independent event record.
	}
	emitDeviceEvent("device_started", {
		...flat,
		previousBootId: previous?.bootId ?? null,
		previousShutdown,
		...clock,
	});
	if (previous?.shutdown === "unclean") {
		// Once per finished boot, however often the backend restarts after it.
		emitDeviceEvent(
			"previous_boot_unclean",
			{ bootId: previous.bootId, evidence: previous.evidence, ...clock },
			previous.bootId,
		);
	}
}
