<script lang="ts">
import { m } from '@ceraui/i18n/svelte';
import type { CarrierConfigOptionsOutput, CarrierConfigStatusOutput, SetCarrierConfigInput } from '@ceraui/rpc/schemas';
import SimpleAlertDialog from '$lib/components/custom/simple-alert-dialog.svelte';
import { Button } from '$lib/components/ui/button';
import { loadWithinBound } from '$lib/modem/async-surface';
import { rpc } from '$lib/rpc';

let { device, stableKey }: { device: string; stableKey: string } = $props();
let offer = $state<CarrierConfigOptionsOutput>();
let optionsError = $state<'failed' | 'timed-out'>();
let optionsLoad = 0;
let status = $state<CarrierConfigStatusOutput>({ status: 'idle' });
let selected = $state('');
let submitting = $state(false);
let cancelling = $state(false);
let requestFailed = $state(false);
const pending = $derived(status.status === 'switching' || status.status === 'restoring');
const checkingRemap = $derived(status.status === 'checking_remap');
const visibleStatus = $derived(status.status !== 'idle' && !checkingRemap);
const selectionId = $props.id();
const available = $derived(offer?.status === 'available' ? offer : undefined);
const selectedName = $derived(selected === 'automatic'
	? m['network.modem.carrierConfig.automatic']()
	: available?.options.find((option) => `manual:${option.id}` === selected)?.name);

async function loadOptions(target: { device: string; stableKey: string }) {
	const load = ++optionsLoad;
	optionsError = undefined;
	const result = await loadWithinBound('getCarrierConfigOptions', () => rpc.modems.getCarrierConfigOptions(target));
	if (load !== optionsLoad || target.device !== device || target.stableKey !== stableKey) return;
	offer = result.phase === 'loaded' ? result.value : undefined;
	optionsError = result.phase === 'loaded' ? undefined : result.phase;
	selected = '';
}

function readStatus(key: string) {
	return loadWithinBound('getCarrierConfigStatus', () => rpc.modems.getCarrierConfigStatus({ stableKey: key }));
}

$effect(() => {
	const target = { device, stableKey };
	void loadOptions(target);
});

$effect(() => {
	const key = stableKey;
	let current = true;
	void readStatus(key).then((result) => {
		if (current && !submitting && result.phase === 'loaded') status = result.value;
	});
	return () => { current = false; };
});

$effect(() => {
	const key = stableKey;
	if (!pending && !submitting && !requestFailed && !checkingRemap) return;
	const pollMs = checkingRemap ? 5000 : 1200;
	let current = true;
	let timer: ReturnType<typeof setTimeout>;
	async function poll() {
		const outcome = await readStatus(key);
		if (!current) return;
		const result = outcome.phase === 'loaded' ? outcome.value : undefined;
		if (result && !submitting) {
			const settled = pending && result.status !== 'switching' && result.status !== 'restoring';
			if (result.status !== 'idle' || pending || checkingRemap) {
				status = result;
				if (result.status !== 'checking_remap') requestFailed = false;
			}
			if (settled || (checkingRemap && result.status === 'switched_back')) {
				cancelling = false;
				void loadOptions({ device, stableKey: key });
			}
		}
		if (current && (!result || pending || submitting || checkingRemap)) timer = setTimeout(poll, pollMs);
	}
	// An active switch or saved remap may settle after the dialog opens.
	timer = setTimeout(poll, pollMs);
	return () => { current = false; clearTimeout(timer); };
});

async function apply() {
	if (!selected || pending || submitting || offer?.status !== 'available') return;
	const target = { device, stableKey };
	const choice: SetCarrierConfigInput['choice'] = selected === 'automatic'
		? { mode: 'automatic' }
		: { mode: 'manual', id: selected.slice(7) };
	requestFailed = false;
	submitting = true;
	const result = await loadWithinBound('setCarrierConfig', () => rpc.modems.setCarrierConfig({ ...target, choice, confirmed: true }));
	if (result.phase === 'loaded') status = result.value;
	else requestFailed = true;
	submitting = false;
}

async function restore() {
	if (status.status !== 'switching' || cancelling) return;
	const target = { stableKey, operationId: status.operationId };
	cancelling = true;
	const result = await loadWithinBound('cancelCarrierConfig', () => rpc.modems.cancelCarrierConfig(target));
	if (result.phase === 'loaded') status = result.value;
	else cancelling = false;
}

