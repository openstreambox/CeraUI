/**
 * Which carrier table row a SIM's automatic profile takes, and how much of it.
 *
 * Kept apart from the takeover (`automatic-carrier-profile.ts`) so profile
 * creation (`modem-registration.ts`) and the dialog's save (`modems.ts`) make
 * the same decision without importing the takeover's lifecycle.
 */
import type { ReadyModemSim } from "./modem-registration.ts";
import {
	type CarrierPolicy,
	selectSubscription,
	subscriptionEvidenceFromModem,
} from "./subscription-policy.ts";
import { resolveTransportQuirk } from "./transport-policy.ts";

/**
 * - `apn-and-family`: the row's APN and its bearer family, for a qualified row
 *   on a transport an adapter admits.
 * - `apn`: the row's APN only, for a row marked `anyTransport` on every other
 *   transport, qualified or not. Its APN is a fact about the subscription,
 *   not the modem, and the alternative is NetworkManager's own lookup: the
 *   first "internet" APN the provider database files under the serving
 *   network, which is `vzwims` (Verizon's IMS APN) for every Verizon SIM and
 *   another MVNO's phone APN (`NXTGENPHONE`) on AT&T's 310410. The IP family
 *   stays as the profile has it: only an admitted transport has a measured
 *   family to write.
 */
export type CarrierProfileScope = "apn-and-family" | "apn";

/** A qualified row on a transport an adapter admits for NetworkManager. */
export function automaticBearerFamilyEligible(sim: ReadyModemSim): boolean {
	const ports = sim.modemInfo["modem.generic.ports"];
	const mode = ports.some((port) => port.endsWith(" (qmi)"))
		? "qmi"
		: ports.some((port) => port.endsWith(" (mbim)"))
			? "mbim"
			: "rndis";
	const transport = resolveTransportQuirk({
		model: sim.modemInfo["modem.generic.model"],
		firmware: sim.modemInfo["modem.generic.revision"] ?? "",
		mode,
	});
	if (transport?.owner !== "network-manager") return false;
	const subscription = selectSubscription(subscriptionEvidenceFromModem(sim));
	return subscription.state === "recognized";
}

/** The carrier row a SIM's profile takes, and how much of it (see the scope). */
export function selectCarrierProfile(
	sim: ReadyModemSim,
): { policy: CarrierPolicy; scope: CarrierProfileScope } | undefined {
	const evidence = subscriptionEvidenceFromModem(sim);
	if (automaticBearerFamilyEligible(sim)) {
		// Exactly the takeover's row before APN-only rows existed.
		const full = selectSubscription(evidence);
		return full.state === "unknown"
			? undefined
			: { policy: full.policy, scope: "apn-and-family" };
	}
	const choice = selectSubscription(evidence, { apnOnly: true });
	if (choice.state === "unknown") return undefined;
	return choice.policy.anyTransport
		? { policy: choice.policy, scope: "apn" }
		: undefined;
}
