import {
	deriveModemStableKey,
	type ModemConfigInput,
	type ModemConfigOutput,
	type ModemConfigRefusal,
	normalizeModemConnectionFields,
} from "@ceraui/rpc/schemas";
import { setMockModemConfig } from "../../mocks/mock-service.ts";
import { shouldMockModems } from "../../mocks/providers/modems.ts";
import { refreshModemStatus } from "../../modules/modems/modem-registration.ts";
import { broadcastModems } from "../../modules/modems/modem-status.ts";
import { getModemIdPath } from "../../modules/modems/modem-wire-producer.ts";
import {
	applyModemConfig,
	type ModemConfigOutcome,
} from "../../modules/modems/modems.ts";
import {
	getModem,
	modemRegistrationId,
	modemRegistrationToken,
} from "../../modules/modems/modems-state.ts";
import { modemStableKeyForId } from "../../modules/modems/mutation-identity.ts";
import { withJournaledModemMutation } from "../../modules/modems/mutation-lease.ts";
import { modemDeviceLinkId } from "../../modules/modems/physical-identity-source.ts";
import {
	type ModemUsagePolicy,
	readUsagePolicy,
	writeModemUsagePolicy,
} from "../../modules/modems/usage-policy.ts";
import { withModemUpdateLock } from "../../modules/network/state/device-lock.ts";

/** The reply waits for this read, so it gets less time than a poll's. */
const ROW_AFTER_FAILED_DIAL_READ_MS = 3000;

