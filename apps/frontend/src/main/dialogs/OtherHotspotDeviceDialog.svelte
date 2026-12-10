<!--
  OtherHotspotDeviceDialog.svelte: one form for a device that was set up for
  another hotspot.

  Two parts, one Save:
  • Saved ingest addresses (`network.getSavedIngest` / `setSavedIngest`): the
    address the device still publishes to, answered on this device's networks.
  • Extra Wi-Fi names (`network.getHotspotExtraNames` / `setHotspotExtraNames`):
    names the hotspot also answers, each with its own password. This part is
    rendered ONLY when the running image reports the capability. Without it the
    part is absent, not greyed out: there is nothing the operator can do about
    it from here, so a disabled form would only be noise.

  Passwords never come back from the device. A row loaded from the device shows
  "Saved password kept" and sends no password, which keeps the saved one; typing
  a new one replaces it.

  Each part is written on its own and reports its own refusal or failure
  inline, so a refused address never hides a stored name or the other way
  round. Addresses that could not be read are not written at all: saving an
  empty or stale list would erase the device's saved ones.
-->
<script lang="ts">
import { m } from '@ceraui/i18n/svelte';
import {
	HOTSPOT_EXTRA_NAME_LIMIT,
	type HotspotExtraNameProblem,
	type HotspotExtraNamesStatus,
	SAVED_INGEST_URL_LIMIT,
	SAVED_INGEST_URL_MAX_LENGTH,
	type SavedIngestRejection,
	type SavedIngestStatus,
} from '@ceraui/rpc/schemas';
import { Eye, EyeOff, Plus, Router, X } from '@lucide/svelte';

import { AppDialog } from '$lib/components/dialogs';
import { Button } from '$lib/components/ui/button';
import { Input } from '$lib/components/ui/input';
import { Label } from '$lib/components/ui/label';
import { rpc } from '$lib/rpc/client';

interface Props {
	open?: boolean;
}

let { open = $bindable(false) }: Props = $props();

type State = SavedIngestStatus['state'];
type NameRow = {
	name: string;
	password: string;
	/**
	 * The name this row was loaded with. While the name is unchanged an empty
	 * password keeps the saved one.
	 */
	savedName?: string;
	show: boolean;
};

let loading = $state(false);
let saving = $state(false);
let savedNotice = $state(false);
let ingestLoadFailed = $state(false);
let ingestFailed = $state(false);
let namesFailed = $state(false);

let urls = $state<string[]>([]);
let urlReasons = $state<(SavedIngestRejection | undefined)[]>([]);
let ingestState = $state<State>('off');

let names = $state<HotspotExtraNamesStatus | null>(null);
let rows = $state<NameRow[]>([]);
let nameProblems = $state<{ index: number; field: 'name' | 'password'; reason: HotspotExtraNameProblem }[]>([]);

const supported = $derived(names?.supported === true);

// Each opening starts a new generation. A load or write that answers after a
// later opening belongs to a dialog that is gone, and is dropped.
let generation = 0;

function applyIngest(status: SavedIngestStatus): void {
	urls = status.entries.map((entry) => entry.url);
	urlReasons = status.entries.map((entry) => entry.reason);
	ingestState = status.state;
}

function applyNames(status: HotspotExtraNamesStatus): void {
	names = status;
	rows = status.names.map((name) => ({ name, password: '', savedName: name, show: false }));
}

async function load(): Promise<void> {
	const current = ++generation;
	loading = true;
	saving = false;
	savedNotice = false;
	ingestFailed = false;
	namesFailed = false;
	nameProblems = [];
	const [ingest, extra] = await Promise.allSettled([
		rpc.network.getSavedIngest(),
		rpc.network.getHotspotExtraNames(),
	]);
	if (current !== generation) return;
	ingestLoadFailed = ingest.status !== 'fulfilled';
	if (ingest.status === 'fulfilled') applyIngest(ingest.value);
	// A device that cannot answer the names call has no names part at all.
	if (extra.status === 'fulfilled') applyNames(extra.value);
	else names = null;
	loading = false;
}

