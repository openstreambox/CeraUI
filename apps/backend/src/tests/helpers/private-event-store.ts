import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetEventEmitterForTest } from "../../modules/events/emit.ts";

export function privateEventStore() {
	const root = mkdtempSync(join(tmpdir(), "event-store-"));
	const previous = process.env.CERALIVE_EVENTS_DIR;
	resetEventEmitterForTest();
	process.env.CERALIVE_EVENTS_DIR = join(root, "events");
	return {
		root,
		[Symbol.dispose]() {
			resetEventEmitterForTest();
			if (previous === undefined) delete process.env.CERALIVE_EVENTS_DIR;
			else process.env.CERALIVE_EVENTS_DIR = previous;
			rmSync(root, { force: true, recursive: true });
		},
	};
}