export async function configureModem(
	input: ModemConfigInput,
): Promise<ModemConfigOutput> {
	// The FM350 attach part of the save is timed from here, so waiting for
	// the modem lock counts against it.
	const receivedAt = performance.now();
	// Normalised (post-clamp) config the device actually persists.
	const roaming = input.roaming ?? false;
	const network = input.network ?? "";
	const autoconfig = input.autoconfig ?? false;
	const modemId = Number(input.device);

	// The dialog names the modem it was opened for. Another modem at this index
	// now, or the same one registered there again, is not what the operator
	// was editing: refuse before anything is queued or written.
	if (namesAnotherModem(input, modemId)) {
		return { success: false, error: "modem_replaced" };
	}

	// The dialog was opened before this modem was registered, so its form was
	// filled without the stored settings and would write defaults over them.
	if (openedBeforeRegistration(input, modemId)) {
		return { success: false, error: "unconfigured_modem" };
	}

	// AWAITED, and its outcome is REPORTED. This used to dispatch the apply
	// fire-and-forget through `handleModems` and answer `{success: true}` no
	// matter what happened, so a refusal reached the operator as a save.
	// A concurrent call joins the one-slot trailing scheduler, so the pre-lock
	// value remains a refusal until this request's callback actually runs. Held
	// on an object
	// so the assignment inside the closure is visible to the check below.
	const state: {
		outcome: ModemConfigOutcome;
		applied: ModemConfigOutput["applied"];
		policyOwner: UsagePolicyOwner | undefined;
	} = {
		outcome: { ok: false, reason: "device_busy" },
		applied: undefined,
		policyOwner: undefined,
	};

	// This save's own run, once it has run. The answer waits for it, not for
	// a save on another modem that queued behind it: with an FM350 attach
	// repair that one can take minutes, and this dialog's call budget only
	// covers its own save.
	let ownRunDone: () => void = () => undefined;
	const ownRun = new Promise<void>((resolve) => {
		ownRunDone = resolve;
	});
	let ownRunFailed: { error: unknown } | undefined;

	const applyRadioConfig = async (): Promise<void> => {
		const lock = withModemUpdateLock(async () => {
			try {
				await runRadioConfig();
			} catch (error) {
				ownRunFailed = { error };
				throw error;
			} finally {
				ownRunDone();
			}
		}, ownRunDone);
		// Only this save's own failure is this caller's: the drain rejects with
		// the first failure of any run in it, which can be a later save's.
		const settled = lock.then(
			() => undefined,
			() => undefined,
		);
		// Replaced by a later save before it ran, this call is answered at
		// once (`onDropped`) and keeps its refusal; the lock settling is the
		// backstop.
		await Promise.race([ownRun, settled]);
		if (ownRunFailed) throw ownRunFailed.error;
	};

	// The modem this save was admitted for, and the lease below is held for.
	// A poll ahead of it in the lock can find the index renumbered and register
	// another modem there; the save must not go on to that modem's profile.
	const admittedRegistration = modemRegistrationToken(modemId);
	const admittedKey = modemStableKeyForId(modemId);

	const runRadioConfig = async (): Promise<void> => {
		if (
			modemRegistrationToken(modemId) !== admittedRegistration ||
			modemStableKeyForId(modemId) !== admittedKey
		) {
			// A save that named its modem is told why: another one is there now.
			state.outcome = {
				ok: false,
				reason: namesAnotherModem(input, modemId)
					? "modem_replaced"
					: "unconfigured_modem",
			};
			return;
		}
		// Read while the lock still holds the admitted modem at this index: once
		// it is released a poll can register another modem here before the
		// policy below is filed.
		state.policyOwner = usagePolicyOwner(input.device);
		state.outcome = await applyModemConfig(
			{
				device: modemId,
				network_type: input.network_type,
				roaming,
				network,
				autoconfig,
				apn: input.apn,
				username: input.username,
				password: input.password,
			},
			undefined,
			receivedAt,
		);

		if (shouldMockModems()) {
			const applied = normalizeModemConnectionFields(input, true);
			setMockModemConfig(input.device, {
				apn: applied.apn,
				network_type_active: input.network_type,
				roaming: applied.roaming,
			});

			const modem = getModem(modemId);
			if (modem) {
				modem.network_type.active = input.network_type;
				if (modem.config) {
					Object.assign(modem.config, applied);
				}
				broadcastModems({ [modemId]: true });
			}
			state.outcome = { ok: true, reconnected: false };
			state.applied = {
				device: input.device,
				network_type: input.network_type,
				...applied,
			};
		} else if (state.outcome.ok) {
			const modem = getModem(modemId);
			if (modem?.config && modem.network_type.active !== null) {
				const { conn: _conn, ...applied } = modem.config;
				// Snapshot while locked: later saves must not rewrite this receipt.
				state.applied = {
					device: String(modemId),
					network_type: modem.network_type.active,
					...applied,
				};
			}
			// The row the clients hold is from before the save and can still
			// say "connected". The dialog takes its notice about this save away
			// once the row has shown the modem down and then up, so after a
			// dial that did not end connected the row is read now and sent,
			// the way a poll would. Left to the next poll, a modem that
			// connects before it would never be seen down. This comes after
			// the receipt above: the read also replaces the network type the
			// receipt names. A read that fails leaves the row and the answer as
			// they are, and is not counted towards "not responding": it gets
			// less time than a poll's, right after a dial, and that label
			// switches the modem's Configure control off.
			if (state.outcome.disconnected || state.outcome.attachApn === "failed") {
				await refreshModemStatus(modemId, {
					timeoutMs: ROW_AFTER_FAILED_DIAL_READ_MS,
					failureCounts: false,
				}).catch(() => undefined);
				broadcastModems({});
			}
		}
	};

	const before = getModem(modemId)?.config;
	const guarded = await withJournaledModemMutation(
		admittedKey,
		"modem-config",
		{
			apn: before?.apn ?? "",
			username: before?.username ?? "",
			roaming: before?.roaming ?? false,
			network: before?.network ?? "",
			autoconfig: before?.autoconfig ?? false,
			network_type: getModem(modemId)?.network_type.active ?? "",
		},
		async () => {
			await applyRadioConfig();
			// EVERY typed refusal from `applyModemConfig` describes a write that
			// did NOT land — the profile write is verified and the bearer
			// tear-down is gated on a real change — so the pre-state is still
			// current and the armed entry is cancelled rather than left blocking
			// the device. Only a THROW leaves a state nobody can name, and the
			// journaled wrapper marks that `failed` on its own.
			return { confirmed: true, value: undefined };
		},
	);
	if (!guarded.ok) {
		return { success: false, error: guarded.refusal };
	}

	if (!state.outcome.ok) {
		return { success: false, error: state.outcome.reason };
	}
	if (state.applied === undefined || state.policyOwner === undefined) {
		return { success: false, error: "write_failed" };
	}

	// The usage policy is LOCAL durable state, not a modem write, so it is
	// applied outside the modem lock and only after the radio config landed —
	// a save that failed at the radio must not leave a meter bound half-changed.
	// It goes to the modem the radio write was for, read under the lock, not to
	// whatever is registered at the index by now.
	const policy = await applyUsagePolicyChange(input, state.policyOwner);
	if (!policy.ok) {
		return { success: false, error: policy.reason };
	}

	return {
		success: true,
		reconnected: state.outcome.reconnected,
		// The modem is restarting to apply its network type: no echo will confirm
		// this save, and `applied` still names the type it had before.
		...(state.outcome.restarting ? { restarting: true } : {}),
		// The save landed and the dial after it did not: the dialog says so
		// instead of closing on a modem that is off the network.
		...(state.outcome.disconnected ? { disconnected: true } : {}),
		// The FM350's attach profile was written, or writing it failed: the
		// dialog says the second in a line of its own.
		...(state.outcome.attachApn ? { attachApn: state.outcome.attachApn } : {}),
		applied: {
			...state.applied,
			...(policy.policy.cycleDay !== undefined
				? { data_usage_cycle_day: policy.policy.cycleDay }
				: {}),
			...(policy.policy.thresholdBytes !== undefined
				? { data_usage_threshold_bytes: policy.policy.thresholdBytes }
				: {}),
		},
	};
}

