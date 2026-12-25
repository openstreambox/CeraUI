<!--
  SlotsSection.svelte — the two RAUC root slots, side by side as one table
  (Todo 41).

  Rendered only on an image that carries the lagged slot mirror
  (`updateCapabilityView().slots`). `null` slots means the device could not read
  `rauc status`, which is its own sentence — never an empty table that reads
  like a board with no slots. RAUC answers no status while it installs, so during
  a system image install that absence is expected and the section says so. Every state is a WORD; the badge colour only
  reinforces it. Versions and mirror times are data and render as the device
  reported them. The booted slot's running version may come from os-release;
  it has no mirror line until a mirror timestamp exists. A standby slot that
  still holds a flashed system after the first update has neither a version nor
  a mirror on record, so it says what it holds instead of two missing records.
  A new system that is still being verified is "being checked", not "healthy":
  RAUC calls its slot good from the first start on. That it goes back to the
  previous version, now or if its check fails, is said only while the other slot
  is known to hold that version and nothing is writing it.
-->
<script lang="ts">
import { getLocale, m, resolveMessageKey } from '@ceraui/i18n/svelte';
import type { UpdateSlotStatus } from '@ceraui/rpc/schemas';

import Badge from '$lib/components/custom/Badge.svelte';
import {
	formatUpdateTime,
	previousVersionReady,
	slotHealthKey,
	slotLetter,
	slotStateKey,
} from '$lib/updates/update-view';

interface Props {
	/** `null` = the device answered but could not read the slots; `undefined` = not read. */
	slots: readonly UpdateSlotStatus[] | null | undefined;
	unavailable?: boolean;
	/** The standby slot is being written: what it held before is no longer there to fall back to. */
	standbyWriting?: boolean;
	/** A system image is being installed: the device cannot read its slots until it is done. */
	installing?: boolean;
	/** The running system is new and has not passed its check yet. */
	verifying?: boolean;
	checkFailed?: boolean;
}

let {
	slots,
	unavailable,
	standbyWriting = false,
	installing = false,
	verifying = false,
	checkFailed = false,
}: Props = $props();

const locale = $derived(getLocale());
const canGoBack = $derived(
	!unavailable && !standbyWriting && previousVersionReady(slots ?? []),
);
</script>

<section aria-labelledby="updates-slots-heading" class="space-y-2.5" data-testid="updates-slots">
	<h3 class="text-sm font-semibold" id="updates-slots-heading">{m['settings.updates.slots.title']()}</h3>

	{#if unavailable}
		<p class="border-status-warning/40 bg-status-warning/10 rounded-lg border px-4 py-3 text-sm" role="status" data-testid="inactive-slot-unavailable">
			{m['settings.updates.slots.backupUnavailable']()}
		</p>
	{/if}

	{#if slots === null || slots === undefined || slots.length === 0}
		<p
			class="border-border bg-muted/40 text-muted-foreground rounded-lg border px-4 py-3 text-sm"
			data-testid={installing ? 'update-slots-installing' : 'update-slots-unavailable'}
			role="status"
		>
			{installing
				? m['settings.updates.slots.installing']()
				: m['settings.updates.slots.unavailable']()}
		</p>
	{:else}
		<ul class="divide-border divide-y overflow-hidden rounded-lg border">
			{#each slots as slot (slot.name)}
				{const letter = $derived(slotLetter(slot))}
				{const healthKey = $derived(slotHealthKey(slot.bootStatus))}
				{const beingChecked = $derived(verifying && slot.state === 'booted' && slot.bootStatus !== 'bad')}
				{const fallsBack = $derived(slot.state === 'booted' && slot.bootStatus === 'bad')}
				{const mirrored = $derived(formatUpdateTime(slot.lastSyncedAt, locale))}
				<li
					class="space-y-1.5 px-4 py-3"
					data-slot-name={slot.name}
					data-slot-state={slot.state}
					data-testid={`update-slot-${letter}`}
				>
					<div class="flex flex-wrap items-center gap-2">
						<span class="text-sm font-semibold">{m['settings.updates.slots.slot']({ letter })}</span>
						<Badge
							label={resolveMessageKey(slotStateKey(slot.state))}
							variant={slot.state === 'booted' ? 'success' : 'neutral'}
						/>
						{#if beingChecked && checkFailed}
							<Badge label={m['settings.updates.system.bootCheckFailed']()} variant="error" />
						{:else if beingChecked}
							<Badge label={m['settings.updates.slots.verifying']()} variant="info" />
						{:else if healthKey}
							<Badge
								label={resolveMessageKey(healthKey)}
								variant={slot.bootStatus === 'bad' ? 'error' : 'success'}
							/>
						{/if}
					</div>
					{#if canGoBack && ((beingChecked && !checkFailed) || fallsBack)}
						<p class="text-xs" data-testid="update-slot-fallback-note">
							{fallsBack
								? m['settings.updates.slots.badNote']()
								: m['settings.updates.slots.verifyingNote']()}
						</p>
					{/if}
					{#if slot.holdsEarlierSystem && !standbyWriting}
						<p class="text-muted-foreground text-xs">
							{m['settings.updates.slots.earlierSystem']()}
						</p>
					{:else}
						<p class="text-sm">
							{#if slot.version}
								<span class="font-mono text-xs" dir="ltr">{slot.version}</span>
							{:else}
								<span class="text-muted-foreground text-xs">{m['settings.updates.slots.versionUnknown']()}</span>
							{/if}
						</p>
						{#if mirrored}
							<p class="text-muted-foreground text-xs">
								{m['settings.updates.slots.lastSynced']({ time: mirrored })}
							</p>
						{:else if slot.state !== 'booted'}
							<p class="text-muted-foreground text-xs">
								{m['settings.updates.slots.neverSynced']()}
							</p>
						{/if}
					{/if}
				</li>
			{/each}
		</ul>
	{/if}
</section>
