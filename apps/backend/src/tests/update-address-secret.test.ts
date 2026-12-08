import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { updateSettingsSchema } from "@ceraui/rpc/schemas";
import { redactRetainedAddressParts } from "../helpers/address-part-redaction.ts";
import * as credentials from "../helpers/credential-store-state.ts";
import {
	collectBundleData,
	collectHeldSecrets,
} from "../modules/device-logs/bundle-data.ts";
import { exportCredentialPolicy } from "../modules/device-logs/export-redaction.ts";
import {
	IMAGE_APT_ORIGIN,
	IMAGE_APT_SOURCE_POLICY,
	IMAGE_APT_TOKEN_MIN,
	setImageAptSourceReaderForTest,
} from "../modules/system/image-apt-source.ts";
import {
	forgetHeldAddressesForTest,
	HeldAddressUnreadableError,
	heldAddressSecrets,
	withoutHeldAddressParts,
} from "../modules/system/update-address-secret.ts";
import {
	saveUpdateSettings,
	setUpdateSettingsFilePathForTest,
	UPDATE_IMAGE_CHANNEL_FILE,
} from "../modules/system/update-settings.ts";

// Made-up addresses throughout.
const HOST = "updates.example.test";
const PART = "Zq3_made-up_part_0042x";
const NEXT = "new_made-up_part_5521k";
const PKG_HOST = "packages.example.test";
const TOKEN = "pkg_made-up_token_000731";
const SUITE = "board-2026.1.1";
const SOURCES_FILE = "/etc/apt/sources.list.d/made-up.sources";

const address = (part: string, host = HOST) => `https://${host}/${part}`;
const settings = (channelUrl?: string) => ({
	...updateSettingsSchema.parse({}),
	...(channelUrl ? { channelUrl } : {}),
});
const aptFiles = (uris: string): Record<string, string> => ({
	[IMAGE_APT_SOURCE_POLICY]: JSON.stringify({
		schema: 1,
		sourcesFile: SOURCES_FILE,
		host: PKG_HOST,
		origin: IMAGE_APT_ORIGIN,
		label: IMAGE_APT_ORIGIN,
		suites: [SUITE, `${SUITE}-emergency`],
	}),
	[SOURCES_FILE]: `Types: deb\nURIs: ${uris}\nSuites: ${SUITE} ${SUITE}-emergency\nComponents: main\nSigned-By: /usr/share/keyrings/made-up.pgp\n`,
});

let dir: string;
const file = (name: string) => join(dir, name);
const write = (name: string, content: unknown) =>
	writeFileSync(
		file(name),
		typeof content === "string" ? content : JSON.stringify(content),
	);

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "held-address-"));
	setUpdateSettingsFilePathForTest(file("settings.json"));
	setImageAptSourceReaderForTest(() => null);
	forgetHeldAddressesForTest();
});
afterEach(() => {
	setUpdateSettingsFilePathForTest(null);
	setImageAptSourceReaderForTest(null);
	forgetHeldAddressesForTest();
	rmSync(dir, { recursive: true, force: true });
});