$effect(() => {
	if (open) void load();
});

function nonEmptyUrls(): string[] {
	return urls.map((url) => url.trim()).filter((url) => url !== '');
}

async function saveIngest(current: number): Promise<boolean> {
	try {
		const result = await rpc.network.setSavedIngest({ urls: nonEmptyUrls() });
		if (current !== generation) return false;
		if (result.saved) {
			applyIngest(result.status);
			return true;
		}
		const reasons = new Map(result.status.entries.map((entry) => [entry.url, entry.reason]));
		urlReasons = urls.map((url) => reasons.get(url.trim()));
	} catch {
		if (current === generation) ingestFailed = true;
	}
	return false;
}

async function saveNames(current: number): Promise<boolean> {
	try {
		const extra = await rpc.network.setHotspotExtraNames({
			entries: rows.map((row) => ({
				name: row.name,
				...(row.password === '' ? {} : { password: row.password }),
			})),
		});
		if (current !== generation) return false;
		if (extra.saved) {
			applyNames(extra.status);
			return true;
		}
		names = extra.status;
		nameProblems = extra.problems;
	} catch {
		if (current === generation) namesFailed = true;
	}
	return false;
}

async function save(): Promise<void> {
	if (saving) return;
	const current = generation;
	saving = true;
	savedNotice = false;
	ingestFailed = false;
	namesFailed = false;
	nameProblems = [];
	// Neither write waits on or is skipped by the other.
	const writes = [
		...(ingestLoadFailed ? [] : [saveIngest(current)]),
		...(supported ? [saveNames(current)] : []),
	];
	const results = await Promise.all(writes);
	if (current !== generation) return;
	saving = false;
	savedNotice = results.length > 0 && results.every(Boolean);
}

function problemOf(index: number, field: 'name' | 'password'): HotspotExtraNameProblem | undefined {
	return nameProblems.find((problem) => problem.index === index && problem.field === field)?.reason;
}

const stateText = $derived({
	off: m["network.otherHotspot.state.off"](),
	waiting: m["network.otherHotspot.state.waiting"](),
	active: m["network.otherHotspot.state.active"](),
	unsupported: m["network.otherHotspot.state.unsupported"](),
	failed: m["network.otherHotspot.state.failed"](),
} satisfies Record<State, string>);

const reasonText = $derived({
	not_a_url: m["network.otherHotspot.reason.not_a_url"](),
	protocol: m["network.otherHotspot.reason.protocol"](),
	address: m["network.otherHotspot.reason.address"](),
	port: m["network.otherHotspot.reason.port"](),
	path: m["network.otherHotspot.reason.path"](),
	stream_id: m["network.otherHotspot.reason.stream_id"](),
	duplicate: m["network.otherHotspot.reason.duplicate"](),
	protocol_off: m["network.otherHotspot.reason.protocol_off"](),
	same_network: m["network.otherHotspot.reason.same_network"](),
} satisfies Record<SavedIngestRejection, string>);

const problemText = $derived({
	name_length: m["network.otherHotspot.problem.name_length"](),
	name_charset: m["network.otherHotspot.problem.name_charset"](),
	same_as_main: m["network.otherHotspot.problem.same_as_main"](),
	duplicate: m["network.otherHotspot.problem.duplicate"](),
	password_missing: m["network.otherHotspot.problem.password_missing"](),
	password_length: m["network.otherHotspot.problem.password_length"](),
	password_charset: m["network.otherHotspot.problem.password_charset"](),
} satisfies Record<HotspotExtraNameProblem, string>);
</script>

<AppDialog
	bind:open
	closeOnPrimary={false}
	description={m["network.otherHotspot.desc"]()}
	icon={Router}
	onPrimary={() => void save()}
	primaryDisabled={loading}
	primaryLoading={saving}
	title={m["network.otherHotspot.title"]()}
