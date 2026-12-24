<!--
  CustomEndpointForm.svelte — the custom-receiver (SRTLA) endpoint surface.

  SRTLA is the only egress transport, so the custom receiver is always an SRTLA
  endpoint: address + port + optional stream id + optional secret, plus the
  relay.validate action and its multi-stage result. The RIST even-port / label
  switching is gone (RIST is a future transport, never selectable here).
  Presentational: the container owns the validate + save handlers.
-->
<script lang="ts">
import { m, resolveMessageKey } from '@ceraui/i18n/svelte';
import type { RelayValidateStage } from '@ceraui/rpc/schemas';
import Check from '@lucide/svelte/icons/check';
import Circle from '@lucide/svelte/icons/circle';
import Loader2 from '@lucide/svelte/icons/loader-2';
import X from '@lucide/svelte/icons/x';
import { deriveStageViews, type Validation } from '$lib/components/streaming/relay-validation';
import { Button } from '$lib/components/ui/button';
import { Input } from '$lib/components/ui/input';
import { Label } from '$lib/components/ui/label';
import StreamIdField from "./StreamIdField.svelte";

interface Props {
	isStreaming: boolean;
	addr: string;
	portStr: string;
	streamId: string;
 streamIdConfigured?: boolean;
	passphrase: string;
	addrError?: string;
	portError?: string;
	port: { min: number; max: number };
	validation: Validation;
	canValidate: boolean;
	onAddr: (value: string) => void;
	onPort: (value: string) => void;
	onStreamId: (value: string) => void;
	onPassphrase: (value: string) => void;
	onValidate: () => void;
}

let {
	isStreaming,
	addr,
	portStr,
	streamId,
 streamIdConfigured = false,
	passphrase,
	addrError,
	portError,
	port,
	validation,
	canValidate,
	onAddr,
	onPort,
	onStreamId,
	onPassphrase,
	onValidate,
}: Props = $props();

const stageViews = $derived(deriveStageViews(validation));
// Only an answer of the device names a cause; a check cut off by a lost link has none.
const failureCause = $derived(
	validation.stage === 'dns'
		? m["settings.validateHostNotFound"]()
		: validation.stage === 'probe'
			? m["live.startFailure.class.receiver_unreachable"]()
			: undefined,
);

function stageLabel(stage: RelayValidateStage): string {
	return resolveMessageKey(`settings.validateStages.${stage}`);
}
</script>

<div class="space-y-2">
	<Label class="text-sm font-medium" for="srtla-addr">
		{m["settings.srtlaServerAddress"]()}
	</Label>
	<Input
		id="srtla-addr"
		aria-invalid={addrError ? 'true' : undefined}
		class="font-mono"
		disabled={isStreaming}
		oninput={(e) => onAddr(e.currentTarget.value)}
		placeholder={m["settings.placeholders.srtlaServerAddress"]()}
		value={addr}
	/>
	{#if addrError}
		<p class="text-destructive text-sm">{addrError}</p>
	{/if}
</div>

<div class="space-y-2">
	<Label class="text-sm font-medium" for="srtla-port">
		{m["settings.srtlaServerPort"]()}
	</Label>
	<Input
		id="srtla-port"
		aria-invalid={portError ? 'true' : undefined}
		class="font-mono"
		disabled={isStreaming}
		inputmode="numeric"
		max={port.max}
		min={port.min}
		oninput={(e) => onPort(e.currentTarget.value)}
		placeholder={m["settings.placeholders.srtlaServerPort"]()}
		type="number"
		value={portStr}
	/>
	{#if portError}
		<p class="text-destructive text-sm">{portError}</p>
	{/if}
</div>

<StreamIdField id="srt-streamid" value={streamId} configured={streamIdConfigured} disabled={isStreaming} onChange={onStreamId} />

<div class="space-y-2">
	<Label class="text-sm font-medium" for="srtla-passphrase">
		{m["settings.relaySecret"]()}
		<span class="text-muted-foreground ms-1 text-xs">({m["settings.optional"]()})</span>
	</Label>
	<Input
		id="srtla-passphrase"
		class="font-mono"
		disabled={isStreaming}
		oninput={(e) => onPassphrase(e.currentTarget.value)}
		placeholder={m["settings.relaySecretPlaceholder"]()}
		type="password"
		value={passphrase}
	/>
</div>

<div class="space-y-3">
	<Button
		id="relay-validate"
		class="w-full"
		disabled={!canValidate}
		onclick={onValidate}
		variant="outline"
	>
		{#if validation.state === 'validating'}
			<Loader2 class="size-4 animate-spin motion-reduce:animate-none" />
			{m["settings.validating"]()}
		{:else}
			{m["settings.validate"]()}
		{/if}
	</Button>

	{#if validation.state !== 'idle'}
		<ol class="flex flex-wrap gap-1.5" data-testid="validate-stages">
			{#each stageViews as { stage, status } (stage)}
				<li
					class="flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs font-medium {status ===
					'failed'
						? 'border-destructive/40 text-destructive'
						: status === 'done'
							? 'border-primary/40 text-primary'
							: status === 'active'
								? 'text-foreground'
								: 'text-muted-foreground'}"
					data-stage={stage}
					data-status={status}
				>
					{#if status === 'active'}
						<Loader2 class="size-3 animate-spin motion-reduce:animate-none" />
					{:else if status === 'done'}
						<Check class="size-3" />
					{:else if status === 'failed'}
						<X class="size-3" />
					{:else}
						<Circle class="size-3 opacity-50" />
					{/if}
					{stageLabel(stage)}
				</li>
			{/each}
		</ol>

		{#if validation.state === 'pass'}
			<p class="text-primary text-sm" role="status">
				{m["settings.validationPassed"]()}{validation.reason ? ` (${validation.reason})` : ""}
			</p>
		{:else if validation.state === 'fail'}
			<div class="space-y-1 text-sm" role="alert">
				<p class="text-destructive">{failureCause ?? m["settings.validationFailed"]()}</p>
				{#if failureCause}
					<p class="text-muted-foreground">{m["settings.validateSaveAnyway"]()}</p>
				{/if}
			</div>
		{/if}
	{/if}
</div>
