import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { createUsbEnumerator } from "@ceralive/modem-control";
import { deriveModemStableKey } from "@ceraui/rpc/schemas";
import { run } from "../../helpers/run.ts";
import {
	identifyUsbSerial,
	resolveUsbSerial,
	usbGeneration,
} from "../../helpers/usb-serial.ts";
import { getConfig } from "../config.ts";
import {
	type CarrierConfig,
	carrierName,
	executeRm520Switch,
	parseRm520AutoSel,
	parseRm520CarrierConfigs,
	RM520_AUTO_SEL,
	RM520_LIST,
	RM520_RESET,
} from "./carrier-config-protocol.ts";
import type { CarrierConfigReading } from "./carrier-config-watch.ts";
import { freeAtPorts } from "./free-at-port.ts";
import { FreeAtReadError, withExclusiveAtSession } from "./free-at-session.ts";
import {
	createCellularSystemTransport,
	inhibitControl,
	listDellCarrierConfigs,
	listManagedModemIndices,
	readManagedModemProperties,
	requestDellCarrierConfig,
} from "./modems.ts";
import { observedUnitLinkId } from "./mutation-rollback.ts";
import {
	readUsbSerialAttribute,
	usbSerialDigest,
	usbSerialIdentity,
} from "./physical-identity.ts";

export type CarrierConfigFamily = "dell" | "rm520";

export interface CarrierConfigAnchor {
	family: CarrierConfigFamily;
	device: string;
	serial?: string | undefined;
}

export interface CarrierConfigDevice extends CarrierConfigAnchor {
	index: number;
	generation: string;
	stableKey?: string;
	unitLinkId?: string;
	port: string;
	mbim: boolean;
	registered: boolean;
	config?: CarrierConfigReading;
}

export type CarrierConfigCatalog = {
	options: CarrierConfig[];
	active: CarrierConfig;
	autoSel?: boolean;
};

function familyOf(
	vidPid: string,
	model: unknown,
	revision: unknown,
): CarrierConfigFamily | undefined {
	if (typeof model !== "string" || typeof revision !== "string")
		return undefined;
	if (
		vidPid === "413c:81d7" &&
		/^DW5821e\b/i.test(model) &&
		/^T77W968\.F1\.0\.0\.5\./i.test(revision)
	)
		return "dell";
	if (
		vidPid === "2c7c:0801" &&
		model === "RM520N-GL" &&
		/^RM520NGLAAR0[13]A\d{2}M4G$/i.test(revision)
	)
		return "rm520";
	return undefined;
}

export async function readCarrierConfigDevice(
	index: number,
): Promise<CarrierConfigDevice | undefined> {
	try {
		const raw = await readManagedModemProperties(index);
		const uid = raw["modem.generic.device"];
		if (
			typeof uid !== "string" ||
			!uid.startsWith("/sys/devices/") ||
			(await realpath(uid)) !== uid
		)
			return undefined;
		const physdev = raw["modem.generic.physdev"];
		if (typeof physdev === "string" && physdev !== uid) return undefined;
		const read = async (name: string) =>
			(await readFile(join(uid, name), "utf8")).trim().toLowerCase();
		const [vendor, product, generation, rawSerial] = await Promise.all([
			read("idVendor"),
			read("idProduct"),
			usbGeneration(uid),
			readUsbSerialAttribute(join(uid, "serial")),
		]);
		const family = familyOf(
			`${vendor}:${product}`,
			raw["modem.generic.model"],
			raw["modem.generic.revision"],
		);
		if (!family) return undefined;
		const serial = usbSerialIdentity(rawSerial, vendor);
		const ports = raw["modem.generic.ports"];
		const pattern =
			family === "dell"
				? /^(cdc-wdm\d+)\s+\((mbim|qmi)\)$/
				: /^(ttyUSB\d+)\s+\(at\)$/;
		const port = (Array.isArray(ports) ? ports : [])
			.map((value) => pattern.exec(value))
			.find((match) => match !== null);
		if (!port?.[1]) return undefined;
		const name = raw["modem.generic.carrier-configuration"];
		const revision = raw["modem.generic.carrier-configuration-revision"];
		const state = raw["modem.generic.state"];
		return {
			family,
			device: uid,
			index,
			generation,
			port: port[1],
			mbim: port[2] === "mbim",
			registered:
				state === "registered" ||
				state === "connecting" ||
				state === "connected",
			...(serial.key &&
			!serial.isShared(new Set(getConfig().usb_serial_shared ?? []))
				? { serial: usbSerialDigest(serial.key) }
				: {}),
			...(typeof name === "string" && carrierName.test(name)
				? {
						config: {
							name,
							...(typeof revision === "string"
								? {
										revision: revision
											.toUpperCase()
											.replace(/^0X/, "")
											.padStart(8, "0"),
									}
								: {}),
						},
					}
				: {}),
		};
	} catch {
		return undefined;
	}
}

export function matchCarrierConfigDevice(
	anchor: CarrierConfigAnchor,
	devices: readonly CarrierConfigDevice[],
) {
	if (!anchor.serial) return undefined;
	const matches = devices.filter(
		(candidate) =>
			candidate.family === anchor.family && anchor.serial === candidate.serial,
	);
	return matches.length === 1 ? matches[0] : undefined;
}

