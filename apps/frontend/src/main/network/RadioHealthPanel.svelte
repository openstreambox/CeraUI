<!--
  RadioHealthPanel.svelte: read-only radio readout inside a cellular row's
  Details. Status, suggested next steps and observed readings lead the card.
  The card opens a dialog with signal, quality, transmit power, network,
  neighbour history and sources. The row can supply a restart action for a
  "no data" finding. The readout never initiates a restart.
-->
<script lang="ts">
import { getLocale, m } from '@ceraui/i18n/svelte';
import type { RadioHealth, RadioMetric } from '@ceraui/rpc/schemas';
import {
	ArrowRight,
	ChevronDown,
	ChevronRight,
	CircleCheck,
	CircleHelp,
	CircleOff,
	CircleX,
	RadioTower,
	Search,
	SignalHigh,
	SignalLow,
	SignalMedium,
	TriangleAlert,
} from '@lucide/svelte';
import type { Snippet } from 'svelte';

import Badge from '$lib/components/custom/Badge.svelte';
import AppDialog from '$lib/components/dialogs/AppDialog.svelte';
import * as Collapsible from '$lib/components/ui/collapsible';
import { rpc } from '$lib/rpc';
import { cn } from '$lib/utils';

import {
	bandLabel,
	bestSignal,
	formatValue,
	type Grade,
	isObserved,
	type Layer,
	networkType,
	plainSource,
	qualityReadings,
	RADIO_STATUS_TONE,
	type RadioStatusKind,
	type RadioTone,
	radioStatus,
	readingLabel,
	registrationWord,
	secondsToNextReading,
	signalReadings,
	splitSourceReason,
	transmitPower,
} from './radio-health-view';

let {
	radio,
	id,
	network,
	noSim = false,
	connected = false,
	noData = false,
	modemName = (other: string) => m['network.radio.neighbour']({ id: other }),
	restartAction,
	restartSeconds,
}: {
	radio: RadioHealth;
	id: string;
	/** The carrier name, when the row knows it. */
	network?: string | undefined;
	noSim?: boolean;
	/** The row reports a data connection (bearer up). */
	connected?: boolean;
	/** The bearer is up, but the row says that no data gets through it. */
	noData?: boolean;
	/** How the cellular section names another modem's row. */
	modemName?: (id: string) => string;
	/**
	 * The row's Restart modem button, passed only for a model with a qualified
	 * software restart. With it, a "no data" finding suggests restarting instead
	 * of replugging and shows the button under the next step.
	 */
	restartAction?: Snippet | undefined;
	/** How long the restart takes this model, for the next-step wording. */
	restartSeconds?: number | undefined;
} = $props();

const headingId = $derived(`radio-health-${id}`);
let detailsOpen = $state(false);
let sourcesOpen = $state(false);

// A one-second clock, running only while a countdown or the dialog is shown.
let now = $state(Date.now());
$effect(() => {
	if (status !== 'unchecked' && !detailsOpen) return;
	now = Date.now();
	const timer = setInterval(() => {
		now = Date.now();
	}, 1000);
	return () => clearInterval(timer);
});
// The broadcast carries only the latest sample; the dialog asks for the
// retained timeline when it opens and again after each new reading.
let retained = $state<RadioHealth['timeline']>([]);
$effect(() => {
	// An identity change (a SIM or device swap) resets the record to an
	// explicit unknown; never keep showing the previous identity's history.
	if (radio.capturedAt === 0) retained = [];
	if (!detailsOpen) return;
	void radio.capturedAt;
	let cancelled = false;
	rpc.modems
		.getRadioHealth()
		.then((all) => {
			if (!cancelled) retained = all[id]?.timeline ?? [];
		})
		.catch(() => {
			// Keep what the broadcast carries; the history is informational.
		});
	return () => {
		cancelled = true;
	};
});
const timeline = $derived(
	[...new Map([...retained, ...radio.timeline].map((event) => [event.at, event])).values()],
);

const nextIn = $derived(secondsToNextReading(radio.capturedAt, now));
const nextText = $derived(
	nextIn === null
		? m['network.radio.next.unchecked']()
		: nextIn === 0
			? m['network.radio.next.checking']()
			: m['network.radio.next.countdown']({ seconds: String(nextIn) }),
);
const status = $derived<RadioStatusKind>(radioStatus(radio, { noSim, connected }));
const tone = $derived(RADIO_STATUS_TONE[status]);
// Solid token pairs: the tinted status pill measures below 4.5:1 for these
// tones on the panel. Dark red takes the dark page colour for the same reason.
const CHIP_CLASS: Record<RadioTone, string> = {
	success: 'bg-status-success text-status-success-foreground',
	warning: 'bg-status-warning text-status-warning-foreground',
	error: 'bg-status-error text-status-error-foreground dark:text-background',
	neutral: 'bg-status-neutral text-status-neutral-foreground',
};

