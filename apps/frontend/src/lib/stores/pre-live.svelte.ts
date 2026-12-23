import { t } from "@ceraui/i18n/svelte";
import { statusFieldIsCurrent } from "$lib/rpc/status-field-order";
import {
	getModems,
	getNetif,
	getSources,
	getStatus,
	getWifi,
} from "$lib/rpc/subscriptions.svelte";
import { createDeviceNames } from "$lib/streaming/device-names";
import { createLinkNotes } from "$lib/streaming/link-notes";
import { audioSourceLabel } from "$lib/streaming/sourceSummary";
import { getLinkNames } from "./link-names.svelte";

// Module state, so a visit to another screen does not lose what was there.
const links = createLinkNotes();
let forgotten = $state(0);
const linkNotes = $derived.by(() => {
	void forgotten;
	return links.observe({
		netif: getNetif(true),
		modems: statusFieldIsCurrent("modems") ? getModems() : undefined,
		wifi: statusFieldIsCurrent("wifi") ? getWifi() : undefined,
		label: getLinkNames().label,
	});
});

/** Networks worth a line before going live. */
export function getLinkNotes() {
	return linkNotes;
}

export function goWithoutLink(noteId: string): void {
	links.forget(noteId);
	forgotten += 1;
}

const devices = createDeviceNames();
const knownNames = $derived(
	devices.observe(getSources(), getStatus()?.audio_sources, (source) =>
		audioSourceLabel(source, t),
	),
);

/** Names seen while this page was open: an unplugged device has no row left. */
export function getKnownNames() {
	return knownNames;
}

/** Watch from the start of the page, not from the first visit to Live. */
export function initPreLive(): () => void {
	return $effect.root(() => {
		$effect(() => {
			void linkNotes;
			void knownNames;
		});
	});
}
