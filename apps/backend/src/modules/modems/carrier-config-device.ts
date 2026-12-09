import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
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
	parseDellCarrierConfigs,
	parseRm520AutoSel,
	parseRm520CarrierConfigs,
	pdcId,
	qmiActivationRequested,
	RM520_AUTO_SEL,
	RM520_LIST,
	RM520_RESET,
} from "./carrier-config-protocol.ts";
import type { CarrierConfigReading } from "./carrier-config-watch.ts";
import { freeAtPorts } from "./free-at-port.ts";
import { AtLineSession, FreeAtReadError } from "./free-at-session.ts";
import { openExclusiveRawTty } from "./free-at-tty.ts";
import { mmcliBinary, mmcliParseSep, mmList } from "./mmcli.ts";
import { createCellularSystemTransport, inhibitControl } from "./modems.ts";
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
	port: string;
	mbim: boolean;
	connected: boolean;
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
		const raw = mmcliParseSep(
			await run(mmcliBinary, ["-K", "-m", String(index)], {
				timeout: 2000,
				maxBuffer: 65536,
			}),
		);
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
		return {
			family,
			device: uid,
			index,
			generation,
			port: port[1],
			mbim: port[2] === "mbim",
			connected: raw["modem.generic.state"] === "connected",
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
	const matches = devices.filter(
		(candidate) =>
			candidate.family === anchor.family &&
			(anchor.serial
				? anchor.serial === candidate.serial
				: anchor.device === candidate.device),
	);
	return (
		matches.find(({ device }) => device === anchor.device) ??
		(matches.length === 1 ? matches[0] : undefined)
	);
}

export async function findCarrierConfigDevice(anchor: CarrierConfigAnchor) {
	const devices = (
		await Promise.all(((await mmList()) ?? []).map(readCarrierConfigDevice))
	).filter((device) => device !== undefined);
	return matchCarrierConfigDevice(anchor, devices);
}

async function qmiArgs(target: CarrierConfigDevice) {
	const sysfs = await realpath(`/sys/class/usbmisc/${target.port}/device`);
	if (
		!sysfs.startsWith(`${target.device}/`) ||
		(await usbGeneration(target.device)) !== target.generation
	)
		throw new Error("Carrier configuration port changed");
	return [
		"-d",
		`/dev/${target.port}`,
		"-p",
		...(target.mbim ? ["--device-open-mbim"] : []),
	];
}

export async function readCarrierConfigCatalog(
	target: CarrierConfigDevice,
): Promise<CarrierConfigCatalog | undefined> {
	if (target.family === "dell") {
		const args = await qmiArgs(target);
		return parseDellCarrierConfigs(
			await run("qmicli", [...args, "--pdc-list-configs=software"], {
				timeout: 10_000,
				maxBuffer: 65536,
			}),
		);
	}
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

export async function writeCarrierConfig(
	target: CarrierConfigDevice,
	config: CarrierConfig | undefined,
	autoSel: boolean,
	onReset: () => void,
): Promise<boolean> {
	if (target.family === "dell") {
		if (!config || !pdcId.test(config.id)) return false;
		const args = await qmiArgs(target);
		onReset();
		try {
			return qmiActivationRequested({
				stdout: await run(
					"qmicli",
					[...args, `--pdc-activate-config=software,${config.id}`],
					{ timeout: 10_000, maxBuffer: 65536 },
				),
			});
		} catch (error) {
			return (
				typeof error === "object" &&
				error !== null &&
				qmiActivationRequested(error)
			);
		}
	}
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
		const tty = await openExclusiveRawTty(path);
		try {
			const session = new AtLineSession(tty);
			return await executeRm520Switch(config, autoSel, async (command) => {
				if (
					revoked ||
					!transport.isConnected() ||
					(await usbGeneration(target.device)) !== target.generation
				)
					throw new Error("Carrier configuration port changed");
				if (command === RM520_RESET) onReset();
				try {
					return await session.exchange(
						command,
						3000,
						command === RM520_AUTO_SEL ? '+QMBNCFG: "AutoSel",' : undefined,
					);
				} catch (error) {
					// The reset may retire its tty before acknowledging. The re-probe decides the outcome.
					if (
						command === RM520_RESET &&
						error instanceof FreeAtReadError &&
						error.reason === "port-failed"
					)
						return "";
					throw error;
				}
			});
		} finally {
			await tty.close();
		}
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
