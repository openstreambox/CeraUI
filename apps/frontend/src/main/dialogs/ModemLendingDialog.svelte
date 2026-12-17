<!--
  ModemLendingDialog.svelte: lend this device's modems to another stream over
  Moblink. Shown only on images that ship the lending service (SettingsView
  hides the entry otherwise).

  The status card shows what the service itself reports, asked again every two
  seconds while the dialog is open, and never the form below it. Being logged in
  to a stream doesn't read as lending: a silent connection is usually a blocked
  or misrouted UDP path, and the card says so (modem-lending.ts).

  The form is staged and has one Save, because every change restarts the service
  and interrupts a running loan. A field follows the stored settings until it is
  edited. The password is write only: the device says whether one is stored, and
  a typed one leaves this component before the request goes out.
-->
<script lang="ts">
import { m } from '@ceraui/i18n/svelte';
import {
	LENDING_DEFAULT_PORT,
	LENDING_PASSWORD_MAX,
	LENDING_STREAMS_MAX,
	type LendingModem,
	lendingPasswordProblem,
	type MoblinkLending,
	type MoblinkLendingInput,
	type MoblinkLendingResult,
	normaliseLendingStream,
} from '@ceraui/rpc/schemas';
import { Share2, TriangleAlert } from '@lucide/svelte';

import { AppDialog } from '$lib/components/dialogs';
import { Checkbox } from '$lib/components/ui/checkbox';
import { Input } from '$lib/components/ui/input';
import { Label } from '$lib/components/ui/label';
import { Switch } from '$lib/components/ui/switch';
import { Textarea } from '$lib/components/ui/textarea';
import { formatThroughput } from '$lib/helpers/network-speed';
import { getOperationPhase, osCommand } from '$lib/rpc/async-operation.svelte';
import { rpc } from '$lib/rpc/client';
import { getLinkNames } from '$lib/stores/link-names.svelte';
import { cn } from '$lib/utils';

import SegmentedChoice from '../system-logs/SegmentedChoice.svelte';
import { isSilent, type LendingHint, lendingHeadline, lendingHints, lendingLabel } from './modem-lending';

interface Props {
	open?: boolean;
}

let { open = $bindable(false) }: Props = $props();

const SAVE_KEY = 'modem-lending';
const POLL_MS = 2_000;
/** After a save the service needs a few seconds before it reports again. */
const STARTING_MS = 15_000;

interface Edits {
	enabled?: boolean;
	auto?: boolean;
	addresses?: string;
	all?: boolean;
	chosen?: string[];
}

let lending = $state.raw<MoblinkLending>();
let unreachable = $state(false);
let starting = $state(false);
let edits = $state<Edits>({});
let password = $state('');
let statusCard = $state<HTMLElement>();

// ── The device's report ────────────────────────────────────────────────────

// Only the newest request counts: an answer asked for before a save would put
// the replaced settings back into the form.
let newest = 0;
async function refresh(): Promise<void> {
	newest += 1;
	const request = newest;
	try {
		const answer = await rpc.moblink.getLending();
		if (request !== newest) return;
		lending = answer;
		unreachable = false;
	} catch {
		if (request === newest) unreachable = true;
	}
}

let startingTimer: ReturnType<typeof setTimeout> | undefined;
$effect(() => {
	if (!open) return;
	let closed = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const poll = async () => {
		await refresh();
		if (!closed) timer = setTimeout(poll, POLL_MS);
	};
	void poll();
	return () => {
		closed = true;
		newest += 1;
		clearTimeout(timer);
		clearTimeout(startingTimer);
		lending = undefined;
		unreachable = false;
		starting = false;
		edits = {};
		password = '';
	};
});

