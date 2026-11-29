<!--
  PortalSetting.svelte — the experimental Wi-Fi sign-in opt-in.

  Opens from its Settings row as its own dialog, so an experimental switch does
  not take a block of the Settings page. The sign-in itself lives on the Network
  page (CaptivePortal.svelte) and appears there only while this is on.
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
let enabled = $derived(getConfig()?.captive_portal_enabled === true);
async function change(next: boolean) {
	if (busy) return;
	busy = true;
	requested = next;
	error = false;
	try {
		await rpc.wifi.portal({ action: 'configure', enabled: next });
		enabled = next;
	} catch {
		error = true;
	} finally {
		busy = false;
	}
}
</script>

<AppDialog bind:open hideFooter icon={Wifi} title={m['settings.portal.experimentalTitle']()}>
	<div class="space-y-3">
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
