import { isIPv4 } from "node:net";
import { resolve } from "node:path";
import { isLocalIp } from "../../helpers/ip-addresses.ts";
import { run, runWithStdin } from "../../helpers/run.ts";
import { shouldUseMocks } from "../../mocks/mock-service.ts";
import { getConfig } from "../config.ts";
import { probeConnectivityViaDevice } from "../network/device-bound-probe.ts";
import { dnsCacheResolve } from "../network/dns.ts";
import { sameNmProfileActivation } from "../network/network-manager-profile-instance.ts";
import { createConnectivityTargetResolver } from "../network/uplink-health/connectivity-target.ts";
import { getUplinkHealthEngine } from "../network/uplink-health/state.ts";
import { getRelays } from "../remote/remote-relays.ts";
import { resolveStreamEndpoint } from "../streaming/transport/resolve-endpoint.ts";
import { holdPortalInterface } from "./captive-portal-health.ts";
import { type SignInProxy, startSignInProxy } from "./captive-portal-proxy.ts";
import {
	captureWifiPortalBindingFromSystem,
	createSystemPortalReaderDeps,
} from "./captive-portal-readers.ts";
import type { PortalBinding } from "./captive-portal-session.ts";
import {
	createSignInWindow,
	type SignInOffer,
} from "./captive-portal-window.ts";
import { getWifiInterfacesByMacAddress } from "./wifi-connections.ts";
import {
	captureHotspotSteeringFence,
	defaultHotspotSteeringDeps,
	type HotspotSteeringFence,
} from "./wifi-hotspot-readiness.ts";
import {
	canHotspot,
	type HotspotActivationInstance,
	hotspotApIfname,
} from "./wifi-hotspot-types.ts";
import { wifiRadioIdentity } from "./wifi-radio-identity.ts";

interface RouteConfig {
	ap: string;
	/** Kernel ifindex of the AP lifetime the phone arrived through. */
	ap_ifindex: number;
	phone: string;
	mac: string;
	wan: string;
	address: string;
	gateway: string;
	dns: string;
	seconds: number;
	/** The port of the venue's page, when its redirect named one of its own. */
	page_port?: number;
}
let config: RouteConfig | undefined;
let proxy: SignInProxy | undefined;
let binding: PortalBinding | undefined;
let closedBinding: PortalBinding | undefined;
let needsSweep = false;
let radioId = 0;
let radioIncarnation = "";
let apPin: ApPin | undefined;
let releaseHealth: () => void = () => undefined;
const target = createConnectivityTargetResolver();
const helper = resolve("captive-portal-window.py");
const capture = () =>
	captureWifiPortalBindingFromSystem(
		radioId,
		radioIncarnation,
		createSystemPortalReaderDeps(),
	);

/**
 * The AP the phone arrived through, pinned at entry and separately from the
 * venue radio: the exact hotspot row and its operation ticket, its active AP
 * profile, the NM activation (active connection path and profile instance),
 * its netif incarnation and kernel ifindex. A Stop, restart, same-profile
 * reactivation on the same netdev or a replacement under the same name never
 * satisfies the pin.
 */
