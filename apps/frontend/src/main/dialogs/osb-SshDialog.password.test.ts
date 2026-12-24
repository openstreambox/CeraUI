// @vitest-environment jsdom
/**
 * SshDialog: a shown password that does not log in.
 *
 * The device reports `ssh.user_pass: true` when the account does not hold the
 * saved password (the start step could not set it, a failed Reset could not be
 * undone, or it was changed outside this page). The dialog showed the saved
 * password all the same, with "Use this password to log in via SSH" above it
 * and Copy enabled. It now says that the password is not set yet and does not
 * offer it for Copy.
 *
 * Asserted against the rendered DOM: each of these is a claim made to an owner.
 */

import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { toast } from "svelte-sonner";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { resetSSHPasword } from "$lib/helpers/SystemHelper";

import {
	publishSsh,
	resetSshFeed,
} from "../../tests/helpers/ssh-feed.svelte.js";
import SshDialog from "./SshDialog.svelte";

const copyToClipboard = vi.hoisted(() => vi.fn());
const saved = vi.hoisted(() => ({ password: "made-up-password" }));

vi.mock("$lib/rpc/client", () => ({ rpc: { system: {} } }));

vi.mock("$lib/rpc/subscriptions.svelte", async () => {
	const { getSshFeed: read } = await import(
		"../../tests/helpers/ssh-feed.svelte.js"
	);
	return {
		getSsh: read,
		getConfig: () => ({ ssh_pass: saved.password }),
	};
});

vi.mock("$lib/helpers/clipboard", () => ({ copyToClipboard }));

vi.mock("svelte-sonner", () => ({
	toast: { error: vi.fn(), success: vi.fn() },
}));

vi.mock("$lib/helpers/SystemHelper", () => ({
	resetSSHPasword: vi.fn(),
}));

const HINT = "Use this password to log in via SSH.";

beforeAll(() => {
	if (!window.matchMedia) {
		window.matchMedia = vi.fn().mockImplementation((query: string) => ({
			matches: true,
			media: query,
			onchange: null,
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
			addListener: vi.fn(),
			removeListener: vi.fn(),
			dispatchEvent: vi.fn(),
		}));
	}
});

beforeEach(() => {
	copyToClipboard.mockReset();
	copyToClipboard.mockResolvedValue(true);
	vi.mocked(toast.success).mockClear();
	saved.password = "made-up-password";
	resetSshFeed();
});

async function open(userPass: boolean | undefined) {
	publishSsh({
		user: "ceralive",
		active: false,
		enabled: false,
		...(userPass === undefined ? {} : { user_pass: userPass }),
	});
	render(SshDialog, { props: { open: true } });
	await waitFor(() => {
		expect(screen.getByTestId("ssh-password-copy")).toBeTruthy();
	});
}

function copyButton(): HTMLButtonElement {
	return screen.getByTestId("ssh-password-copy") as HTMLButtonElement;
}

describe("the account holds the saved password", () => {
	it("offers the password for login and for Copy", async () => {
		await open(false);

		expect(screen.queryByTestId("ssh-password-not-set")).toBeNull();
		expect(screen.getByText(HINT)).toBeTruthy();
		expect(copyButton().disabled).toBe(false);

		await fireEvent.click(copyButton());
		expect(copyToClipboard).toHaveBeenCalledTimes(1);
	});

	it("says after Reset that a new password is saved, not that it was copied", async () => {
		vi.mocked(resetSSHPasword).mockResolvedValue("new-made-up-password");
		await open(false);

		await fireEvent.click(screen.getByRole("button", { name: "Reset" }));

		await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
		expect(toast.success).toHaveBeenCalledWith("Saved");
		expect(copyToClipboard).not.toHaveBeenCalled();
	});

	it("treats a device that could not tell as usual", async () => {
		await open(undefined);

		expect(screen.queryByTestId("ssh-password-not-set")).toBeNull();
		expect(copyButton().disabled).toBe(false);
	});
});

describe("the account does not hold the saved password", () => {
	it("says so instead of the login hint, and does not offer Copy", async () => {
		await open(true);

		const notice = screen.getByTestId("ssh-password-not-set");
		expect(notice.getAttribute("role")).toBe("status");
		expect(notice.textContent).toContain("not set on the device yet");
		expect(screen.queryByText(HINT)).toBeNull();
		expect(copyButton().disabled).toBe(true);

		await fireEvent.click(copyButton());
		expect(copyToClipboard).not.toHaveBeenCalled();
	});

	it("goes back to the usual state once the device reports the password set", async () => {
		await open(true);
		expect(screen.getByTestId("ssh-password-not-set")).toBeTruthy();

		publishSsh({
			user: "ceralive",
			active: false,
			enabled: false,
			user_pass: false,
		});

		await waitFor(() => {
			expect(screen.queryByTestId("ssh-password-not-set")).toBeNull();
		});
		expect(screen.getByText(HINT)).toBeTruthy();
		expect(copyButton().disabled).toBe(false);
	});

	it("shows nothing about a password that does not exist", async () => {
		saved.password = "";
		await open(true);

		expect(screen.queryByTestId("ssh-password-not-set")).toBeNull();
		expect(copyButton().disabled).toBe(true);
	});
});
