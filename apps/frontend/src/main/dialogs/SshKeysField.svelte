<!--
  SshKeysField.svelte — the SSH public keys of the default user, inside SSH Access.

  Lists, adds and removes the keys in the user's authorized_keys store. Password
  login is not touched: the hint says so, and nothing here can turn it off.

  THE LIST SHOWS ONLY WHAT THE DEVICE SAID. Every response carries the store's
  current list (a refusal included, unless the store itself could not be read),
  and the view adopts it rather than patching its own copy. When a call gets no
  answer, the outcome is `unknown` and the list is read again, so the operator
  sees what the device holds before trying again.

  A PASTED PRIVATE KEY DOES NOT STAY ON SCREEN. The backend refuses it before
  anything is written, and the field clears the text area so the secret is not
  left in the page.

  Entries the list does not show (an entry with options, for instance) are
  counted, not hidden: the operator is told they exist and stay in place.
-->
<script lang="ts">
import { m } from '@ceraui/i18n/svelte';
import type { SshKeysResponse, SshPublicKey } from '@ceraui/rpc/schemas';
import { KeyRound, LoaderCircle, Plus, Trash2 } from '@lucide/svelte';
import { onMount } from 'svelte';

import MutationOutcomeBand from '$lib/components/custom/MutationOutcomeBand.svelte';
import { Button } from '$lib/components/ui/button';
import { Label } from '$lib/components/ui/label';
import { Textarea } from '$lib/components/ui/textarea';
import { type SshKeyRow, sshKeyRefusalMessage, sshKeyRow } from '$lib/helpers/ssh-keys';
import { type MutationOutcome, mutationOutcome } from '$lib/modem/mutation-outcome';
import { rpc } from '$lib/rpc/client';
import { cn } from '$lib/utils';

interface Props {
	/** The account the keys log in as, for the hint. */
	user: string;
}

let { user }: Props = $props();

type Phase = 'loading' | 'ready' | 'unavailable' | 'load_failed';

let phase = $state<Phase>('loading');
let keys = $state<SshPublicKey[]>([]);
let otherLines = $state(0);
let draft = $state('');
let busy = $state(false);
let outcome = $state<MutationOutcome | undefined>(undefined);

const rows = $derived(keys.map(sshKeyRow));

/** Adopt the device's list, or report that the store cannot be read. */
function adopt(res: SshKeysResponse): void {
	if (!res.success && res.error === 'store_unavailable') {
		phase = 'unavailable';
		return;
	}
	keys = res.keys;
	otherLines = res.otherLines;
	phase = 'ready';
}

async function load(quiet = false): Promise<void> {
	if (!quiet) phase = 'loading';
	try {
		const res = await rpc.system.sshKeysList();
		if (res.success || res.error === 'store_unavailable') adopt(res);
		else phase = 'load_failed';
	} catch {
		phase = 'load_failed';
	}
}

function refused(res: SshKeysResponse): MutationOutcome | undefined {
	return res.error === undefined
		? mutationOutcome('unknown', m['advanced.sshKeys.unknown']())
		: mutationOutcome('refused', sshKeyRefusalMessage(res.error));
}

async function add(): Promise<void> {
	if (busy) return;
	busy = true;
	outcome = undefined;
	const before = new Set(keys.map((key) => key.fingerprint));
	try {
		const res = await rpc.system.sshKeyAdd({ key: draft });
		adopt(res);
		if (res.success) {
			const added = res.keys.find((key) => !before.has(key.fingerprint));
			const name = added ? sshKeyRow(added).name : m['advanced.sshKeys.noComment']();
			outcome = mutationOutcome('applied', m['advanced.sshKeys.added']({ name }));
			draft = '';
		} else {
			outcome = refused(res);
			if (res.error === 'private_key') draft = '';
		}
	} catch {
		outcome = mutationOutcome('unknown', m['advanced.sshKeys.unknown']());
		await load(true);
	} finally {
		busy = false;
	}
}

async function remove(row: SshKeyRow): Promise<void> {
	if (busy) return;
	busy = true;
	outcome = undefined;
	try {
		const res = await rpc.system.sshKeyRemove({ fingerprint: row.fingerprint });
		adopt(res);
		outcome = res.success
			? mutationOutcome('applied', m['advanced.sshKeys.removed']({ name: row.name }))
			: refused(res);
	} catch {
		outcome = mutationOutcome('unknown', m['advanced.sshKeys.unknown']());
		await load(true);
	} finally {
		busy = false;
	}
}