interface ApPin {
	readonly ifname: string;
	readonly ifindex: number;
	readonly uuid: string;
	readonly fence: HotspotSteeringFence;
	readonly witness: HotspotActivationInstance;
}
async function readIfindex(ifname: string): Promise<number | undefined> {
	const links = JSON.parse(
		await run("ip", ["-j", "link", "show", "dev", ifname], {
			timeout: 2000,
			maxBuffer: 16384,
		}),
	);
	const link = Array.isArray(links) && links.length === 1 ? links[0] : {};
	return link?.ifname === ifname &&
		Number.isSafeInteger(link.ifindex) &&
		link.ifindex > 0
		? link.ifindex
		: undefined;
}
/** NM's current activation of `uuid` on `ifname`; absent when not active there. */
async function readApActivation(
	ifname: string,
	uuid: string,
): Promise<HotspotActivationInstance | undefined> {
	const activation = await defaultHotspotSteeringDeps.readActivation?.(
		ifname,
		uuid,
	);
	return activation?.activePath && activation.profile ? activation : undefined;
}
/** A fresh observation of the pinned AP: cached fence, kernel and NM activation. */
async function apPinHolds(pin: ApPin): Promise<boolean> {
	if (!pin.fence.owned()) return false;
	const ifindex = await readIfindex(pin.ifname);
	const lifetime = wifiRadioIdentity.state.rows.get(pin.ifname)?.lifetime;
	if (
		ifindex !== pin.ifindex ||
		(lifetime !== undefined && lifetime.ifindex !== ifindex)
	)
		return false;
	const activation = await readApActivation(pin.ifname, pin.uuid);
	return (
		activation !== undefined &&
		activation.activePath === pin.witness.activePath &&
		sameNmProfileActivation(pin.witness.profile, activation.profile) &&
		pin.fence.owned() &&
		(await readIfindex(pin.ifname)) === pin.ifindex
	);
}
/** The one hotspot row whose running AP is `ifname`, if exactly one is. */
function hotspotRowFor(ifname: unknown) {
	if (typeof ifname !== "string") return undefined;
	const rows = Object.values(getWifiInterfacesByMacAddress()).filter(
		(row) => hotspotApIfname(row) === ifname,
	);
	const row = rows[0];
	return rows.length === 1 && row && canHotspot(row) && row.hotspot.conn
		? row
		: undefined;
}
async function captureApPin(ifname: unknown): Promise<ApPin | undefined> {
	const row = hotspotRowFor(ifname);
	const uuid = row?.hotspot.conn;
	if (typeof ifname !== "string" || !row || !uuid) return undefined;
	const fence = captureHotspotSteeringFence(row, uuid);
	if (
		fence.apIfname !== ifname ||
		fence.incarnation === undefined ||
		!fence.owned()
	)
		return undefined;
	const ifindex = await readIfindex(ifname);
	const witness = await readApActivation(ifname, uuid);
	if (ifindex === undefined || !witness) return undefined;
	const pin = { ifname, ifindex, uuid, fence, witness };
	return (await apPinHolds(pin)) ? pin : undefined;
}
/** The interface the kernel routes back to the device through, and the box's address there. */
async function routeTo(
	peer: string,
): Promise<{ dev?: unknown; prefsrc?: unknown }> {
	const routes = JSON.parse(
		await run("ip", ["-j", "-4", "route", "get", peer], {
			timeout: 2000,
			maxBuffer: 8192,
		}),
	);
	return routes[0] ?? {};
}
/** Binds the sign-in to the exact venue association the person chose. */
async function captureVenue(
	id: number,
	incarnation: string,
): Promise<PortalBinding> {
	radioId = id;
	radioIncarnation = incarnation;
	const captured = await capture();
	if (!captured.ok)
		throw Error(
			captured.reason === "binding_changed"
				? "wifi_changed"
				: "identity_unavailable",
		);
	return captured.binding;
}
async function venueHolds(
	expected: PortalBinding | undefined,
): Promise<boolean> {
	if (!expected) return false;
	const now = await capture();
	return now.ok && JSON.stringify(now.binding) === JSON.stringify(expected);
}
/** Fresh observations of both ends; names the end that no longer holds. */
async function changedEnd(pin: ApPin): Promise<"ap" | "station" | undefined> {
	if (!(await apPinHolds(pin))) return "ap";
	if (!(await venueHolds(binding))) return "station";
	return (await apPinHolds(pin)) ? undefined : "ap";
}
async function requireBothEnds(pin: ApPin): Promise<void> {
	const changed = await changedEnd(pin);
	if (changed === "ap") throw Error("not_on_box_wifi");
	if (changed === "station") throw Error("wifi_changed");
}
const effect = async (action: "open" | "close" | "sweep") => {
	if (!config && action !== "sweep") return;
	await runWithStdin(
		"python3",
		["-I", helper, action],
		JSON.stringify(config ?? {}),
		{
			timeout: 120000,
			maxBuffer: 4096,
		},
	);
};

/** Whether the link's own health reads a sign-in page there. */
const readsCaptive = (ifname: string) =>
	getUplinkHealthEngine().get(ifname)?.reason === "captive_portal";
/** Asks the check page through exactly this interface, and says which address that was. */
async function askWeb(ifname: string) {
	const address = await target();
	if (!address || !isIPv4(address)) return undefined;
	return {
		address,
		answer: await probeConnectivityViaDevice(address, ifname),
	};
}
/** The page the venue redirects to, when its answer names one. Never logged. */
async function venuePage(ifname: string): Promise<string | undefined> {
	const address = await target();
	if (!address || !isIPv4(address)) return undefined;
	const page = await run(
		"curl",
		[
			"-q",
			"--noproxy",
			"*",
			"--silent",
			"--output",
			"/dev/null",
			"--interface",
			`if!${ifname}`,
			"--max-time",
			"5",
			"--resolve",
			`www.gstatic.com:80:${address}`,
			"--write-out",
			"%{redirect_url}",
			"http://www.gstatic.com/generate_204",
		],
		{ timeout: 6000, maxBuffer: 8192 },
	).catch(() => "");
	return /^https?:\/\//i.test(page) && URL.canParse(page) ? page : undefined;
}
/** Letters and digits without lookalikes: somebody may have to type it. */
const signInPassword = () =>
	Array.from(
		crypto.getRandomValues(new Uint8Array(10)),
		(byte) => "abcdefghijkmnpqrstuvwxyz23456789"[byte & 31],
	).join("");
