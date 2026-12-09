import {
	detectUsbMode,
	fetchManagedObjects,
	findInterface,
	MM_BUS_NAME,
	MODEM_IFACE,
	numberProp,
	pathsWithInterface,
	propValue,
	stringProp,
	type UsbDeviceSnapshot,
} from "@ceralive/modem-control";
import type { DbusTransport } from "@ceralive/modem-control/transport";
import {
	connectionStatusSchema,
	deriveModemStableKey,
	MODEM_RESTART_MODELS,
	type RestartModemRefusal,
} from "@ceraui/rpc/schemas";
import { usbGeneration } from "../../helpers/usb-serial.ts";
import { decodeMmState, runtimeIdFromPath } from "../cellular/dbus-mm-enums.ts";
import { readMutationUdevExportDb } from "./modem-id-path-source.ts";
import { modemHardwareName } from "./modem-identity.ts";
import type {
	MmResetResult,
	ModemRestartDeps,
	RestartTarget,
	RestartUnitIdentity,
} from "./modem-restart.ts";
import { createCellularSystemTransport } from "./modems.ts";
import {
	enumerateMutationUsb,
	observedUnitLinkId,
} from "./mutation-rollback.ts";
import { mintLinkId } from "./physical-identity.ts";

type RestartDeviceDeps = {
	transport: typeof createCellularSystemTransport;
	enumerate: () => Promise<readonly UsbDeviceSnapshot[]>;
	unit: typeof observedUnitLinkId;
	generation: typeof usbGeneration;
};

const defaults: RestartDeviceDeps = {
	transport: createCellularSystemTransport,
	enumerate: () => enumerateMutationUsb(readMutationUdevExportDb),
	unit: observedUnitLinkId,
	generation: usbGeneration,
};

const DBUS = "org.freedesktop.DBus";

async function busOwner(transport: DbusTransport): Promise<string> {
	const reply = await transport.callMethod({
		destination: DBUS,
		path: "/org/freedesktop/DBus",
		interface: DBUS,
		member: "GetNameOwner",
		signature: "s",
		args: [MM_BUS_NAME],
	});
	const owner = reply.body[0];
	if (
		reply.signature !== "s" ||
		reply.body.length !== 1 ||
		typeof owner !== "string" ||
		!/^:\d+\.\d+$/.test(owner)
	)
		throw new Error("ModemManager owner unavailable");
	return owner;
}

async function withRestartBus<T>(
	signal: AbortSignal,
	deps: RestartDeviceDeps,
	run: (transport: DbusTransport, owner: string) => Promise<T>,
): Promise<T> {
	signal.throwIfAborted();
	const transport = deps.transport({
		reconnect: { enabled: false },
		callTimeoutMs: 4_000,
	});
	const close = () => {
		void transport.disconnect().catch(() => undefined);
	};
	signal.addEventListener("abort", close, { once: true });
	try {
		await transport.connect();
		const owner = await busOwner(transport);
		signal.throwIfAborted();
		return await run(transport, owner);
	} finally {
		signal.removeEventListener("abort", close);
		close();
	}
}

/** Transport and unfamiliar method errors cannot prove Reset was not delivered. */
export function classifyModemResetError(error: unknown): MmResetResult {
	if (!(error instanceof Error)) return "unknown";
	const unsupported = "org.freedesktop.ModemManager1.Error.Core.Unsupported";
	// dbus-native encodes the remote name as a prefix of a plain Error message.
	return error.name === unsupported ||
		error.message.startsWith(`${unsupported}: `)
		? "refused"
		: "unknown";
}

async function census(transport: DbusTransport, owner: string) {
	const managed = await fetchManagedObjects(transport, owner);
	return pathsWithInterface(managed, MODEM_IFACE).flatMap((path) => {
		const id = runtimeIdFromPath(path);
		if (id === undefined) return [];
		const props = findInterface(managed, path, MODEM_IFACE);
		const ports = propValue(props, "Ports");
		const net = Array.isArray(ports)
			? ports.filter((entry) => Array.isArray(entry) && entry[1] === 2)
			: [];
		const name = Array.isArray(net[0]) ? net[0][0] : undefined;
		const status = connectionStatusSchema.safeParse(
			decodeMmState(numberProp(props, "State")),
		);
		const model = stringProp(props, "Model");
		const firmware = stringProp(props, "Revision");
		// Device can be a udev UID label. Physdev names the actual USB path.
		const usbPath =
			stringProp(props, "Physdev")?.trim() ||
			stringProp(props, "Device")?.trim();
		return [
			{
				id,
				path,
				usbPath,
				model,
				firmware,
				name: modemHardwareName({
					model,
					manufacturer: stringProp(props, "Manufacturer"),
					firmwareRevision: firmware,
					equipmentId: stringProp(props, "EquipmentIdentifier"),
				}),
				connection: status.data ?? "unknown",
				ifname: net.length === 1 && typeof name === "string" ? name : undefined,
			},
		];
	});
}

function isAtKey(device: UsbDeviceSnapshot, key: string): boolean {
	return deriveModemStableKey(device.physicalUid) === key;
}

async function readIdentity(
	device: UsbDeviceSnapshot,
	devices: readonly UsbDeviceSnapshot[],
	deps: RestartDeviceDeps,
) {
	const path = device.sysfsPath;
	if (!path?.startsWith("/sys/devices/")) return undefined;
	const generation = await deps.generation(path);
	const unitLinkId = await deps.unit(device, devices);
	return unitLinkId && (await deps.generation(path)) === generation
		? { generation, unitLinkId }
		: undefined;
}

type VerifiedRestartTarget = {
	modem: Awaited<ReturnType<typeof census>>[number];
	anchor: RestartUnitIdentity;
};

export type RestartConfirmation = {
	readonly token: string;
	readonly name: string;
};

