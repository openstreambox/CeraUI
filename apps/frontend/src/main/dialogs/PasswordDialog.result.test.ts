// @vitest-environment jsdom
import { m } from "@ceraui/i18n/svelte";
import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { Toaster, toast } from "svelte-sonner";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	beginSession,
	getAuthStatus,
	setAuthStatus,
} from "../../lib/stores/auth-status.svelte";
import PasswordDialog from "./PasswordDialog.svelte";

const transport = vi.hoisted(() => ({
	setPassword: vi.fn(),
	login: vi.fn(),
}));
vi.mock("$lib/rpc/client", () => ({
	rpc: {
		auth: {
			setPassword: (input: unknown) =>
				transport.setPassword(structuredClone(input)),
			login: (input: unknown) => transport.login(structuredClone(input)),
		},
	},
	rpcClient: {
		// The session gate (reconnect re-auth): never armed in this stub.
		setSessionActive: () => undefined,
		confirmSocketSignedIn: () => undefined,
		failHeldCalls: () => undefined,
		isAwaitingSignIn: () => false,
		recycleSocket: () => undefined,
		isConnected: () => true,
		getConnectionState: () => "connected",
		onConnectionChange: () => () => undefined,
	},
}));
vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getStatus: () => undefined,
	getNotifications: () => undefined,
}));

function field(id: string): HTMLInputElement {
	const input = document.getElementById(id);
	if (!(input instanceof HTMLInputElement))
		throw new Error("Password field missing");
	return input;
}

beforeEach(() => {
	transport.setPassword.mockReset();
	transport.login.mockReset();
	toast.dismiss();
	// A remembered page: signed in with the token it stored.
	localStorage.setItem("auth", "previous-issued-token");
	beginSession("previous-issued-token");
});
afterEach(() => {
	toast.dismiss();
	vi.restoreAllMocks();
	setAuthStatus(false);
});

it("keeps rejected settings changes visible and only closes after a confirmed retry", async () => {
	const rejected = Promise.withResolvers<{ success: boolean }>();
	transport.setPassword.mockReturnValueOnce(rejected.promise);
	transport.setPassword.mockResolvedValueOnce({ success: true });
	transport.login.mockResolvedValue({
		success: true,
		auth_token: "replacement-token",
	});
	const successToast = vi.spyOn(toast, "success");
	render(Toaster);
	const dialog = render(PasswordDialog, { open: true });
	await screen.findByRole("dialog");
	const draft = crypto.randomUUID();
	await fireEvent.input(field("device-password"), { target: { value: draft } });
	await fireEvent.input(field("device-password-confirm"), {
		target: { value: draft },
	});
	const save = screen.getByRole("button", { name: m["advanced.save"]() });

	await fireEvent.click(save);
	await waitFor(() => expect(transport.setPassword).toHaveBeenCalledTimes(1));
	expect(save.hasAttribute("disabled")).toBe(true);
	rejected.resolve({ success: false });

	await screen.findByText(m["live.encoder.applyPhase.unconfirmedRetry"]());
	expect(screen.queryByRole("dialog")).not.toBeNull();
	expect(successToast.mock.calls.length).toBe(0);
	expect(field("device-password").value === draft).toBe(true);
	expect(field("device-password-confirm").value === draft).toBe(true);
	expect(localStorage.getItem("auth")).toBe("previous-issued-token");
	expect(getAuthStatus()).toBe(true);
	expect(transport.login.mock.calls.length).toBe(0);
	await waitFor(() => expect(save.hasAttribute("disabled")).toBe(false));

	await fireEvent.click(save);
	await waitFor(() => expect(successToast).toHaveBeenCalledTimes(1));
	expect(successToast.mock.calls[0]?.[0]).toBe(m["notifications.saved"]());
	await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	// The change ended every sign-in, this page's too. It signs in again with the
	// new password and stays remembered.
	expect(transport.login.mock.calls).toEqual([
		[{ password: draft, persistent_token: true }],
	]);
	await waitFor(() =>
		expect(localStorage.getItem("auth")).toBe("replacement-token"),
	);
	await dialog.rerender({ open: false });
	await dialog.rerender({ open: true });
	await screen.findByRole("dialog");
	expect(field("device-password").value === "").toBe(true);
	expect(field("device-password-confirm").value === "").toBe(true);
});

it("keeps a phone keyboard from changing what is typed while it is shown", async () => {
	render(PasswordDialog, { open: true });
	await screen.findByRole("dialog");
	for (const id of ["device-password", "device-password-confirm"]) {
		expect(field(id).getAttribute("autocapitalize")).toBe("none");
		expect(field(id).getAttribute("autocorrect")).toBe("off");
		expect(field(id).getAttribute("spellcheck")).toBe("false");
	}
});