describe("the update address that is held", () => {
	test("is none on a device with no saved address", () => {
		expect(heldAddressSecrets()).toEqual([]);
		write("settings.json", { channel: "stable" });
		write(UPDATE_IMAGE_CHANNEL_FILE, { schema: 1, channel: "stable" });
		forgetHeldAddressesForTest();
		expect(heldAddressSecrets()).toEqual([]);
	});

	test.each([
		["the channel file", UPDATE_IMAGE_CHANNEL_FILE],
		["the settings file of an earlier version", "settings.json"],
	])("is read from %s", (_label, name) => {
		write(name, { channel: "stable", channelUrl: address(PART) });
		expect(heldAddressSecrets()).toEqual([
			{ kind: "update_address", host: HOST, part: PART, wholePath: true },
		]);
	});

	test("is nothing when the address has no path", () => {
		write(UPDATE_IMAGE_CHANNEL_FILE, { channelUrl: `https://${HOST}` });
		expect(heldAddressSecrets()).toEqual([]);
	});

	test("is its place alone when the first path part is an ordinary word", () => {
		write(UPDATE_IMAGE_CHANNEL_FILE, { channelUrl: address("stable") });
		expect(heldAddressSecrets()).toEqual([
			{ kind: "update_address", host: HOST, part: "", wholePath: true },
		]);
	});

	test("goes to the log download as a held value with its host", () => {
		write(UPDATE_IMAGE_CHANNEL_FILE, { channelUrl: address(PART) });
		expect(collectHeldSecrets()).toContainEqual({
			kind: "update_address",
			value: PART,
			host: HOST,
			wholePath: true,
		});
	});

	test("is the new one at once after a save, and the earlier one stays held", () => {
		saveUpdateSettings(settings(address(PART)));
		expect(heldAddressSecrets()).toEqual([
			{ kind: "update_address", host: HOST, part: PART, wholePath: true },
		]);
		saveUpdateSettings(settings(address(NEXT, "other.example.test")));
		expect(heldAddressSecrets()).toEqual([
			{
				kind: "update_address",
				host: "other.example.test",
				part: NEXT,
				wholePath: true,
			},
			{ kind: "update_address", host: HOST, part: PART, wholePath: true },
		]);
		// Also once the address is taken out again.
		saveUpdateSettings(settings());
		expect(heldAddressSecrets().map(({ part }) => part)).toEqual([NEXT, PART]);
	});

	test("is read again from a file changed by hand after three seconds", () => {
		write(UPDATE_IMAGE_CHANNEL_FILE, { channelUrl: address(PART) });
		expect(heldAddressSecrets(1_000)).toHaveLength(1);
		write(UPDATE_IMAGE_CHANNEL_FILE, { channelUrl: address(NEXT) });
		expect(heldAddressSecrets(3_999).map(({ part }) => part)).toEqual([PART]);
		expect(heldAddressSecrets(4_000).map(({ part }) => part)).toEqual([
			NEXT,
			PART,
		]);
	});

	test("keeps at most eight earlier addresses", () => {
		for (let n = 0; n < 12; n++) {
			write(UPDATE_IMAGE_CHANNEL_FILE, {
				channelUrl: address(`made-up_part_number_${n}`),
			});
			heldAddressSecrets(n * 3_000);
		}
		const parts = heldAddressSecrets(12 * 3_000).map(({ part }) => part);
		expect(parts).toHaveLength(9);
		expect(parts[0]).toBe("made-up_part_number_11");
		expect(parts).not.toContain("made-up_part_number_2");
	});
});

