<!--
  SharingPolicyControl.svelte: which uplinks hotspot and shared-LAN clients use.

  Closed, it is one line: "Clients use: Automatic · all working links". Open,
  it offers the three modes. The preferred order and which links clients may
  use sit behind "Advanced". The backend's per-kind numbers are shown as up to
  three groups ("Used first", "Backup", ...): links in one group are used
  together. Links move with a drag handle or the up and down buttons; "Use
  together" and "Split" join or separate groups. See sharing-policy-view.ts.
-->
<script lang="ts">
import { getLocale, m } from '@ceraui/i18n/svelte';
import type { UplinkSteeringStatus } from '@ceraui/rpc/schemas';
import {
	ArrowDown,
	ArrowUp,
	Check,
	ChevronRight,
	EthernetPort,
	GripVertical,
	Link2,
	RadioTower,
	RotateCw,
	Unlink,
	Wifi,
} from '@lucide/svelte';
import { onDestroy, onMount, tick } from 'svelte';

import { RTL_SWITCH_THUMB } from '$lib/components/custom/rtl-switch';
import { Button } from '$lib/components/ui/button';
import { Switch } from '$lib/components/ui/switch';
import { rpc } from '$lib/rpc/client';
import { cn } from '$lib/utils';

import {
	draftFromPolicy,
	dropIndex,
	listedInterfaces,
	moveKind,
	type PolicyDraft,
	policyFromDraft,
	resolveLinkName,
	type SharingMode,
	sameDraft,
	setShare,
	summarize,
	tiers,
	type UplinkKind,
} from './sharing-policy-view';

let {
	interfaces = [],
	linkName = undefined,
	displayNames = {},
	steering = undefined,
}: {
	interfaces?: string[];
	linkName?: (ifname: string) => string;
	/** Device names from the uplink records, the same fallback the health rows use. */
	displayNames?: Readonly<Record<string, string>>;
	/** Whether steering could apply the last policy; a saved policy is not proof of routing. */
	steering?: UplinkSteeringStatus;
} = $props();

const nameOf = (iface: string) => resolveLinkName(iface, linkName, displayNames[iface]) ?? iface;

const uid = $props.id();

let loaded = $state<PolicyDraft>();
let draft = $state<PolicyDraft>();
let busy = $state(false);
let failed = $state(false);
let saved = $state(false);
let announcement = $state('');
let dragging = $state<UplinkKind>();
let rows = $state<Record<string, HTMLElement | undefined>>({});
let list = $state<HTMLElement>();

const MODES: readonly SharingMode[] = ['automatic', 'wired-only', 'cellular-only'];

const kindName = (kind: UplinkKind) =>
	({
		wired: m['network.sharing.kind.ethernet'],
		wifi: m['network.sharing.kind.wifi'],
		cellular: m['network.sharing.kind.cellular'],
	})[kind]();

const modeName = (mode: SharingMode) =>
	({
		automatic: m['network.sharing.policy.automatic'],
		'wired-only': m['network.sharing.policy.wired'],
		'cellular-only': m['network.sharing.policy.cellular'],
	})[mode]();

const modeHelp = (mode: SharingMode) =>
	({
		automatic:
			groups.length > 1
				? m['network.sharing.policy.automaticHelpOrdered']
				: m['network.sharing.policy.automaticHelp'],
		'wired-only': m['network.sharing.policy.wiredHelp'],
		'cellular-only': m['network.sharing.policy.cellularHelp'],
	})[mode]();

const dirty = $derived(!!draft && !!loaded && !sameDraft(draft, loaded));
/** The order as groups: links in one group are used together. */
const groups = $derived(draft ? tiers(draft) : []);

const tierName = (index: number, count: number) =>
	count === 1
		? m['network.sharing.policy.tierAll']()
		: [
				m['network.sharing.policy.tierFirst'],
				m['network.sharing.policy.tierBackup'],
				m['network.sharing.policy.tierSecondBackup'],
			][index]?.() ?? '';
const listed = $derived(listedInterfaces(interfaces, draft?.down ?? []));

