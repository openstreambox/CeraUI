import type { UsbDeviceWireNode } from "@ceraui/rpc/schemas";

/** What the local helper offer says the image can do. Absent means hidden. */
export type HelperActionOffer = {
	readonly retryPort: boolean;
	readonly rearmExhausted: boolean;
	readonly usb2: boolean;
	readonly tokens?: readonly { readonly key: string; readonly token: string }[];
};

export type HelperActionButtons = {
	readonly retry: boolean;
	readonly exhausted: boolean;
	readonly usb2: boolean;
};

const HIDDEN: HelperActionButtons = {
	retry: false,
	exhausted: false,
	usb2: false,
};

/**
 * The buttons live inside the helper disclosure.
 * A missing unit, a missing offer, or the wrong row keeps them hidden.
 * USB 2 needs a modem that is on USB 3 now.
 */
export function helperActionButtons(
	offer: HelperActionOffer | null | undefined,
	row: {
		readonly kind: string | null;
		readonly helperTypec: boolean;
		readonly speedClass: UsbDeviceWireNode["speedClass"] | null;
	},
): HelperActionButtons {
	if (offer == null) return HIDDEN;
	const retry = offer.retryPort && row.helperTypec;
	return {
		retry,
		exhausted: offer.rearmExhausted && row.helperTypec && !retry,
		// Only a modem linked at USB 3 has a slower speed to go to. One on USB 2
		// already (the M.2 slot, a USB 2 hub, a modem the box put there) or at an
		// unknown speed gets no button.
		usb2: offer.usb2 && row.kind === "modem" && row.speedClass === "usb3",
	};
}

export function helperActionNote(
	ok: boolean,
	refusal: string | undefined,
): "started" | "streaming" | "exhausted" | "busy" | "refused" {
	if (ok) return "started";
	if (refusal === "streaming_active") return "streaming";
	if (refusal === "budget_exhausted") return "exhausted";
	if (refusal === "action_in_progress" || refusal === "cooldown") return "busy";
	return "refused";
}
