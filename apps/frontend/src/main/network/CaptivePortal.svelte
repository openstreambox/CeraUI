<!--
  CaptivePortal.svelte — signs the box in to this Wi-Fi from the device in hand.

  A hotel or café lets in each device separately, so a sign-in on somebody's own
  device does not count for the box. This piece sits in the Wi-Fi's own row and
  is there only while that Wi-Fi answers with a sign-in page: it needs no
  setting and no place of its own.

  The page opens the shortest way this device allows (docs/CAPTIVE-PORTAL.md):
  - An app that can open a page through a proxy gets the proxy and shows the
    page itself.
  - A browser on the box's own Wi-Fi opens it in a new tab, or in place where
    another app shows the dashboard and has no tabs; for that long the box sends
    this device's web traffic through the venue.
  - A browser that reaches the box another way is offered the proxy to set by
    hand, because no web page can set one.
-->
<script lang="ts">
import { m } from '@ceraui/i18n/svelte';
import type { PortalWindowInput, PortalWindowStatus } from '@ceraui/rpc/schemas';
import { LogIn } from '@lucide/svelte';
import { untrack } from 'svelte';

import { Button } from '$lib/components/ui/button';
import { rpc } from '$lib/rpc/client';
import { NotSentError } from '$lib/rpc/rpc-error';

interface Props {
	/** The radio's record key, handed back as it was published. */
	device: string;
	incarnation: string;
	/** The joined Wi-Fi's saved profile. A sign-in to another one is not this row's. */
	conn: string;
	/** This Wi-Fi answers with a sign-in page. */
	captive: boolean;
	/** Every link is down or waits for a sign-in, so the box is not online. */
	offline: boolean;
}

const { device, incarnation, conn, captive, offline }: Props = $props();

/** Any plain page will do: the venue answers it with its own. */
const ANY_PAGE = 'http://www.gstatic.com/generate_204';

type SignInApp = { postMessage(message: string): void };
const host = window as Window & {
	webkit?: { messageHandlers?: Record<string, SignInApp | undefined> };
	captivePortalSignIn?: SignInApp;
};
const app = host.webkit?.messageHandlers?.['captivePortalSignIn'] ?? host.captivePortalSignIn;

let last = $state.raw<PortalWindowStatus>({ phase: 'idle' });
let acting = $state<PortalWindowInput['action'] | undefined>();
let cancelled = $state(false);
let offerProxy = $state(false);
let error = $state('');
let endsAt = $state(0);
// An answer to a question asked before an action says nothing about its result.
let turn = 0;

const mine = $derived<PortalWindowStatus>(
	last.conn === undefined || last.conn === conn ? last : { phase: 'idle' },
);
const watching = $derived(captive || mine.phase !== 'idle');
const page = $derived(mine.page ?? ANY_PAGE);
const ends = $derived(
	endsAt === 0
		? undefined
		: new Date(endsAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }),
);
const view = $derived.by(() => {
	if (acting === 'start') return 'opening';
	if (acting === 'finish') return 'checking';
	switch (mine.phase) {
		case 'signing_in':
		case 'checking':
			return mine.phase;
		case 'cleanup_unknown':
			return 'closing';
		case 'web_available':
			if (mine.relay === false) return 'noRelay';
			return captive ? 'available' : undefined;
		default:
			if (!captive) return undefined;
			if (cancelled) return 'needed';
			if (mine.phase === 'needs_sign_in') return 'closed';
			// The reason for a refused press can be this same sentence.
			return mine.phase === 'unconfirmed' && !error ? 'unavailable' : 'needed';
	}
});

const REFUSALS = [
	'ipv4_required',
	'not_captive',
	'wifi_changed',
	'identity_unavailable',
	'cleanup_required',
	'not_on_box_wifi',
	'busy_other_phone',
	'wifi_unavailable',
] as const;

function reasonFor(cause: unknown): string {
	if (cause instanceof NotSentError && cause.reason === 'reconnected') {
		return m['network.portal.reconnected']();
	}
	const message = cause instanceof Error ? cause.message : '';
	const code =
		message === 'proxy_only'
			? 'not_on_box_wifi'
			: REFUSALS.find((refusal) => refusal === message);
	return code ? m[`network.portal.${code}`]() : m['network.portal.unavailable']();
}

function receive(status: PortalWindowStatus): void {
	if (status.phase === 'signing_in' && mine.phase !== 'signing_in') {
		// Its Start did work, only the reply got lost.
		error = '';
		offerProxy = false;
	}
	last = status;
	const at = status.secondsLeft ? Date.now() + status.secondsLeft * 1000 : 0;
	// Whole seconds must not make the shown minute flicker.
	if (Math.abs(at - endsAt) > 5000) endsAt = at;
}

async function poll(): Promise<void> {
	if (acting) return;
	const asked = turn;
	try {
		const status = await rpc.wifi.portal({ action: 'status' });
		if (asked === turn) receive(status);
	} catch {
		// The next question tells.
	}
}

async function act(input: PortalWindowInput): Promise<PortalWindowStatus | undefined> {
	acting = input.action;
	turn += 1;
	error = '';
	offerProxy = false;
	try {
		const status = await rpc.wifi.portal(input);
		receive(status);
		return status;
	} catch (cause) {
		error = reasonFor(cause);
		offerProxy = cause instanceof Error && cause.message === 'proxy_only';
		return undefined;
	} finally {
		acting = undefined;
	}
}