const STATUS_ICON = {
	ok: CircleCheck,
	registered: RadioTower,
	'sim-account': CircleX,
	'data-path': CircleX,
	disturbed: TriangleAlert,
	'no-sim': CircleOff,
	'not-registered': Search,
	unchecked: CircleHelp,
} satisfies Record<RadioStatusKind, unknown>;
const StatusIcon = $derived(STATUS_ICON[status]);

const chip = $derived(
	{
		ok: m['network.radio.chip.ok'](),
		registered: m['network.radio.chip.registered'](),
		'sim-account': m['network.radio.chip.simRefused'](),
		'data-path': m['network.radio.chip.noData'](),
		disturbed: m['network.radio.chip.interference'](),
		'no-sim': m['network.radio.chip.noSim'](),
		'not-registered': m['network.radio.chip.notRegistered'](),
		unchecked: m['network.radio.chip.unchecked'](),
	}[status],
);

const reg = $derived(registrationWord(radio.registration.value));

// Connected and nothing wrong: the line says the signal in one word, a fact
// beside the status, never a finding of its own.
const signalLine = $derived(
	{
		good: m['network.radio.line.signalGood'](),
		fair: m['network.radio.line.signalFair'](),
		poor: m['network.radio.line.signalPoor'](),
		none: m['network.radio.line.noSignal'](),
	}[bestSignal(radio) ?? 'none'],
);

const line = $derived.by(() => {
	switch (status) {
		case 'ok':
			return signalLine;
		case 'registered':
			return reg === 'sms-only'
				? m['network.radio.line.smsOnly']()
				: connected
					? m['network.radio.line.registeredConnected']()
					: noData
						? m['network.radio.line.data']()
						: m['network.radio.line.registered']();
		case 'sim-account':
			return network
				? m['network.radio.line.sim']({ network })
				: m['network.radio.line.simUnnamed']();
		case 'data-path':
			return m['network.radio.line.data']();
		case 'disturbed':
			return m['network.radio.line.disturbed']({
				neighbour: radio.finding.neighbour
					? modemName(radio.finding.neighbour)
					: m['network.radio.anotherModem'](),
			});
		case 'no-sim':
			return m['network.radio.line.noSim']();
		case 'not-registered':
			return reg === 'searching'
				? m['network.radio.line.searching']()
				: reg === 'denied'
					? m['network.radio.line.denied']()
					: m['network.radio.line.idle']();
		case 'unchecked':
			return radio.capturedAt > 0
				? m['network.radio.line.unchecked']()
				: m['network.radio.line.noReading']();
	}
});

const next = $derived.by(() => {
	switch (status) {
		case 'sim-account':
			return m['network.radio.next.sim']();
		case 'data-path':
			return restartAction && restartSeconds !== undefined
				? m['network.radio.next.restart']({ seconds: String(restartSeconds) })
				: m['network.radio.next.data']();
		case 'disturbed':
			return m['network.radio.next.disturbed']();
		case 'no-sim':
			return m['network.radio.next.noSim']();
		case 'unchecked':
			return nextText;
		default:
			return undefined;
	}
});

const REG_LABEL = $derived<Record<string, string>>({
	home: m['network.radio.reg.home'](),
	roaming: m['network.radio.reg.roaming'](),
	registered: m['network.radio.reg.registered'](),
	'sms-only': m['network.radio.reg.smsOnly'](),
	searching: m['network.radio.reg.searching'](),
	idle: m['network.radio.reg.idle'](),
	denied: m['network.radio.reg.denied'](),
});
const registrationText = $derived(
	radio.registration.value === null
		? null
		: (REG_LABEL[reg] ?? String(radio.registration.value)),
);

const usbShown = $derived(radio.usb.available && radio.usb.events.length > 0);

const networkTypeText = $derived(networkType(radio.layer.value));
const bandText = $derived(bandLabel(radio.band.value));
const networkText = $derived(
	[networkType(radio.layer.value), bandLabel(radio.band.value)]
		.filter((part): part is string => part !== null && part !== '')
		.join(' · ') || null,
);



