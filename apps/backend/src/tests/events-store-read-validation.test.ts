import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
	readBootHistory,
	readBoots,
	readEvents,
} from "../modules/events/store.ts";
import { boot, event, fixture, line } from "./events-store.fixtures.ts";
import { invalidRecords } from "./events-store.validation-cases.ts";

test.each(invalidRecords)(
	"$name on disk is corrupt and cannot hide valid neighbors",
	({ kind, value, diskLine }) => {
		using deps = fixture();
		const file = path.join(deps.baseDir, `${kind}.jsonl`);
		const before = kind === "events" ? event(1) : boot("before");
		const after = kind === "events" ? event(2) : boot("after");
		const envelope =
			typeof value === "object" && value !== null && !Array.isArray(value)
				? { v: 1, ...value }
				: value;
		fs.writeFileSync(
			file,
			`${line(before)}${diskLine ?? JSON.stringify(envelope)}\n${line(after)}`,
		);

		const records = kind === "events" ? readEvents(deps) : readBoots(deps);

		expect<unknown>(records).toEqual([before, after]);
		expect(deps.warnings).toEqual([]);
	},
);

test.each(invalidRecords.filter((record) => record.kind === "boots"))(
	"$name keeps its place in the boot history",
	({ value, diskLine }) => {
		using deps = fixture();
		const envelope =
			typeof value === "object" && value !== null && !Array.isArray(value)
				? { v: 1, ...value }
				: value;
		fs.writeFileSync(
			path.join(deps.baseDir, "boots.jsonl"),
			`${line(boot("before"))}${diskLine ?? JSON.stringify(envelope)}\n${line(boot("after"))}`,
		);

		expect(readBootHistory(deps)).toEqual([
			boot("before"),
			null,
			boot("after"),
		]);
	},
);

test("an oversized boot generation keeps its place in the boot history", () => {
	using deps = fixture();
	fs.writeFileSync(
		path.join(deps.baseDir, "boots.1.jsonl"),
		line(boot("old")).repeat(1 + (128 * 1024) / line(boot("old")).length),
	);
	fs.writeFileSync(path.join(deps.baseDir, "boots.jsonl"), line(boot("now")));

	expect(readBoots(deps)).toEqual([boot("now")]);
	expect(readBootHistory(deps)).toEqual([null, boot("now")]);
});
