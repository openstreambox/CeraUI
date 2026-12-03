<!--
  LinkStandbyBadge.svelte: "Standby" for a bonded link the sender counts as
  connected but keeps in reserve while other links carry the stream.

  The caller decides from `$lib/streaming/link-standby`. It replaces a rate that
  would read "0 kbps" (keepalives and ACKs only) and the stale greying, both of
  which made a ready link look dead. The shared neutral Badge: nothing is wrong.
  The card's "?" (network.view.linkReadingsBody) explains it.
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
