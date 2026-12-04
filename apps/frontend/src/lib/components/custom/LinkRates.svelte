<!--
  LinkRates.svelte: a bonded link's two measured upload rates, side by side.

  "All traffic" is the interface's own rate from the kernel counters:
  everything the link sends, the stream included, and also devices on the
  hotspot or a relay. Beside it, "Stream" is the sender's measured rate for
  the stream on that link, or Standby when the sender keeps the link in
  reserve. Nothing is derived from the two: they are sampled at different
  points and over different intervals. Without a stream, the interface rate
  stands alone, so a box that only relays or shares its links shows what its
  links carry. Without a measured interface rate the badge shows a dash, never
  the stream-gated value or a forced zero.
-->
<script lang="ts">
import { m } from '@ceraui/i18n/svelte';

import Badge from '$lib/components/custom/Badge.svelte';
import LinkStandbyBadge from '$lib/components/custom/LinkStandbyBadge.svelte';
import { linkUpKbps } from '$lib/helpers/bond-bandwidth';
import type { LinkSignal } from '$lib/types/hud';
import { cn } from '$lib/utils';

interface Props {
	link: Pick<LinkSignal, 'id' | 'isStale' | 'isStandby' | 'streamKbps' | 'rateTxKbps'>;
	class?: string;
}

const { link, class: className = undefined }: Props = $props();
</script>

<span class={cn('flex shrink-0 items-end gap-2.5', className)} data-testid="link-rates" data-iface={link.id}>
	<span class="flex flex-col items-end gap-0.5" data-testid="link-all-traffic">
		<span class="text-muted-foreground text-[10px] leading-none tracking-wide uppercase">
			{m["network.view.totalBandwidth"]()}
		</span>
		<Badge variant="speed" class="min-w-[9ch] shrink-0 justify-end" kbps={linkUpKbps(link)} stale={link.isStale} />
	</span>
	{#if link.isStandby}
		<LinkStandbyBadge class="min-w-[9ch] justify-center" iface={link.id} />
	{:else if link.streamKbps !== undefined}
		<span class="flex flex-col items-end gap-0.5" data-testid="link-stream">
			<span class="text-muted-foreground text-[10px] leading-none tracking-wide uppercase">
				{m["network.view.stream"]()}
			</span>
			<Badge variant="speed" class="min-w-[9ch] shrink-0 justify-end" kbps={link.streamKbps} stale={link.isStale} />
		</span>
	{/if}
</span>
