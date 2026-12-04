import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { updateSettingsSchema } from "@ceraui/rpc/schemas";
import * as config from "../modules/config.ts";
import * as identity from "../modules/device-logs/boot-id.ts";
import {
	abortLogBundles,
	createBundle,
	handleLogBundleRequest,
} from "../modules/device-logs/bundle.ts";
import {
	abortLogExports,
	createExport,
	handleLogExportRequest,
} from "../modules/device-logs/export.ts";
import { queryLogs } from "../modules/device-logs/query.ts";
import * as stored from "../modules/events/store.ts";
import * as bootFat from "../modules/system/boot-fat-fault.ts";
import * as updates from "../modules/system/update-settings.ts";
import * as versions from "../modules/system/version-context.ts";
import {
	bootId,
	journal,
	queryFixture,
	record,
} from "./helpers/device-query.ts";

// Synthetic values. The SSH password now held differs from the one an older
// build wrote into the journal before it was changed, and the backend never
// holds the shadow hash in the form the export matches against.
const currentSshPass = "current-ssh-pass-31";
const staleSshPass = "stale-ssh-pass-62";
const sshPassHash = "$6$fixturesalt$fixturehashfixturehash";
const staleRemoteKey = "stale-remote-key-93";
const staleFrameKey = "stale-frame-remote-key-47";
const staleSrtPass = "stale-srt-uri-pass-58";
const staleAddonValue = "stale-addon-setting-72";
const staleClaimCode = "stale-claim-code-83";
const staleFragment = "stale-fragment-pass-29";
const staleRelay = "stale-relay-pass-37";
const staleProsePass = "stale-prose-ssh-46";
const staleProseKey = "stale-prose-key-53";
const staleLabelled = "stale-labelled-val-64";
// A held credential whose value is a key's own name: replacing it must not
// hide that key from the key rules.
const heldLabel = "remote_key";
const leaked = [
	staleSshPass,
	sshPassHash,
	staleRemoteKey,
	currentSshPass,
	staleFrameKey,
	staleSrtPass,
	staleAddonValue,
	staleClaimCode,
	staleFragment,
	staleRelay,
	staleProsePass,
	staleProseKey,
	staleLabelled,
];

// The exact record shape a 5.1 to 6.2 build writes on every start.
const legacyConfigLoaded = JSON.stringify({
	ts: "2026-11-27T00:00:00.000Z",
	level: "debug",
	msg: "config loaded",
	meta: {
		password_hash: "[REDACTED]",
		ssh_pass: staleSshPass,
		ssh_pass_hash: sshPassHash,
		remote_key: staleRemoteKey,
		max_br: 5000,
		// An add-on setting whose name no key rule recognises.
		addons: {
			demo: {
				enabled: true,
				phase: "active",
				autoDisabled: false,
				userConfig: { enrolment: staleAddonValue },
			},
		},
	},
});
// The same record as journald stores it once split at its line limit: the
// first piece no longer parses, and its last value is cut off.
const splitConfigLoaded = legacyConfigLoaded.slice(
	0,
	legacyConfigLoaded.indexOf(staleRemoteKey) + "stale-remote".length,
);
// An older build's rejected-frame warning: the frame is a string preview, so the
// credential sits in escaped JSON inside a metadata string.
const legacyFramePreview = JSON.stringify({
	ts: "2026-11-27T00:00:01.000Z",
	level: "warn",
	msg: "rpc: unrecognised frame",
	module: "rpc.adapter",
	meta: {
		preview: JSON.stringify({ remote_key: staleFrameKey, x: 1 }).slice(0, 40),
	},
});

// An SRT URI with its passphrase under an ordinary metadata key.
const legacySrtUri = JSON.stringify({
	ts: "2026-11-27T00:00:02.000Z",
	level: "info",
	msg: "sender target",
	meta: { target: `srt://198.51.100.7:9000?passphrase=${staleSrtPass}` },
});

// An RPC trace an older build wrote: the claim code under the generic `code`.
const legacyPairingTrace = JSON.stringify({
	ts: "2026-11-27T00:00:03.000Z",
	level: "debug",
	msg: "RPC pairing.completePairing ok",
	meta: {
		procedure: "pairing.completePairing",
		args: { code: staleClaimCode },
	},
});