export async function qualifyCarrierConfigDevice(
	target: CarrierConfigDevice,
): Promise<CarrierConfigDevice | undefined> {
	const devices = await createUsbEnumerator().enumerate();
	const device = devices.find(({ sysfsPath }) => sysfsPath === target.device);
	if (!device) return undefined;
	const stableKey = deriveModemStableKey(device.physicalUid);
	if (!stableKey) return undefined;
	const unitLinkId =
		target.serial && (await observedUnitLinkId(device, devices));
	if ((await usbGeneration(target.device)) !== target.generation)
		return undefined;
	return {
		...target,
		stableKey,
		serial: unitLinkId ? target.serial : undefined,
		...(unitLinkId ? { unitLinkId } : {}),
	};
}

export async function findCarrierConfigDevice(
	anchor: CarrierConfigAnchor,
): Promise<CarrierConfigDevice | undefined> {
	const devices = (
		await Promise.all(
			((await listManagedModemIndices()) ?? []).map(readCarrierConfigDevice),
		)
	).filter((device) => device !== undefined);
	const target = matchCarrierConfigDevice(anchor, devices);
	return target && qualifyCarrierConfigDevice(target);
}

export async function readCarrierConfigCatalog(
	target: CarrierConfigDevice,
): Promise<CarrierConfigCatalog | undefined> {
	if (target.family === "dell") return listDellCarrierConfigs(target);
	const list = await freeAtPorts.read(target.index, RM520_LIST);
	const autoSelReply = await freeAtPorts.read(target.index, RM520_AUTO_SEL);
	const catalog = list.ok ? parseRm520CarrierConfigs(list.raw) : undefined;
	const autoSel = autoSelReply.ok
		? parseRm520AutoSel(autoSelReply.raw)
		: undefined;
	const current = await readCarrierConfigDevice(target.index);
	return catalog &&
		autoSel !== undefined &&
		current?.device === target.device &&
		current.generation === target.generation
		? { ...catalog, autoSel }
		: undefined;
}

export async function readCarrierAutoSel(target: CarrierConfigDevice) {
	const result = await freeAtPorts.read(target.index, RM520_AUTO_SEL);
	const current = await readCarrierConfigDevice(target.index);
	return result.ok &&
		current?.device === target.device &&
		current.generation === target.generation
		? parseRm520AutoSel(result.raw)
		: undefined;
}

export async function exchangeCarrierReset(
	exchange: () => Promise<string>,
	onReset: () => void,
): Promise<string> {
	let reply: string;
	try {
		reply = await exchange();
	} catch (error) {
		if (error instanceof FreeAtReadError) {
			// These transport failures leave the command outcome unknown. A
			// modem ERROR is definitive, so recovery may reuse this generation.
			if (error.reason === "port-failed") {
				onReset();
				return "";
			}
			if (error.reason === "timeout" || error.reason === "reply-too-long")
				onReset();
		}
		throw error;
	}
	onReset();
	return reply;
}

export async function writeCarrierConfig(
	target: CarrierConfigDevice,
	config: CarrierConfig | undefined,
	autoSel: boolean,
	onReset: () => void,
): Promise<boolean> {
	if (target.family === "dell")
		return config
			? requestDellCarrierConfig(target, config.id, onReset)
			: false;
	const identity = await identifyUsbSerial(target.port, target.device);
	if (identity?.generation !== target.generation) return false;
	const transport = createCellularSystemTransport({
		reconnect: { enabled: false },
		callTimeoutMs: 15_000,
	});
	let revoked = false;
	try {
		await transport.connect();
		await transport.subscribeSignal(
			{
				interface: "org.freedesktop.DBus",
				member: "NameOwnerChanged",
				path: "/org/freedesktop/DBus",
				sender: "org.freedesktop.DBus",
			},
			(event) => {
				if (event.body[0] === "org.freedesktop.ModemManager1") revoked = true;
			},
		);
		await inhibitControl(transport, target.device, true, 15_000);
		const path = await resolveUsbSerial(identity);
		if (!path) return false;
		return await withExclusiveAtSession(path, (session) =>
			executeRm520Switch(config, autoSel, async (command) => {
				if (
					revoked ||
					!transport.isConnected() ||
					(await usbGeneration(target.device)) !== target.generation
				)
					throw new Error("Carrier configuration port changed");
				if (command === RM520_RESET)
					return exchangeCarrierReset(
						() => session.exchange(command, 3000),
						onReset,
					);
				return session.exchange(
					command,
					3000,
					command === RM520_AUTO_SEL ? '+QMBNCFG: "AutoSel",' : undefined,
				);
			}),
		);
	} finally {
		// Inhibition belongs to this connection and ends on disconnect, including on a lost reply.
		await transport.disconnect();
	}
}

export async function readCarrierMappingJournal(
	since: number,
): Promise<string> {
	return run(
		"journalctl",
		[
			"-b",
			"-u",
			"ModemManager.service",
			"--since",
			`@${Math.floor(since / 1000)}`,
			"-o",
			"cat",
			"--no-pager",
			"-n",
			"200",
		],
		{ timeout: 1500, maxBuffer: 65536 },
	).catch(() => "");
}