const settings = $derived(lending?.settings);
const headline = $derived(lending?.settings && !unreachable ? lendingHeadline(lending) : undefined);
const isStarting = $derived(starting && headline === 'not-reporting');
const active = $derived(headline === 'lending' || headline === 'ready');
const stateLabel = $derived(
	isStarting
		? m['settings.lending.state.starting']()
		: headline
			? lendingLabel(headline)
			: unreachable
				? m['settings.lending.state.unknown']()
				: m['common.loading'](),
);
const body = $derived.by(() => {
	if (isStarting) return m['settings.lending.body.starting']();
	switch (headline) {
		case 'off':
			return m['settings.lending.body.off']();
		case 'error':
			return lending?.settings_invalid && !lending.message
				? m['settings.lending.body.invalid']()
				: m['settings.lending.body.error']();
		case 'paused':
			return m['settings.lending.body.paused']();
		case 'not-reporting':
			return m['settings.lending.body.notReporting']();
		case 'no-modem':
			return m['settings.lending.body.noModem']();
		case 'waiting':
			return m['settings.lending.body.waiting']();
		case 'wrong-password':
			return m['settings.lending.body.wrongPassword']();
		case 'connected':
			return m['settings.lending.body.connected']();
		case 'no-reply':
			return m['settings.lending.body.noReply']();
		case 'ready':
			return m['settings.lending.body.ready']();
		case 'lending':
			return m['settings.lending.body.lending']();
		default:
			return unreachable ? m['settings.lending.body.unknown']() : undefined;
	}
});

// While this device streams, the modems belong to its own stream: no rows.
const reported = $derived(
	headline !== undefined && (lending?.state === 'waiting' || lending?.state === 'lending')
		? (lending.modems ?? []).filter((modem) => modem.state !== undefined)
		: [],
);
const hints = $derived(lending && headline ? lendingHints(lending) : []);

function modemName({ interface: ifname, label }: LendingModem): string {
	const names = getLinkNames();
	if (ifname && names.inventoryKind?.(ifname) === 'cellular') return names.label(ifname, 'cellular');
	return label ?? m['networking.types.modem']();
}

function modemLine(modem: LendingModem): string {
	switch (modem.state) {
		case 'carrying':
			return m['settings.lending.modem.carrying']({
				up: formatThroughput(modem.up_kbps ?? null),
				down: formatThroughput(modem.down_kbps ?? null),
			});
		case 'standby':
			return m['settings.lending.modem.standby']();
		case 'no-reply':
			return m['settings.lending.modem.noReply']();
		case 'connected':
			return isSilent(modem)
				? m['settings.lending.modem.silent']({ minutes: Math.floor((modem.silent_seconds ?? 0) / 60) })
				: m['settings.lending.modem.connected']();
		case 'wrong-password':
			return m['settings.lending.modem.wrongPassword']();
		case 'connecting':
			return m['settings.lending.modem.connecting']();
		case 'absent':
			return m['settings.lending.modem.absent']();
		case 'no-address':
			return m['settings.lending.modem.noAddress']();
		case 'no-route':
			return m['settings.lending.modem.noRoute']();
		default:
			return m['settings.lending.modem.unknown']();
	}
}

function hintText(hint: LendingHint): string {
	switch (hint.kind) {
		case 'not-applied':
			return m['settings.lending.error.restart']();
		case 'silent':
			return m['settings.lending.hint.silent']();
		case 'no-reply':
			return m['settings.lending.hint.noReply']();
		case 'none-found':
			return m['settings.lending.hint.noneFound']();
		case 'wrong-password':
			return m['settings.lending.hint.wrongPassword']({ address: hint.address });
		case 'no-answer':
			return m['settings.lending.hint.noAnswer']({ address: hint.address });
		case 'no-local-route':
			return m['settings.lending.hint.noLocalRoute']({ address: hint.address });
	}
}

// ── The form ───────────────────────────────────────────────────────────────

const enabled = $derived(edits.enabled ?? settings?.enabled ?? false);
const auto = $derived(edits.auto ?? (settings === undefined || settings.streams === 'auto'));
const addresses = $derived(
	edits.addresses ?? (settings && settings.streams !== 'auto' ? settings.streams.join('\n') : ''),
);
const all = $derived(edits.all ?? (settings === undefined || settings.modems === 'all'));
const available = $derived(lending?.modems ?? []);
const chosen = $derived(
	edits.chosen ??
		(settings && settings.modems !== 'all'
			? settings.modems
			: available.filter((modem) => !modem.absent && !modem.uncertain).map((modem) => modem.name)),
);

const typed = $derived(addresses.split(/[\s,;]+/).filter((address) => address !== ''));
const wrongAddress = $derived(typed.find((address) => normaliseLendingStream(address) === null));
const wanted = $derived([...new Set(typed.map((address) => normaliseLendingStream(address) ?? address))]);
const passwordProblem = $derived(password === '' ? undefined : lendingPasswordProblem(password));

