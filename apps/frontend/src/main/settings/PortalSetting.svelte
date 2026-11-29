<!--
  PortalSetting.svelte — the experimental Wi-Fi sign-in opt-in.

  Opens from its Settings row as its own dialog, so an experimental switch does
  not take a block of the Settings page. The sign-in itself lives on the Network
  page (CaptivePortal.svelte) and appears there only while this is on.

  The switch shows the saved value from the config broadcast and nothing else,
  the same value the Settings row reads. The backend broadcasts a save before it
  replies, so a successful save has already moved the switch when the call
  returns, and a later save from another client can never leave the two apart.
-->
<script lang="ts">
import { m } from '@ceraui/i18n/svelte';
import { Wifi } from '@lucide/svelte';

import AsyncSwitch from '$lib/components/custom/async-switch.svelte';
import AppDialog from '$lib/components/dialogs/AppDialog.svelte';
import { Button } from '$lib/components/ui/button';
import { rpc } from '$lib/rpc/client';
import { getConfig } from '$lib/rpc/subscriptions.svelte';

interface Props {
	open?: boolean;
}

let { open = $bindable(false) }: Props = $props();

let error = $state(false);
let busy = $state(false);
let requested = $state(false);
let region = $state<HTMLElement | null>(null);
const enabled = $derived(getConfig()?.captive_portal_enabled === true);

async function change(next: boolean) {
	if (busy) return;
	// The switch (or Retry) is disabled while the save runs, and a disabled
	// control drops focus to the page, outside the dialog. Hold it on the
	// dialog body meanwhile and hand it back to the switch afterwards.
	const hadFocus = region?.contains(document.activeElement) === true;
	if (hadFocus) region?.focus({ preventScroll: true });
	busy = true;
	requested = next;
	error = false;
	try {
		await rpc.wifi.portal({ action: 'configure', enabled: next });
	} catch {
		error = true;
	} finally {
		busy = false;
	}
	// AsyncSwitch re-enables only after this handler has returned, so hand focus
	// back once that has rendered: after the current microtasks, not before.
	if (hadFocus) setTimeout(returnFocus, 0);
}

function returnFocus() {
	// Only into a dialog that is still open, and only if the body still holds the
	// focus it was given: a closing sheet or a user who moved on keeps theirs.
	if (!open || document.activeElement !== region) return;
	region?.querySelector<HTMLElement>('[role="switch"]:not([disabled])')?.focus({ preventScroll: true });
}
</script>

<AppDialog bind:open hideFooter icon={Wifi} title={m['settings.portal.experimentalTitle']()} touchRegion>
	<div bind:this={region} class="space-y-3 outline-none" data-testid="portal-setting" tabindex="-1">
		<div class="flex items-center justify-between gap-4 rounded-lg border px-4 py-3">
			<p class="text-muted-foreground min-w-0 text-sm">{m['settings.portal.experimentalDescription']()}</p>
			<AsyncSwitch
				aria-label={m['settings.portal.experimentalTitle']()}
				checked={enabled}
				data-testid="portal-enable-switch"
				disabled={busy}
				onCheckedChange={change}
			/>
		</div>
		{#if error}
			<div class="flex flex-wrap items-center justify-between gap-3">
				<p class="text-destructive text-sm" role="status">{m['settings.portal.experimentalSaveError']()}</p>
				<Button disabled={busy} onclick={() => change(requested)} size="sm" variant="outline"
					>{m['errorBoundary.retry']()}</Button
				>
			</div>
		{/if}
	</div>
</AppDialog>
