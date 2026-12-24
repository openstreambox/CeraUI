<script lang="ts">
import { m } from '@ceraui/i18n/svelte';
import ClockIcon from '@lucide/svelte/icons/clock';

interface Props {
	isStreaming: boolean;
	stopping?: boolean;
	/**
	 * The device cannot confirm whether a stream is running (an unconfirmed
	 * lifecycle with `is_streaming` false), or the page has lost the device. The
	 * "Not streaming" chip would claim the opposite of the band, so it is
	 * withheld; the band is the role=status statement of what is known.
	 */
	unconfirmed?: boolean;
	/**
	 * The page has lost the device, and the last thing it heard was a running
	 * stream. That stream may well run on, so the chip names it as the last known
	 * state, with the clock of a stale reading: neither the live colour nor the
	 * look of "Not streaming".
	 */
	lastKnownLive?: boolean;
	/**
	 * A supervised connection restart is between its Stop and its Start. The
	 * operator stopped nothing, so the chip says the connection is restarting
	 * instead of "Not streaming".
	 */
	restarting?: boolean;
	/**
	 * After every link was lost: still reconnecting, or the window ran out and
	 * nothing retries until the streamer picks "Keep trying" or Stop.
	 */
	reconnect?: 'reconnecting' | 'expired' | null;
	/**
	 * That window began with a Start, and no stream ran before it: the box
	 * waits to start, and for video when `awaitsInput`. Nothing reconnects.
	 */
	firstStart?: boolean;
	awaitsInput?: boolean;
}

const {
	isStreaming,
	stopping = false,
	unconfirmed = false,
	lastKnownLive = false,
	restarting = false,
	reconnect = null,
	firstStart = false,
	awaitsInput = false,
}: Props = $props();

const reconnectChip = $derived(
	reconnect === 'reconnecting'
		? firstStart
			? awaitsInput
				? m['live.startWaitChip']()
				: m['live.startRetryChip']()
			: m['live.reconnectingChip']()
		: reconnect === 'expired'
			? firstStart
				? m['live.startWaitExpiredChip']()
				: m['live.reconnectExpiredChip']()
			: m['live.restartingConnection'](),
);
// Below `sm` this chip stands for the whole header, as the comment below says.
const stateChip = $derived((isStreaming && !unconfirmed) || lastKnownLive);
</script>

<!-- Header: stream status + title only (T12 demotion). The server destination now
     lives in the GoLiveCard traffic-light row (T10), so the header no longer hosts
     a server-edit chip. It shows the title and live-state chip.
     The chip never wraps or shrinks: at 390 px a two-line "NOT / STREAMING" pill
     reads as two labels, and it is the state a streamer glances at. Below `sm`
     a shown chip makes the subtitle screen-reader only and the title yields, so
     the chip keeps its whole label in every locale. -->
<header class="flex items-center gap-3" class:short-live={stateChip}>
	{#if isStreaming}
		<span
			class="flex shrink-0 items-center gap-2 whitespace-nowrap rounded-full border px-3 py-1 text-xs font-semibold tracking-wide uppercase"
			style="color: var(--status-live); border-color: color-mix(in oklab, var(--status-live) 40%, transparent); background-color: color-mix(in oklab, var(--status-live) 12%, transparent);"
		>
			<span
				class="h-2 w-2 shrink-0 rounded-full motion-safe:animate-pulse"
				style="background-color: var(--status-live);"
			></span>
			{stopping ? m["live.stopping"]() : m["live.streamingActive"]()}
		</span>
	{:else if lastKnownLive}
		<span
			class="border-status-warning/40 text-foreground flex shrink-0 items-center gap-2 whitespace-nowrap rounded-full border px-3 py-1 text-xs font-semibold tracking-wide uppercase"
			data-testid="live-header-last-known"
		>
			<ClockIcon class="text-status-warning size-3.5 shrink-0" />
			{m["live.lastKnownLive"]()}
		</span>
	{:else if restarting}
		<span
			class="text-muted-foreground flex shrink-0 items-center gap-2 whitespace-nowrap rounded-full border px-3 py-1 text-xs font-semibold tracking-wide uppercase"
			role="status"
			data-testid="live-header-restarting"
		>
			<span class={['bg-status-warning h-2 w-2 shrink-0 rounded-full', reconnect !== 'expired' && 'motion-safe:animate-pulse']}></span>
			{reconnectChip}
		</span>
	{:else if !unconfirmed}
		<span
			class="text-muted-foreground flex shrink-0 items-center gap-2 whitespace-nowrap rounded-full border px-3 py-1 text-xs font-semibold tracking-wide uppercase"
		>
			<span class="bg-muted-foreground/50 h-2 w-2 shrink-0 rounded-full"></span>
			{m["live.notStreaming"]()}
		</span>
	{/if}
	<!-- On a phone the bottom nav already says Live and the subtitle carries no
	     state, so below 640 px the header is the state chip alone; the title stays
	     in the page for screen readers and the heading outline. With no chip nothing
	     competes for the row, so the subtitle stays visible. -->
	<div class="min-w-0">
		<h1 tabindex="-1" class={['text-2xl font-bold tracking-tight', stateChip && 'max-sm:not-focus:sr-only']}>{m["live.title"]()}</h1>
		<p class={['text-muted-foreground text-sm', (isStreaming || lastKnownLive || restarting || !unconfirmed) && 'sr-only sm:not-sr-only']}>{m["live.description"]()}</p>
	</div>
</header>

<style>
	@media (orientation: landscape) and (max-height: 420px) and (width < 1024px) {
		.short-live > div:not(:focus-within) {
			position: absolute;
			width: 1px;
			height: 1px;
			overflow: hidden;
			clip-path: inset(50%);
			white-space: nowrap;
		}
	}

	h1 {
		scroll-margin-block-start: calc(var(--app-header-height, 57px) + var(--offline-bar-height) + var(--top-bands-height) + 0.5rem);
	}
</style>