/** The closed line. It speaks for what is applied, never for an unsaved edit. */
const summaryText = $derived.by(() => {
	if (!loaded) return failed ? m['network.sharing.policy.unknown']() : '…';
	const summary = summarize(loaded);
	let text: string;
	if (summary.kind === 'all') text = m['network.sharing.policy.summaryAll']();
	else if (summary.kind === 'ordered') {
		// Three kinds in two or more groups: the first group holds one kind or two,
		// joined the way the locale joins a list ("Ethernet and Wi-Fi").
		const first = new Intl.ListFormat(getLocale(), { type: 'conjunction' }).format(
			(summary.groups[0] ?? []).map(kindName),
		);
		text = m['network.sharing.policy.summaryFirst']({ first });
	} else text = modeName(summary.kind);
	if (summary.down.length > 0) {
		text += ` · ${m['network.sharing.policy.summaryDown']({ names: summary.down.map(nameOf).join(', ') })}`;
	}
	return text;
});

async function load() {
	busy = true;
	saved = false;
	try {
		loaded = draftFromPolicy(await rpc.network.getSharingPolicy());
		draft = loaded;
		failed = false;
	} catch {
		failed = true;
	} finally {
		busy = false;
	}
}
onMount(() => {
	void load();
});

async function save(event: SubmitEvent) {
	event.preventDefault();
	if (!draft || !dirty) return;
	busy = true;
	failed = false;
	try {
		loaded = draftFromPolicy(await rpc.network.setSharingPolicy(policyFromDraft(draft)));
		draft = loaded;
		saved = true;
	} catch {
		failed = true;
	} finally {
		busy = false;
	}
}

function edit(next: PolicyDraft) {
	draft = next;
	saved = false;
}

function setMode(mode: SharingMode) {
	if (draft) edit({ ...draft, mode });
}

function setLinkAllowed(iface: string, allowed: boolean) {
	if (!draft) return;
	const down = new Set(draft.down);
	if (allowed) down.delete(iface);
	else down.add(iface);
	edit({ ...draft, down: [...down].sort() });
}

/** A live region repeats nothing; clear it first so the same sentence is read again. */
async function announce(text: string) {
	announcement = '';
	await tick();
	announcement = text;
}

function groupOf(order: PolicyDraft, kind: UplinkKind) {
	const landed = tiers(order);
	return tierName(
		landed.findIndex((group) => group.kinds.includes(kind)),
		landed.length,
	);
}

/** Split before (shares false) or join with the group above (true); focus lands on the opposite action. */
async function setShared(index: number, shares: boolean) {
	if (!draft) return;
	const kind = draft.kinds[index];
	if (!kind) return;
	const next = { ...draft, ...setShare(draft, index, shares) };
	edit(next);
	void announce(m['network.sharing.policy.moved']({ kind: kindName(kind), group: groupOf(next, kind) }));
	await tick();
	const target = shares
		? rows[kind]?.querySelector<HTMLButtonElement>('[data-focus="split"]')
		: list?.querySelector<HTMLButtonElement>(`[data-focus="combine-${index}"]`);
	(target ?? rows[kind]?.querySelector<HTMLButtonElement>('[data-focus="handle"]'))?.focus();
}

async function move(kind: UplinkKind, to: number, focus?: 'up' | 'down' | 'handle') {
	if (!draft) return;
	const from = draft.kinds.indexOf(kind);
	const next = moveKind(draft, from, to);
	if (next === draft) return;
	edit({ ...draft, ...next });
	void announce(m['network.sharing.policy.moved']({ kind: kindName(kind), group: groupOf({ ...draft, ...next }, kind) }));
	if (!focus) return;
	await tick();
	const row = rows[kind];
	const wanted = row?.querySelector<HTMLButtonElement>(`[data-focus="${focus}"]`);
	const target = wanted && !wanted.disabled ? wanted : row?.querySelector<HTMLButtonElement>('[data-focus="handle"]');
	target?.focus();
}

function onHandleKey(event: KeyboardEvent, kind: UplinkKind, index: number) {
	if (event.key === 'ArrowUp') {
		event.preventDefault();
		void move(kind, index - 1, 'handle');
	} else if (event.key === 'ArrowDown') {
		event.preventDefault();
		void move(kind, index + 1, 'handle');
	}
}

/*
  Dragging listens on the window, not on the handle: a link that crosses into
  another group is drawn anew, and pointer capture on the old handle would end
  the drag there. Only the pointer that started the drag moves or ends it.
*/
let dragPointer: number | undefined;
let endDrag: (() => void) | undefined;

