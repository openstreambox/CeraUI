/**
 * What an open modem settings dialog holds that the device does not.
 *
 * The page mounts the dialog only while its modem is in the roster. When the
 * modem leaves it (unplugged, reset, or re-announced under a new index by the
 * modem service), the dialog goes with it and has no chance to say what it
 * lost. So the dialog reports this state while it is open, and the page that
 * mounted it speaks for it.
 *
 * - `none`: the form matches what the device last stored.
 * - `unsaved`: an edit nobody has sent. It is lost, and nothing was written.
 * - `saving`: a save whose outcome is not known yet. It may have landed, so
 *   telling the operator it was not saved would be a guess.
 */

import type { ModemConfigSent } from "$lib/rpc/modem-config-echo";
export type ModemConfigEditState = "none" | "unsaved" | "saving";

/**
 * Whether the operator changed any field since the form was seeded. The form is
 * flat and every value in it is a string or a boolean, so a field-by-field
 * identity check is exact.
 */
export function modemConfigFormEdited(
	seed: Readonly<Record<string, unknown>>,
	form: Readonly<Record<string, unknown>>,
): boolean {
	const keys = new Set([...Object.keys(seed), ...Object.keys(form)]);
	for (const key of keys) {
		if (seed[key] !== form[key]) return true;
	}
	return false;
}

/** Folds the dialog's own flags into the one state the page acts on. */
export function modemConfigEditState(input: {
	readonly saveInFlight: boolean;
	readonly edited: boolean;
}): ModemConfigEditState {
	if (input.saveInFlight) return "saving";
	return input.edited ? "unsaved" : "none";
}

/**
 * Which modem a settings dialog was opened for: its registration, minted by the
 * device each time a modem takes an empty roster index, and the port path it
 * sits on. Either may be missing on a device that does not report it.
 */
export interface ModemConfigIdentity {
	readonly registration_id?: string;
	readonly stable_key?: string;
}

/**
 * Whether the modem now at the dialog's index is a different one than the
 * dialog was opened for. Only a value both sides know can tell them apart: an
 * identity the device never sent is not a change. A new registration on the
 * same port path is a replacement too, because the device sees a modem that
 * left and came back, and the settings it holds may not be the ones shown.
 */
export function modemConfigReplaced(
	opened: ModemConfigIdentity,
	current: ModemConfigIdentity,
): boolean {
	if (
		opened.registration_id !== undefined &&
		current.registration_id !== undefined &&
		opened.registration_id !== current.registration_id
	)
		return true;
	return (
		opened.stable_key !== undefined &&
		current.stable_key !== undefined &&
		opened.stable_key !== current.stable_key
	);
}

/** The radio settings of the dialog's form, as a save reads them. */
export interface ModemConfigRadioForm {
	selectedNetwork: string;
	roaming: boolean;
	network: string;
	autoconfig: boolean;
	apn: string;
	username: string;
	password: string;
}

/**
 * The form's baseline once the device has shown that it stored `sent`. A
 * field the form still holds as it was sent becomes the baseline as it is, so
 * it no longer counts as an edit. A field changed after the save was sent is
 * measured against what the device stored, so it still counts. Fields a save
 * does not carry keep their baseline.
 */
export function rebaseModemConfigSeed<T extends ModemConfigRadioForm>(
	seed: Readonly<T>,
	form: Readonly<T>,
	sent: Readonly<ModemConfigSent>,
): T {
	const formNetwork =
		!form.roaming || form.network === "-1" ? "" : form.network;
	return {
		...seed,
		selectedNetwork:
			form.selectedNetwork === sent.network_type
				? form.selectedNetwork
				: sent.network_type,
		roaming: sent.roaming,
		network:
			formNetwork === sent.network
				? form.network
				: sent.network === ""
					? "-1"
					: sent.network,
		autoconfig: sent.autoconfig,
		apn: sent.apn,
		username: sent.username,
		password: sent.password,
	};
}

/**
 * The form once the stored settings arrive in a dialog that opened without
 * them. A modem that was just plugged in is listed before the device has read
 * its settings, so the dialog can open on a form that holds only defaults. A
 * field nobody touched takes the stored value. A field the operator changed
 * stays as they left it and counts as an edit of the stored value.
 */
export function adoptStoredModemConfig<
	T extends Record<keyof T, string | boolean>,
>(seed: Readonly<T>, form: Readonly<T>, stored: Readonly<T>): T {
	const next: T = { ...stored };
	for (const key of Object.keys(stored) as (keyof T)[]) {
		if (form[key] !== seed[key]) next[key] = form[key];
	}
	return next;
}
