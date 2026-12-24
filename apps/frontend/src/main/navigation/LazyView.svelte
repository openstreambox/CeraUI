<!--
  LazyView.svelte: a destination that is not part of the page's first download.
  NavigationRenderer fetches these views once Live is up, so this placeholder shows
  only when someone is faster than that, or when the file could not be fetched.
-->
<script lang="ts">
import { m } from '@ceraui/i18n/svelte';

import type { LazyDialogRegistration } from '$lib/components/dialogs/lazy-dialog.svelte';
import { Button } from '$lib/components/ui/button';
import { Skeleton } from '$lib/components/ui/skeleton';
import { deviceAnswers } from '$lib/helpers/device-answers';

import { reloadApp } from '../settings/reload-app';

let { view }: { view: LazyDialogRegistration } = $props();

// The view a retry is waiting for, until the operator goes somewhere else.
let retrying: LazyDialogRegistration | undefined;

$effect(() => {
	view.request();
	return () => {
		retrying = undefined;
	};
});

const View = $derived(view.current);

// A browser may remember a failed import for the life of the document, and after
// an update the file is gone for good. A new document solves both.
async function retry(): Promise<void> {
	const failed = view;
	retrying = failed;
	const answers = await deviceAnswers();
	if (retrying !== failed) return;
	if (answers) reloadApp();
	else failed.retry();
}
</script>

{#if View}
	<View />
{:else if view.failed}
	<div class="mx-auto w-full max-w-3xl p-4">
		<section class="bg-card space-y-3 rounded-xl border p-4" role="alert" data-testid="view-failed">
			<p class="text-sm font-semibold">{m['errorBoundary.title']()}</p>
			<p class="text-muted-foreground text-sm">{m['errorBoundary.description']()}</p>
			<Button variant="outline" onclick={retry}>{m['errorBoundary.retry']()}</Button>
		</section>
	</div>
{:else if view.pending}
	<div
		class="mx-auto w-full max-w-3xl space-y-3 p-4"
		role="status"
		aria-label={m['common.loading']()}
		data-testid="view-loading"
	>
		<Skeleton class="h-6 w-40" />
		<Skeleton class="h-24 w-full rounded-xl" />
		<Skeleton class="h-48 w-full rounded-xl" />
	</div>
{/if}
