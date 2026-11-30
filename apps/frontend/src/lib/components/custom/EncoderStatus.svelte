<script lang="ts">
/**
 * EncoderStatus — routes an encoder-load reading to its renderer.
 *
 * A reading with media blocks normally shows the per-block `MediaLoadHint`
 * table. `encodersOnly` (the Live page) keeps the two-core encoder bars from the
 * legacy view instead, whenever that view is instrumented, and offers the full
 * per-block table one click away in the same Media details dialog. Without an
 * instrumented legacy view it still shows the table, so nothing is hidden.
 */
import { m } from '@ceraui/i18n/svelte';
import { ChevronRight } from '@lucide/svelte';
import type { Snippet } from 'svelte';
import { LazyDialog, lazyDialog } from '$lib/components/dialogs';
import { Button } from '$lib/components/ui/button';
import { getIsConnected } from '$lib/rpc/subscriptions.svelte';
import { acquireHealthClock, getHealthClockTick } from '$lib/stores/device-health-history.svelte';
import { type EncoderLoadReading, isEncoderLoadInstrumented } from '$lib/streaming/encoder-load';
import { isMediaLoadStale } from '$lib/streaming/media-load';
import { cn } from '$lib/utils';
import LegacyEncoderStatus from './LegacyEncoderStatus.svelte';
import MediaLoadHint from './MediaLoadHint.svelte';

interface Props {
	readonly reading: EncoderLoadReading;
	readonly density?: 'panel' | 'inline';
	readonly compact?: boolean;
	readonly headerAside?: Snippet;
	readonly showDecoders?: boolean;
	/** Keep the encoder bars when media blocks exist; the blocks stay in the dialog. */
	readonly encodersOnly?: boolean;
}

const {
	reading,
	density = 'panel',
	compact = false,
	headerAside,
	showDecoders = false,
	encodersOnly = false,
}: Props = $props();
const MediaLoadDialog = lazyDialog(() => import('../../../main/dialogs/MediaLoadDialog.svelte'));
let detailOpen = $state(false);
const hasBlocks = $derived(Boolean(reading.blocks?.length));
const barsOnly = $derived(encodersOnly && hasBlocks && isEncoderLoadInstrumented(reading));
const watching = $derived(hasBlocks || detailOpen);
const stale = $derived(watching && !reading.simulated && (!getIsConnected() || isMediaLoadStale(reading, getHealthClockTick())));
$effect(() => { if (watching) return acquireHealthClock(); });
</script>

{#if barsOnly}
	<!-- The bars come from the legacy view, but the age of the reading is the
	     media snapshot's: an aged or disconnected sample is muted and says so,
	     as the table does. -->
	<div class="min-w-0 space-y-1" data-stale={stale} data-testid="encoder-bars-with-details">
		<!-- Only the graphics dim; every label keeps its contrast. -->
		<div class={cn(stale && '[&_[data-marker=pip]]:opacity-40 [&_[data-marker=rail]]:opacity-40')}>
			<LegacyEncoderStatus {reading} {density} {compact} {headerAside} {showDecoders} />
		</div>
		<div class="flex items-center justify-end gap-3">
			{#if stale}
				<span class="text-muted-foreground text-xs" data-testid="encoder-bars-stale">{m['settings.mediaLoad.stale']()}</span>
			{/if}
			<Button
				variant="ghost"
				size="sm"
				aria-haspopup="dialog"
				onclick={() => { detailOpen = true; }}
				data-testid="open-media-load-dialog"
			>
				{m['settings.mediaLoad.details']()}<ChevronRight class="size-4 rtl:rotate-180" aria-hidden={true} />
			</Button>
		</div>
	</div>
{:else if hasBlocks}
	<MediaLoadHint {reading} {density} {compact} {headerAside} {stale} onDetails={() => { detailOpen = true; }} />
{:else}
	<LegacyEncoderStatus {reading} {density} {compact} {headerAside} {showDecoders} />
{/if}
<LazyDialog dialog={MediaLoadDialog} bind:open={detailOpen} {reading} {stale} />
