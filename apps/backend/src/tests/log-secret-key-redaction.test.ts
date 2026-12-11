import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	configLogView,
	LOGGABLE_CONFIG_FIELDS,
} from "../helpers/config-log-view.ts";
import {
	RUNTIME_CONFIG_DEFAULTS,
	type RuntimeConfig,
} from "../helpers/config-schemas.ts";
import {
	isSensitiveKey,
	logger,
	logRedact,
	onLogLine,
	REDACTED,
	redactKeyValueText,
} from "../helpers/logger.ts";
import { setSrtPassphraseRedactionSource } from "../helpers/srt-secret-redaction.ts";
import { setStreamIdRedactionSource } from "../helpers/stream-id-secret.ts";
import {
	getConfig,
	getConfigFilePath,
	loadConfig,
	setConfigFilePath,
} from "../modules/config.ts";
import { parseRecord, toViewerEntry } from "../modules/device-logs/parse.ts";
import {
	getSshPasswordHash,
	setSshPasswordHash,
} from "../modules/system/ssh.ts";
import { parseMessage } from "../rpc/adapter.ts";
import { logRpcCall } from "../rpc/rpc-logging.ts";
import { getPasswordHash, setPasswordHash } from "../rpc/state/password.ts";
import type { AppWebSocket } from "../rpc/types.ts";
import { journalObject } from "./helpers/device-journal-record.ts";

// Synthetic values only. Each is distinctive so a leak shows up verbatim.
const SSH_PASS = "fixture-ssh-pass-7Qe2";
const SSH_PASS_HASH = "$6$fixturesalt$fixturehashfixturehash";
const REMOTE_KEY = "fixture-remote-key-K9x4";
const UI_PASSWORD_HASH = "$2b$10$fixturebcryptfixturebcryptfixtureb";
const SRT_PASSPHRASE = "fixture-srt-passphrase";
const PAIRING_SECRET = "fixture-pairing-secret";
const WIFI_PSK = "fixture-wifi-psk-55";
const RELAY_ACCOUNT = "fixture-relay-account-61";

const SECRETS = [
	SSH_PASS,
	SSH_PASS_HASH,
	REMOTE_KEY,
	UI_PASSWORD_HASH,
	SRT_PASSPHRASE,
	PAIRING_SECRET,
	WIFI_PSK,
];

/**
 * Collect ring records containing `marker` while `emit` runs, resolving once
 * one has arrived (winston delivers on a later tick) or failing after 2 s.
 */
async function captureLines(
	marker: string,
	emit: () => unknown,
): Promise<string[]> {
	const lines: string[] = [];
	const stop = onLogLine((line) => {
		if (line.includes(marker)) lines.push(line);
	});
	try {
		await emit();
		const deadline = Date.now() + 2_000;
		while (lines.length === 0 && Date.now() < deadline)
			await new Promise((resolve) => setTimeout(resolve, 5));
	} finally {
		stop();
	}
	return lines;
}

describe("logger key rules: credentials whose names the substring rule missed", () => {
	test("ssh_pass, ssh_pass_hash, remote_key and their spellings are masked", () => {
		const out = logRedact({
			ssh_pass: SSH_PASS,
			ssh_pass_hash: SSH_PASS_HASH,
			sshPass: SSH_PASS,
			SSH_PASS: SSH_PASS,
			remote_key: REMOTE_KEY,
			remoteKey: REMOTE_KEY,
			api_key: "x",
			stream_key: "x",
			pre_shared_key: "x",
			"802-11-wireless-security.psk": WIFI_PSK,
			wifiPsk: WIFI_PSK,
			root_pwd: "x",
			nested: { ssh_pass: SSH_PASS, list: [{ remote_key: REMOTE_KEY }] },
		}) as Record<string, unknown>;

		const text = JSON.stringify(out);
		for (const secret of SECRETS) expect(text).not.toContain(secret);
		for (const [key, value] of Object.entries(out)) {
			if (key !== "nested") expect(value).toBe(REDACTED);
		}
	});

	test("words that only contain pass or key stay readable", () => {
		const input = {
			video_passthrough: "auto",
			passthrough: true,
			deviceKey: "d-0123456789abcdef",
			bypass: false,
			compass: 3,
			key: "wifi_modes",
			stableKey: "usb-1.2",
			sortKey: 4,
			keyframe_interval: 2,
			keyInt: 60,
			passed: 12,
		};

		expect(logRedact(input)).toEqual(input);
	});

	test("a separate pass word is masked even when it reads as pass-through", () => {
		// The word rule is stricter than the substring rules: a name whose own
		// word is "pass" is masked, so these two lose their value in logs.
		expect(logRedact({ passThrough: true, "pass-through": "auto" })).toEqual({
			passThrough: REDACTED,
			"pass-through": REDACTED,
		});
	});

	test("an Error carrying a credential field is projected without it", () => {
		const err = Object.assign(new Error("ssh setup failed"), {
			ssh_pass: SSH_PASS,
		});

		expect(JSON.stringify(logRedact({ err }))).not.toContain(SSH_PASS);
	});

	test("every logger key rule is applied through the one shared predicate", () => {
		for (const key of [
			"ssh_pass",
			"remote_key",
			"password_hash",
			"srt_streamid",
			"smsText",
			"latitude",
			"ownNumber",
			"username",
		])
			expect(isSensitiveKey(key)).toBe(true);
	});

	test("the top-level record keys go through the same rules on a live transport", async () => {
		const lines = await captureLines("top-level credential probe", () =>
			logger.debug("top-level credential probe", {
				ssh_pass: SSH_PASS,
				remote_key: REMOTE_KEY,
			}),
		);

		expect(lines).toHaveLength(1);
		expect(lines[0]).not.toContain(SSH_PASS);
		expect(lines[0]).not.toContain(REMOTE_KEY);
	});
});