const input = $derived<MoblinkLendingInput | undefined>(
	settings === undefined
		? undefined
		: enabled
			? {
					enabled,
					...(password === '' ? {} : { password }),
					streams: auto ? 'auto' : wanted,
					modems: all ? 'all' : chosen,
				}
			: // The fields are hidden while this is off, so only the switch is saved.
				{ enabled },
);

const changed = (wish: string | string[] | undefined, stored: string | string[]) =>
	wish !== undefined && String([wish].flat().sort()) !== String([stored].flat().sort());
const dirty = $derived(
	input !== undefined &&
		settings !== undefined &&
		(input.enabled !== settings.enabled ||
			input.password !== undefined ||
			changed(input.streams, settings.streams) ||
			changed(input.modems, settings.modems)),
);
// Saving unchanged settings restarts the service, the way out of these.
const repairable = $derived(
	lending?.settings_invalid === true ||
		lending?.not_applied === true ||
		headline === 'error' ||
		(headline === 'not-reporting' && !isStarting),
);

const missing = $derived.by(() => {
	if (!enabled) return undefined;
	if (password === '' && settings?.password_set !== true) return m['settings.lending.missingPassword']();
	if (!auto && typed.length === 0) return m['settings.lending.missingAddress']();
	if (!all && chosen.length === 0) return m['settings.lending.missingModem']();
	return undefined;
});
const valid = $derived(
	!enabled ||
		(missing === undefined &&
			passwordProblem === undefined &&
			(auto || (wrongAddress === undefined && wanted.length <= LENDING_STREAMS_MAX))),
);
const busy = $derived(getOperationPhase(SAVE_KEY) === 'pending');
const canSave = $derived(input !== undefined && !unreachable && valid && (dirty || repairable) && !busy);
const note = $derived(
	busy || !(dirty || repairable)
		? undefined
		: (missing ??
			(!dirty
				? undefined
				: headline === 'lending'
					? m['settings.lending.unsavedInterrupts']()
					: m['settings.lending.unsaved']())),
);

function toggleModem(name: string, lend: boolean) {
	edits.chosen = lend ? [...chosen, name] : chosen.filter((other) => other !== name);
}

function failure(result: MoblinkLendingResult | undefined): string {
	switch (result?.error) {
		case 'password-required':
			return m['settings.lending.missingPassword']();
		case 'restart-failed':
			return m['settings.lending.error.restart']();
		case 'refused':
			return m['settings.lending.body.error']();
		default:
			return m['settings.lending.error.save']();
	}
}

async function save() {
	if (!canSave || input === undefined) return;
	const request = $state.snapshot(input) as MoblinkLendingInput;
	const sent = $state.snapshot(edits) as Edits;
	// Not kept on screen or in component state while the device works.
	password = '';
	const result = await osCommand({
		key: SAVE_KEY,
		confirmOnResolve: true,
		pendingTtlMs: 45_000,
		rpc: () => rpc.moblink.setLending(request),
		failMessage: failure,
		busyMessage: () => m['network.os.deviceBusy'](),
	});
	if (!open || !result) return;
	const stored = result.success || result.error === 'restart-failed' || result.error === 'refused';
	if (!stored) return;
	if (result.success) {
		starting = true;
		clearTimeout(startingTimer);
		startingTimer = setTimeout(() => (starting = false), STARTING_MS);
	}
	await refresh();
	// Unanswered, the edits stay until a later report matches them. What was
	// changed again since the save always stays.
	if (!unreachable)
		for (const key of Object.keys(sent) as (keyof Edits)[])
			if (String(edits[key]) === String(sent[key])) delete edits[key];
	// On a phone, Save is pressed with the status scrolled out of sight.
	statusCard?.scrollIntoView?.({ block: 'nearest' });
}
</script>

<AppDialog
	bind:open
	closeOnPrimary={false}
	description={m['settings.lending.desc']()}
	icon={Share2}
	onPrimary={() => void save()}
	primaryDisabled={!canSave}
	primaryLoading={busy}
	secondaryLabel={dirty ? m['dialogs.cancel']() : m['dialogs.close']()}
	title={m['settings.lending.title']()}
