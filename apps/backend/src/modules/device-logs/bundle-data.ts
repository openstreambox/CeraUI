import { credentialStoresState } from "../../helpers/credential-store-state.ts";
import { secretVariants } from "../../helpers/secret-variants.ts";
import { getPasswordHash } from "../../rpc/state/password.ts";
import { getConfig } from "../config.ts";
import { readBoots, readEvents } from "../events/store.ts";
import { heldLendingPassword } from "../moblink/lending.ts";
import { getStoredModemCredentials } from "../modems/modem-credentials.ts";
import { getModems } from "../modems/modems-state.ts";
import { getRouterCellularMarkers } from "../network/router-cellular-scan.ts";
import { getRelays } from "../remote/remote-relays.ts";
import { getManagedIngestAccounts } from "../remote-control/ingest-slots.ts";
import { setup } from "../setup.ts";
import {
	type BootFatFault,
	readBootFatFault,
} from "../system/boot-fat-fault.ts";
import { getDeviceStatsSnapshot } from "../system/device-stats-snapshot.ts";
import { getHardwareKindCached } from "../system/hardware-kind.ts";
import { getSshPasswordHash } from "../system/ssh.ts";
import {
	heldAddressSecrets,
	withoutHeldAddressParts,
} from "../system/update-address-secret.ts";
import { readUpdateChannel } from "../system/update-settings.ts";
import { collectVersionContext } from "../system/version-context.ts";
import { getAllHotspotCredentials } from "../wifi/hotspot-credentials.ts";
import { listBoots } from "./boots.ts";
import { type BundleStateRecord, collectBundleState } from "./bundle-state.ts";
import {
	BundleReadError,
	buildRedactor,
	type HeldSecret,
	MIN_REDACTED_LENGTH,
} from "./redaction.ts";
import { getLogSettings, getLogState } from "./settings.ts";

interface BundleData {
	readonly exportedBy: LogBundleManifest["exportedBy"];
	readonly boots: ReadonlyArray<LogBundleManifest["boots"][number]>;
	readonly journalBoots: readonly string[];
	readonly settings: {
		readonly logs: ReturnType<typeof getLogSettings>;
		readonly state: ReturnType<typeof getLogState>;
		readonly updateChannel: Awaited<ReturnType<typeof readUpdateChannel>>;
		readonly autostart: boolean | null;
		readonly hardwareKind: ReturnType<typeof getHardwareKindCached>;
		readonly data: { readonly used: number; readonly total: number } | null;
		/** The image's /boot FAT fault marker; optional only for older fixtures. */
		readonly bootFat?: BootFatFault;
	};
	/** Null when the record could not be screened clean; the bundle then omits it. */
	readonly state: BundleStateRecord | null;
	readonly events: readonly DeviceEvent[];
	readonly bootRecords: readonly EventBootRecord[];
	readonly secrets: readonly HeldSecret[];
}

/**
 * Held kinds whose values the log export still sends when they are too short
 * for the matcher (`MIN_REDACTED_LENGTH`). They name a stream, an APN account,
 * a router account or a device. Short stream IDs are treated as labels only
 * with no receiver configured or with a loopback receiver. A short value of any
 * other kind, including the APN and router passwords, the relay stream key
 * and any kind added later, still stops the export.
 */
export const SHORT_VALUE_EXPORT_KINDS: ReadonlySet<string> = new Set([
	"stream",
	"apn_user",
	"router_user",
	"serial",
]);

const LENDING_PASSWORD_HELD_MIN = 8;

/**
 * Credentials the backend holds now, as redaction input only; the export and
 * bundle never write these values themselves.
 * A snapshot: values changed afterwards, and earlier values no longer held,
 * are not included.
 *
 * The update channel address and the image's package source are held as
 * addresses: their access part in every spelling, and its place behind their
 * host. When one of them cannot be read this throws, and the download is
 * refused.
 */
