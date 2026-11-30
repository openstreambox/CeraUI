/**
 * Reactive status harness for PreviewEncodeFallbackNote.test.ts: a plain mock of
 * `getStatus()` cannot re-render a mounted component, so the realized preview
 * encoder lives in `$state` here and the mocked getter reads it.
 */
import type { PreviewEncoderRealized } from "@ceraui/rpc/schemas";

let realized = $state<PreviewEncoderRealized | null | undefined>(undefined);

export function setHarnessRealized(
	next: PreviewEncoderRealized | null | undefined,
): void {
	realized = next;
}

export function getHarnessStatus(): {
	preview_encoder_realized?: PreviewEncoderRealized | null;
} {
	return { preview_encoder_realized: realized };
}
