<!--
  ModemConfigEditStub.svelte — stands in for ModemConfigDialog and lets a view
  test drive the edit state the real dialog reports, so the page's handling of a
  modem that leaves can be tested without the dialog's own RPC graph.
-->
<script lang="ts">
import type { ModemConfigEditState } from '../../main/dialogs/modem-config-edit';

let {
	open = $bindable(false),
	deviceId,
	registrationId,
	stableKey,
	onEditStateChange,
}: {
	open?: boolean;
	deviceId: string;
	registrationId?: string;
	stableKey?: string;
	onEditStateChange?: (state: ModemConfigEditState) => void;
} = $props();

const STATES: readonly ModemConfigEditState[] = ['none', 'unsaved', 'saving'];
</script>

{#if open}
	<div
		data-testid="modem-config-stub"
		data-device={deviceId}
		data-registration={registrationId ?? ''}
		data-stable-key={stableKey ?? ''}
	>
		{#each STATES as state (state)}
			<button
				type="button"
				data-testid={`modem-config-stub-${state}`}
				onclick={() => onEditStateChange?.(state)}
			>
				{state}
			</button>
		{/each}
		<button type="button" data-testid="modem-config-stub-close" onclick={() => (open = false)}>
			close
		</button>
	</div>
{/if}