/**
 * Where a proxy for this device can listen: on the address where it already
 * reaches the box, never on the venue's own network and never on loopback.
 */
async function proxyListener(
	peer: string,
	wan: string,
	via: string | undefined,
): Promise<{ via: string; listen: string } | undefined> {
	const { dev, prefsrc } = await routeTo(peer);
	return typeof dev === "string" &&
		typeof prefsrc === "string" &&
		dev !== "lo" &&
		dev !== wan &&
		(via === undefined || dev === via)
		? { via: dev, listen: prefsrc }
		: undefined;
}
async function openProxy(
	peer: string,
	id: number,
	incarnation: string,
	via: string | undefined,
): Promise<SignInOffer> {
	const venue = await captureVenue(id, incarnation);
	const { ifname: wan, address, gateway, dnsServers } = venue.link;
	const listener = await proxyListener(peer, wan, via);
	if (!listener) throw Error("not_on_box_wifi");
	const page = await venuePage(wan);
	const password = signInPassword();
	binding = venue;
	proxy = await startSignInProxy(helper, {
		...listener,
		peer,
		wan,
		address,
		dns: dnsServers[0] ?? gateway,
		token: password,
		seconds: 600,
	});
	const release = holdPortalInterface(wan);
	const deadline = setTimeout(release, 600000);
	releaseHealth = () => {
		clearTimeout(deadline);
		release();
	};
	return {
		conn: venue.radio.profileUuid,
		page,
		proxy: {
			host: listener.listen,
			port: proxy.port,
			username: "box",
			password,
		},
	};
}

let reconciliation: Promise<void> | undefined;
export async function reconcilePortalWindow() {
	if (shouldUseMocks()) return;
	// A late boot call must join the first sweep, never retire a newer window.
	reconciliation ??= effect("sweep").catch((error) => {
		reconciliation = undefined;
		throw error;
	});
	await reconciliation;
}