describe("an address that cannot be read", () => {
	const unreadable: ReadonlyArray<readonly [string, () => void]> = [
		[
			"a channel file that is not JSON",
			() => write(UPDATE_IMAGE_CHANNEL_FILE, '{"channelUrl":"https://'),
		],
		[
			"a saved address that is not an address",
			() => write(UPDATE_IMAGE_CHANNEL_FILE, { channelUrl: "not an address" }),
		],
		[
			"a saved address that is not text",
			() => write("settings.json", { channelUrl: 7 }),
		],
		[
			"a saved address that is not an HTTPS address",
			() =>
				write(UPDATE_IMAGE_CHANNEL_FILE, {
					channelUrl: `data:text/plain,${PART}`,
				}),
		],
		[
			"a saved address with a password in it",
			() =>
				write(UPDATE_IMAGE_CHANNEL_FILE, {
					channelUrl: `https://user:made-up-password-551@${HOST}/${PART}`,
				}),
		],
		[
			"a saved address with a query",
			() =>
				write("settings.json", {
					channelUrl: `https://${HOST}/${PART}?key=made-up-key-0001`,
				}),
		],
		[
			"a package source record that is not usable",
			() =>
				setImageAptSourceReaderForTest(
					(path) => aptFiles(`https://${PKG_HOST}/short/apt/`)[path] ?? null,
				),
		],
	];

	test.each(unreadable)(
		"stops the log export and the bundle: %s",
		async (_label, arrange) => {
			arrange();
			forgetHeldAddressesForTest();
			expect(() => heldAddressSecrets()).toThrow(HeldAddressUnreadableError);
			const ready = spyOn(credentials, "credentialStoresState").mockReturnValue(
				"ready",
			);
			try {
				expect(exportCredentialPolicy()).toEqual({
					ok: false,
					error: "READ_FAILED",
				});
				// The bundle is refused on any error while its data is collected.
				await expect(collectBundleData()).rejects.toBeInstanceOf(
					HeldAddressUnreadableError,
				);
			} finally {
				ready.mockRestore();
			}
		},
	);

	test("is cut from a log line by what can be read of it all the same", () => {
		write(UPDATE_IMAGE_CHANNEL_FILE, {
			channelUrl: `http://${HOST}/${PART}/`,
		});
		expect(() => heldAddressSecrets(0)).toThrow(HeldAddressUnreadableError);
		expect(redactRetainedAddressParts(`a ${PART} b https://${HOST}/x/y`)).toBe(
			`a [REDACTED] b https://${HOST}/[REDACTED]`,
		);
	});

	test("is still cut from a log line by what was held before", () => {
		write(UPDATE_IMAGE_CHANNEL_FILE, { channelUrl: address(PART) });
		expect(heldAddressSecrets(0)).toHaveLength(1);
		write(UPDATE_IMAGE_CHANNEL_FILE, "{");
		expect(() => heldAddressSecrets(3_000)).toThrow(HeldAddressUnreadableError);
		expect(redactRetainedAddressParts(`a ${PART} b https://${HOST}/x/y`)).toBe(
			`a [REDACTED] b https://${HOST}/[REDACTED]`,
		);
	});
});

describe("the package source that is held", () => {
	test("is its host and its access part", () => {
		setImageAptSourceReaderForTest(
			(path) => aptFiles(`https://${PKG_HOST}/${TOKEN}/apt/`)[path] ?? null,
		);
		expect(heldAddressSecrets()).toEqual([
			{
				kind: "package_source",
				host: PKG_HOST,
				part: TOKEN,
				placeMin: IMAGE_APT_TOKEN_MIN,
			},
		]);
	});

	test("stands behind the update address", () => {
		write(UPDATE_IMAGE_CHANNEL_FILE, { channelUrl: address(PART) });
		setImageAptSourceReaderForTest(
			(path) => aptFiles(`https://${PKG_HOST}/${TOKEN}/apt/`)[path] ?? null,
		);
		expect(heldAddressSecrets().map(({ kind }) => kind)).toEqual([
			"update_address",
			"package_source",
		]);
	});
});

describe("a stored event", () => {
	const event = (params: Record<string, unknown>) => ({ seq: 1, params });

	test("loses the part from its text params only", () => {
		write(UPDATE_IMAGE_CHANNEL_FILE, { channelUrl: address(PART) });
		forgetHeldAddressesForTest();
		expect(
			withoutHeldAddressParts(
				event({ reason: `failed at ${address(PART)}`, count: 3, ok: false }),
			),
		).toEqual(
			event({
				reason: `failed at https://${HOST}/[REDACTED]`,
				count: 3,
				ok: false,
			}),
		);
	});

	test("loses the part from a list of texts", () => {
		write(UPDATE_IMAGE_CHANNEL_FILE, { channelUrl: address(PART) });
		forgetHeldAddressesForTest();
		expect(
			withoutHeldAddressParts(event({ tried: [address(PART), "eth0"] })),
		).toEqual(event({ tried: [`https://${HOST}/[REDACTED]`, "eth0"] }));
	});

	test("is the same object when nothing is cut", () => {
		write(UPDATE_IMAGE_CHANNEL_FILE, { channelUrl: address(PART) });
		forgetHeldAddressesForTest();
		const stored = event({ reason: "no address here", count: 3 });
		expect(withoutHeldAddressParts(stored)).toBe(stored);
	});
});