function onHandleDown(event: PointerEvent, kind: UplinkKind) {
	if (event.button !== 0 || dragging) return;
	event.preventDefault();
	dragging = kind;
	dragPointer = event.pointerId;
	const ours = (handler: (event: PointerEvent) => void) => (event: PointerEvent) => {
		if (event.pointerId === dragPointer) handler(event);
	};
	const move = ours(onDragMove);
	const end = ours(() => endDrag?.());
	endDrag = () => {
		dragging = undefined;
		dragPointer = undefined;
		endDrag = undefined;
		window.removeEventListener('pointermove', move);
		window.removeEventListener('pointerup', end);
		window.removeEventListener('pointercancel', end);
	};
	window.addEventListener('pointermove', move);
	window.addEventListener('pointerup', end);
	window.addEventListener('pointercancel', end);
}

onDestroy(() => endDrag?.());

function onDragMove(event: PointerEvent) {
	if (!dragging || !draft) return;
	const midpoints = draft.kinds.map((kind) => {
		const rect = rows[kind]?.getBoundingClientRect();
		return rect ? rect.top + rect.height / 2 : 0;
	});
	const from = draft.kinds.indexOf(dragging);
	const to = dropIndex(event.clientY, midpoints, from);
	if (to !== from) void move(dragging, to);
}

const SUMMARY =
	'flex min-h-[var(--touch-target-min)] cursor-pointer list-none items-center gap-2 select-none [&::-webkit-details-marker]:hidden';
</script>