>
	<div class="space-y-5">
		<!-- What the device's service reports, never the form below. -->
		<div
			bind:this={statusCard}
			class={cn(
				'space-y-3 rounded-lg border px-4 py-3',
				active ? 'border-primary/30 bg-primary/5' : 'border-border bg-muted/40',
			)}
			data-state={isStarting ? 'starting' : (headline ?? 'unknown')}
			data-testid="lending-status"
		>
			<div aria-live="polite" class="space-y-1" role="status">
				<p class="flex items-center gap-2.5 text-sm font-semibold">
					<span
						aria-hidden="true"
						class={cn('size-2.5 shrink-0 rounded-full', active ? 'bg-primary' : 'bg-muted-foreground/50')}
					></span>
					<span data-testid="lending-state">{stateLabel}</span>
				</p>
				{#if body}
					<p class="text-muted-foreground text-sm" data-testid="lending-body">{body}</p>
				{/if}
				{#if headline === 'error' && lending?.message}
					<p class="text-muted-foreground font-mono text-xs break-words" data-testid="lending-message" dir="ltr">
						{lending.message}
					</p>
				{/if}
			</div>

			<!-- Outside the live region: the rates change every two seconds. -->
			{#if reported.length > 0}
				<ul class="divide-border divide-y border-t" data-testid="lending-modems">
					{#each reported as modem (modem.name)}
						<li
							class="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 py-2 text-sm last:pb-0"
							data-name={modem.name}
							data-state={modem.state}
							data-testid="lending-modem"
						>
							<span class="min-w-0">
								<span class="font-medium">{modemName(modem)}</span>
								<span class="text-muted-foreground font-mono text-xs" dir="ltr">{modem.port}</span>
							</span>
							<span class="text-muted-foreground text-xs tabular-nums">{modemLine(modem)}</span>
						</li>
					{/each}
				</ul>
			{/if}
		</div>

		{#each hints as hint (hint.kind + ('address' in hint ? hint.address : ''))}
			<div
				class="border-status-warning/40 bg-status-warning/10 flex items-start gap-2.5 rounded-lg border px-4 py-3 text-sm"
				data-hint={hint.kind}
				data-testid="lending-hint"
			>
				<TriangleAlert aria-hidden="true" class="text-status-warning mt-0.5 size-4 shrink-0" />
				<span class="min-w-0 break-words">{hintText(hint)}</span>
			</div>
		{/each}

		{#if settings}
			<form
				onsubmit={(event) => {
					event.preventDefault();
					void save();
				}}
			>
				<fieldset class="min-w-0 space-y-5" disabled={busy}>
					<div class="flex items-center justify-between gap-4 rounded-lg border px-4 py-3.5">
						<div class="min-w-0 flex-1">
							<p class="text-sm font-semibold">{m['settings.lending.title']()}</p>
							<p class="text-muted-foreground mt-0.5 text-xs">{m['settings.lending.switchHint']()}</p>
						</div>
						<Switch
							aria-label={m['settings.lending.title']()}
							bind:checked={() => enabled, (next) => (edits.enabled = next)}
							data-testid="lending-switch"
							disabled={busy}
						/>
					</div>

					{#if enabled}
						<div class="space-y-2">
							<Label class="text-sm font-medium" for="lending-password">{m['settings.lending.password']()}</Label>
							<Input
								id="lending-password"
								aria-describedby="lending-password-hint"
								aria-invalid={passwordProblem !== undefined}
								autocapitalize="off"
								autocomplete="off"
								bind:value={password}
								data-1p-ignore=""
								data-bwignore=""
								data-form-type="other"
								data-lpignore="true"
								data-testid="lending-password"
								placeholder={settings.password_set ? m['settings.lending.passwordSaved']() : undefined}
								spellcheck={false}
								type="password"
							/>
							<p
								class={cn('text-xs', passwordProblem ? 'text-destructive' : 'text-muted-foreground')}
								data-testid="lending-password-hint"
								id="lending-password-hint"
							>
								{passwordProblem
									? m['settings.lending.passwordInvalid']({ max: LENDING_PASSWORD_MAX })
									: settings.password_set
										? m['settings.lending.passwordKeep']()
										: m['settings.lending.passwordHint']()}
							</p>
						</div>

						<div class="space-y-2">
							<p class="text-sm font-medium">{m['settings.lending.streams']()}</p>
							<SegmentedChoice
								label={m['settings.lending.streams']()}
								onSelect={(value) => (edits.auto = value === 'auto')}
								options={[
									{ value: 'auto', label: m['settings.lending.streamsAuto']() },
									{ value: 'set', label: m['settings.lending.streamsSet']() },
								]}
								testid="lending-streams"
								value={auto ? 'auto' : 'set'}
							/>
							{#if !auto}
								<Textarea
									aria-describedby="lending-addresses-hint"
									aria-invalid={wrongAddress !== undefined || wanted.length > LENDING_STREAMS_MAX}
									aria-label={m['settings.lending.streamsSet']()}
									autocapitalize="off"
									autocomplete="off"
									bind:value={() => addresses, (next) => (edits.addresses = next)}
									class="min-h-10 font-mono"
									data-testid="lending-addresses"
									dir="ltr"
									rows={1}
									spellcheck={false}
								/>
							{/if}
							<p
								class={cn(
									'text-xs break-words',
									!auto && (wrongAddress !== undefined || wanted.length > LENDING_STREAMS_MAX)
										? 'text-destructive'
										: 'text-muted-foreground',
								)}
								data-testid="lending-addresses-hint"
								id="lending-addresses-hint"
							>
								{auto
									? m['settings.lending.streamsAutoHint']()
									: wrongAddress !== undefined
										? m['settings.lending.streamsInvalid']({ address: wrongAddress })
										: m['settings.lending.streamsSetHint']({
												max: LENDING_STREAMS_MAX,
												port: LENDING_DEFAULT_PORT,
											})}
							</p>
						</div>

						<div class="space-y-2">
							<p class="text-sm font-medium">{m['settings.lending.modems']()}</p>
							<SegmentedChoice
								label={m['settings.lending.modems']()}
								onSelect={(value) => {
									edits.all = value === 'all';
								}}
								options={[
									{ value: 'all', label: m['settings.lending.modemsAll']() },
									{ value: 'chosen', label: m['settings.lending.modemsChosen']() },
								]}
								testid="lending-modem-choice"
								value={all ? 'all' : 'chosen'}
							/>
							{#if all}
								<p class="text-muted-foreground text-xs">{m['settings.lending.modemsAllHint']()}</p>
								{#each available.filter((modem) => modem.uncertain && !modem.absent) as modem (modem.name)}
									<p class="text-muted-foreground text-xs" data-testid="lending-left-out">
										{m['settings.lending.modemsAllExcept']({ name: modemName(modem) })}
									</p>
								{/each}
							{:else if available.length === 0}
								<p class="text-muted-foreground text-xs">{m['settings.lending.modemsNone']()}</p>
							{:else}
								<ul class="divide-border divide-y rounded-lg border">
									{#each available as modem (modem.name)}
										<li>
											<Label
												class="flex min-h-(--touch-target-min) cursor-pointer items-center gap-3 px-4 py-2.5 text-sm font-normal"
												for="lending-modem-{modem.name}"
											>
												<Checkbox
													id="lending-modem-{modem.name}"
													bind:checked={() => chosen.includes(modem.name), (next) => toggleModem(modem.name, next)}
													data-testid="lending-choose-{modem.name}"
													disabled={busy}
												/>
												<span class="min-w-0 flex-1">
													<span class="font-medium">{modemName(modem)}</span>
													<span class="text-muted-foreground font-mono text-xs" dir="ltr">{modem.port}</span>
												</span>
												{#if modem.absent}
													<span class="text-muted-foreground text-xs">{m['settings.lending.modem.absent']()}</span>
												{:else if modem.uncertain}
													<span class="text-muted-foreground text-xs">{m['settings.lending.modemUncertain']()}</span>
												{/if}
											</Label>
										</li>
									{/each}
								</ul>
							{/if}
						</div>
					{/if}
				</fieldset>
			</form>
		{/if}

		{#if note}
			<p class="text-muted-foreground text-sm" data-testid="lending-note" role="status">{note}</p>
		{/if}
	</div>
</AppDialog>
