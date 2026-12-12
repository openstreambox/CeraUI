// @vitest-environment jsdom
/**
 * The SSH keys field in SSH Access, asserted against the rendered DOM.
 *
 *   1. The list shows what the device returned: empty, one key, entries it does
 *      not show, an unreadable store, or a failed load with a retry.
 *   2. Add and remove send exactly the pasted text and the row's fingerprint,
 *      and every outcome lands in the outcome band: applied, refused with its
 *      own sentence, or unknown when the call got no answer.
 *   3. A private key and an oversized paste are refused in the page and never
 *      sent; a private key does not stay in the text area.
 *   4. The confirmation names the key the device saved.
 *   5. The SSH Access dialog mounts the field.
 */

import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import {
	destroyAsyncOperations,
	initAsyncOperations,
} from "../../lib/rpc/async-operation.svelte.js";
import {
	publishSsh,
	resetSshFeed,
} from "../../tests/helpers/ssh-feed.svelte.js";
import SshDialog from "./SshDialog.svelte";
import SshKeysField from "./SshKeysField.svelte";

const sshKeysList = vi.hoisted(() => vi.fn());
const sshKeyAdd = vi.hoisted(() => vi.fn());
const sshKeyRemove = vi.hoisted(() => vi.fn());

vi.mock("$lib/rpc/client", () => ({
	rpc: {
		system: {
			sshStart: vi.fn(),
			sshStop: vi.fn(),
			sshSetPersistent: vi.fn(),
			sshKeysList,
			sshKeyAdd,
			sshKeyRemove,
		},
	},
}));

vi.mock("$lib/rpc/subscriptions.svelte", async () => {
	const { getSshFeed: read } = await import(
		"../../tests/helpers/ssh-feed.svelte.js"
	);
	return { getSsh: read, getConfig: () => ({ ssh_pass: "synthetic" }) };
});

vi.mock("svelte-sonner", () => ({
	toast: { error: vi.fn(), success: vi.fn() },
}));

vi.mock("$lib/helpers/SystemHelper", () => ({
	resetSSHPasword: vi.fn(),
}));

const FP_LAPTOP = `SHA256:${"L".repeat(43)}`;
const FP_DESK = `SHA256:${"D".repeat(43)}`;
const FP_OTHER = `SHA256:${"O".repeat(43)}`;
const LAPTOP = {
	type: "ssh-ed25519",
	fingerprint: FP_LAPTOP,
	comment: "laptop",
};
const DESK = {
	type: "ssh-rsa",
	fingerprint: FP_DESK,
	comment: "",
	bits: 3072,
};
const OTHER = {
	type: "ssh-ed25519",
	fingerprint: FP_OTHER,
	comment: "other-tab",
};
// Synthetic text only: the field never inspects it, the backend does.
const PASTED = "ssh-ed25519 AAAAsynthetic laptop";

type Key = typeof LAPTOP | typeof DESK;

function listed(keys: Key[], otherLines = 0) {
	return { success: true, keys, otherLines };
}

function added(keys: Key[], key: Key) {
	return { ...listed(keys), added: key };
}

function refusal(error: string, keys: Key[] = []) {
	return { success: false, error, keys, otherLines: 0 };
}

beforeAll(() => {
	if (!window.HTMLElement.prototype.hasPointerCapture) {
		window.HTMLElement.prototype.hasPointerCapture = vi.fn(() => false);
	}
	initAsyncOperations();
});

beforeEach(() => {
	sshKeysList.mockReset();
	sshKeyAdd.mockReset();
	sshKeyRemove.mockReset();
	resetSshFeed();
});

afterEach(() => {
	destroyAsyncOperations();
	initAsyncOperations();
});

async function mount(firstList: unknown) {
	if (firstList instanceof Error) sshKeysList.mockRejectedValueOnce(firstList);
	else sshKeysList.mockResolvedValueOnce(firstList);
	render(SshKeysField, { props: { user: "ceralive" } });
	await waitFor(() =>
		expect(screen.queryByTestId("ssh-keys-loading")).toBeNull(),
	);
}

