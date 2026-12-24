<script lang="ts">
import { Select as SelectPrimitive } from 'bits-ui';

import { closeOnBack } from '$lib/components/dialogs/close-on-back.svelte';

let {
	open = $bindable(false),
	value = $bindable(),
	...restProps
}: SelectPrimitive.RootProps = $props();

closeOnBack(() => open, () => (open = false));
</script>

<SelectPrimitive.Root bind:open bind:value={value as never} {...restProps} />
