<script lang="ts">
/**
 * The Live banner after every link was lost (docs/agents/live-screen.md).
 *
 * While the device reconnects it counts down the time left from the moment the
 * status arrived (the device's clock never meets the browser's) and offers
 * "Keep trying", which gives another full window, and says what it waits for:
 * a network link, or video on the network input the stream reads. After the
 * window ran out it says what was missing (no link, nothing arriving on that
 * input, or a start that failed), and promises the stream back only while the
 * device says it resumes on its own: when the camera returns, or when a link
 * does if the device is set to wait for one. "Keep trying" is offered again; Stop stays
 * in the Live bar in both states and always wins. It never says "not live" or "offline":
 * the receiver shows its BRB scene while the box reconnects.
 *
 * A window that began with a Start (`first_start`) had no stream before it:
 * the box waits for video to start, nothing reconnects and no viewer waits.
 * The same band then says so, with the same countdown and "Keep trying".
 */
import { m } from '@ceraui/i18n/svelte';
import type { StreamReconnectStatus } from '@ceraui/rpc/schemas';
import { RefreshCw, TriangleAlert } from '@lucide/svelte';

import { Button } from '$lib/components/ui/button';
import { keepReconnecting } from '../notifications/notification-presentation';

interface Props {
	reconnect: StreamReconnectStatus;
	/** Tests only: the clock the countdown reads. */
	now?: () => number;
}

const { reconnect, now = Date.now }: Props = $props();

let deadline = $state(0);
let clock = $state(0);
let busy = $state(false);

// A fresh status (a new window, "Keep trying", or a full snapshot) resets the
// countdown from its own `remaining_ms`.
$effect.pre(() => {
	if (reconnect.state !== 'reconnecting') return;
	// A new token is a new window run (Keep trying), even at the same time left.
	void reconnect.token;
	const remaining = reconnect.remaining_ms;
	const start = now();
	deadline = start + remaining;
	clock = start;
});

$effect(() => {
	if (reconnect.state !== 'reconnecting') return;
	const timer = setInterval(() => {
		clock = now();
	}, 1000);
	return () => clearInterval(timer);
});

const left = $derived.by(() => {
	const seconds = Math.max(0, Math.ceil((deadline - clock) / 1000));
	return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
});

// The network input the window names, as the source list names it. A status
// without one names none.
const inputLabel = $derived(reconnect.input === 'srt' ? 'SRT' : reconnect.input === 'rtmp' ? 'RTMP' : undefined);
const firstStart = $derived(reconnect.first_start === true);

const title = $derived.by(() => {
	if (reconnect.state === 'reconnecting') {
		if (!firstStart) return m['live.reconnectingTitle']();
		return inputLabel !== undefined ? m['live.startWaitTitle']() : m['live.startRetryTitle']();
	}
	if (reconnect.reason === 'no_link') return firstStart ? m['live.startWaitExpiredNoLink']() : m['live.reconnectExpiredNoLink']();
	if (reconnect.reason === 'no_input' && inputLabel !== undefined)
		return firstStart
			? m['live.startWaitExpiredNoInput']({ protocol: inputLabel })
			: m['live.reconnectExpiredNoInput']({ protocol: inputLabel });
	return firstStart ? m['live.startWaitExpiredStartFailed']() : m['live.reconnectExpiredStartFailed']();
});

const body = $derived.by(() => {
	if (reconnect.state === 'reconnecting') {
		if (inputLabel !== undefined)
			return firstStart
				? m['live.startWaitInputBody']({ protocol: inputLabel })
				: m['live.reconnectingInputBody']({ protocol: inputLabel });
		return firstStart ? m['live.startRetryBody']() : m['live.reconnectingBody']();
	}
	// After no link came back, the device may wait for one (a device setting).
	if (reconnect.reason === 'no_link' && reconnect.resumes === true && !firstStart)
		return m['live.reconnectExpiredNoLinkBody']();
	if (reconnect.reason !== 'no_input' || inputLabel === undefined)
		return firstStart ? m['live.startWaitExpiredBody']() : m['live.reconnectExpiredBody']();
	if (reconnect.resumes === true)
		return firstStart ? m['live.startWaitExpiredNoInputBody']() : m['live.reconnectExpiredNoInputBody']();
	return firstStart ? m['live.startWaitExpiredNoInputEndedBody']() : m['live.reconnectExpiredNoInputEndedBody']();
});

async function keepTrying() {
	if (busy) return;
	busy = true;
	try {
		await keepReconnecting(reconnect.token);
	} finally {
		busy = false;
	}
}

const BAND_CLASS = 'border-status-warning/50 bg-status-warning/10 flex items-start gap-3 rounded-lg border p-3';
const ICON_CLASS = 'text-status-warning mt-0.5 size-4 shrink-0';
</script>

<div
	class={BAND_CLASS}
	data-testid="live-reconnect-banner"
	data-state={reconnect.state}
	data-first-start={firstStart ? 'true' : undefined}
	role="status"
>
	{#if reconnect.state === 'reconnecting'}
		<RefreshCw aria-hidden={true} class="{ICON_CLASS} motion-safe:animate-spin" />
	{:else}
		<TriangleAlert aria-hidden={true} class={ICON_CLASS} />
	{/if}
	<div class="min-w-0 flex-1 space-y-2">
		<div class="space-y-0.5">
			{#if reconnect.state === 'reconnecting'}
				<p class="text-status-warning text-sm font-medium">
					{title}
					<span aria-hidden="true">·</span>
					<span class="tabular-nums" data-testid="live-reconnect-left">{m['live.reconnectingLeft']({ time: left })}</span>
				</p>
			{:else}
				<p class="text-status-warning text-sm font-medium">{title}</p>
			{/if}
			<p class="text-muted-foreground text-xs">{body}</p>
		</div>
		<Button size="sm" variant="outline" disabled={busy} data-testid="live-reconnect-keep-trying" onclick={keepTrying}>
			{m['notifications.keepTrying']()}
		</Button>
	</div>
</div>