const signals = $derived(signalReadings(radio));
const qualities = $derived(qualityReadings(radio));
const txPower = $derived(transmitPower(radio));
const SIGNAL_ICON = {
	good: SignalHigh,
	fair: SignalMedium,
	poor: SignalLow,
} satisfies Record<Grade, unknown>;
const GRADE_COLOR: Record<Grade, string> = {
	good: 'text-signal-good',
	fair: 'text-signal-fair',
	poor: 'text-signal-weak',
};
const gradeWord = (grade: Grade) =>
	({
		good: m['network.radio.grade.good'](),
		fair: m['network.radio.grade.fair'](),
		poor: m['network.radio.grade.poor'](),
	})[grade];
const layerName = (tech: Layer) => (tech === 'nr' ? '5G' : tech === 'lte' ? 'LTE' : null);
const hasSignalSection = $derived(signals.length > 0 || qualities.length > 0 || txPower !== null);

const time = (at: number) =>
	at > 0
		? new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
		: null;

const unavailable = $derived(m['network.radio.unavailable']());
const REASON_TEXT = $derived<Record<string, string>>({
	'not-released': m['network.radio.reason.notReleased'](),
	'owned-by-modemmanager': m['network.radio.reason.owned'](),
	'in-use': m['network.radio.reason.inUse'](),
	'not-rm520': m['network.radio.reason.unsupported'](),
	'second-at-interface-absent': m['network.radio.reason.unsupported'](),
	'native-unavailable': m['network.radio.reason.cannotOpen'](),
	'cannot-open': m['network.radio.reason.cannotOpen'](),
	'port-stuck': m['network.radio.reason.noAnswer'](),
	'repeated-timeouts': m['network.radio.reason.noAnswer'](),
	timeout: m['network.radio.reason.noAnswer'](),
	'port-not-quiet': m['network.radio.reason.busy'](),
	'device-changed': m['network.radio.reason.replugged'](),
	'port-failed': m['network.radio.reason.replugged'](),
	'modem-error': m['network.radio.reason.modemError'](),
	'reply-too-long': m['network.radio.reason.tooLong'](),
	'modem-unreadable': m['network.radio.reason.mmUnreadable'](),
});
const reasonText = (token: string) =>
	REASON_TEXT[token] ?? m['network.radio.reason.other']();
// Each row is keyed by its metric id, not its label: two sources can share a
// label (a headerless QMI "unknown.rsrq" and "mm.rsrq" both read "RSRQ"), and
// a duplicate key breaks the list. The fixed rows have keys of their own.
const allRows = $derived<{ key: string; name: string; metric: RadioMetric }[]>([
	{ key: '#registration', name: m['network.radio.registration'](), metric: radio.registration },
	{ key: '#layer', name: m['network.radio.networkType'](), metric: radio.layer },
	{ key: '#band', name: m['network.radio.band'](), metric: radio.band },
	...Object.entries(radio.metrics)
		// An empty generic slot says nothing once a layer reports the same metric.
		.filter(
			([key, metric]) =>
				metric.value !== null ||
				key.includes('.') ||
				!Object.entries(radio.metrics).some(
					([other, reading]) => other.endsWith(`.${key}`) && reading.value !== null,
				),
		)
		.map(([key, metric]) => ({
			key,
			name: key === 'servingCell' ? m['network.radio.servingCell']() : readingLabel(key, metric),
			metric,
		})),
]);
// The locale's own list separators ("، " in Arabic, "、" in Japanese).
const listText = (names: string[]) => {
	try {
		return new Intl.ListFormat(getLocale(), { type: 'unit' }).format(names);
	} catch {
		return names.join(', ');
	}
};
const readingRows = $derived(allRows.filter((row) => isObserved(row.metric)));
const notReported = $derived(
	allRows.filter((row) => !isObserved(row.metric)).map((row) => row.name),
);
// Another modem is listed once something about it was seen: it sends, or its
// band was read. "Unknown · Unavailable" says nothing.
const seenNeighbours = $derived(
	radio.neighbours.filter(
		(neighbour) => neighbour.transmitting === 'yes' || neighbour.band.value !== null,
	),
);

const FINDING_CHIP = $derived<Record<string, string>>({
	'sim-account': m['network.radio.chip.simRefused'](),
	'data-path': m['network.radio.chip.noData'](),
	disturbed: m['network.radio.chip.interference'](),
	unknown: m['network.radio.chip.noFinding'](),
});

