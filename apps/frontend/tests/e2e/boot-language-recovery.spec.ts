import { expect, test } from "./fixtures/index.js";
import { ensureAuthenticated, navigateTo } from "./helpers/index.js";

test.use({ serviceWorkers: "block", backendScenario: "caps-full" });

const languageFile =
	/\/(?:assets\/language-en-[^/]+|generated\/locales\/en)\.js$/;

for (const persistent of [false, true]) {
	test(
		persistent
			? "a language file that stays missing leaves the manual Reload after one retry"
			: "a single failed fetch of the language file reloads the document and mounts",
		{ tag: "@desktop-only" },
		async ({ page }) => {
			const documents: string[] = [];
			const languageRequests: string[] = [];
			page.on("request", (request) => {
				if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
					documents.push(request.url());
				}
			});
			await page.route(
				(url) => languageFile.test(url.pathname),
				async (route) => {
					const request = route.request();
					if (request.frame() !== page.mainFrame() || request.resourceType() !== "script") {
						await route.continue();
						return;
					}
					languageRequests.push(request.url());
					if (persistent || documents.length === 1) {
						await route.abort("failed");
					} else {
						await route.continue();
					}
				},
			);

			const initial = await page.goto("/", { waitUntil: "commit" });
			const watchdog = page.locator("#js-failed");
			// The retry clock starts at the failure, not at a page load of unknown length.
			await expect.poll(() => languageRequests.length, {
				timeout: 60_000,
				message: "Boot should request the language file it needs before mount",
			}).toBeGreaterThan(0);
			await expect.poll(() => documents.length, {
				timeout: 10_000,
				message: "Boot should retry the document once before giving up",
			}).toBe(2);
			if (persistent) {
				// The lost file is an uncaught error, so the watchdog reports it at its first check.
				await expect(watchdog).toBeVisible({ timeout: 20_000 });
				await expect(watchdog.getByRole("button", { name: "Reload", exact: true })).toBeEnabled();
				expect(
					await page.evaluate(() => "__ceraAppMounted" in window && window.__ceraAppMounted === true),
				).toBe(false);
			} else {
				// The retry is timed above. From here it is one ordinary page load, so the
				// mount gets the limit every spec uses: the dev server sends thousands of
				// module files per load and needs 5 s or more for each.
				await ensureAuthenticated(page);
				await expect(watchdog).toBeHidden();
				await navigateTo(page, "live");
			}

			expect(documents).toEqual([initial?.url(), initial?.url()]);
			// One file, asked for again by the second document.
			expect(new Set(languageRequests).size).toBe(1);
			expect(languageRequests.length).toBeGreaterThan(1);
		},
	);
}