function message(result: CarrierConfigStatusOutput): string {
	switch (result.status) {
		case 'idle':
		case 'checking_remap': return '';
		case 'switching': return m['network.modem.carrierConfig.switching']();
		case 'restoring': return m['network.modem.carrierConfig.restoring']();
		case 'switched': return m['network.modem.carrierConfig.switched']({ name: result.name });
		case 'switched_back': return m['network.modem.carrierConfig.switchedBack']({ name: result.name });
		case 'restored': return m['network.modem.carrierConfig.restored']({ name: result.name });
		case 'failed': return m['network.modem.carrierConfig.restoreFailed']();
		case 'refused':
			switch (result.reason) {
				case 'streaming_active': return m['network.modem.usbMode.error.streaming_active']();
				case 'mutation_in_progress': return m['network.modem.usbMode.error.blocked_by_state']();
				case 'mutation_blocked': return m['network.modem.usbMode.error.mutation_blocked']();
				case 'device_decommissioned': return m['network.modem.usbMode.error.device_decommissioned']();
				case 'rebaseline_required': return m['network.modem.usbMode.error.rebaseline_required']();
				case 'recovery_pending': return m['network.modem.usbMode.error.recovery_pending']();
				case 'identity_unresolved': return m['network.modem.carrierConfig.identityUnavailable']();
				case 'already_active': return m['network.modem.carrierConfig.active']();
				case 'previous_unreadable': return m['network.modem.carrierConfig.unavailable']();
				default: return m['network.modem.usbMode.error.transition_failed']();
			}
	}
}
</script>

{#if optionsError || (offer && offer.status !== 'unsupported') || visibleStatus || requestFailed}
	<div class="space-y-2 pt-2" data-testid="modem-carrier-config-action">
		{#if offer?.status === 'available' && !pending}
			<label for={selectionId} class="text-muted-foreground text-xs">{m['network.modem.carrierConfig.change']()}</label>
			<select id={selectionId} bind:value={selected} disabled={submitting}
				class="border-input bg-background block min-h-11 w-full rounded-md border px-2 text-base md:text-sm">
				<option value="" disabled>{m['network.modem.carrierConfig.choose']()}</option>
				{#if offer.autoSel !== undefined}
					<option value="automatic" disabled={offer.autoSel}>
						{m['network.modem.carrierConfig.automatic']()}{offer.autoSel ? ` · ${m['network.modem.carrierConfig.active']()}` : ''}
					</option>
				{/if}
				{#each offer.options as option (option.id)}
					<option value={`manual:${option.id}`} disabled={offer.activeId === option.id && !offer.autoSel}>
						{option.name} · {option.revision}{offer.activeId === option.id ? ` · ${m['network.modem.carrierConfig.active']()}` : ''}
					</option>
				{/each}
			</select>
			<SimpleAlertDialog
				buttonText={m['network.modem.carrierConfig.change']()}
				confirmButtonText={m['network.modem.carrierConfig.confirm']()}
				confirmVariant="destructive"
				extraButtonClasses="min-h-11"
				title={m['network.modem.carrierConfig.change']()}
				triggerProps={{ disabled: !selected || submitting }}
				onconfirm={apply}
			>
				{#snippet dialogTitle()}{m['network.modem.carrierConfig.change']()}{/snippet}
				{#snippet description()}
					{#if selectedName}<strong>{selectedName}</strong><br />{/if}
					{m['network.modem.carrierConfig.warning']()}
					{#if available?.autoSel && selected !== 'automatic'}<br />{m['network.modem.carrierConfig.manualWarning']()}{/if}
					{#if available && available.autoSel === undefined}<br />{m['network.modem.carrierConfig.mappingWarning']()}{/if}
				{/snippet}
			</SimpleAlertDialog>
		{:else if offer?.status === 'identity_unavailable' && !pending}
			<p class="text-muted-foreground text-xs" role="status">{m['network.modem.carrierConfig.identityUnavailable']()}</p>
		{:else if optionsError && !pending}
			<p class="text-muted-foreground text-xs" role="status">
				{optionsError === 'timed-out' ? m['network.modem.carrierConfig.optionsTimedOut']() : m['network.modem.carrierConfig.unavailable']()}
			</p>
			<Button type="button" variant="outline" onclick={() => loadOptions({ device, stableKey })}>{m['connection.retry']()}</Button>
		{:else if offer?.status === 'unavailable' && !visibleStatus}
			<p class="text-muted-foreground text-xs">{m['network.modem.carrierConfig.unavailable']()}</p>
		{/if}
		{#if visibleStatus || requestFailed}
			<p class="text-sm" role="status" data-testid="modem-carrier-config-status">
				{requestFailed && !visibleStatus ? m['network.modem.usbMode.error.transition_failed']() : message(status)}
			</p>
		{/if}
		{#if status.status === 'switching'}
			<Button type="button" variant="outline" disabled={cancelling} onclick={restore}>{m['network.modem.carrierConfig.restore']()}</Button>
		{/if}
	</div>
{/if}