function outcome() {
	const band = screen.getByTestId("ssh-keys-outcome");
	return { kind: band.dataset.outcome, text: band.textContent?.trim() };
}

async function paste(text: string) {
	await fireEvent.input(screen.getByTestId("ssh-key-input"), {
		target: { value: text },
	});
}

describe("the list", () => {
	it("starts empty and names the account the keys log in as", async () => {
		await mount(listed([]));
		expect(screen.getByTestId("ssh-keys-empty").textContent).toContain(
			"No keys added yet.",
		);
		expect(screen.getByTestId("ssh-keys").textContent).toContain(
			"Public keys that can log in as ceralive. Password login stays on.",
		);
		expect(screen.queryAllByTestId("ssh-key-row")).toHaveLength(0);
		expect(screen.getByTestId("ssh-key-input")).toBeTruthy();
		expect(screen.queryByTestId("ssh-keys-outcome")).toBeNull();
	});

	it("shows one row per key with name, type and fingerprint", async () => {
		await mount(listed([LAPTOP, DESK]));
		const rows = screen.getAllByTestId("ssh-key-row");
		expect(rows).toHaveLength(2);
		expect(
			screen.getAllByTestId("ssh-key-name").map((n) => n.textContent),
		).toEqual(["laptop", "Unnamed key"]);
		expect(
			screen.getAllByTestId("ssh-key-type").map((n) => n.textContent),
		).toEqual(["Ed25519", "RSA 3072"]);
		expect(
			screen
				.getAllByTestId("ssh-key-fingerprint")
				.map((n) => n.textContent?.trim()),
		).toEqual([FP_LAPTOP, FP_DESK]);
		expect(
			screen
				.getAllByTestId("ssh-key-remove")
				.map((b) => b.getAttribute("aria-label")),
		).toEqual(["Remove key laptop", "Remove key Unnamed key"]);
		expect(screen.queryByTestId("ssh-keys-empty")).toBeNull();
	});

	it("ties each remove button to its own fingerprint", async () => {
		const unnamed = { ...LAPTOP, comment: "" };
		await mount(listed([unnamed, DESK]));
		const buttons = screen.getAllByTestId("ssh-key-remove");
		// Two keys without a name share a label; the description tells them apart.
		expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual([
			"Remove key Unnamed key",
			"Remove key Unnamed key",
		]);
		const described = buttons.map((b) => {
			const id = b.getAttribute("aria-describedby");
			expect(id).toBeTruthy();
			return document.getElementById(id as string)?.textContent?.trim();
		});
		expect(described).toEqual([FP_LAPTOP, FP_DESK]);
	});

	it("counts the entries it does not show", async () => {
		await mount(listed([LAPTOP], 2));
		expect(screen.getByTestId("ssh-keys-other").textContent?.trim()).toBe(
			"Entries this list does not show: 2. They stay in place.",
		);
	});

	it("says so when the store cannot be read, and offers no input", async () => {
		await mount(refusal("store_unavailable"));
		expect(screen.getByTestId("ssh-keys-unavailable")).toBeTruthy();
		expect(screen.queryByTestId("ssh-key-input")).toBeNull();
		expect(screen.queryByTestId("ssh-keys-empty")).toBeNull();
	});

	it("offers a retry when the load fails, and loads on retry", async () => {
		await mount(new Error("no answer"));
		expect(screen.getByTestId("ssh-keys-load-failed")).toBeTruthy();
		expect(screen.queryByTestId("ssh-key-input")).toBeNull();

		sshKeysList.mockResolvedValueOnce(listed([LAPTOP]));
		await fireEvent.click(screen.getByTestId("ssh-keys-retry"));
		await waitFor(() =>
			expect(screen.getAllByTestId("ssh-key-row")).toHaveLength(1),
		);
		expect(sshKeysList).toHaveBeenCalledTimes(2);
	});
});