type HistoryRow = { at: number; text: string; detail: string };
const history = $derived<HistoryRow[]>(
	[
		...radio.usb.events.map((event) => ({
			at: event.at,
			text:
				event.kind === 'reset'
					? m['network.radio.usbEvent.reset']()
					: m['network.radio.usbEvent.disconnect'](),
			detail: '',
		})),
		...timeline.map((event) => ({
			at: event.at,
			text: FINDING_CHIP[event.finding.kind] ?? event.finding.kind,
			// The evidence tokens stay: they are what supported a finding.
			detail: [
				...(event.observation
					? [
							bandLabel(event.observation.band.value),
							formatValue(event.observation.rsrp),
							formatValue(event.observation.quality),
						]
					: []),
				...event.finding.evidence,
			]
				.filter(Boolean)
				.join(' · '),
		})),
	].sort((a, b) => b.at - a.at),
);
</script>

<section
	aria-labelledby={headingId}
	class="hover:bg-muted/50 relative space-y-2 rounded-lg border p-3 text-xs transition-colors"
	data-testid="radio-health"
	data-status={status}
>
	<!-- The chip and line already say what this block is inside a modem's
	     Details, so the heading is for screen readers only. -->
	<h3 id={headingId} class="sr-only">{m['network.radio.title']()}</h3>
	<div class="space-y-1 pe-5">
		<div class="flex flex-wrap items-center gap-x-2 gap-y-1">
			<Badge
				variant={tone}
				class={CHIP_CLASS[tone]}
				data-testid="radio-health-status"
				data-tone={tone}
			>
				<StatusIcon class="size-3.5" aria-hidden="true" />
				{chip}
			</Badge>
			<p class="text-sm font-medium leading-snug" data-testid="radio-health-summary">{line}</p>
		</div>
		{#if next}
			<p class="text-muted-foreground flex items-start gap-1.5 leading-snug tabular-nums" data-testid="radio-health-next">
				<ArrowRight class="mt-0.5 size-3.5 shrink-0 rtl:rotate-180" aria-hidden="true" />
				<span><span class="sr-only">{m['network.radio.nextStep']()}: </span>{next}</span>
			</p>
		{/if}
		{#if status === 'data-path' && restartAction}
			<!-- Above the stretched card button, so a click restarts rather than
			     opening the readings. -->
			<div class="relative z-10 pt-1" data-testid="radio-health-restart">
				{@render restartAction()}
			</div>
		{/if}
	</div>
	<ChevronRight
		aria-hidden="true"
		class="text-muted-foreground absolute end-3 top-3.5 size-4 rtl:rotate-180"
	/>

	{#if status !== 'no-sim' && (registrationText !== null || networkText !== null || usbShown)}
		<dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1" data-testid="radio-health-readings">
			{#if registrationText !== null}
				<dt class="text-muted-foreground">{m['network.radio.registration']()}</dt>
				<dd class="min-w-0">{registrationText}</dd>
			{/if}
			{#if networkText !== null}
				<dt class="text-muted-foreground">{m['network.radio.network']()}</dt>
				<dd class="min-w-0"><span dir="ltr">{networkText}</span></dd>
			{/if}
			{#if usbShown}
				<dt class="text-muted-foreground">{m['network.radio.usb']()}</dt>
				<dd class="min-w-0 tabular-nums" data-testid="radio-health-usb">{radio.usb.events.length}</dd>
			{/if}
		</dl>
	{/if}

	<!-- One button stretched over the card: the whole card opens the readings,
	     while the markup inside stays plain text rather than button content. -->
	<button
		type="button"
		class="focus-visible:ring-ring absolute inset-0 cursor-pointer rounded-lg focus-visible:ring-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-transparent"
		aria-haspopup="dialog"
		aria-label={m['network.radio.showDetails']({ modem: modemName(id) })}
		data-testid="radio-health-open"
		onclick={() => {
			// Each opening starts with the sources folded away.
			sourcesOpen = false;
			detailsOpen = true;
		}}
	></button>
</section>

<AppDialog
	bind:open={detailsOpen}
	title={m['network.radio.title']()}
	description={modemName(id)}
	hideFooter
>
	<!-- svelte-ignore a11y_no_noninteractive_tabindex (This read-only scroll region needs keyboard focus; Close and the Readings and sources toggle are its other tab stops.) -->
	<!-- biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard users need to focus this named read-only region to scroll the dialog body. -->
	<section tabindex="0"
		class="space-y-4 rounded-md text-xs focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
		data-testid="radio-health-details"
		aria-label={m['network.radio.readingsRegion']()}
	>
		<div class="space-y-1">
			<div class="flex flex-wrap items-center gap-x-2 gap-y-1">
				<Badge variant={tone} class={CHIP_CLASS[tone]}>
					<StatusIcon class="size-3.5" aria-hidden="true" />
					{chip}
				</Badge>
				<p class="text-sm font-medium leading-snug">{line}</p>
			</div>
			<p class="text-muted-foreground tabular-nums" data-testid="radio-health-timing">
				{#if radio.capturedAt > 0}{m['network.radio.lastReading']({ time: time(radio.capturedAt) ?? '' })}{' · '}{/if}{nextText}
			</p>
		</div>
		{#if hasSignalSection}
			<div class="space-y-1">
				<h4 class="text-sm font-medium">{m['network.radio.reception']()}</h4>
				<dl class="grid grid-cols-[minmax(6rem,auto)_1fr] gap-x-3 gap-y-1" data-testid="radio-health-signal">
					{#if signals.length > 0}
						<dt class="text-muted-foreground">{m['network.radio.signal']()}</dt>
						<dd class="min-w-0 space-y-0.5">
							{#each signals as reading (reading.tech)}
								{const Icon = $derived(SIGNAL_ICON[reading.level])}
								<span class="flex items-center gap-2" data-signal-level={reading.level}>
									<Icon class={cn('size-4 shrink-0', GRADE_COLOR[reading.level])} aria-hidden="true" />
									<span class="font-mono tabular-nums" dir="ltr">{reading.dbm} dBm</span>
									<span class="font-medium">{gradeWord(reading.level)}</span>
									{#if layerName(reading.tech)}<span class="text-muted-foreground">{layerName(reading.tech)}</span>{/if}
								</span>
							{/each}
						</dd>
					{/if}
					{#if qualities.length > 0}
						<dt class="text-muted-foreground">{m['network.radio.quality']()}</dt>
						<dd class="min-w-0 space-y-0.5" data-testid="radio-health-quality">
							{#each qualities as reading (reading.tech)}
								<span class="flex items-center gap-2" data-quality-level={reading.level}>
									<span class="font-mono tabular-nums" dir="ltr">{reading.db} dB</span>
									<span class="font-medium">{gradeWord(reading.level)}</span>
									{#if layerName(reading.tech)}<span class="text-muted-foreground">{layerName(reading.tech)}</span>{/if}
								</span>
							{/each}
						</dd>
					{/if}
					{#if txPower !== null}
						<dt class="text-muted-foreground">{m['network.radio.txPower']()}</dt>
						<dd class="min-w-0" data-testid="radio-health-tx">
							<span class="font-mono tabular-nums" dir="ltr">{txPower} dBm</span>
							<span class="text-muted-foreground">LTE</span>
						</dd>
					{/if}
				</dl>
			</div>
		{/if}
		{#if registrationText !== null || networkTypeText !== null || bandText !== null}
			<div class="space-y-1">
				<h4 class="text-sm font-medium">{m['network.radio.network']()}</h4>
				<dl class="grid grid-cols-[minmax(6rem,auto)_1fr] gap-x-3 gap-y-1" data-testid="radio-health-network">
					{#if registrationText !== null}
						<dt class="text-muted-foreground">{m['network.radio.registration']()}</dt>
						<dd class="min-w-0">{registrationText}</dd>
					{/if}
					{#if networkTypeText !== null}
						<dt class="text-muted-foreground">{m['network.radio.networkType']()}</dt>
						<dd class="min-w-0" dir="ltr">{networkTypeText}</dd>
					{/if}
					{#if bandText !== null}
						<dt class="text-muted-foreground">{m['network.radio.band']()}</dt>
						<dd class="min-w-0 font-mono" dir="ltr">{bandText}</dd>
					{/if}
				</dl>
			</div>
		{/if}
		{#if seenNeighbours.length > 0}
			<div class="space-y-1">
				<h4 class="text-sm font-medium">{m['network.radio.otherModems']()}</h4>
				<dl class="grid grid-cols-[minmax(6rem,auto)_1fr] gap-x-3 gap-y-1" data-testid="radio-health-neighbours">
					{#each seenNeighbours as neighbour (neighbour.id)}
						{const band = $derived(bandLabel(neighbour.band.value))}
						<dt class="text-muted-foreground">{modemName(neighbour.id)}</dt>
						<dd class="min-w-0">
							{[neighbour.transmitting === 'yes' ? m['network.radio.sending']() : null, band]
								.filter(Boolean)
								.join(' · ')}
						</dd>
					{/each}
				</dl>
			</div>
		{/if}
		{#if history.length > 0}
			<div class="space-y-1">
				<h4 class="text-sm font-medium">{m['network.radio.history']()}</h4>
				<ol class="space-y-0.5" data-testid="radio-health-history">
					{#each history as row, index (`${row.at}-${index}`)}
						<li class="grid grid-cols-[auto_1fr] gap-x-3">
							<span class="text-muted-foreground font-mono tabular-nums" dir="ltr">{time(row.at)}</span>
							<span class="min-w-0">
								{row.text}{#if row.detail}<span class="text-muted-foreground block font-mono break-words" dir="ltr"
										>{row.detail}</span
									>{/if}
							</span>
						</li>
					{/each}
				</ol>
			</div>
		{/if}
		<Collapsible.Root bind:open={sourcesOpen} class="border-t pt-3">
			<!-- A heading like its sibling sections, so heading navigation finds it. -->
			<h4>
				<Collapsible.Trigger
					class="hover:text-foreground focus-visible:ring-ring flex min-h-9 w-full cursor-pointer items-center justify-between gap-2 rounded-md text-sm font-medium focus-visible:ring-2 focus-visible:outline-none"
					data-testid="radio-health-sources-toggle"
				>
					{m['network.radio.sources']()}
					<ChevronDown
						aria-hidden="true"
						class={cn('text-muted-foreground size-4 transition-transform', sourcesOpen && 'rotate-180')}
					/>
				</Collapsible.Trigger>
			</h4>
			<Collapsible.Content class="space-y-2 pt-2">
				<dl class="divide-y" data-testid="radio-health-raw">
					{#each readingRows as { key, name, metric } (key)}
						{const shown = $derived(formatValue(metric))}
						{const at = $derived(time(metric.capturedAt))}
						{const origin = $derived(splitSourceReason(metric.source))}
						<div class="grid grid-cols-[minmax(0,8rem)_1fr] gap-x-3 py-1">
							<dt class="text-muted-foreground">{name}</dt>
							<dd class="min-w-0">
								{#if shown === null}
									<span class="text-muted-foreground"
										>{unavailable}{#if origin.reason}{': '}{reasonText(origin.reason)}{/if}</span
									>
								{:else}
									<span class="font-mono tabular-nums" dir="ltr">{shown}</span>
								{/if}
								<span class="text-muted-foreground block break-words text-(length:--text-micro)" dir="ltr">
									{plainSource(origin.source)}{#if at}{' · '}{at}{/if}
								</span>
							</dd>
						</div>
					{/each}
					{#each seenNeighbours as neighbour (neighbour.id)}
						{const band = $derived(formatValue(neighbour.band))}
						{const bandAt = $derived(time(neighbour.band.capturedAt))}
						{const at = $derived(time(neighbour.capturedAt))}
						<div class="grid grid-cols-[minmax(0,8rem)_1fr] gap-x-3 py-1" data-testid="radio-health-raw-neighbour">
							<dt class="text-muted-foreground">{modemName(neighbour.id)}</dt>
							<dd class="min-w-0 space-y-1">
								<!-- Each fact keeps its own source and time: the band comes
								     from that modem's radio read, sending from its byte counter. -->
								{#if band !== null}
									<span class="block">
										<span class="font-mono" dir="ltr">{band}</span>
										<span class="text-muted-foreground block break-words text-(length:--text-micro)" dir="ltr">
											{plainSource(neighbour.band.source)}{#if bandAt}{' · '}{bandAt}{/if}
										</span>
									</span>
								{/if}
								{#if neighbour.transmitting === 'yes'}
									<span class="block">
										{m['network.radio.sending']()}
										<span class="text-muted-foreground block break-words text-(length:--text-micro)" dir="ltr">
											{plainSource(neighbour.source)}{#if at}{' · '}{at}{/if}
										</span>
									</span>
								{/if}
							</dd>
						</div>
					{/each}
				</dl>
				{#if notReported.length > 0}
					<p class="text-muted-foreground" data-testid="radio-health-not-reported">
						{m['network.radio.notReported']({ names: listText(notReported) })}
					</p>
				{/if}
			</Collapsible.Content>
		</Collapsible.Root>
	</section>
</AppDialog>
