import { expect, test } from "bun:test";
import { exportCredentialPolicy } from "../modules/device-logs/export-redaction.ts";
import { parseRecord } from "../modules/device-logs/parse.ts";
import { journalObject } from "./helpers/device-journal-record.ts";

const PREFIX = "owner : TTY=pts/0 ; PWD=/home/owner ; USER=root ; ";

function sudoRecord(MESSAGE: string, SYSLOG_IDENTIFIER = "sudo") {
	const record = parseRecord(
		journalObject({
			_SYSTEMD_UNIT: "session-3.scope",
			SYSLOG_IDENTIFIER,
			MESSAGE,
		}),
	);
	if (!record) throw new Error("fixture record was skipped");
	return record;
}

test.each([
	["nmcli", "device wifi connect Venue password marker-wifi-key"],
	["nmcli", "connection modify Venue wifi-sec.psk marker-wifi-key"],
	["wpa_passphrase", "Venue marker-wifi-key"],
	["tailscale", "up --auth-key tskey-auth-marker-wifi-key"],
])(
	"a typed sudo %s command keeps its program, not its arguments",
	(program, args) => {
		const record = sudoRecord(`${PREFIX}COMMAND=/usr/bin/${program} ${args}`);
		expect(record.message).toBe(
			`${PREFIX}COMMAND=/usr/bin/${program} [REDACTED]`,
		);
		const policy = exportCredentialPolicy();
		if (!policy.ok) throw new Error(policy.error);
		expect(policy.format(policy.project(record))).not.toContain("marker");
	},
);

test("variables set for a sudo command are hidden", () => {
	expect(
		sudoRecord(`${PREFIX}ENV=KEY=marker-key ; COMMAND=/usr/bin/id`).message,
	).toBe(`${PREFIX}ENV=[REDACTED] ; COMMAND=/usr/bin/id`);
});

test("the rest of a long sudo command is hidden", () => {
	expect(
		sudoRecord("owner : (command continued) password marker-key").message,
	).toBe("owner : (command continued) [REDACTED]");
});

test.each([
	["sudo", `${PREFIX}COMMAND=/usr/bin/bash`],
	["sudo", "pam_unix(sudo:session): session closed for user root"],
	["other", "COMMAND=/usr/bin/id owner"],
])("a %s line without sudo arguments stays: %s", (identifier, message) => {
	expect(sudoRecord(message, identifier).message).toBe(message);
});
