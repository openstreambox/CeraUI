import { expect, test } from "bun:test";
import { classifyBoot } from "../modules/device-logs/shutdown-classifier.ts";
import { record } from "./helpers/device-query.ts";

const shutdown = record(200, {
	_SYSTEMD_UNIT: "systemd-logind.service",
	SYSLOG_IDENTIFIER: "systemd-logind",
	_PID: "300",
	MESSAGE_ID: "98268866d1d54a499c4e98921d93bc40",
	MESSAGE: "Power-off transaction initiated",
});
const flushStop = record(100, {
	_SYSTEMD_UNIT: "init.scope",
	SYSLOG_IDENTIFIER: "systemd",
	_PID: "1",
	UNIT: "systemd-journal-flush.service",
	MESSAGE_ID: "de5b426a63be47a7b6ac3eaac82e2f6f",
	MESSAGE: "Stopping the journal flush unit",
});
const noise = Array.from({ length: 59 }, (_, n) => record(n));
const input = { isCurrent: false, nextBootHead: [], storeEvents: [] };

test("a reset after the persistent journal handoff leaves the shutdown outcome unknown", () => {
	// The native reverse reader supplies this order even across a clock step.
	expect(
		classifyBoot({ ...input, tail: [flushStop, ...noise, shutdown] }),
	).toEqual({
		shutdown: "unknown",
		evidence: ["shutdown_journal_handoff"],
	});
});

test("an application syslog tag cannot turn a handoff into an unclean shutdown", () => {
	expect(
		classifyBoot({
			...input,
			tail: [flushStop, ...noise, shutdown],
			nextBootHead: [
				record(300, {
					_SYSTEMD_UNIT: null,
					SYSLOG_IDENTIFIER: "systemd-journald",
					MESSAGE: "The application cache is corrupted",
				}),
			],
		}),
	).toEqual({ shutdown: "unknown", evidence: ["shutdown_journal_handoff"] });
});

test.each([
	[shutdown, flushStop],
	[flushStop],
	[shutdown],
	[
		record(101, {
			_PID: "1",
			UNIT: "systemd-journal-flush.service",
			MESSAGE_ID: "39f53479d3a045ac8e11786248231fbf",
		}),
		flushStop,
		shutdown,
	],
	[
		flushStop,
		record(201, {
			_SYSTEMD_UNIT: "systemd-logind.service",
			MESSAGE_ID: "249f6fb9e6e2428c96f3f0875681ffa3",
		}),
		shutdown,
	],
	[
		flushStop,
		record(201, {
			_SYSTEMD_UNIT: null,
			SYSLOG_IDENTIFIER: "systemd-logind",
			MESSAGE_ID: "98268866d1d54a499c4e98921d93bc40",
		}),
	],
])(
	"incomplete, invalid or superseded handoff evidence stays unknown",
	(...markers) => {
		expect(classifyBoot({ ...input, tail: [...markers, ...noise] })).toEqual({
			shutdown: "unknown",
			evidence: ["no_shutdown_markers"],
		});
	},
);

test("a following journald recovery report outranks inferred handoff", () => {
	expect(
		classifyBoot({
			...input,
			tail: [flushStop, shutdown, ...noise],
			nextBootHead: [
				record(300, {
					_SYSTEMD_UNIT: "systemd-journald.service",
					MESSAGE: "Journal file was uncleanly shut down, rotating",
				}),
			],
		}),
	).toEqual({ shutdown: "unclean", evidence: ["next_boot_unclean_journal"] });
});
