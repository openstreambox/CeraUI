<script lang="ts">
import { m } from '@ceraui/i18n/svelte';
import { Button } from '$lib/components/ui/button';
import { Input } from '$lib/components/ui/input';
import { Label } from '$lib/components/ui/label';

// `value` is the draft: `undefined` leaves a saved ID alone, an empty string clears it.
let { id, value, configured = false, disabled = false, onChange }: { id: string; value: string | undefined; configured?: boolean | undefined; disabled?: boolean; onChange: (value: string | undefined) => void } = $props();
let revealed = $state(false);

// Only Clear removes a saved ID: a field emptied by hand reads the same as one
// nobody touched, and the saved ID it keeps is never on the page to type again.
function reportTyped(typed: string): void {
	onChange(typed.trim() === '' ? undefined : typed);
}
</script>
<div class="space-y-2">
 <Label for={id}>{m["settings.srtStreamId"]()}</Label>
 <p id={`${id}-help`} class="text-muted-foreground text-sm">{m["settings.streamIdSecurity"]()}</p>
 {#if value === ''}<p role="status" class="text-muted-foreground text-sm">{m["settings.streamIdClearing"]()}</p>{:else if configured}<p role="status" class="text-muted-foreground text-sm">{m["settings.streamIdStored"]()}</p>{/if}
 <Input {id} {disabled} type={revealed ? 'text' : 'password'} autocomplete="new-password" autocapitalize="none" autocorrect="off" spellcheck={false} aria-describedby={`${id}-help`} value={value ?? ''} oninput={(e) => reportTyped(e.currentTarget.value)} />
 <Button type="button" variant="outline" {disabled} aria-controls={id} aria-pressed={revealed} onclick={() => (revealed = !revealed)}>{revealed ? m["settings.streamIdHide"]() : m["settings.streamIdShow"]()}</Button>
 <Button type="button" variant="outline" {disabled} onclick={() => { revealed = false; onChange(''); }}>{m["settings.streamIdClear"]()}</Button>
</div>
