<!--
  LinkStandbyBadge.svelte: "Standby" for a bonded link the sender counts as
  connected but keeps in reserve while other links carry the stream.

  The caller decides from `$lib/streaming/link-standby`. It replaces a rate that
  would read "0 kbps" (keepalives and ACKs only) and the stale greying, both of
  which made a ready link look dead. Muted, never a warning: nothing is wrong.
-->
<script lang="ts">
import { m } from '@ceraui/i18n/svelte';

import { cn } from '$lib/utils';

interface Props {
	iface?: string;
	class?: string;
}

const { iface = undefined, class: className = undefined }: Props = $props();
</script>

<span
	data-testid="link-standby"
	data-iface={iface}
	title={m["network.view.linkReadingsBody"]()}
	class={cn(
		'bg-secondary/60 text-muted-foreground inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-xs whitespace-nowrap',
		className,
	)}
>
	<span aria-hidden="true" class="bg-muted-foreground size-1.5 shrink-0 rounded-full"></span>
	{m["network.view.standby"]()}
</span>