describe("key rules on JSON that is already text", () => {
	test("plain, escaped, cut-off and numeric pairs lose their values", () => {
		const text = [
			`{"ssh_pass":"${SSH_PASS}","max_br":5000}`,
			`"{\\"remote_key\\":\\"${REMOTE_KEY}\\",\\"x\\":1}"`,
			'{"puk": 12345678, "pin":1234}',
			// A value cut off by the end of the text (a split record).
			`{"ssh_pass_hash":"${SSH_PASS_HASH}`,
		].join(" ");
		const out = redactKeyValueText(text);

		for (const secret of [SSH_PASS, REMOTE_KEY, SSH_PASS_HASH, "12345678"])
			expect(out).not.toContain(secret);
		expect(out).not.toMatch(/"pin":\s*1234/);
		expect(out).toContain('"max_br":5000');
		expect(out).toContain('\\"x\\":1');
	});

	test("an escaped quote inside a value doesn't end it", () => {
		// `{"remote_key":"ab\"<rest>"}` escaped once more inside a JSON string.
		const inner = JSON.stringify({ remote_key: `ab"${REMOTE_KEY}` });
		const outer = JSON.stringify({ preview: inner });
		const out = redactKeyValueText(outer);

		expect(out).not.toContain(REMOTE_KEY);
		expect(JSON.parse(out)).toEqual({
			preview: `{"remote_key":"${REDACTED}"}`,
		});
	});

	test("a value cut right after a backslash is masked to the end", () => {
		for (const text of [
			`{"ssh_pass":"${SSH_PASS}\\`,
			`"{\\"ssh_pass\\":\\"${SSH_PASS}\\`,
		])
			expect(redactKeyValueText(text)).not.toContain(SSH_PASS);
	});

	test("ordinary pairs and plain text are left alone", () => {
		const text =
			'{"video_passthrough":"auto","stableKey":"usb-1.2","msg":"ok: done"} note: fine';
		expect(redactKeyValueText(text)).toBe(text);
	});

	test("a rejected frame is masked before its preview is clipped", async () => {
		const ws = {
			remoteAddress: "127.0.0.1",
			data: {},
		} as unknown as AppWebSocket;
		const lines = await captureLines("rpc: unrecognised frame", () =>
			parseMessage(
				JSON.stringify({
					pad: "x".repeat(60),
					ssh_pass: `${SSH_PASS}\\\\\\"tail`,
				}),
				ws,
			),
		);

		expect(lines).toHaveLength(1);
		expect(lines[0]).not.toContain(SSH_PASS.slice(0, 10));
	});

	test("a string preview is masked at write time", () => {
		const preview = JSON.stringify({
			path: ["system", "setRemoteConfig"],
			input: { remote_key: REMOTE_KEY },
		}).slice(0, 64);
		const out = logRedact({ preview }) as { preview: string };

		expect(out.preview).not.toContain(REMOTE_KEY.slice(0, 12));
		expect(out.preview).toContain("setRemoteConfig");
	});
});

