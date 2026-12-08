<script lang="ts">
import { Hourglass } from '@lucide/svelte';

/**
 * The line an empty list shows while the device is still starting and nothing
 * of that kind has been listed yet. It stands where the "none found" statement
 * would stand, in the look of the "Cellular is starting up" band, so the
 * Cellular section reads as one sequence: starting, looking, then its rows or
 * its empty statement.
 *
 * It carries no role of its own. The section keeps one status region mounted
 * around this line and the empty statement, so the change from one to the
 * other, which happens by itself, is announced.
 */
interface Props {
	title: string;
	body: string;
	testid: string;
}

const { title, body, testid }: Props = $props();
</script>

<div class="bg-muted/40 flex items-start gap-3 px-4 py-3" data-testid={testid}>
	<Hourglass class="text-muted-foreground mt-0.5 size-4 shrink-0" aria-hidden="true" />
	<div class="min-w-0">
		<p class="text-sm font-medium">{title}</p>
		<p class="text-muted-foreground mt-0.5 text-xs">{body}</p>
	</div>
</div>