{#snippet orderRow(kind: UplinkKind, i: number, splittable: boolean)}
	<li bind:this={rows[kind]} data-kind={kind} class="flex flex-col">
		{#if splittable}
			<div class="flex items-center gap-2 ps-10 pe-2">
				<span class="bg-border h-px flex-1"></span>
				<Button
					variant="ghost"
					size="xs"
					class="text-muted-foreground min-h-[var(--touch-target-min)]"
					aria-label={m['network.sharing.policy.splitLabel']({ kind: kindName(kind) })}
					data-testid="sharing-policy-split-{kind}"
					data-focus="split"
					onclick={() => setShared(i, false)}
				>
					<Unlink aria-hidden="true" />
					{m['network.sharing.policy.split']()}
				</Button>
				<span class="bg-border h-px flex-1"></span>
			</div>
		{/if}
		<div
			class={cn(
				'flex items-center gap-1 rounded-md py-1 ps-0.5 pe-0.5 sm:gap-2 sm:ps-1 sm:pe-1',
				dragging === kind && 'bg-background ring-ring/50 shadow-md ring-2',
			)}
		>
		<button
			type="button"
			data-focus="handle"
			class="text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 flex size-8 min-h-[var(--touch-target-min)] min-w-[var(--touch-target-min)] cursor-grab touch-none items-center justify-center rounded-md outline-none focus-visible:ring-3 active:cursor-grabbing disabled:cursor-not-allowed"
			aria-label={m['network.sharing.policy.reorder']({ kind: kindName(kind) })}
			aria-describedby="{uid}-reorder-hint"
			onpointerdown={(event) => onHandleDown(event, kind)}
			onkeydown={(event) => onHandleKey(event, kind, i)}
		>
			<GripVertical aria-hidden="true" class="size-4" />
		</button>
		{@render kindIcon(kind)}
		<!-- Wraps, never truncates: on a 320 px phone the row leaves the name about
		     70 px, and the arrows stack below 15rem of list width to give it that. -->
		<span class="min-w-0 flex-1 text-sm wrap-break-word">{kindName(kind)}</span>
		<div class="flex shrink-0 @max-[15rem]/policy-order:flex-col">
		<Button
			variant="ghost"
			size="icon-sm"
			data-focus="up"
			class="min-h-[var(--touch-target-min)] min-w-[var(--touch-target-min)]"
			disabled={i === 0}
			aria-label={m['network.sharing.policy.moveUp']({ kind: kindName(kind) })}
			onclick={() => move(kind, i - 1, 'up')}
		>
			<ArrowUp aria-hidden="true" />
		</Button>
		<Button
			variant="ghost"
			size="icon-sm"
			data-focus="down"
			class="min-h-[var(--touch-target-min)] min-w-[var(--touch-target-min)]"
			disabled={i === (draft?.kinds.length ?? 0) - 1}
			aria-label={m['network.sharing.policy.moveDown']({ kind: kindName(kind) })}
			onclick={() => move(kind, i + 1, 'down')}
		>
			<ArrowDown aria-hidden="true" />
		</Button>
		</div>
		</div>
	</li>
{/snippet}

{#snippet kindIcon(kind: UplinkKind)}
	{#if kind === 'wired'}
		<EthernetPort aria-hidden="true" class="text-muted-foreground size-4 shrink-0" />
	{:else if kind === 'wifi'}
		<Wifi aria-hidden="true" class="text-muted-foreground size-4 shrink-0" />
	{:else}
		<RadioTower aria-hidden="true" class="text-muted-foreground size-4 shrink-0" />
	{/if}
{/snippet}

<details class="group/policy bg-background mb-3 rounded-lg border" data-testid="sharing-policy" data-touch-region>
	<summary class={cn(SUMMARY, 'px-3 py-2.5')} data-testid="sharing-policy-toggle">
		<span class="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
			<span class="text-muted-foreground text-sm">{m['network.sharing.policy.label']()}</span>
			<span class="text-sm font-medium" data-testid="sharing-policy-summary">{summaryText}</span>
			{#if loaded && steering?.state === 'steering_unavailable'}
				<span class="text-status-warning text-xs" data-testid="sharing-policy-summary-pending">
					{m['network.sharing.policy.summaryNotInEffect']()}
				</span>
			{/if}
		</span>
		<span class="text-muted-foreground flex shrink-0 items-center gap-1 text-xs">
			{m['network.sharing.policy.change']()}
			<ChevronRight
				aria-hidden="true"
				class="size-4 transition-transform group-open/policy:rotate-90 rtl:rotate-180 rtl:group-open/policy:rotate-90"
			/>
		</span>
	</summary>

	<div class="flex flex-col gap-4 border-t px-3 py-3">
		{#if failed}
			<p class="text-status-warning text-sm" role="alert">{m['network.sharing.policy.failed']()}</p>
		{/if}

		{#if draft}
			<form onsubmit={save} class="flex flex-col gap-4">
				<fieldset disabled={busy} class="flex min-w-0 flex-col gap-4">
					<legend class="sr-only">{m['network.sharing.policy.label']()}</legend>

					<!-- Mode: a segmented radio group. -->
					<div class="flex flex-col gap-2">
						<div
							role="radiogroup"
							aria-label={m['network.sharing.policy.label']()}
							class="bg-muted text-muted-foreground grid grid-cols-1 rounded-lg p-[3px] sm:inline-grid sm:w-fit sm:grid-cols-3"
						>
							{#each MODES as mode (mode)}
								<label
									class="has-[:checked]:bg-background has-[:checked]:text-foreground has-[:focus-visible]:ring-ring/50 flex min-h-[max(2rem,var(--touch-target-min))] cursor-pointer items-center justify-center rounded-md px-3 text-center text-sm font-medium transition-colors has-[:checked]:shadow-sm has-[:focus-visible]:ring-3 sm:whitespace-nowrap"
								>
									<input
										type="radio"
										class="sr-only"
										name="{uid}-mode"
										value={mode}
										checked={draft.mode === mode}
										onchange={() => setMode(mode)}
									/>
									{modeName(mode)}
								</label>
							{/each}
						</div>
						<p class="text-muted-foreground text-xs" data-testid="sharing-policy-mode-help">{modeHelp(draft.mode)}</p>
					</div>

					<details class="group/adv" data-testid="sharing-policy-advanced">
						<summary class={cn(SUMMARY, 'text-sm font-medium')}>
							<ChevronRight
								aria-hidden="true"
								class="text-muted-foreground size-4 transition-transform group-open/adv:rotate-90 rtl:rotate-180 rtl:group-open/adv:rotate-90"
							/>
							{m['network.modem.advanced.title']()}
						</summary>

						<div class="flex flex-col gap-5 pt-2 sm:ps-6">
							<!-- Preferred order -->
							<section class="flex flex-col gap-2" aria-labelledby="{uid}-order">
								<div>
									<h3 id="{uid}-order" class="text-sm font-medium">{m['network.sharing.policy.order']()}</h3>
									<p class="text-muted-foreground text-xs">
										{draft.mode === 'automatic'
											? m['network.sharing.policy.orderHelp']()
											: m['network.sharing.policy.orderAutomaticOnly']()}
									</p>
								</div>
								<fieldset disabled={draft.mode !== 'automatic'} class="min-w-0 disabled:opacity-60">
									<legend class="sr-only">{m['network.sharing.policy.order']()}</legend>
									<div class="flex flex-col" data-testid="sharing-policy-order" bind:this={list}>
										{#each groups as group, g (group.start)}
											{#if g > 0}
												<div class="flex justify-center py-1">
													<Button
														variant="ghost"
														size="xs"
														class="text-muted-foreground min-h-[var(--touch-target-min)]"
														aria-label={m['network.sharing.policy.combineLabel']({
															group: tierName(g, groups.length),
															above: tierName(g - 1, groups.length),
														})}
														data-testid="sharing-policy-combine-{g}"
														data-focus="combine-{group.start}"
														onclick={() => setShared(group.start, true)}
													>
														<Link2 aria-hidden="true" />
														{m['network.sharing.policy.combine']()}
													</Button>
												</div>
											{/if}
											<section
												class="bg-card rounded-lg border"
												aria-labelledby="{uid}-tier-{g}"
												data-testid="sharing-policy-tier-{g}"
											>
												<h4
													id="{uid}-tier-{g}"
													class="text-muted-foreground px-3 pt-2 text-xs font-medium"
												>
													{tierName(g, groups.length)}
												</h4>
												<ul class="@container/policy-order flex flex-col px-0.5 pb-1 sm:px-1">
													{#each group.kinds as kind, r (kind)}
														{@render orderRow(kind, group.start + r, r > 0)}
													{/each}
												</ul>
												{#if group.kinds.length > 1}
													<p class="text-muted-foreground px-3 pb-2 text-xs">
														{m['network.sharing.policy.spread']()}
													</p>
												{/if}
											</section>
										{/each}
									</div>
								</fieldset>
								<p id="{uid}-reorder-hint" class="sr-only">{m['network.sharing.policy.reorderHint']()}</p>
								<p class="sr-only" aria-live="polite">{announcement}</p>
							</section>

							<!-- Links clients may use; absent until any link is reported -->
							{#if listed.length > 0}
							<section class="flex flex-col gap-2" aria-labelledby="{uid}-links">
								<div>
									<h3 id="{uid}-links" class="text-sm font-medium">{m['network.sharing.policy.links']()}</h3>
									<p class="text-muted-foreground text-xs">{m['network.sharing.policy.linksHelp']()}</p>
								</div>
									<ul class="divide-y rounded-md border">
										{#each listed as iface (iface)}
											<li class="flex min-h-[max(2.5rem,var(--touch-target-min))] items-center justify-between gap-3 px-3 py-1">
												<label
													for="{uid}-link-{iface}"
													class={cn(
														'flex min-w-0 flex-col text-sm leading-tight wrap-anywhere',
														nameOf(iface) === iface && 'font-mono',
													)}
												>
													{nameOf(iface)}
													{#if nameOf(iface) !== iface}
														<span class="text-muted-foreground font-mono text-[10px] break-all" dir="ltr">{iface}</span>
													{/if}
												</label>
												<Switch
													id="{uid}-link-{iface}"
													checked={!draft.down.includes(iface)}
													class={RTL_SWITCH_THUMB}
													onCheckedChange={(value) => setLinkAllowed(iface, value)}
													data-testid="sharing-policy-link-{iface}"
												/>
											</li>
										{/each}
									</ul>
							</section>
							{/if}

							<p class="text-muted-foreground text-xs">{m['network.sharing.policy.runtimeNote']()}</p>
						</div>
					</details>

					{#if steering?.state === 'steering_unavailable'}
						<p class="text-status-warning text-xs" role="status" data-testid="sharing-policy-not-applied">
							{m['network.sharing.policy.summaryNotInEffect']()}
						</p>
					{/if}
					<div class="flex flex-wrap items-center gap-2">
						<Button variant="ghost" size="sm" onclick={load}>
							<RotateCw aria-hidden="true" />
							{m['network.modem.sms.refresh']()}
						</Button>
						<span class="ms-auto flex items-center gap-2">
							{#if saved && !dirty && steering?.state !== 'steering_unavailable'}
								<span class="text-muted-foreground flex items-center gap-1 text-xs" role="status">
									<Check aria-hidden="true" class="text-status-success size-3.5" />
									{m['network.os.done']()}
								</span>
							{/if}
							{#if dirty}
								<Button variant="outline" size="sm" onclick={() => loaded && edit(loaded)}>
									{m['network.esim.cancel']()}
								</Button>
							{/if}
							<Button type="submit" size="sm" disabled={!dirty}>{m['network.modem.fiveG.apply']()}</Button>
						</span>
					</div>
				</fieldset>
			</form>
		{:else}
			<div>
				<Button variant="outline" size="sm" onclick={load} disabled={busy}>
					<RotateCw aria-hidden="true" />
					{m['network.modem.sms.refresh']()}
				</Button>
			</div>
		{/if}
	</div>
</details>
