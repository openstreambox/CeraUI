// @vitest-environment jsdom
/**
 * SshDialog — Start SSH while the stream state is unknown.
 *
 * A hung stream engine leaves the backend unable to tell whether a stream is
 * running, so it refuses Start with `stream_liveness_unknown`. The dialog then
 * asks once and sends Start again with `confirmUnknown: true`, which keeps SSH
 * reachable to look at the engine. Other refusals never offer that ask, and a
 * healthy Start still sends no input at all.
 */

import { m } from "@ceraui/i18n/svelte";
import {
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/svelte";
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

const sshStart = vi.hoisted(() => vi.fn());
const sshStop = vi.hoisted(() => vi.fn());
const sshSetPersistent = vi.hoisted(() => vi.fn());
const toastError = vi.hoisted(() => vi.fn());

vi.mock("$lib/rpc/client", () => ({
	rpc: { system: { sshStart, sshStop, sshSetPersistent } },
}));

vi.mock("$lib/rpc/subscriptions.svelte", async () => {
	const { getSshFeed: read } = await import(
		"../../tests/helpers/ssh-feed.svelte.js"
	);
	return {
		getSsh: read,
		getConfig: () => ({ ssh_pass: "fixture" }),
	};
});

vi.mock("svelte-sonner", () => ({
	toast: { error: toastError, success: vi.fn() },
}));

vi.mock("$lib/helpers/SystemHelper", () => ({
	resetSSHPasword: vi.fn(),
}));

const UNKNOWN = { success: false, error: "stream_liveness_unknown" } as const;

function publish(active: boolean): void {
	publishSsh({ user: "ceralive", active, enabled: false, user_pass: false });
}

function startButton(): HTMLElement {
	return screen.getByRole("button", {
		name: m["advanced.startSSH"](),
		exact: true,
	});
}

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
	if (!window.HTMLElement.prototype.hasPointerCapture) {
		window.HTMLElement.prototype.hasPointerCapture = vi.fn(() => false);
	}
});

beforeEach(() => {
	sshStart.mockReset();
	sshStop.mockReset();
	sshSetPersistent.mockReset();
	toastError.mockReset();
	sshStop.mockResolvedValue({ success: true });
	sshSetPersistent.mockResolvedValue({ success: true });
	resetSshFeed();
	publish(false);
	initAsyncOperations();
});

afterEach(() => {
	destroyAsyncOperations();
});

describe("SshDialog — unknown stream state", () => {
	it("asks once and starts SSH with confirmUnknown after the operator agrees", async () => {
		sshStart.mockResolvedValueOnce(UNKNOWN);
		sshStart.mockResolvedValueOnce({ success: true });
		render(SshDialog, { props: { open: true } });

		await fireEvent.click(startButton());
		const ask = await screen.findByTestId("ssh-unknown-ask");
		expect(sshStart).toHaveBeenCalledWith();
		expect(toastError).not.toHaveBeenCalled();
		expect(
			within(ask).getByText(m["settings.dialogs.sshUnknownBody"]()),
		).toBeTruthy();

		await fireEvent.click(screen.getByTestId("ssh-start-anyway"));
		await waitFor(() => expect(sshStart).toHaveBeenCalledTimes(2));
		expect(sshStart).toHaveBeenLastCalledWith({ confirmUnknown: true });
		await waitFor(() =>
			expect(screen.queryByTestId("ssh-unknown-ask")).toBeNull(),
		);

		// The device reports SSH running; the ask stays gone.
		publish(true);
		await waitFor(() =>
			expect(
				screen.getByRole("button", { name: m["advanced.stopSSH"]() }),
			).toBeTruthy(),
		);
		expect(screen.queryByTestId("ssh-unknown-ask")).toBeNull();
	});

	it("does not ask again when the confirmed start is refused too", async () => {
		sshStart.mockResolvedValue(UNKNOWN);
		render(SshDialog, { props: { open: true } });

		await fireEvent.click(startButton());
		await fireEvent.click(await screen.findByTestId("ssh-start-anyway"));
		await waitFor(() => expect(sshStart).toHaveBeenCalledTimes(2));
		await waitFor(() =>
			expect(screen.queryByTestId("ssh-unknown-ask")).toBeNull(),
		);
	});

	it.each(["streaming", "update_in_progress"])(
		"offers no override when Start is refused with %s",
		async (error) => {
			sshStart.mockResolvedValue({ success: false, error });
			render(SshDialog, { props: { open: true } });

			await fireEvent.click(startButton());
			await waitFor(() => expect(sshStart).toHaveBeenCalledOnce());
			expect(screen.queryByTestId("ssh-unknown-ask")).toBeNull();
		},
	);

	it("starts SSH on a healthy box without input, as before", async () => {
		sshStart.mockResolvedValue({ success: true });
		render(SshDialog, { props: { open: true } });

		await fireEvent.click(startButton());
		await waitFor(() => expect(sshStart).toHaveBeenCalledOnce());
		expect(sshStart).toHaveBeenCalledWith();
		expect(screen.queryByTestId("ssh-unknown-ask")).toBeNull();
	});

	it("drops the ask when the dialog closes", async () => {
		sshStart.mockResolvedValue(UNKNOWN);
		const view = render(SshDialog, { props: { open: true } });
		await fireEvent.click(startButton());
		await screen.findByTestId("ssh-unknown-ask");

		await view.rerender({ open: false });
		await view.rerender({ open: true });
		expect(screen.queryByTestId("ssh-unknown-ask")).toBeNull();
	});

	it("ignores a refusal that arrives after the dialog was closed and reopened", async () => {
		let refuse: (value: typeof UNKNOWN) => void = () => {};
		sshStart.mockReturnValueOnce(
			new Promise<typeof UNKNOWN>((resolve) => {
				refuse = resolve;
			}),
		);
		const view = render(SshDialog, { props: { open: true } });
		await fireEvent.click(startButton());
		await waitFor(() => expect(sshStart).toHaveBeenCalledOnce());

		await view.rerender({ open: false });
		await view.rerender({ open: true });
		refuse(UNKNOWN);
		await new Promise((resolve) => setTimeout(resolve, 0));
		await view.rerender({ open: true });

		expect(screen.queryByTestId("ssh-unknown-ask")).toBeNull();
		expect(screen.queryByTestId("ssh-start-anyway")).toBeNull();
		expect(sshStart).toHaveBeenCalledOnce();
	});
});