describe("adding a key", () => {
	it("sends the pasted text, adopts the new list and clears the input", async () => {
		await mount(listed([]));
		sshKeyAdd.mockResolvedValueOnce(added([LAPTOP], LAPTOP));
		await paste(PASTED);
		await fireEvent.click(screen.getByTestId("ssh-key-add"));

		await waitFor(() => expect(outcome().kind).toBe("applied"));
		expect(sshKeyAdd).toHaveBeenCalledWith({ key: PASTED });
		expect(outcome().text).toBe("Key added: laptop");
		expect(screen.getAllByTestId("ssh-key-row")).toHaveLength(1);
		expect(
			(screen.getByTestId("ssh-key-input") as HTMLTextAreaElement).value,
		).toBe("");
	});

	it("shows the refusal's own sentence and keeps the text to fix", async () => {
		await mount(listed([LAPTOP]));
		sshKeyAdd.mockResolvedValueOnce(refusal("options_not_allowed", [LAPTOP]));
		const optioned = `restrict ${PASTED}`;
		await paste(optioned);
		await fireEvent.click(screen.getByTestId("ssh-key-add"));

		await waitFor(() => expect(outcome().kind).toBe("refused"));
		expect(outcome().text).toBe(
			"This line starts with options. Paste the key without them, starting with the key type, such as ssh-ed25519.",
		);
		expect(
			screen.getByTestId("ssh-keys-announce-assertive").textContent,
		).toContain("This line starts with options.");
		expect(
			(screen.getByTestId("ssh-key-input") as HTMLTextAreaElement).value,
		).toBe(optioned);
		// The refusal carries the device's list, and the row stays.
		expect(screen.getAllByTestId("ssh-key-row")).toHaveLength(1);
	});

	it("names the key the device saved, not another new row", async () => {
		await mount(listed([]));
		// Another tab added a key meanwhile: it is listed first.
		sshKeyAdd.mockResolvedValueOnce(added([OTHER, LAPTOP], LAPTOP));
		await paste(PASTED);
		await fireEvent.click(screen.getByTestId("ssh-key-add"));

		await waitFor(() => expect(outcome().kind).toBe("applied"));
		expect(outcome().text).toBe("Key added: laptop");
		expect(screen.getAllByTestId("ssh-key-row")).toHaveLength(2);
	});

	it("confirms without a name when the answer does not say which key", async () => {
		await mount(listed([]));
		sshKeyAdd.mockResolvedValueOnce(listed([OTHER, LAPTOP]));
		await paste(PASTED);
		await fireEvent.click(screen.getByTestId("ssh-key-add"));

		await waitFor(() => expect(outcome().kind).toBe("applied"));
		expect(outcome().text).toBe("Key added.");
	});

	it("refuses a private key in the page, never sends it, and clears it", async () => {
		await mount(listed([]));
		await paste("-----BEGIN OPENSSH PRIVATE KEY-----\nsynthetic\n");
		await fireEvent.click(screen.getByTestId("ssh-key-add"));

		await waitFor(() => expect(outcome().kind).toBe("refused"));
		expect(outcome().text).toMatch(/^This is a private key/);
		expect(sshKeyAdd).not.toHaveBeenCalled();
		expect(
			(screen.getByTestId("ssh-key-input") as HTMLTextAreaElement).value,
		).toBe("");
	});

	it("clears a private key the device refused", async () => {
		await mount(listed([]));
		sshKeyAdd.mockResolvedValueOnce(refusal("private_key"));
		// No marker the page knows: only the device recognises it.
		await paste("synthetic-private-material");
		await fireEvent.click(screen.getByTestId("ssh-key-add"));

		await waitFor(() => expect(outcome().kind).toBe("refused"));
		expect(sshKeyAdd).toHaveBeenCalledTimes(1);
		expect(outcome().text).toMatch(/^This is a private key/);
		expect(
			(screen.getByTestId("ssh-key-input") as HTMLTextAreaElement).value,
		).toBe("");
	});

	it("refuses an oversized paste in the page and keeps it to fix", async () => {
		await mount(listed([]));
		const oversized = `${PASTED} ${"x".repeat(16384)}`;
		await paste(oversized);
		await fireEvent.click(screen.getByTestId("ssh-key-add"));

		await waitFor(() => expect(outcome().kind).toBe("refused"));
		expect(outcome().text).toBe("This text is too long for a public key.");
		expect(sshKeyAdd).not.toHaveBeenCalled();
		expect(sshKeysList).toHaveBeenCalledTimes(1);
		expect(
			(screen.getByTestId("ssh-key-input") as HTMLTextAreaElement).value,
		).toBe(oversized);
	});

	it("shows a full key file as its own refusal", async () => {
		await mount(listed([]));
		sshKeyAdd.mockResolvedValueOnce(refusal("store_full"));
		await paste(PASTED);
		await fireEvent.click(screen.getByTestId("ssh-key-add"));

		await waitFor(() => expect(outcome().kind).toBe("refused"));
		expect(outcome().text).toMatch(/full/);
		expect(outcome().text).not.toMatch(/64 keys/);
	});

	it("reports an unknown outcome and reads the list again when the call throws", async () => {
		await mount(listed([]));
		sshKeyAdd.mockRejectedValueOnce(new Error("timeout"));
		sshKeysList.mockResolvedValueOnce(listed([LAPTOP]));
		await paste(PASTED);
		await fireEvent.click(screen.getByTestId("ssh-key-add"));

		await waitFor(() => expect(outcome().kind).toBe("unknown"));
		expect(outcome().text).toBe(
			"The device did not answer. Check the list before you try again.",
		);
		await waitFor(() =>
			expect(screen.getAllByTestId("ssh-key-row")).toHaveLength(1),
		);
		expect(sshKeysList).toHaveBeenCalledTimes(2);
	});
});