function confirmationFor(anchor: RestartUnitIdentity): string {
	return mintLinkId(
		JSON.stringify([
			"modem-restart",
			anchor.stableKey,
			anchor.unitLinkId,
			anchor.generation,
			anchor.endpoint,
		]),
	);
}

async function proveTarget(
	transport: DbusTransport,
	owner: string,
	target: RestartTarget,
	deps: RestartDeviceDeps,
): Promise<VerifiedRestartTarget | RestartModemRefusal> {
	const modem = (await census(transport, owner)).find(
		({ id }) => id === target.id,
	);
	if (!modem?.usbPath?.startsWith("/sys/devices/")) return "stale_target";
	const generation = await deps.generation(modem.usbPath);
	const devices = await deps.enumerate();
	const port = devices.filter((entry) => isAtKey(entry, target.stableKey));
	const device = port[0];
	if (port.length !== 1 || device?.sysfsPath !== modem.usbPath)
		return "stale_target";
	const qualified = MODEM_RESTART_MODELS.find(
		(entry) => entry.family === target.family,
	);
	const usbId = `${device.vendorId}:${device.productId}`.toLowerCase();
	const driver = qualified?.usbMode === "mbim" ? "cdc_mbim" : "qmi_wwan";
	if (
		!qualified ||
		!modem.model ||
		!qualified.pattern.test(modem.model.trim()) ||
		qualified.firmware !== modem.firmware?.trim() ||
		qualified.usbId !== usbId ||
		qualified.usbMode !== detectUsbMode(device) ||
		!device.interfaces.some((entry) => entry.driver === driver) ||
		modem.connection === "locked"
	)
		return "not_qualified";
	const identity = await readIdentity(device, devices, deps);
	if (!identity) return "unit_identity_unproven";
	const current = (await census(transport, owner)).find(
		({ path }) => path === modem.path,
	);
	if (
		current?.usbPath !== modem.usbPath ||
		current.model !== modem.model ||
		current.firmware !== modem.firmware ||
		current.name !== modem.name ||
		current.ifname !== modem.ifname ||
		current.connection === "locked" ||
		(await busOwner(transport)) !== owner ||
		identity.generation !== generation ||
		(await deps.generation(modem.usbPath)) !== generation ||
		!transport.isConnected()
	)
		return "stale_target";
	return {
		modem: current,
		anchor: {
			...identity,
			stableKey: target.stableKey,
			endpoint: `${owner}${current.path}`,
		},
	};
}

export function modemRestartDevice(deps: RestartDeviceDeps = defaults): Pick<
	ModemRestartDeps,
	"dispatch" | "observe"
> & {
	readConfirmations: (
		targets: readonly RestartTarget[],
		signal: AbortSignal,
	) => Promise<Map<number, RestartConfirmation>>;
} {
	return {
		readConfirmations: async (targets, signal) => {
			const confirmations = new Map<number, RestartConfirmation>();
			if (targets.length === 0) return confirmations;
			await withRestartBus(signal, deps, async (transport, owner) => {
				for (const target of targets) {
					signal.throwIfAborted();
					const verified = await proveTarget(transport, owner, target, deps);
					if (typeof verified !== "string") {
						confirmations.set(target.id, {
							token: confirmationFor(verified.anchor),
							name: verified.modem.name,
						});
					}
				}
			});
			return confirmations;
		},
		dispatch: async (target, mayDispatch, signal) =>
			withRestartBus(signal, deps, async (transport, owner) => {
				const verified = await proveTarget(transport, owner, target, deps);
				if (typeof verified === "string")
					return { kind: "refused", refusal: verified };
				const { anchor, modem } = verified;
				if (target.confirmation !== confirmationFor(anchor))
					return { kind: "refused", refusal: "stale_target" };
				signal.throwIfAborted();
				const refusal = mayDispatch(anchor, modem.ifname);
				if (refusal) return { kind: "refused", refusal };
				// Pin the unique bus owner. A new daemon can reuse this object
				// path, but it can never receive a call addressed to the old owner.
				const result = await transport
					.callMethod({
						destination: owner,
						path: modem.path,
						interface: MODEM_IFACE,
						member: "Reset",
						timeoutMs: 40_000,
					})
					.then(
						(reply) =>
							reply.signature === "" && reply.body.length === 0
								? ("accepted" as const)
								: ("unknown" as const),
						classifyModemResetError,
					);
				return { kind: "sent", result };
			}),
		observe: async (anchor, signal) =>
			withRestartBus(signal, deps, async (transport, owner) => {
				const devices = await deps.enumerate();
				const port = devices.filter((entry) =>
					isAtKey(entry, anchor.stableKey),
				);
				if (port.length === 0) {
					await census(transport, owner);
					return { kind: "absent" };
				}
				const device = port[0];
				if (port.length !== 1 || !device?.sysfsPath) return { kind: "unknown" };
				const identity = await readIdentity(device, devices, deps);
				if (!identity) return { kind: "unknown" };
				if (identity.unitLinkId !== anchor.unitLinkId)
					return { kind: "absent" };
				const matches = (await census(transport, owner)).filter(
					({ usbPath }) => usbPath === device.sysfsPath,
				);
				const modem = matches[0];
				if (
					(await busOwner(transport)) !== owner ||
					(await deps.generation(device.sysfsPath)) !== identity.generation
				)
					return { kind: "unknown" };
				if (!modem) return { kind: "absent" };
				if (
					matches.length !== 1 ||
					(identity.generation !== anchor.generation &&
						`${owner}${modem.path}` === anchor.endpoint)
				)
					return { kind: "unknown" };
				return {
					kind: "present",
					id: modem.id,
					connection: modem.connection,
					generation: identity.generation,
				};
			}),
	};
}
