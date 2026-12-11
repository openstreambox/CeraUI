/**
 * A device refusal of an update action, said on the page as well as in the
 * dialog's band.
 *
 * The band (`ActionOutcomeBand.svelte`) lives inside the Updates dialog, so a
 * refusal of "Check system and packages" read as nothing happening to anyone
 * looking at the rest of the page. The toast carries the same two lines as
 * the band: "Not started" and the reason's own sentence.
 */

import { m, resolveMessageKey } from "@ceraui/i18n/svelte";
import { toast } from "svelte-sonner";

import { actionRefusalKey } from "./update-view";

export function announceActionRefusal(reason: string | undefined): void {
	toast.warning(m["settings.updates.refusal.title"](), {
		description: resolveMessageKey(actionRefusalKey(reason)),
	});
}