describe("removing a key", () => {
	it("sends the row's fingerprint and adopts the new list", async () => {
		await mount(listed([LAPTOP, DESK]));
		sshKeyRemove.mockResolvedValueOnce(listed([DESK]));
		await fireEvent.click(screen.getAllByTestId("ssh-key-remove")[0]);

		await waitFor(() => expect(outcome().kind).toBe("applied"));
		expect(sshKeyRemove).toHaveBeenCalledWith({ fingerprint: FP_LAPTOP });
		expect(outcome().text).toBe("Key removed: laptop");
		expect(
			screen.getAllByTestId("ssh-key-name").map((n) => n.textContent),
		).toEqual(["Unnamed key"]);
	});

	it("shows not_found and the device's current list", async () => {
		await mount(listed([LAPTOP]));
		sshKeyRemove.mockResolvedValueOnce(refusal("not_found", []));
		await fireEvent.click(screen.getByTestId("ssh-key-remove"));

		await waitFor(() => expect(outcome().kind).toBe("refused"));
		expect(outcome().text).toBe("This key is no longer in the list.");
		expect(screen.getByTestId("ssh-keys-empty")).toBeTruthy();
	});
});

describe("SSH Access", () => {
	it("mounts the keys field below the password", async () => {
		publishSsh({ user: "ceralive", active: true, enabled: true });
		sshKeysList.mockResolvedValueOnce(listed([LAPTOP]));
		render(SshDialog, { props: { open: true } });

		await waitFor(() =>
			expect(screen.getAllByTestId("ssh-key-row")).toHaveLength(1),
		);
		const field = screen.getByTestId("ssh-keys");
		const password = document.getElementById("ssh-password");
		expect(password).toBeTruthy();
		expect(
			password?.compareDocumentPosition(field) &
				Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
	});
});