/** Opened inside the press, or the browser blocks it. */
function openTab(): Window | null {
	const tab = window.open('about:blank', '_blank');
	if (!tab) return null;
	// The venue's page must not reach back into the dashboard.
	tab.opener = null;
	const { document: blank } = tab;
	const viewport = blank.createElement('meta');
	viewport.name = 'viewport';
	viewport.content = 'width=device-width';
	blank.head.append(viewport);
	blank.title = m['network.portal.title']();
	blank.documentElement.style.colorScheme = 'light dark';
	blank.body.style.font = '1rem system-ui, sans-serif';
	blank.body.textContent = m['network.portal.opening']();
	return tab;
}

/** An app's web view may have no tabs. A link to a new one would do nothing there. */
function show(tab: Window | null, url: string): void {
	if (tab) tab.location.href = url;
	else window.open(url, '_self');
}

function openInApp(status: PortalWindowStatus): void {
	app?.postMessage(
		JSON.stringify({
			...status.proxy,
			page: status.page ?? ANY_PAGE,
			secondsLeft: status.secondsLeft,
		}),
	);
}

async function start(path: PortalWindowInput['path'] = app ? 'proxy' : undefined): Promise<void> {
	cancelled = false;
	last = { phase: 'idle' };
	const tab = path === undefined ? openTab() : null;
	const status = await act({
		action: 'start',
		radio: Number(device),
		incarnation,
		...(path ? { path } : {}),
	});
	if (status?.phase !== 'signing_in') tab?.close();
	else if (path) openInApp(status);
	else show(tab, status.page ?? ANY_PAGE);
}

async function end(): Promise<void> {
	cancelled = true;
	await act({ action: 'finish' });
}

// Asks once in any case: the venue's page may have stood in for this one while
// the sign-in ended. Then goes on while there is a sign-in page or an outcome,
// also because the reply to a Start can get lost.
$effect(() => {
	untrack(() => void poll());
	if (!watching) {
		error = '';
		offerProxy = false;
		return;
	}
	const timer = setInterval(() => void poll(), 3000);
	return () => clearInterval(timer);
});
</script>

{#snippet button(label: string, onclick: () => void, testid: string)}
	<Button
		class="h-8 min-h-[var(--touch-target-min)] px-2.5"
		data-testid={testid}
		disabled={acting !== undefined}
		{onclick}
		size="sm"
		variant="secondary"
	>
		{label}
	</Button>
{/snippet}

{#if view}
	<div
		class="border-status-info/30 bg-status-info/10 flex items-start gap-2 rounded-lg border px-2.5 py-1.5"
		data-testid="wifi-sign-in-{device}"
		data-view={view}
	>
		<LogIn aria-hidden="true" class="text-status-info mt-0.5 size-3.5 shrink-0" />
		<div class="min-w-0 space-y-1.5">
			<div class="text-muted-foreground space-y-1 text-xs" role="status">
				{#if view === 'needed'}
					<p>
						{offline ? m['network.portal.neededOffline']() : m['network.portal.needed']()}
					</p>
				{:else if view === 'signing_in'}
					<p>{m['network.portal.waiting']()}</p>
				{:else}
					<p>{m[`network.portal.${view}`]()}</p>
				{/if}
				{#if error}
					<p class="text-foreground" data-testid="wifi-sign-in-error">{error}</p>
				{/if}
			</div>

			{#if view === 'signing_in'}
				<div class="text-muted-foreground space-y-1 text-xs">
					{#if !mine.proxy}
						{#if ends}<p>{m['network.portal.detour']({ time: ends })}</p>{/if}
						<p>{m['network.portal.privacyHint']()}</p>
					{:else}
						{#if !app}
							<p>{m['network.portal.proxyIntro']()}</p>
							<dl
								class="text-foreground grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 select-text"
								data-testid="wifi-sign-in-proxy"
							>
								{#each [
									[m['settings.dialogs.address'](), mine.proxy.host],
									[m['general.port'](), mine.proxy.port],
									[m['network.modem.username'](), mine.proxy.username],
									[m['network.modem.password'](), mine.proxy.password],
								] as [label, value] (label)}
									<dt class="text-muted-foreground">{label}</dt>
									<dd class="font-mono break-all" dir="ltr">{value}</dd>
								{/each}
							</dl>
							<p>{m['network.portal.proxyOpen']()}</p>
							<p class="text-foreground font-mono break-all select-text" dir="ltr">{page}</p>
						{/if}
						{#if ends}<p>{m['network.portal.expires']({ time: ends })}</p>{/if}
					{/if}
				</div>
			{:else if view === 'closing' && ends}
				<p class="text-muted-foreground text-xs">{m['network.portal.expires']({ time: ends })}</p>
			{/if}

			<div class="flex flex-wrap gap-1.5 empty:hidden">
				{#if view === 'needed' || view === 'closed' || view === 'unavailable'}
					{@render button(m['network.portal.title'](), () => void start(), 'wifi-sign-in-start')}
					{#if offerProxy}
						{@render button(
							m['network.portal.useProxy'](),
							() => void start('proxy'),
							'wifi-sign-in-use-proxy',
						)}
					{/if}
				{:else if view === 'signing_in'}
					{#if app || !mine.proxy}
						{@render button(
							m['network.portal.open'](),
							() => (mine.proxy ? openInApp(mine) : show(openTab(), page)),
							'wifi-sign-in-open',
						)}
					{/if}
					{@render button(m['network.portal.cancel'](), () => void end(), 'wifi-sign-in-cancel')}
				{:else if view === 'closing'}
					{@render button(
						m['network.portal.retryClose'](),
						() => void end(),
						'wifi-sign-in-close',
					)}
				{/if}
			</div>
		</div>
	</div>
{/if}
