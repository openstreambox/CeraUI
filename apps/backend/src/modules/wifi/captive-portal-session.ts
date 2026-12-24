import { isIPv4 } from "node:net";
import { z } from "zod";

const ifname = z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,14}$/);
const mac = z
	.string()
	.regex(/^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/)
	.refine((s) => s !== "00:00:00:00:00:00");
const ip = z
	.string()
	.refine((s) => isIPv4(s) && !s.startsWith("127.") && s !== "0.0.0.0");
const radioSchema = z
	.object({
		deviceId: z.number().int().nonnegative(),
		permanentMac: mac,
		ifname,
		profileUuid: z.uuid(),
		mode: z.literal("infrastructure"),
		/** Published incarnation of this exact registry row; rotates with its lifetime. */
		incarnation: z.string().min(1).max(128),
		/** Sampled kernel lifetime the incarnation was published for. */
		lifetime: z
			.object({
				ifindex: z.number().int().positive(),
				wiphy: z.number().int().nonnegative(),
				phyPath: z.string().min(1).max(1024),
			})
			.readonly(),
	})
	.readonly();
// D-Bus GetId + the unique NM bus owner, NOT a cached profile UUID or local counter.
const epochSchema = z
	.object({
		busId: z.string().regex(/^[0-9a-f]{32}$/),
		nmOwner: z.string().regex(/^:\d+\.\d+$/),
	})
	.readonly();
const activationSchema = z
	.object({
		ifname,
		profileUuid: z.uuid(),
		activationPath: z
			.string()
			.regex(/^\/org\/freedesktop\/NetworkManager\/ActiveConnection\/\d+$/),
		stationMac: mac,
		bssid: mac,
	})
	.readonly();
const linkSchema = z
	.object({
		ifname,
		ifindex: z.number().int().positive(),
		physicalPath: z
			.string()
			.max(1024)
			.regex(/^\/sys\/devices\/[a-zA-Z0-9_./:-]+$/)
			.refine((s) => !s.split("/").includes("..")),
		permanentMac: mac,
		stationMac: mac,
		address: ip,
		gateway: ip,
		dnsServers: z.array(ip).min(1).max(8).readonly(),
		prefixLength: z.number().int().min(1).max(32),
		routeTable: z.number().int().positive(),
		routeMetric: z.number().int().nonnegative(),
	})
	.readonly();
const bindingSchema = z
	.object({
		radio: radioSchema,
		epoch: epochSchema,
		activation: activationSchema,
		link: linkSchema,
	})
	.refine(
		({ radio, activation, link }) =>
			radio.ifname === activation.ifname &&
			radio.ifname === link.ifname &&
			radio.permanentMac === link.permanentMac &&
			radio.lifetime.ifindex === link.ifindex &&
			radio.profileUuid === activation.profileUuid &&
			activation.stationMac === link.stationMac,
	)
	.readonly();

export type PortalBinding = z.infer<typeof bindingSchema>;
export type PortalRadio = z.infer<typeof radioSchema>;
/** Returned by a radio reader when the published incarnation is not the expected one. */
export const PORTAL_RADIO_CHANGED: unique symbol = Symbol(
	"portal-radio-changed",
);
export type PortalRadioRead =
	| PortalRadio
	| typeof PORTAL_RADIO_CHANGED
	| undefined;
export type PortalCapture =
	| { readonly ok: true; readonly binding: PortalBinding }
	| {
			readonly ok: false;
			readonly reason: "identity_unavailable" | "binding_changed";
	  };
export interface PortalBindingReaders {
	/** Fresh authoritative bus ID and NM unique owner; absent means unavailable. */
	readEpoch(): Promise<unknown>;
	readActivation(ifname: string): Promise<unknown>;
	readLink(ifname: string): Promise<unknown>;
}
const same = (a: unknown, b: unknown) =>
	JSON.stringify(a) === JSON.stringify(b);

/**
 * Read-only capture. Readers must bracket their own underlying authority; no
 * native defaults. The radio is re-read around every authoritative read: a
 * different incarnation or record is a change, an absent one is unavailable.
 */
export async function capturePortalBinding(
	readRadio: () => PortalRadioRead | Promise<PortalRadioRead>,
	readers: PortalBindingReaders,
): Promise<PortalCapture> {
	const changed = Symbol();
	try {
		const first = await readRadio();
		if (first === PORTAL_RADIO_CHANGED)
			return { ok: false, reason: "binding_changed" };
		const radio = radioSchema.parse(first);
		const check = async () => {
			const current = await readRadio();
			if (
				current === PORTAL_RADIO_CHANGED ||
				!same(radio, radioSchema.parse(current))
			)
				throw changed;
		};
		const read = async (fn: () => Promise<unknown>) => {
			await check();
			const value = await fn();
			await check();
			return value;
		};
		const epoch = epochSchema.parse(await read(() => readers.readEpoch()));
		const activation = activationSchema.parse(
			await read(() => readers.readActivation(radio.ifname)),
		);
		const link = linkSchema.parse(
			await read(() => readers.readLink(radio.ifname)),
		);
		const epoch2 = epochSchema.parse(await read(() => readers.readEpoch()));
		const activation2 = activationSchema.parse(
			await read(() => readers.readActivation(radio.ifname)),
		);
		const link2 = linkSchema.parse(
			await read(() => readers.readLink(radio.ifname)),
		);
		const epoch3 = epochSchema.parse(await read(() => readers.readEpoch()));
		if (
			!same(epoch, epoch2) ||
			!same(epoch, epoch3) ||
			!same(activation, activation2) ||
			!same(link, link2)
		)
			throw changed;
		return {
			ok: true,
			binding: bindingSchema.parse({ radio, epoch, activation, link }),
		};
	} catch (error) {
		return {
			ok: false,
			reason: error === changed ? "binding_changed" : "identity_unavailable",
		};
	}
}
