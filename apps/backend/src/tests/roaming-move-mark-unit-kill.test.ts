/*
  A roaming-move mark lives in the backend's memory only, so the list it
  changed must never outlive the backend in a sender of its own: restoration
  then starts a fresh sender on a launch list, which ignores marks. That holds
  because the service unit kills `srtla_send` with the backend. This pins it.
*/
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

test("the service unit takes the sender down with the backend", () => {
	const unit = readFileSync(
		resolve(import.meta.dir, "../../../../deployment/ceralive.service"),
		"utf8",
	);
	const modes = [...unit.matchAll(/^KillMode=(\S+)\s*$/gm)].map((m) => m[1]);
	// `mixed` and `control-group` kill the whole cgroup; `process` and `none` do not.
	expect(modes).toHaveLength(1);
	expect(["mixed", "control-group"]).toContain(modes[0] as string);
});