export const signInWindow = createSignInWindow({
	async open(peer, radio, incarnation, via, viaLifetime, path) {
		closedBinding = undefined;
		if (shouldUseMocks()) throw Error("not_on_box_wifi");
		if (!isIPv4(peer)) throw Error("ipv4_required");
		const candidate = Object.values(getWifiInterfacesByMacAddress()).find(
			(r) => r.id === Number(radio),
		);
		if (candidate?.activeMode !== "infrastructure")
			throw Error("wifi_unavailable");
		if (!readsCaptive(candidate.ifname)) throw Error("not_captive");
		if (path === "proxy")
			return openProxy(peer, candidate.id, incarnation, via);
		// The arrival interface (proven by the front door, else the route back
		// to the phone) says which AP. Its lifetime is pinned now, before any
		// cleanup or capture, and only that pin is used from here on. A proven
		// interface is pinned before the first route read and must still be the
		// lifetime the front door's evidence was accepted on.
		const arrival = via ?? (await routeTo(peer)).dev;
		// A window starts at the box's own hotspot, not at just any link where
		// this address routes. On another one, such as the cable, a proxy can do.
		if (!hotspotRowFor(arrival))
			throw Error(
				(await proxyListener(peer, candidate.ifname, via))
					? "proxy_only"
					: "not_on_box_wifi",
			);
		const pin = await captureApPin(arrival);
		if (
			!pin ||
			(via !== undefined &&
				(viaLifetime?.ifindex === undefined ||
					viaLifetime.incarnation === undefined ||
					pin.ifindex !== viaLifetime.ifindex ||
					pin.fence.incarnation !== viaLifetime.incarnation ||
					(await routeTo(peer)).dev !== via ||
					!(await apPinHolds(pin))))
		)
			throw Error("not_on_box_wifi");
		try {
			await reconcilePortalWindow();
			await effect("sweep");
		} catch {
			throw Error("cleanup_required");
		}
		binding = await captureVenue(candidate.id, incarnation);
		const page = await venuePage(binding.link.ifname);
		// Association evidence, bracketed by fresh observations of both ends.
		await requireBothEnds(pin);
		if ((await routeTo(peer)).dev !== pin.ifname)
			throw Error("not_on_box_wifi");
		const neighbors = JSON.parse(
			await run(
				"ip",
				["-j", "-4", "neigh", "show", "to", peer, "dev", pin.ifname],
				{ timeout: 2000, maxBuffer: 8192 },
			),
		);
		const mac =
			neighbors.length === 1 &&
			neighbors[0].state?.some((s: string) =>
				["REACHABLE", "STALE"].includes(s),
			)
				? neighbors[0].lladdr?.toLowerCase()
				: undefined;
		const stations = await run("iw", ["dev", pin.ifname, "station", "dump"], {
			timeout: 2000,
			maxBuffer: 32768,
		});
		if (!mac || !stations.toLowerCase().includes(`station ${mac} `))
			throw Error("not_on_box_wifi");
		apPin = pin;
		config = {
			ap: pin.ifname,
			ap_ifindex: pin.ifindex,
			phone: peer,
			mac,
			wan: binding.link.ifname,
			address: binding.link.address,
			gateway: binding.link.gateway,
			dns: binding.link.dnsServers[0] ?? binding.link.gateway,
			seconds: 600,
			...(page ? { page_port: Number(new URL(page).port) || 443 } : {}),
		};
		// The installation is bracketed the same way: before the helper runs and
		// after it returns. A failure here closes the installed window.
		await requireBothEnds(pin);
		const release = holdPortalInterface(config.wan);
		let deadline = setTimeout(release, 720000);
		releaseHealth = () => {
			clearTimeout(deadline);
			release();
		};
		needsSweep = true;
		try {
			await effect("open");
			needsSweep = false;
		} finally {
			clearTimeout(deadline);
			deadline = setTimeout(release, 600000);
		}
		await requireBothEnds(pin);
		return { conn: binding.radio.profileUuid, page };
	},
	async close() {
		await proxy?.end();
		await effect(needsSweep ? "sweep" : "close");
		needsSweep = false;
		closedBinding = config || proxy ? binding : undefined;
		config = undefined;
		proxy = undefined;
		binding = undefined;
		apPin = undefined;
		releaseHealth();
	},
	/** Both ends: the venue radio's exact identity and the phone's AP lifetime. */
	async unchanged() {
		// A proxy has no AP end: it listens on one interface for one device.
		if (proxy) return proxy.running() && (await venueHolds(binding));
		const pin = apPin;
		if (!pin) return false;
		return (await changedEnd(pin)) === undefined && apPin === pin;
	},
	async letIn() {
		return (
			binding !== undefined &&
			(await askWeb(binding.link.ifname))?.answer === "reachable"
		);
	},
	captive() {
		return (
			closedBinding !== undefined && readsCaptive(closedBinding.link.ifname)
		);
	},
	async relay() {
		const link = closedBinding?.link;
		const settings = getConfig();
		// Only an SRTLA receiver answers a stranger without setting anything up.
		if (!link || (settings.relay_protocol ?? "srtla") !== "srtla")
			return undefined;
		const { srtlaAddr, srtlaPort } = resolveStreamEndpoint(
			settings,
			getRelays(),
		);
		const { addrs } = await dnsCacheResolve(srtlaAddr, "a");
		const relay = addrs[0];
		// No venue reaches a receiver on the user's own network.
		if (!relay || isLocalIp(relay)) return undefined;
		const { answered } = JSON.parse(
			await runWithStdin(
				"python3",
				["-I", helper, "relay"],
				JSON.stringify({
					wan: link.ifname,
					address: link.address,
					relay,
					port: srtlaPort,
				}),
				{ timeout: 10000, maxBuffer: 1024 },
			),
		);
		return answered === true;
	},
	async check() {
		const binding = closedBinding;
		if (!binding || !(await venueHolds(binding))) return undefined;
		const web = await askWeb(binding.link.ifname);
		if (web?.answer !== "reachable")
			return web?.answer === "captive_portal" ? false : undefined;
		// TLS must validate normally; never follow redirects or accept a portal certificate.
		const result = await run(
			"curl",
			[
				"-q",
				"--noproxy",
				"*",
				"--silent",
				"--interface",
				`if!${binding.link.ifname}`,
				"--max-time",
				"5",
				"--resolve",
				`www.gstatic.com:443:${web.address}`,
				"--write-out",
				"%{http_code}",
				"https://www.gstatic.com/generate_204",
			],
			{ timeout: 6000, maxBuffer: 1024 },
		);
		return result === "204" ? true : undefined;
	},
	arm(expire, peer, via) {
		const timeout = setTimeout(expire, 600000);
		const interval = setInterval(() => {
			void signInWindow.refresh(peer, via);
		}, 4000);
		return () => {
			clearTimeout(timeout);
			clearInterval(interval);
		};
	},
});