describe("write time: the shared lexer runs before the older SRT patterns", () => {
	test("an escaped quote inside a once-escaped passphrase value doesn't end it", () => {
		const note = JSON.stringify({
			msg: JSON.stringify({ passphrase: `ab"${SRT_PASSPHRASE}-tail` }),
		});
		const out = logRedact({ note }) as { note: string };
		expect(out.note).not.toContain(SRT_PASSPHRASE);
		expect(out.note).not.toContain("-tail");
	});

	test("a held passphrase with a space is masked whole, written and viewed", () => {
		const previous = setSrtPassphraseRedactionSource(() => [
			"fixture held tail",
		]);
		try {
			const out = logRedact({
				note: "start passphrase=fixture held tail now",
			}) as { note: string };
			expect(out.note).not.toContain("held tail");
			expect(out.note).toEndWith(" now");
			const record = parseRecord(
				journalObject({
					_SYSTEMD_UNIT: "srtla.service",
					MESSAGE: "start passphrase=fixture held tail now",
				}),
			);
			if (!record) throw new Error("fixture record");
			expect(toViewerEntry(record).message).not.toContain("held tail");
		} finally {
			setSrtPassphraseRedactionSource(previous);
		}
	});

	test("a held value that is a key's name doesn't hide the key", () => {
		const previous = setSrtPassphraseRedactionSource(() => ["remote_key"]);
		try {
			for (const note of [
				"cfg remote_key=fixture-stale-17 ok",
				'{"remote_key":"fixture-stale-17"}',
			]) {
				const out = logRedact({ note }) as { note: string };
				expect(out.note).not.toContain("fixture-stale-17");
				const record = parseRecord(
					journalObject({ _SYSTEMD_UNIT: "srtla.service", MESSAGE: note }),
				);
				if (!record) throw new Error("fixture record");
				expect(toViewerEntry(record).message).not.toContain("fixture-stale-17");
			}
		} finally {
			setSrtPassphraseRedactionSource(previous);
		}
	});

	test("a stream id over two lines is masked whole", () => {
		const out = logRedact({
			note: 'start streamid="fixture-head\nfixture-tail" ok',
		}) as { note: string };
		expect(out.note).not.toContain("fixture-head");
		expect(out.note).not.toContain("fixture-tail");
	});

	test("labelled stream-ID continuation lines are masked", () => {
		for (const note of [
			"streamid={\n  fixture-sid-tail\n}",
			"cfg srt_streamid=[\n  'fixture-sid-list'\n]",
			'cfg.streamid="fixture-sid-head\nfixture-sid-tail" ok',
		]) {
			const out = logRedact({ note }) as { note: string };
			expect(out.note).not.toContain("fixture-sid");
		}
	});

	test("a held stream ID equal to a label doesn't hide the labelled line", () => {
		const previous = setStreamIdRedactionSource(() => ["streamid"]);
		try {
			const out = logRedact({ note: "cfg streamid: stale-sid-4" }) as {
				note: string;
			};
			expect(out.note).not.toContain("stale-sid-4");
		} finally {
			setStreamIdRedactionSource(previous);
		}
	});

	test("a passphrase field the older patterns don't name is masked", () => {
		const out = logRedact({
			note: `cfg {"relay_passphrase":"${SRT_PASSPHRASE}"} next`,
		}) as { note: string };
		expect(out.note).not.toContain(SRT_PASSPHRASE);
		expect(out.note).toContain("next");
	});
});

describe("RPC traces: procedures whose credentials have generic names", () => {
	test.each([
		[["pairing", "completePairing"], { code: "fixture-claim-code" }],
		[["modems", "unlockSimPuk"], { puk: "12345678", newPin: "1234" }],
		[["addons", "configure"], { id: "a", userConfig: { token2: "x" } }],
		[["addons", "install"], { id: "a", userConfig: { anything: "x" } }],
	] as const)("%p records no arguments", (path, input) => {
		const traces: Array<Record<string, unknown> | undefined> = [];
		logRpcCall(
			{ path, input, ok: true, latencyMs: 1, cid: "c" },
			{
				sink: { debug: (_message, meta) => traces.push(meta) },
				now: () => 0,
				genCorrelationId: () => "c",
				isEnabled: () => true,
			},
		);

		expect(traces).toHaveLength(1);
		expect(traces[0]?.args).toBeUndefined();
	});

	test("a PUK is masked by its key wherever it is logged", () => {
		expect(logRedact({ puk: "12345678" })).toEqual({ puk: REDACTED });
	});
});