onMount(() => {
	void load();
});
</script>

<section aria-labelledby="ssh-keys-title" class="space-y-3" data-testid="ssh-keys">
	<div>
		<h3 id="ssh-keys-title" class="text-sm font-medium">{m['advanced.sshKeys.title']()}</h3>
		<p class="text-muted-foreground text-xs">{m['advanced.sshKeys.hint']({ sshUser: user })}</p>
	</div>

	{#if phase === 'loading'}
		<p class="text-muted-foreground flex items-center gap-2 text-xs" data-testid="ssh-keys-loading" role="status">
			<LoaderCircle aria-hidden="true" class="size-3.5 animate-spin motion-reduce:animate-none" />
			{m['advanced.sshKeys.loading']()}
		</p>
	{:else if phase === 'unavailable'}
		<p class="bg-muted/40 rounded-lg border px-3 py-2.5 text-xs" data-testid="ssh-keys-unavailable" role="status">
			{m['advanced.sshKeys.unavailable']()}
		</p>
	{:else if phase === 'load_failed'}
		<div
			class="bg-muted/40 flex items-center justify-between gap-3 rounded-lg border px-3 py-2 text-xs"
			data-testid="ssh-keys-load-failed"
			role="status"
		>
			<span>{m['advanced.sshKeys.loadFailed']()}</span>
			<Button class="shrink-0" data-testid="ssh-keys-retry" onclick={() => void load()} size="sm" variant="outline">
				{m['advanced.sshKeys.retry']()}
			</Button>
		</div>
	{:else}
		{#if rows.length === 0}
			<p class="text-muted-foreground rounded-lg border border-dashed px-3 py-2.5 text-xs" data-testid="ssh-keys-empty">
				{m['advanced.sshKeys.empty']()}
			</p>
		{:else}
			<ul class="divide-y rounded-lg border" data-testid="ssh-keys-list">
				{#each rows as row (row.fingerprint)}
					<li class="flex items-center gap-3 px-3 py-2.5" data-testid="ssh-key-row">
						<KeyRound aria-hidden="true" class="text-muted-foreground size-4 shrink-0" />
						<div class="min-w-0 flex-1">
							<p class="flex min-w-0 items-baseline gap-2 text-sm">
								<span
									class={cn('truncate font-medium', row.unnamed && 'text-muted-foreground italic')}
									data-testid="ssh-key-name">{row.name}</span
								>
								<span class="text-muted-foreground shrink-0 text-xs" data-testid="ssh-key-type">{row.typeLabel}</span>
							</p>
							<p class="text-muted-foreground font-mono text-xs break-all" data-testid="ssh-key-fingerprint">
								{row.fingerprint}
							</p>
						</div>
						<Button
							aria-label={m['advanced.sshKeys.remove']({ name: row.name })}
							class="size-8 shrink-0 rounded-md"
							data-testid="ssh-key-remove"
							disabled={busy}
							onclick={() => void remove(row)}
							size="icon"
							variant="ghost"
						>
							<Trash2 class="size-4" />
						</Button>
					</li>
				{/each}
			</ul>
		{/if}
		{#if otherLines > 0}
			<p class="text-muted-foreground text-xs" data-testid="ssh-keys-other">
				{m['advanced.sshKeys.otherLines']({ count: otherLines })}
			</p>
		{/if}

		<div class="space-y-2">
			<Label class="text-sm font-medium" for="ssh-key-input">{m['advanced.sshKeys.inputLabel']()}</Label>
			<Textarea
				id="ssh-key-input"
				class="max-h-40 font-mono break-all"
				autocapitalize="off"
				autocomplete="off"
				bind:value={draft}
				data-testid="ssh-key-input"
				disabled={busy}
				placeholder={m['advanced.sshKeys.placeholder']()}
				rows={2}
				spellcheck={false}
			/>
			<Button class="w-full gap-2" data-testid="ssh-key-add" disabled={busy} onclick={() => void add()} variant="outline">
				{#if busy}
					<LoaderCircle aria-hidden="true" class="size-4 animate-spin motion-reduce:animate-none" />
				{:else}
					<Plus aria-hidden="true" class="size-4" />
				{/if}
				{m['advanced.sshKeys.add']()}
			</Button>
		</div>
	{/if}

	<MutationOutcomeBand name="ssh-keys" {outcome} />
</section>
