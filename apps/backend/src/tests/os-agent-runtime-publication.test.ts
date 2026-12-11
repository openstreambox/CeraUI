import { afterEach, describe, expect, test } from "bun:test";
import {
	checkOsChannel,
	fetchAsOta,
	fetchOsChannelFiles,
} from "../modules/system/update-orchestrator/os-agent.ts";
import { UpdateQuarantine } from "../modules/system/update-orchestrator/quarantine.ts";
import {
	checkOsManifestResult,
	checkUpdatesNow,
	getOrchestratorState,
	getOsUpdateSummary,
	resetOrchestratorRuntimeForTest,
	setOrchestratorStateForTest,
} from "../modules/system/update-orchestrator/runtime.ts";
import { initialOrchestratorState } from "../modules/system/update-orchestrator/types.ts";
import { selectUpdateTransport } from "../modules/system/update-transport/executor.ts";
import { getPersistentNotifications } from "../modules/ui/notifications.ts";
import { setup } from "./helpers/os-agent-runtime-harness.ts";
import {
	context,
	deps,
	signature,
	signed,
} from "./helpers/os-manifest-fixture.ts";

afterEach(() => resetOrchestratorRuntimeForTest());

describe("OS channel publication over a healthy transport", () => {
	async function checkFromHttp(status: number, signatureStatus = status) {
		const urls: string[] = [];
		const check = async () => {
			const base =
				"https://images.ceralive.tv/channels/stable/rock-5b-plus.json";
			const selection = await selectUpdateTransport(
				{ profile: "os", board: "rock-5b-plus", channel: "stable" },
				{
					listIfnames: () => ["eth0"],
					readSources: async () => "",
					credentials: async () => undefined,
					mmIfnames: () => [],
					routerIfnames: () => [],
					dongleIfnames: () => [],
					run: async (argv) => {
						if (argv[0] === "nmcli")
							return {
								exitCode: 0,
								stdout:
									"GENERAL.DEVICE:eth0\nGENERAL.TYPE:ethernet\nGENERAL.STATE:100 (connected)\nGENERAL.METERED:no (guessed)",
								stderr: "",
							};
						if (argv[0] === "resolvectl")
							return argv.includes("-6")
								? { exitCode: 1, stdout: "", stderr: "no IPv6 route" }
								: {
										exitCode: 0,
										stdout: `${argv.at(-1)}: 192.0.2.1`,
										stderr: "",
									};
						const code = argv.at(-1)?.endsWith("/generate_204")
							? 204
							: signatureStatus === 404 || signatureStatus === 410
								? signatureStatus
								: status === 404 || status === 410
									? status
									: 200;
						return {
							exitCode: 0,
							stdout: `\n<<<update-probe>>>${code} 0.01`,
							stderr: "",
						};
					},
				},
			);
			if (selection.status !== "selected")
				throw new Error("OS channel has no healthy uplink");
			const fetchDeps = {
				readUid: async () => "987",
				run: async (argv: string[]) => {
					const url = argv.at(-1) ?? "";
					urls.push(url);
					const code = url.endsWith(".sig") ? signatureStatus : status;
					return {
						exitCode: code === 200 ? 0 : 22,
						stdout: String(code),
						stderr: code === 200 ? "" : `curl: (22) HTTP ${code}`,
					};
				},
			};
			return checkOsChannel("stable", new UpdateQuarantine(), async () => {
				const files = await fetchOsChannelFiles(
					base,
					"/tmp",
					987,
					(url, path, uid) => fetchAsOta(url, path, uid, fetchDeps),
				);
				if (!files) return files;
				return { data: signed, signature, context, verification: deps };
			});
		};
		setup({
			runPackageCheck: async () => null,
			getPackageInstallWireState: () => ({ kind: "idle" }),
			checkOsManifest: (channel) =>
				checkOsManifestResult(channel ?? "stable", check),
		});
		setOrchestratorStateForTest(initialOrchestratorState(0));
		const outcome = await checkUpdatesNow();
		return { outcome, state: getOrchestratorState(), urls };
	}

	test.each([404, 410])(
		"an unpublished channel object (%i) completes the OS check with nothing available",
		async (status) => {
			const refusedBefore = getPersistentNotifications(true).show.filter(
				(item) => item.name.startsWith("update:refused:os-check:"),
			).length;
			const { outcome, state, urls } = await checkFromHttp(status);
			expect(outcome).toEqual({ started: true });
			expect(state.phase).toBe("idle");
			expect(state.failureReason).toBeNull();
			expect(state.osCheck.consecutiveFailures).toBe(0);
			expect(state.osCheck.lastSuccessAt).not.toBeNull();
			expect(getOsUpdateSummary().channelUnpublished).toBe(true);
			expect(urls).toEqual([
				"https://images.ceralive.tv/channels/stable/rock-5b-plus.json",
			]);
			await checkUpdatesNow();
			expect(getOrchestratorState().failureReason).toBeNull();
			expect(
				getPersistentNotifications(true).show.filter((item) =>
					item.name.startsWith("update:refused:os-check:"),
				).length,
			).toBe(refusedBefore);
		},
	);

	test.each([404, 410])(
		"a missing signature (%i) beside published JSON fails the check",
		async (status) => {
			const { state, urls } = await checkFromHttp(200, status);
			expect(state.phase).toBe("idle");
			expect(state.failureReason).toBe("signature_invalid");
			expect(state.osCheck.consecutiveFailures).toBe(1);
			expect(state.osCheck.lastSuccessAt).toBeNull();
			expect(getOsUpdateSummary().channelUnpublished).toBe(false);
			expect(getOsUpdateSummary().candidate).toBeNull();
			expect(urls).toEqual([
				"https://images.ceralive.tv/channels/stable/rock-5b-plus.json",
				"https://images.ceralive.tv/channels/stable/rock-5b-plus.json.sig",
			]);
		},
	);

	test("a published channel still offers the verified candidate", async () => {
		const { state, urls } = await checkFromHttp(200);
		expect(state.phase).toBe("os-available");
		expect(getOsUpdateSummary().channelUnpublished).toBe(false);
		expect(state.osCheck.lastSuccessAt).not.toBeNull();
		expect(urls).toEqual([
			"https://images.ceralive.tv/channels/stable/rock-5b-plus.json",
			"https://images.ceralive.tv/channels/stable/rock-5b-plus.json.sig",
		]);
	});

	test("a 503 object response is an OS check failure, not a missing publication", async () => {
		const { state } = await checkFromHttp(503);
		expect(state.phase).toBe("idle");
		expect(state.failureReason).not.toBeNull();
		expect(state.osCheck.consecutiveFailures).toBe(1);
	});

	test.each([
		["TLS verification failure", 60],
		["timeout", 28],
	] as const)(
		"curl %s cannot be mistaken for an unpublished channel",
		async (label, exitCode) => {
			await expect(
				fetchAsOta(
					"https://images.ceralive.tv/channels/stable/rock-5b-plus.json",
					"/tmp/manifest.json",
					987,
					{
						readUid: async () => "987",
						run: async () => ({ exitCode, stdout: "404", stderr: label }),
					},
				),
			).rejects.toMatchObject({ reason: "manifest_fetch_failed" });
		},
	);
});
