<!--
  LinkTelemetry.svelte — per-link srtla_send telemetry (RTT / NAK / share /
  headroom).

  Renders the four values for one bonded link, sourced from the backend's
  `status.linkTelemetry` feed (see link-telemetry.ts). Share is the link's
  measured part of the bytes sent (`$lib/streaming/link-standby`); headroom is
  the sender's `weight_percent`, its score for where it can send next, which is
  high on an idle link and is never the traffic split. Three states:
    • live   — fresh values, a brief phosphor-lime pulse on each change
    • stale  — dimmed values + a stale Badge marker
    • nodata — `entry` is null/absent: every value reads "--", same row height

  The four cells are ALWAYS rendered (placeholder "--" when no data) so the
  card height never shifts between the empty and populated states.
-->
<script lang="ts">
import { m } from '@ceraui/i18n/svelte';
import type { LinkTelemetryEntry } from '@ceraui/rpc/schemas';

import Badge from '$lib/components/custom/Badge.svelte';
import { Skeleton } from '$lib/components/ui/skeleton';
import { cn } from '$lib/utils';

interface Props {
	entry: LinkTelemetryEntry | undefined;
	/** The link's measured share of the bond's bytes, percent; `null` when unknown. */
	share?: number | null;
	/** The telemetry FEED has not arrived yet — render a skeleton, not a "--" flicker. */
	loading?: boolean;
	class?: string;
}

const { entry, share = null, loading = false, class: className = undefined }: Props = $props();

const PLACEHOLDER = '--';

const hasData = $derived(entry != null);
const stale = $derived(entry?.stale === true);

// weight_percent is the sender's normalized score (0-100; 100 only for a lone
// link), and rtt_ms=0 is valid — render every real value as-is, never coerce
// to "--". Share is "--" whenever it is unknown (no rate, stale, silent bond).
const rtt = $derived(hasData ? `${entry?.rtt_ms} ${m["units.ms"]()}` : PLACEHOLDER);
const nak = $derived(hasData ? String(entry?.nak_count) : PLACEHOLDER);
const shareText = $derived(hasData && share !== null ? `${share}%` : PLACEHOLDER);
const headroom = $derived(hasData ? `${entry?.weight_percent}%` : PLACEHOLDER);

// One cell template for all four readings. `known` greys a placeholder.
const cells = $derived([
	{ id: 'rtt', label: m["network.view.rtt"](), value: rtt, known: hasData },
	{ id: 'nak', label: m["network.view.nak"](), value: nak, known: hasData },
	{ id: 'share', label: m["network.view.share"](), value: shareText, known: hasData && share !== null },
	{ id: 'weight', label: m["network.view.headroom"](), value: headroom, known: hasData },
]);
</script>

<dl
	data-testid="link-telemetry"
	data-stale={stale ? 'true' : 'false'}
	data-loading={loading ? 'true' : 'false'}
	aria-busy={loading}
	class={cn(
		'grid grid-cols-4 gap-x-3 gap-y-0.5 transition-opacity',
		stale && 'opacity-50',
		className,
	)}
	aria-label={loading ? m["network.view.telemetryLoading"]() : m["network.view.telemetry"]()}
>
	{#each cells as cell (cell.id)}
		<div class="flex min-w-0 flex-col">
			<dt class="text-muted-foreground text-[10px] uppercase tracking-wide">{cell.label}</dt>
			{#if loading}
				<dd aria-busy="true">
					<Skeleton
						class="mt-0.5 h-3.5 w-10"
						data-testid={cell.id === 'rtt' ? 'link-telemetry-skeleton' : undefined}
					/>
				</dd>
			{:else}
				{#key cell.value}
					<dd
						data-testid={`link-${cell.id}`}
						class={cn('value font-mono text-xs tabular-nums', cell.known ? 'text-foreground' : 'text-muted-foreground')}
					>
						{cell.value}
					</dd>
				{/key}
			{/if}
		</div>
	{/each}

	{#if stale}
		<div class="col-span-4 mt-0.5">
			<Badge variant="stale" data-stale-interface={entry?.iface} />
		</div>
	{/if}
</dl>

<style>
	/* Subtle phosphor-lime flash when a value re-renders (keyed remount). Pure
	   CSS so the e-ink display freeze ([data-display='eink']) stills it. */
	.value {
		animation: telemetry-pulse 0.6s ease-out;
	}

	@keyframes telemetry-pulse {
		from {
			color: var(--primary);
		}
	}

	@media (prefers-reduced-motion: reduce) {
		.value {
			animation: none;
		}
	}
</style>
