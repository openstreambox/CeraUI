import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as config from "../modules/config.ts";
import * as srtla from "../modules/streaming/srtla.ts";
import * as orchestrator from "../modules/streaming/stream-session-orchestrator.ts";
import {
	AUTOSTART_CHECK_FILE,
	checkAutoStartStream,
} from "../modules/streaming/streamloop/autostart.ts";

// The mark "this boot already had its Start at boot" keeps a restart of the
// backend (a crash, its watchdog, a package update) from starting the stream by
// itself. systemd cleans /tmp 15 minutes after power-on and once a day and
// removes files older than ten days. A device that stays on gets there, and so
// does one without a clock battery after more than ten days without power: it
// boots with the time of its last use, and the clock then jumps to the right one.
//
// The system's own tool runs here below a directory of the test. The rule's age
// is zero instead of ten days, because a test cannot give a file an old change
// time.

let root = "";
let starts = 0;
let restore: Array<() => void> = [];

/** The mark below the test's directory; every other path as it is. */
const below = <T>(file: T): T | string =>
	file === AUTOSTART_CHECK_FILE ? join(root, AUTOSTART_CHECK_FILE) : file;

beforeEach(() => {
	root = fs.mkdtempSync(join(tmpdir(), "autostart-mark-"));
	for (const directory of ["tmp", "etc", "usr/lib/tmpfiles.d"])
		fs.mkdirSync(join(root, directory), { recursive: true });
	fs.writeFileSync(
		join(root, "usr/lib/tmpfiles.d/tmp.conf"),
		"q /tmp 1777 - - 0\n",
	);

	const exists = fs.existsSync;
	const write = fs.writeFileSync;
	starts = 0;
	restore = [
		spyOn(fs, "existsSync").mockImplementation((file) => exists(below(file))),
		spyOn(fs, "writeFileSync").mockImplementation((file, ...rest) =>
			write(below(file), ...rest),
		),
		spyOn(config, "getConfig").mockReturnValue({ autostart: true } as never),
		spyOn(srtla, "genSrtlaIpList").mockReturnValue(["192.0.2.1"]),
		spyOn(orchestrator, "startStreamSession").mockImplementation(async () => {
			starts += 1;
			return { result: "started", attemptId: "boot" } as never;
		}),
	].map((spy) => () => spy.mockRestore());
});

afterEach(() => {
	for (const undo of restore) undo();
	fs.rmSync(root, { recursive: true, force: true });
});

/** The backend starts, and its check for the Start at boot runs. */
async function backendStarts(): Promise<void> {
	await checkAutoStartStream(() => true);
	await Bun.sleep(20);
}

test("only the first start of the backend in a boot starts the stream", async () => {
	await backendStarts();
	expect(starts).toBe(1);

	await backendStarts();
	expect(starts).toBe(1);

	// A reboot empties /tmp.
	fs.rmSync(join(root, AUTOSTART_CHECK_FILE));
	await backendStarts();
	expect(starts).toBe(2);
});

test.skipIf(!Bun.which("systemd-tmpfiles"))(
	"the system's clean-up of /tmp does not turn a restart into a boot",
	async () => {
		await backendStarts();
		expect(starts).toBe(1);

		const other = join(root, "tmp/other");
		fs.writeFileSync(other, "");
		await Bun.sleep(20);
		const cleaned = Bun.spawnSync([
			"systemd-tmpfiles",
			"--clean",
			`--root=${root}`,
		]);
		expect(cleaned.exitCode).toBe(0);
		expect(fs.existsSync(other)).toBe(false);

		await backendStarts();
		expect(starts).toBe(1);
	},
);
