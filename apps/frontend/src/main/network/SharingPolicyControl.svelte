<!--
  SharingPolicyControl.svelte: which uplinks hotspot and shared-LAN clients use.

  Closed, it is one line: "Clients use: Automatic · all working links". Open,
  it offers the three modes. The preferred order and which links clients may
  use sit behind "Advanced". The backend's per-kind numbers are shown as an
  order (drag handle, or the up and down buttons) in which a kind may share
  its place with the one above; see sharing-policy-view.ts.
-->
<script lang="ts">
import { m } from '@ceraui/i18n/svelte';
import {
	ArrowDown,
	ArrowUp,
	Check,
	ChevronRight,
	EthernetPort,
	GripVertical,
	RadioTower,
	RotateCw,
	Wifi,
} from '@lucide/svelte';
import { onMount, tick } from 'svelte';

import { Button } from '$lib/components/ui/button';
import { Checkbox } from '$lib/components/ui/checkbox';
import { Switch } from '$lib/components/ui/switch';
import { rpc } from '$lib/rpc/client';
import { cn } from '$lib/utils';

import {
	draftFromPolicy,
	dropIndex,
	listedInterfaces,
	moveKind,
	type PolicyDraft,
	placeNumbers,
	policyFromDraft,
	type SharingMode,
	sameDraft,
	setShare,
	summarize,
	type UplinkKind,
} from './sharing-policy-view';

let { interfaces = [] }: { interfaces?: string[] } = $props();

const uid = $props.id();

let loaded = $state<PolicyDraft>();
let draft = $state<PolicyDraft>();
let busy = $state(false);
let failed = $state(false);
let applied = $state(false);
let announcement = $state('');
let dragging = $state<UplinkKind>();
let rows = $state<Record<string, HTMLElement | undefined>>({});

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
		automatic: m['network.sharing.policy.automaticHelp'],
		'wired-only': m['network.sharing.policy.wiredHelp'],
		'cellular-only': m['network.sharing.policy.cellularHelp'],
	})[mode]();

const dirty = $derived(!!draft && !!loaded && !sameDraft(draft, loaded));
/** 1-based place per row; rows that share a place show the same number. */
const places = $derived(draft ? placeNumbers(draft) : []);
const listed = $derived(listedInterfaces(interfaces, draft?.down ?? []));

/** The closed line. It speaks for what is applied, never for an unsaved edit. */
const summaryText = $derived.by(() => {
	if (!loaded) return failed ? m['network.sharing.policy.unknown']() : m['network.sharing.policy.reading']();
	const summary = summarize(loaded);
	let text: string;
	if (summary.kind === 'all') text = m['network.sharing.policy.summaryAll']();
	else if (summary.kind === 'ordered') {
		// Three kinds in two or more places: the first place holds one kind or two.
		const [a, b] = summary.groups[0] ?? [];
		text =
			a && b
				? m['network.sharing.policy.summaryPairFirst']({ a: kindName(a), b: kindName(b) })
				: m['network.sharing.policy.summaryFirst']({ first: a ? kindName(a) : '' });
	} else text = modeName(summary.kind);
	if (summary.down.length > 0) {
		text += ` · ${m['network.sharing.policy.summaryDown']({ names: summary.down.join(', ') })}`;
	}
	return text;
});

async function load() {
	busy = true;
	applied = false;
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
		applied = true;
	} catch {
		failed = true;
	} finally {
		busy = false;
	}
}