let fixture: ReturnType<typeof queryFixture>;
const restores: Array<() => void> = [];
function restore(spy: { mockRestore(): void }) {
	restores.push(() => spy.mockRestore());
}
beforeEach(() => {
	fixture = queryFixture();
	restore(spyOn(identity, "currentBootId").mockReturnValue(bootId));
	restore(
		spyOn(versions, "collectVersionContext").mockResolvedValue({
			bootId,
			osImage: null,
			slot: null,
			board: null,
			boardModel: null,
			ceraui: "ui",
			engine: null,
			senderVersion: null,
			kernel: null,
			bun: null,
		}),
	);
	restore(
		spyOn(updates, "readUpdateChannel").mockResolvedValue(
			updateSettingsSchema.parse({ channel: "stable" }).channel,
		),
	);
	restore(spyOn(stored, "readEvents").mockReturnValue([]));
	restore(spyOn(stored, "readBoots").mockReturnValue([]));
	restore(
		spyOn(bootFat, "readBootFatFault").mockResolvedValue({ state: "absent" }),
	);
	restore(
		spyOn(config, "getConfig").mockReturnValue({
			ssh_pass: currentSshPass,
			password: heldLabel,
		}),
	);
	fixture.scan.mockImplementation(
		journal([
			record(1, { MESSAGE: legacyConfigLoaded }),
			record(2, { MESSAGE: "an ordinary line" }),
			record(3, { MESSAGE: splitConfigLoaded }),
			record(4, { MESSAGE: legacyFramePreview }),
			record(5, { MESSAGE: legacySrtUri }),
			record(6, { MESSAGE: legacyPairingTrace }),
			// journald split an escaped record: this piece starts inside the
			// string whose opening quote went to the previous piece.
			record(7, {
				MESSAGE: `\\"ssh_pass\\":\\"${staleFragment}\\",\\"x\\":1}"}`,
			}),
			// A passphrase field the older SRT patterns don't name.
			record(8, { MESSAGE: `cfg {"relay_passphrase":"${staleRelay}"}` }),
			// Prose assignments.
			record(9, {
				MESSAGE: `restart ssh_pass=${staleProsePass} remote_key=${staleProseKey} done`,
			}),
			record(10, { MESSAGE: `{"remote_key":"${staleLabelled}"}` }),
			// The held SSH password in an HTML-entity form: the held-value rules
			// withhold the whole message, and a key rule first mustn't cut it.
			record(11, {
				MESSAGE: `retry ssh_pass=current&#45;ssh-pass-31 done`,
			}),
		]),
	);
});
afterEach(async () => {
	await abortLogBundles();
	await abortLogExports();
	for (const reset of restores.splice(0)) reset();
	fixture.restore();
});

test("the log viewer query shows a stored config loaded line without credentials", async () => {
	const result = await queryLogs({}, {});
	const text = JSON.stringify(result);
	for (const secret of leaked) expect(text).not.toContain(secret);
	// The split record's cut-off value, too.
	expect(text).not.toContain("stale-remote");
	expect(text).toContain("config loaded");
	expect(text).toContain('\\"max_br\\":5000');
});

test("the log view export carries no credential an older build logged", async () => {
	const created = await createExport({}, { filter: {} });
	if (!created.ok) throw new Error(created.error);
	const text = await (
		await handleLogExportRequest(new Request(`http://device${created.url}`))
	).text();
	for (const secret of leaked) expect(text).not.toContain(secret);
	// The split record's cut-off value, too.
	expect(text).not.toContain("stale-remote");
	expect(text).not.toContain("ssh-pass-31");
	expect(text).toContain("config loaded");
	expect(text).toEndWith("# complete: 11 entries\n");
});

test("the support bundle carries no credential an older build logged", async () => {
	const created = await createBundle({});
	if (!created.ok) throw new Error(created.error);
	const response = await handleLogBundleRequest(
		new Request(`http://device${created.url}`),
	);
	expect(response.status).toBe(200);
	if (!response.body) throw new Error("missing bundle body");
	const text = await new Response(
		response.body.pipeThrough(new DecompressionStream("gzip")),
	).text();
	for (const secret of leaked) expect(text).not.toContain(secret);
	// The split record's cut-off value, too.
	expect(text).not.toContain("stale-remote");
	expect(text).not.toContain("ssh-pass-31");
	expect(text).toContain("config loaded");
});
