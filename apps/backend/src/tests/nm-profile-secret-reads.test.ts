import { afterEach, expect, spyOn, test } from "bun:test";
import * as runner from "../helpers/run.ts";
import {
	getGsmConnections,
	resetGsmConnections,
} from "../modules/modems/gsm-connections.ts";
import { defaultHotspotProfileDeps } from "../modules/wifi/wifi-hotspot-discovery.ts";
import { nmcliFieldOutput } from "./helpers/nmcli-field-output.ts";

const UUID = "5d0c1f3e-2b4a-4c8e-9f61-7a2b3c4d5e6f";
// Without a device and SIM pair the index reads no carrier records from disk.
const PROFILE: Readonly<Record<string, string>> = {
	"gsm.device-id": "",
	"gsm.sim-id": "",
	"gsm.sim-operator-id": "26201",
	"gsm.apn": "internet",
	"gsm.username": "apn-user",
	"gsm.password": "apn-password",
	"gsm.home-only": "no",
	"gsm.network-id": "",
	"gsm.auto-config": "no",
};

afterEach(() => resetGsmConnections());

test("the GSM profile index asks NM for secrets only when it reads the saved password", async () => {
	const reads: Array<{ fields: string[]; secrets: boolean }> = [];
	const run = spyOn(runner, "run").mockImplementation(
		async (_binary, args = []) => {
			if (args.includes("--fields")) return `${UUID}:gsm:activated\n`;
			const secrets = args.includes("--show-secrets");
			const fields = args[args.indexOf("--get-values") + 1]?.split(",") ?? [];
			reads.push({ fields, secrets });
			// nmcli prints a secret only with --show-secrets.
			return `${fields
				.map((field) =>
					field === "gsm.password" && !secrets
						? "<hidden>"
						: (PROFILE[field] ?? ""),
				)
				.join("\n")}\n`;
		},
	);
	try {
		resetGsmConnections();
		const index = await getGsmConnections();
		expect(index?.byUuid[UUID]?.password).toBe("apn-password");
		expect(reads.some((read) => read.fields.includes("gsm.password"))).toBe(
			true,
		);
		for (const read of reads)
			expect(read.secrets).toBe(read.fields.includes("gsm.password"));
	} finally {
		run.mockRestore();
	}
});

test("the saved AP profile read asks NM for its PSK", async () => {
	const AP: Readonly<Record<string, string>> = {
		"802-11-wireless.mode": "ap",
		"802-11-wireless.ssid": "Booth",
		"802-11-wireless-security.psk": "ap-passphrase",
		"802-11-wireless.band": "a",
		"802-11-wireless.channel": "36",
		"802-11-wireless.mac-address": "dc:a6:32:aa:bb:01",
		"connection.id": "Booth AP",
	};
	const run = spyOn(runner, "run").mockImplementation(
		async (_binary, args = []) => {
			const secrets = args.includes("--show-secrets");
			// nmcli prints a secret only with --show-secrets.
			return `${nmcliFieldOutput(args, (field) =>
				field === "802-11-wireless-security.psk" && !secrets
					? "<hidden>"
					: AP[field],
			)}\n`;
		},
	);
	try {
		const values = await defaultHotspotProfileDeps.getApProfileFields(UUID);
		expect(values?.[2]).toBe("ap-passphrase");
	} finally {
		run.mockRestore();
	}
});