function edit(next: PolicyDraft) {
	draft = next;
	applied = false;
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

function setShared(index: number, shares: boolean) {
	if (draft) edit({ ...draft, ...setShare(draft, index, shares) });
}

async function move(kind: UplinkKind, to: number, focus?: 'up' | 'down' | 'handle') {
	if (!draft) return;
	const from = draft.kinds.indexOf(kind);
	const next = moveKind(draft, from, to);
	if (next === draft) return;
	edit({ ...draft, ...next });
	announcement = m['network.sharing.policy.moved']({
		kind: kindName(kind),
		position: String(next.kinds.indexOf(kind) + 1),
	});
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

function onHandleDown(event: PointerEvent, kind: UplinkKind) {
	if (event.button !== 0) return;
	(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
	dragging = kind;
}

function onHandleMove(event: PointerEvent) {
	if (!dragging || !draft) return;
	const midpoints = draft.kinds.map((kind) => {
		const rect = rows[kind]?.getBoundingClientRect();
		return rect ? rect.top + rect.height / 2 : 0;
	});
	const from = draft.kinds.indexOf(dragging);
	const to = dropIndex(event.clientY, midpoints, from);
	if (to !== from) void move(dragging, to);
}

function onHandleUp(event: PointerEvent) {
	const target = event.currentTarget as HTMLElement;
	if (target.hasPointerCapture(event.pointerId)) target.releasePointerCapture(event.pointerId);
	dragging = undefined;
}

const SUMMARY =
	'flex min-h-[var(--touch-target-min)] cursor-pointer list-none items-center gap-2 select-none [&::-webkit-details-marker]:hidden';
</script>

{#snippet kindIcon(kind: UplinkKind)}
	{#if kind === 'wired'}
		<EthernetPort aria-hidden="true" class="text-muted-foreground size-4 shrink-0" />
	{:else if kind === 'wifi'}
		<Wifi aria-hidden="true" class="text-muted-foreground size-4 shrink-0" />
	{:else}
		<RadioTower aria-hidden="true" class="text-muted-foreground size-4 shrink-0" />
	{/if}
{/snippet}

<details class="group/policy bg-background mb-3 rounded-lg border" data-testid="sharing-policy">
	<summary class={cn(SUMMARY, 'px-3 py-2.5')} data-testid="sharing-policy-toggle">
		<span class="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
			<span class="text-muted-foreground text-sm">{m['network.sharing.policy.label']()}</span>
			<span class="text-sm font-medium" data-testid="sharing-policy-summary">{summaryText}</span>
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
							{m['network.sharing.policy.advanced']()}
						</summary>

						<div class="flex flex-col gap-5 pt-2 ps-6">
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
									<ol class="flex flex-col" data-testid="sharing-policy-order">
										{#each draft.kinds as kind, i (kind)}
											<li bind:this={rows[kind]} data-kind={kind} class="flex flex-col">
												{#if i > 0}
													<label
														for="{uid}-share-{kind}"
														class="text-muted-foreground flex min-h-[max(1.75rem,var(--touch-target-min))] cursor-pointer items-center gap-2 ps-10 text-xs"
													>
														<Checkbox
															id="{uid}-share-{kind}"
															checked={draft.sharesWithAbove[i]}
															onCheckedChange={(value) => setShared(i, value)}
															data-testid="sharing-policy-share-{kind}"
														/>
														{m['network.sharing.policy.share']({ kind: kindName(draft.kinds[i - 1] ?? kind) })}
													</label>
												{/if}
												<div
													class={cn(
														'bg-card flex items-center gap-2 rounded-md border py-1 ps-1 pe-1',
														dragging === kind && 'ring-ring/50 shadow-md ring-2',
													)}
												>
													<button
														type="button"
														data-focus="handle"
														class="text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 flex size-8 min-h-[var(--touch-target-min)] min-w-[var(--touch-target-min)] cursor-grab touch-none items-center justify-center rounded-md outline-none focus-visible:ring-3 active:cursor-grabbing disabled:cursor-not-allowed"
														aria-label={m['network.sharing.policy.reorder']({ kind: kindName(kind) })}
														aria-describedby="{uid}-reorder-hint"
														onpointerdown={(event) => onHandleDown(event, kind)}
														onpointermove={onHandleMove}
														onpointerup={onHandleUp}
														onpointercancel={onHandleUp}
														onkeydown={(event) => onHandleKey(event, kind, i)}
													>
														<GripVertical aria-hidden="true" class="size-4" />
													</button>
													<span
														class="text-muted-foreground w-4 text-center text-xs tabular-nums"
														data-testid="sharing-policy-place-{kind}"
													>
														{places[i]}
													</span>
													{@render kindIcon(kind)}
													<span class="min-w-0 flex-1 truncate text-sm">{kindName(kind)}</span>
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
														disabled={i === draft.kinds.length - 1}
														aria-label={m['network.sharing.policy.moveDown']({ kind: kindName(kind) })}
														onclick={() => move(kind, i + 1, 'down')}
													>
														<ArrowDown aria-hidden="true" />
													</Button>
												</div>
											</li>
										{/each}
									</ol>
								</fieldset>
								<p id="{uid}-reorder-hint" class="sr-only">{m['network.sharing.policy.reorderHint']()}</p>
								<p class="sr-only" aria-live="polite">{announcement}</p>
							</section>

							<!-- Links clients may use -->
							<section class="flex flex-col gap-2" aria-labelledby="{uid}-links">
								<div>
									<h3 id="{uid}-links" class="text-sm font-medium">{m['network.sharing.policy.links']()}</h3>
									<p class="text-muted-foreground text-xs">{m['network.sharing.policy.linksHelp']()}</p>
								</div>
								{#if listed.length === 0}
									<p class="text-muted-foreground text-sm">{m['network.sharing.policy.noLinks']()}</p>
								{:else}
									<ul class="divide-y rounded-md border">
										{#each listed as iface (iface)}
											<li class="flex min-h-[max(2.5rem,var(--touch-target-min))] items-center justify-between gap-3 px-3">
												<label for="{uid}-link-{iface}" class="font-mono text-sm">{iface}</label>
												<Switch
													id="{uid}-link-{iface}"
													checked={!draft.down.includes(iface)}
													onCheckedChange={(value) => setLinkAllowed(iface, value)}
													data-testid="sharing-policy-link-{iface}"
												/>
											</li>
										{/each}
									</ul>
								{/if}
							</section>

							<p class="text-muted-foreground text-xs">{m['network.sharing.policy.runtimeNote']()}</p>
						</div>
					</details>

					<div class="flex flex-wrap items-center gap-2">
						<Button variant="ghost" size="sm" onclick={load}>
							<RotateCw aria-hidden="true" />
							{m['network.sharing.policy.load']()}
						</Button>
						<span class="ms-auto flex items-center gap-2">
							{#if applied && !dirty}
								<span class="text-muted-foreground flex items-center gap-1 text-xs" role="status">
									<Check aria-hidden="true" class="text-status-success size-3.5" />
									{m['network.sharing.policy.applied']()}
								</span>
							{/if}
							{#if dirty}
								<Button variant="outline" size="sm" onclick={() => loaded && edit(loaded)}>
									{m['network.sharing.policy.discard']()}
								</Button>
							{/if}
							<Button type="submit" size="sm" disabled={!dirty}>{m['network.sharing.policy.apply']()}</Button>
						</span>
					</div>
				</fieldset>
			</form>
		{:else}
			<div>
				<Button variant="outline" size="sm" onclick={load} disabled={busy}>
					<RotateCw aria-hidden="true" />
					{m['network.sharing.policy.load']()}
				</Button>
			</div>
		{/if}
	</div>
</details>
