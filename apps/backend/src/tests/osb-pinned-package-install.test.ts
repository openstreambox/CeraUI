import { afterEach, expect, spyOn, test } from "bun:test";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { withDeviceType } from "../modules/system/device-detection.ts";
import { softwareUpdateOutputPaths } from "../modules/system/software-update-output.ts";
import * as transaction from "../modules/system/software-update-process.ts";
import {
	DetachedAptServiceIdentityError,
	setDetachedAptServiceDepsForTest,
	validateDetachedAptServiceIdentity,
} from "../modules/system/software-update-service.ts";
import { SOFTWARE_UPDATE_LOCK } from "../modules/system/software-update-service-contract.ts";
import * as updates from "../modules/system/software-updates.ts";
import { notificationRemove } from "../modules/ui/notifications.ts";
import { aptEntryHarness } from "./helpers/apt-transport-entry-harness.ts";
import { sample } from "./helpers/apt-transport-fixture.ts";
import { useSessionOwnerForFile } from "./helpers/bind-session-owner.ts";

useSessionOwnerForFile();
const { t, install } = aptEntryHarness();
const missingArchives = "E: Unable to fetch some archives";
const fakeApt = `#!/bin/sh
case " $* " in
  *' -d '*)
    echo default-route-download >> "$CALLS"
    touch "$ARCHIVE"
    exit 0 ;;
esac
case " $* " in
  *' --no-fix-missing '*' --no-download '*) ;;
  *) echo 'cache-only flags missing' >&2; exit 1 ;;
esac
if [ ! -f "$ARCHIVE" ]; then
  echo '${missingArchives}' >&2
  exit 100
fi
echo dpkg >> "$CALLS"
`;

afterEach(() => {
	setDetachedAptServiceDepsForTest(null);
	notificationRemove("ceralive_update_failed");
});

test.each([true, false])(
	"the detached install uses only the prefetched archives (archive lost: %s)",
	async (archiveLost) => {
		await withDeviceType("real", async () => {
			const { h, pins, run } = await install([sample("eth0", "ethernet", 4)]);
			await using _h = h;
			spyOn(transaction, "runDetachedAptAll").mockRestore();
			const archive = join(t.dir, "cached-archive");
			const calls = join(t.dir, "calls");
			const apt = join(t.dir, "apt-get");
			const lock = join(t.dir, "update.lock");
			await writeFile(calls, "");
			await writeFile(apt, fakeApt, { mode: 0o700 });
			const prefetch = t.download;
			t.download = async () => {
				expect(pins.active()).toBe(true);
				await writeFile(archive, "prefetched");
				return prefetch();
			};

			const paths = softwareUpdateOutputPaths();
			let dropArchive = archiveLost;
			let unitArgv: readonly string[] = [];
			let result: { code: number; stderr: string } | undefined;
			setDetachedAptServiceDepsForTest({
				outputPaths: paths,
				prepareOutput: async () => {},
				start: async (argv) => {
					expect(pins.active()).toBe(false);
					if (dropArchive) {
						await unlink(archive);
						dropArchive = false;
					}
					unitArgv = argv.slice(argv.indexOf("--") + 1);
					const unit = Bun.spawn(
						unitArgv.map((arg) =>
							arg
								.replace(SOFTWARE_UPDATE_LOCK, lock)
								.replaceAll("/usr/bin/apt-get", apt),
						),
						{
							env: { ...process.env, ARCHIVE: archive, CALLS: calls },
							stdout: "ignore",
							stderr: "pipe",
						},
					);
					result = {
						code: await unit.exited,
						stderr: await unit.stderr.text(),
					};
				},
				inspect: async () =>
					result
						? {
								kind: "finished",
								exitCode: result.code,
								cleanup: result.code === 0 ? "stop" : "reset-failed",
							}
						: { kind: "absent" },
				cleanup: async () => {
					result = undefined;
				},
				readOutput: async (path, offset) => {
					const bytes = new TextEncoder().encode(
						path === paths.stderr ? result?.stderr : "",
					);
					return { bytes: bytes.subarray(offset), nextOffset: bytes.length };
				},
				sleep: async () => {},
			});

			await run();
			await h.settled();
			const prefetchPins = () =>
				t.commands
					.filter(({ argv }) => argv[1] === "-d")
					.map(({ pinned }) => pinned);
			expect(prefetchPins()).toEqual([true]);
			expect(await readFile(calls, "utf8")).toBe(archiveLost ? "" : "dpkg\n");
			if (archiveLost) {
				expect(updates.getUpdateState()).toMatchObject({
					kind: "failed",
					reason: missingArchives,
				});
				expect(updates.isUpdating()).toBe(false);

				h.next();
				expect(updates.startSoftwareUpdate()).toEqual({ started: true });
				await run();
				await h.settled();
				expect(prefetchPins()).toEqual([true, true]);
				expect(await readFile(calls, "utf8")).toBe("dpkg\n");
			}
			expect(updates.getUpdateState()).toHaveProperty("kind", "success");
			await h.restarted();
			const identity = [
				"Id=ceralive-software-update.service",
				"FragmentPath=/run/systemd/transient/ceralive-software-update.service",
				"Description=CeraLive software update",
				"Transient=yes",
				"Type=exec",
				"RemainAfterExit=yes",
				"StandardOutput=append",
				"StandardError=append",
				"User=",
				`ExecStart={ path=/usr/bin/flock ; argv[]=${unitArgv.join(" ")} ; ignore_errors=no ; start_time=[now] ; stop_time=[n/a] ; pid=42 ; code=(null) ; status=0/0 }`,
			].join("\n");
			expect(() => validateDetachedAptServiceIdentity(identity)).not.toThrow();
			for (const flag of ["--no-download", "--no-fix-missing"]) {
				expect(() =>
					validateDetachedAptServiceIdentity(identity.replace(` ${flag}`, "")),
				).toThrow(DetachedAptServiceIdentityError);
			}
		});
	},
);
