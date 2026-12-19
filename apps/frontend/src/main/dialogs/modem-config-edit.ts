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