/**
 * Whether the save names a modem other than the one registered at its index.
 * Only what the request names is compared: a client that sends no identity is
 * judged by the checks it always had, and a row that has not resolved its
 * `stable_key` yet is not refused for that alone.
 */
function namesAnotherModem(input: ModemConfigInput, modemId: number): boolean {
	if (
		input.registration_id !== undefined &&
		input.registration_id !== modemRegistrationId(modemId)
	)
		return true;
	if (input.stable_key === undefined) return false;
	const current = modemStableKeyForId(modemId);
	return current !== undefined && current !== input.stable_key;
}

/**
 * Whether the save comes from a row that was not registered yet. Such a row
 * already names the modem's port path but no registration, and carries no
 * stored settings. A client that names neither is not judged by this.
 */
function openedBeforeRegistration(
	input: ModemConfigInput,
	modemId: number,
): boolean {
	return (
		input.stable_key !== undefined &&
		input.registration_id === undefined &&
		modemRegistrationId(modemId) !== undefined
	);
}

type UsagePolicyOwner = {
	legacyId: string;
	stableKey: string | undefined;
	deviceKey: string | undefined;
};

/** Whose usage policy a save at this index files, read from the row now there. */
function usagePolicyOwner(device: string): UsagePolicyOwner {
	const ifname = getModem(Number(device))?.ifname;
	const idPath = ifname !== undefined ? getModemIdPath(ifname) : undefined;
	return {
		legacyId: device,
		stableKey: deriveModemStableKey(idPath),
		deviceKey: ifname !== undefined ? modemDeviceLinkId(ifname) : undefined,
	};
}

/**
 * Persist the request's usage-policy fields, if it carries any.
 *
 * A request that mentions NEITHER field touches nothing and reports the policy
 * already on file — an APN-only save must not require the caller to restate a
 * meter bound it has no opinion about, and must not be refused on a device whose
 * pinned `@ceralive/modem-control` cannot write one.
 */
async function applyUsagePolicyChange(
	input: {
		data_usage_cycle_day?: number | null | undefined;
		data_usage_threshold_bytes?: number | null | undefined;
	},
	owner: UsagePolicyOwner,
): Promise<
	| { ok: true; policy: ModemUsagePolicy }
	| { ok: false; reason: ModemConfigRefusal }
> {
	const touchesPolicy =
		input.data_usage_cycle_day !== undefined ||
		input.data_usage_threshold_bytes !== undefined;
	if (!touchesPolicy) {
		return { ok: true, policy: readUsagePolicy(owner) ?? {} };
	}
	const written = await writeModemUsagePolicy(owner, {
		...(input.data_usage_cycle_day !== undefined
			? { cycleDay: input.data_usage_cycle_day }
			: {}),
		...(input.data_usage_threshold_bytes !== undefined
			? { thresholdBytes: input.data_usage_threshold_bytes }
			: {}),
	});
	if (!written.ok) {
		return { ok: false, reason: written.reason };
	}
	broadcastModems();
	return { ok: true, policy: written.policy };
}