>
	<div class="space-y-6" data-testid="other-hotspot-form">
		<!-- Saved ingest addresses -->
		<section aria-labelledby="other-hotspot-ingest" class="space-y-3" data-testid="other-hotspot-ingest">
			<div class="space-y-1">
				<div class="flex items-baseline justify-between gap-3">
					<h3 class="text-sm font-semibold" id="other-hotspot-ingest">{m["network.otherHotspot.ingestHeading"]()}</h3>
					<span class="text-muted-foreground text-xs" data-testid="other-hotspot-ingest-state">{stateText[ingestState]}</span>
				</div>
				<p class="text-muted-foreground text-xs">{m["network.otherHotspot.ingestHint"]()}</p>
			</div>
			{#if ingestLoadFailed}
				<p class="text-destructive text-xs" data-testid="other-hotspot-ingest-load-failed" role="status">{m["network.otherHotspot.loadFailed"]()}</p>
			{:else}
			{#each urls as _, index (index)}
				{const reason = $derived(urlReasons[index])}
				<div class="space-y-1">
					<Label class="sr-only" for={`other-hotspot-url-${index}`}>{m["network.otherHotspot.urlLabel"]({ number: index + 1 })}</Label>
					<div class="flex items-center gap-2">
						<Input
							id={`other-hotspot-url-${index}`}
							aria-describedby={reason ? `other-hotspot-url-${index}-reason` : undefined}
							aria-invalid={Boolean(reason)}
							autocapitalize="none"
							autocomplete="off"
							autocorrect="off"
							class="font-mono text-sm"
							data-testid={`other-hotspot-url-${index}`}
							dir="ltr"
							inputmode="url"
							maxlength={SAVED_INGEST_URL_MAX_LENGTH}
							placeholder="rtmp://encoder.local/live/key"
							spellcheck={false}
							bind:value={urls[index]}
						/>
						<Button
							aria-label={m["network.otherHotspot.remove"]()}
							class="size-9 shrink-0"
							onclick={() => {
								urls.splice(index, 1);
								urlReasons.splice(index, 1);
							}}
							size="icon"
							type="button"
							variant="ghost"
						>
							<X class="size-4" />
						</Button>
					</div>
					{#if reason}
						<p class="text-destructive text-xs" id={`other-hotspot-url-${index}-reason`}>{reasonText[reason]}</p>
					{/if}
				</div>
			{/each}
			{#if urls.length < SAVED_INGEST_URL_LIMIT}
				<Button
					class="gap-1.5"
					data-testid="other-hotspot-add-url"
					onclick={() => urls.push('')}
					size="sm"
					type="button"
					variant="outline"
				>
					<Plus class="size-4" />
					{m["network.otherHotspot.addUrl"]()}
				</Button>
			{/if}
			{/if}
			{#if ingestFailed}
				<p class="text-destructive text-xs" data-testid="other-hotspot-ingest-failed" role="status">{m["network.otherHotspot.state.failed"]()}</p>
			{/if}
		</section>

		{#if supported && names}
			<!-- Extra Wi-Fi names: only on an image that can carry them. -->
			<section aria-labelledby="other-hotspot-names" class="space-y-3 border-t pt-5" data-testid="other-hotspot-names">
				<div class="space-y-1">
					<div class="flex items-baseline justify-between gap-3">
						<h3 class="text-sm font-semibold" id="other-hotspot-names">{m["network.otherHotspot.namesHeading"]()}</h3>
						<span class="text-muted-foreground text-xs" data-testid="other-hotspot-names-state">{stateText[names.state]}</span>
					</div>
					<p class="text-muted-foreground text-xs">{m["network.otherHotspot.namesHint"]()}</p>
				</div>
				{#if names.wpa3Skipped}
					<div
						class="border-status-warning/30 bg-status-warning/10 rounded-lg border px-3 py-2 text-xs"
						data-testid="other-hotspot-wpa3-skipped"
						role="status"
					>
						{m["network.otherHotspot.wpa3Skipped"]()}
					</div>
				{/if}
				{#each rows as row, index (index)}
					{const nameProblem = $derived(problemOf(index, 'name'))}
					{const passwordProblem = $derived(problemOf(index, 'password'))}
					<div class="space-y-2 rounded-lg border p-3" data-testid={`other-hotspot-name-row-${index}`}>
						<div class="flex items-center gap-2">
							<div class="min-w-0 flex-1 space-y-1">
								<Label class="text-xs font-medium" for={`other-hotspot-name-${index}`}>{m["network.otherHotspot.nameLabel"]({ number: index + 1 })}</Label>
								<Input
									id={`other-hotspot-name-${index}`}
									aria-invalid={Boolean(nameProblem)}
									autocapitalize="none"
									autocomplete="off"
									autocorrect="off"
									data-testid={`other-hotspot-name-${index}`}
									maxlength={64}
									spellcheck={false}
									bind:value={row.name}
								/>
							</div>
							<Button
								aria-label={m["network.otherHotspot.remove"]()}
								class="mt-5 size-9 shrink-0"
								onclick={() => {
									rows.splice(index, 1);
									nameProblems = [];
								}}
								size="icon"
								type="button"
								variant="ghost"
							>
								<X class="size-4" />
							</Button>
						</div>
						{#if nameProblem}
							<p class="text-destructive text-xs">{problemText[nameProblem]}</p>
						{/if}
						<div class="space-y-1">
							<Label class="text-xs font-medium" for={`other-hotspot-password-${index}`}>{m["network.otherHotspot.passwordLabel"]()}</Label>
							<div class="relative">
								<Input
									id={`other-hotspot-password-${index}`}
									aria-invalid={Boolean(passwordProblem)}
									autocapitalize="none"
									autocomplete="new-password"
									autocorrect="off"
									class="pe-10"
									data-testid={`other-hotspot-password-${index}`}
									maxlength={63}
									placeholder={row.savedName !== undefined && row.name === row.savedName ? m["network.otherHotspot.passwordKept"]() : ''}
									spellcheck={false}
									type={row.show ? 'text' : 'password'}
									bind:value={row.password}
								/>
								<Button
									aria-label={row.show ? m["network.otherHotspot.hidePassword"]() : m["network.otherHotspot.showPassword"]()}
									class="absolute end-1 top-1/2 size-8 -translate-y-1/2 rounded-md"
									onclick={() => (row.show = !row.show)}
									size="icon"
									type="button"
									variant="ghost"
								>
									{#if row.show}
										<EyeOff class="size-4" />
									{:else}
										<Eye class="size-4" />
									{/if}
								</Button>
							</div>
							{#if passwordProblem}
								<p class="text-destructive text-xs">{problemText[passwordProblem]}</p>
							{/if}
						</div>
					</div>
				{/each}
				{#if rows.length < HOTSPOT_EXTRA_NAME_LIMIT}
					<Button
						class="gap-1.5"
						data-testid="other-hotspot-add-name"
						onclick={() => rows.push({ name: '', password: '', show: false })}
						size="sm"
						type="button"
						variant="outline"
					>
						<Plus class="size-4" />
						{m["network.otherHotspot.addName"]()}
					</Button>
				{/if}
				{#if namesFailed}
					<p class="text-destructive text-xs" data-testid="other-hotspot-names-failed" role="status">{m["network.otherHotspot.state.failed"]()}</p>
				{/if}
			</section>
		{/if}

		{#if savedNotice}
			<p class="text-muted-foreground text-sm" data-testid="other-hotspot-saved" role="status">{m["network.otherHotspot.saved"]()}</p>
		{/if}
	</div>
</AppDialog>