describe("config loaded: allowlisted fields only", () => {
	let dir = "";
	let prior: {
		readonly path: string;
		readonly config: RuntimeConfig | undefined;
		readonly passwordHash: string | undefined;
		readonly sshPasswordHash: string | undefined;
	};

	beforeEach(() => {
		let config: RuntimeConfig | undefined;
		try {
			config = structuredClone(getConfig());
		} catch {
			config = undefined;
		}
		prior = {
			path: getConfigFilePath(),
			config,
			passwordHash: getPasswordHash(),
			sshPasswordHash: getSshPasswordHash(),
		};
	});

	/** loadConfig replaces the runtime config and both held hashes: put the prior ones back. */
	async function restorePrior(): Promise<void> {
		if (dir) {
			writeFileSync(
				join(dir, "config.json"),
				JSON.stringify(prior.config ?? {}),
				{ mode: 0o600 },
			);
			setConfigFilePath(join(dir, "config.json"));
			await loadConfig();
			setPasswordHash(prior.passwordHash);
			setSshPasswordHash(prior.sshPasswordHash);
		}
		setConfigFilePath(prior.path);
	}

	afterEach(async () => {
		await restorePrior();
		if (dir) rmSync(dir, { recursive: true, force: true });
		dir = "";
	});

	test("the teardown puts the runtime config and both hashes from before back", async () => {
		dir = mkdtempSync(join(tmpdir(), "config-loaded-restore-"));
		writeFileSync(
			join(dir, "config.json"),
			JSON.stringify({
				password_hash: UI_PASSWORD_HASH,
				ssh_pass_hash: SSH_PASS_HASH,
				max_br: 4321,
			}),
			{ mode: 0o600 },
		);
		setConfigFilePath(join(dir, "config.json"));
		await loadConfig();
		expect(getSshPasswordHash()).toBe(SSH_PASS_HASH);

		await restorePrior();

		expect(getConfigFilePath()).toBe(prior.path);
		expect(getPasswordHash()).toBe(prior.passwordHash);
		expect(getSshPasswordHash()).toBe(prior.sshPasswordHash);
		expect(getConfig().max_br).not.toBe(4321);
		expect(getConfig().max_br).toBe(
			prior.config?.max_br ?? RUNTIME_CONFIG_DEFAULTS.max_br,
		);
	});

	test("the boot-time record carries no credential from config.json", async () => {
		dir = mkdtempSync(join(tmpdir(), "config-loaded-redaction-"));
		const path = join(dir, "config.json");
		writeFileSync(
			path,
			JSON.stringify({
				password_hash: UI_PASSWORD_HASH,
				ssh_pass: SSH_PASS,
				ssh_pass_hash: SSH_PASS_HASH,
				remote_key: REMOTE_KEY,
				srt_passphrase: SRT_PASSPHRASE,
				pairing_secret: PAIRING_SECRET,
				// Masked only by the allowlist: no key rule matches it.
				relay_account: RELAY_ACCOUNT,
				max_br: 5000,
			}),
			{ mode: 0o600 },
		);
		setConfigFilePath(path);

		const lines = await captureLines('"msg":"config loaded"', () =>
			loadConfig(),
		);

		expect(lines).toHaveLength(1);
		const line = lines[0] ?? "";
		for (const secret of [...SECRETS, RELAY_ACCOUNT])
			expect(line).not.toContain(secret);
		// Still useful: the record names every key and carries no value.
		const meta = (JSON.parse(line) as { meta: { keys: string[] } }).meta;
		expect(Object.keys(meta)).toEqual(["keys"]);
		expect(meta.keys).toContain("max_br");
		expect(meta.keys).toContain("ssh_pass");
	});

	test("a config field nobody has classified yet is masked by default", () => {
		const view = configLogView({
			max_br: 5000,
			brand_new_credential: "fixture-new-credential",
		} as RuntimeConfig);

		expect(view.max_br).toBe(5000);
		expect(view.brand_new_credential).toBe(REDACTED);
	});

	test("no credential field is on the allowlist", () => {
		for (const key of [
			"password",
			"password_hash",
			"ssh_pass",
			"ssh_pass_hash",
			"srt_passphrase",
			"remote_key",
			"pairing_secret",
			"srt_streamid",
			"relay_streamid_override",
		] as const)
			expect(LOGGABLE_CONFIG_FIELDS.has(key)).toBe(false);
		for (const key of LOGGABLE_CONFIG_FIELDS)
			expect(isSensitiveKey(key)).toBe(false);
	});
});

describe("journal read side: records an older build already wrote", () => {
	// The live viewer (query, follow), the log export and the support bundle all
	// read journal records through parseRecord.
	test("a stored config loaded record is shown without its credentials", () => {
		const legacyLine = JSON.stringify({
			ts: "2026-11-27T00:00:00.000Z",
			level: "debug",
			msg: "config loaded",
			meta: {
				password_hash: REDACTED,
				ssh_pass: SSH_PASS,
				ssh_pass_hash: SSH_PASS_HASH,
				remote_key: REMOTE_KEY,
				max_br: 5000,
			},
		});
		const record = parseRecord(
			journalObject({
				_SYSTEMD_UNIT: "ceralive.service",
				MESSAGE: legacyLine,
			}),
		);

		expect(record).not.toBeNull();
		const message = record?.message ?? "";
		expect(message).toStartWith("config loaded ");
		for (const secret of SECRETS) expect(message).not.toContain(secret);
		expect(message).toContain('"max_br":5000');
	});
});
