<!--
  LinkStandbyBadge.svelte: "Standby" for a bonded link the sender counts as
  connected but keeps in reserve while other links carry the stream.

  The caller decides from `$lib/streaming/link-standby`. It takes the place of
  the stream's rate on the link, which reads near "0 kbps" (the sender's
  keepalives, ACKs and odd probe copies), and of the stale greying, both of
  which made a ready link look dead. The interface's own rate stays beside it
  (`LinkRates`), since devices on the hotspot or a relay can still use the
  link. The shared neutral Badge: nothing is wrong. The card's "?"
  (network.view.linkReadingsBody) explains it.
-->
<script lang="ts">
import { m } from '@ceraui/i18n/svelte';

import Badge from '$lib/components/custom/Badge.svelte';
import { cn } from '$lib/utils';

interface Props {
	iface?: string;
	class?: string;
}

const { iface = undefined, class: className = undefined }: Props = $props();
</script>

<Badge
	variant="neutral"
	data-testid="link-standby"
	data-iface={iface}
	class={cn('shrink-0 whitespace-nowrap', className)}
>
	<span aria-hidden="true" class="size-1.5 shrink-0 rounded-full bg-current"></span>
	{m["network.view.standby"]()}
</Badge>
