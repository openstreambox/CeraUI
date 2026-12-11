import { expect, test } from "./fixtures/index.js";
import { ensureAuthenticated, evidencePath, navigateTo } from "./helpers";
import { armFake, installWsHarness, openTargetModemDialog, patchModem, targetModemKey } from "./modem-config-surface-fixture";

const operationId = "a86cf094-9f2d-42dc-bc58-8dddb89103a8";
const stableKey = "platform-fixture-usb-0:1";

test.describe("carrier configuration in modem details", { tag: ["@visual", "@desktop-only"] }, () => {
	for (const mode of ["light", "dark"] as const) {
		for (const width of [390, 1280]) {
			test(`${mode} at ${width}px`, async ({ page, browserName }, info) => {
				test.skip(browserName !== "chromium" || info.project.name !== "desktop", "Explicit Chromium viewports");
				await page.setViewportSize({ width, height: width === 390 ? 844 : 960 });
				await page.emulateMedia({ colorScheme: mode });
				await page.addInitScript((theme) => {
					localStorage.setItem("theme", JSON.stringify(theme));
					localStorage.setItem("mode-watcher-mode", theme);
				}, mode);
				await page.addInitScript(installWsHarness);
				await page.goto("/");
				await ensureAuthenticated(page);
				if (mode === "dark") await expect(page.locator("html")).toHaveClass(/\bdark\b/);
				else await expect(page.locator("html")).not.toHaveClass(/\bdark\b/);
				await navigateTo(page, "network");
				await expect.poll(() => page.evaluate(() => Object.keys(window.__ceraModemConfigSurface?.lastModems ?? {}).length)).toBeGreaterThan(0);
				const modemKey = await targetModemKey(page, 0);
				const rm520 = width === 390;
				const currentName = rm520 ? "ROW_Commercial" : "GCF";
				const nextName = rm520 ? "Commercial-TMO" : "ATT";
				const currentRevision = rm520 ? "0A010809" : "08E0000D";
				const nextRevision = rm520 ? "0A01050F" : "08E0001A";
				const snapshot = {
					name: rm520 ? "RM520N-GL" : "DW5821e",
					iccid: "",
					stable_key: stableKey,
					carrier_config: { name: currentName, revision: currentRevision },
				};
				await patchModem(page, modemKey, snapshot);
				await armFake(page, "modems.getCarrierConfigOptions", { status: "unsupported" });
				await armFake(page, "modems.getCarrierConfigStatus", { status: "idle" });
				await openTargetModemDialog(page, 0);
				const details = page.getByTestId("modem-carrier-config");
				await expect(details).toContainText(currentName);
				await expect(page.getByTestId("modem-iccid")).toHaveCount(0);
				await expect(details.getByRole("combobox")).toHaveCount(0);
				await details.scrollIntoViewIfNeeded();
				await page.screenshot({ path: evidencePath(`carrier-config-${mode}-${width}-read-only.png`), animations: "disabled" });
				const dialog = page.getByRole("dialog").first();
				await dialog.getByTestId("modem-advanced-toggle").click();
				await armFake(page, "modems.getCarrierConfigOptions", { status: "identity_unavailable" });
				await dialog.getByTestId("modem-advanced-toggle").click();
				const identityNotice = details.getByRole("status");
				await expect(identityNotice).toHaveText("A unique modem identity could not be verified. Switching is unavailable.");
				await expect(details.getByRole("combobox")).toHaveCount(0);
				await identityNotice.scrollIntoViewIfNeeded();
				await page.screenshot({ path: evidencePath(`carrier-config-${mode}-${width}-identity.png`), animations: "disabled" });
				await dialog.getByTestId("modem-advanced-toggle").click();
				await armFake(page, "modems.getCarrierConfigOptions", {
					status: "available",
					activeId: "previous",
					options: [
						{ id: "previous", name: currentName, revision: currentRevision },
						{ id: "next", name: nextName, revision: nextRevision },
					],
					...(rm520 ? { autoSel: true } : {}),
				});
				await dialog.getByTestId("modem-advanced-toggle").click();
				const select = details.getByRole("combobox", { name: "Change carrier configuration" });
				await select.selectOption("manual:next");
				await expect(select.getByRole("option", { name: /Automatic \(by SIM\)/ })).toHaveCount(rm520 ? 1 : 0);
				await expect(select.getByRole("option", { name: new RegExp(`${currentName}.*Active`) })).toHaveCount(1);
				await details.scrollIntoViewIfNeeded();
				await page.screenshot({ path: evidencePath(`carrier-config-${mode}-${width}-options.png`), animations: "disabled" });
				await armFake(page, "modems.setCarrierConfig", { status: "switching", operationId });
				await details.getByRole("button", { name: "Change carrier configuration" }).click();
				const confirm = page.getByRole("alertdialog", { name: "Change carrier configuration" });
				await expect(confirm).toContainText("This link drops for about a minute");
				if (rm520) await expect(confirm).toContainText("turns off automatic selection by SIM");
				const sent = () => page.evaluate(() => window.__ceraModemConfigSurface?.rpcInputs["modems.setCarrierConfig"]);
				expect(await sent()).toBeUndefined();
				await page.screenshot({ path: evidencePath(`carrier-config-${mode}-${width}-confirm.png`), animations: "disabled" });
				await armFake(page, "modems.getCarrierConfigStatus", { status: "switching", operationId });
				await confirm.getByRole("button", { name: "Confirm switch" }).click();
				expect(await sent()).toEqual({ device: modemKey, stableKey, choice: { mode: "manual", id: "next" }, confirmed: true });
				const status = details.getByTestId("modem-carrier-config-status");
				await expect(status).toContainText("waiting for the modem to reconnect");
				await expect(details.getByTestId("modem-carrier-config-name")).toHaveText(currentName);
				await status.scrollIntoViewIfNeeded();
				await page.screenshot({ path: evidencePath(`carrier-config-${mode}-${width}-switching.png`), animations: "disabled" });
				if (rm520) {
					await armFake(page, "modems.cancelCarrierConfig", { status: "restoring" });
					await armFake(page, "modems.getCarrierConfigStatus", { status: "restoring" });
					await details.getByRole("button", { name: "Restore previous configuration" }).click();
					await expect(status).toContainText("Restoring the previous carrier configuration");
					await armFake(page, "modems.getCarrierConfigStatus", { status: "restored", name: currentName });
					await expect(status).toContainText(`Restored the previous carrier configuration (${currentName})`);
				} else {
					await armFake(page, "modems.getCarrierConfigStatus", { status: "switched_back", name: currentName });
					await expect(status).toHaveText(`ModemManager switched it back to ${currentName} (it picks by SIM)`);
				}
				await status.scrollIntoViewIfNeeded();
				await page.screenshot({ path: evidencePath(`carrier-config-${mode}-${width}-result.png`), animations: "disabled" });
			});
		}
	}
});