export function collectHeldSecrets(): HeldSecret[] {
	const config = getConfig();
	const secrets: HeldSecret[] = [];
	const add = (kind: string, value: string | undefined) => {
		if (value !== undefined) secrets.push({ kind, value });
	};
	add("password", config.password);
	add("ssh", config.ssh_pass);
	// loadConfig moves both hashes out of the config object into their owners.
	add("ssh", getSshPasswordHash());
	add("password", getPasswordHash());
	add("remote_key", config.remote_key);
	const externalReceiver =
		config.srtla_addr &&
		config.srtla_addr !== "127.0.0.1" &&
		config.srtla_addr !== "::1";
	const shortAmbiguousStream =
		(config.srt_streamid?.length ?? 0) < MIN_REDACTED_LENGTH &&
		(externalReceiver || config.relay_server || config.relay_account);
	add(
		config.selected_ingest_endpoint || shortAmbiguousStream
			? "ingest_key"
			: "stream",
		config.srt_streamid,
	);
	for (const account of getManagedIngestAccounts())
		add("ingest_key", account.key);
	// The relay override carries the selected account's ingest key.
	add("relay", config.relay_streamid_override);
	add("pairing", config.pairing_secret);
	const relays = getRelays();
	add("relay", relays?.bcrp_key);
	for (const account of Object.values(relays?.accounts ?? {}))
		add("relay", account.ingest_key);
	for (const hotspot of getAllHotspotCredentials())
		add("hotspot", hotspot.password);
	// The lending service never logs its password. A short one such as 1234 would
	// mask ordinary numbers in every line and could stop the download.
	const lending = heldLendingPassword();
	if (lending !== undefined && lending.length >= LENDING_PASSWORD_HELD_MIN)
		add("lending", lending);
	for (const modem of Object.values(getModems())) {
		add("apn_user", modem.config?.username);
		add("apn_password", modem.config?.password);
	}
	for (const credential of getStoredModemCredentials()) {
		add("router_user", credential.username);
		add("router_password", credential.password);
	}
	for (const marker of getRouterCellularMarkers().values())
		add("serial", marker.serial);
	// SRT credentials in every encoding srt-secret-redaction.ts recognises.
	const addSrt = (kind: string, value: string | undefined) => {
		if (value === undefined) return;
		for (const variant of secretVariants(value)) add(kind, variant);
	};
	addSrt("srt_passphrase", config.srt_passphrase);
	addSrt("srt_forward", setup.srt_forward?.passphrase);
	addSrt("srt_forward", setup.srt_forward?.relay_passphrase);
	for (const { kind, part, ...place } of heldAddressSecrets())
		secrets.push({ kind, value: part, ...place });
	return secrets;
}

/**
 * The boot FAT fact is optional diagnostics. When one of its words equals a
 * held credential, the fail-closed collision check would refuse the whole
 * bundle, so the fact is left out instead and the export stays available.
 */
function withoutHeldSecret(
	fact: BootFatFault,
	secrets: readonly HeldSecret[],
): BootFatFault | undefined {
	try {
		buildRedactor(secrets).structured(JSON.stringify({ bootFat: fact }));
		return fact;
	} catch {
		return undefined;
	}
}

function texts(value: unknown): string[] {
	if (typeof value === "string") return [value];
	return Array.isArray(value) ? value.flatMap(texts) : [];
}

export async function collectBundleData(): Promise<BundleData> {
	if (credentialStoresState() !== "ready") throw new BundleReadError();
	const config = getConfig();
	const secrets = collectHeldSecrets();
	const [exportedBy, available, updateChannel, bootFat] = await Promise.all([
		collectVersionContext(),
		listBoots(),
		readUpdateChannel(),
		readBootFatFault(),
	]);
	const previous = available
		.filter((boot) => boot.logsAvailable && boot.bootId !== exportedBy.bootId)
		.sort((a, b) => b.index - a.index)[0];
	const journalBoots = [
		exportedBy.bootId,
		...(previous ? [previous.bootId] : []),
	];
	const disk = getDeviceStatsSnapshot()?.disk;
	const bootFatFact = withoutHeldSecret(bootFat, secrets);
	// An event stored before its address was held can carry it in a param.
	// Those are cut here; any other held value in an event still refuses, also
	// one that stood inside the part and went with it. The event is checked as
	// stored and as it is written to the bundle, where a line break reads as a
	// backslash and "n".
	let others: ReturnType<typeof buildRedactor> | undefined;
	const events = readEvents().map((stored) => {
		const event = withoutHeldAddressParts(stored);
		if (event === stored) return event;
		others ??= buildRedactor(secrets.filter(({ host }) => host === undefined));
		for (const text of texts(Object.values(stored.params)))
			others.structured(text);
		others.structured(JSON.stringify(stored));
		return event;
	});
	const state = await collectBundleState({
		boots: available,
		journalBoots,
		events,
		secrets,
	});
	return structuredClone({
		exportedBy,
		boots: journalBoots.map((bootId) => ({
			bootId,
			versions:
				available.find((boot) => boot.bootId === bootId)?.versions ?? null,
		})),
		journalBoots,
		settings: {
			logs: getLogSettings(),
			state: getLogState(),
			updateChannel,
			autostart: config.autostart ?? null,
			hardwareKind: getHardwareKindCached(),
			data: disk ? { used: disk.used, total: disk.total } : null,
			...(bootFatFact ? { bootFat: bootFatFact } : {}),
		},
		state,
		events,
		bootRecords: readBoots(),
		secrets,
	});
}

import type {
	DeviceEvent,
	EventBootRecord,
	LogBundleManifest,
} from "@ceraui/rpc/schemas";
