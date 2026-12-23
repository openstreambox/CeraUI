# Saving modem connection settings and checking the result

This guide covers connection settings such as APN and roaming in the modem configuration dialog.

**Save** sends a settings write. Confirmation requires matching reported connection settings. **Settings not saved** reports a refusal; read its reason before deciding what to do next.

**Settings not confirmed** means the interface has not confirmed which settings the modem stored. It can appear after a timeout or an interrupted or unknown response. A timeout or a stopped spinner does not cancel the earlier write, prove that it failed, or prove that its effects have disappeared.

Use **Check again** to compare the saved attempt with the latest modem settings observation already received by the interface. This sends no settings write and requests no fresh device poll. If it says “The modem still has not reported these settings back.”, the outcome remains unconfirmed. A later matching observation can resolve the warning when you check again.

If you choose **Save** again, you send another write. Late replies from the earlier attempt cannot overwrite the retry's draft or settle its interface outcome. The current save still needs matching reported settings for confirmation. The earlier write's device effects remain unknown; the interface guard does not undo them or guarantee which values the device will eventually retain.

Once the pending state has ended, closing and reopening the dialog seeds the form from the latest reported settings. This can replace unsaved edits. A late reply from the previous save cannot overwrite the reopened draft. Reopening does not cancel or confirm the earlier write.

If the modem disappears while the dialog is open, for example because it was unplugged, reset or listed again under a new index, the dialog closes and sends no write. A notice then says that your changes were not saved, or, when a save was still waiting for its result, that the modem left before the changes were confirmed. That earlier write may or may not have reached the modem. Once the modem is back, open its settings and check them. Unchanged forms close without a notice.

A modem that was just plugged in, or plugged in again, is listed before the device has read its stored settings. The device reads the modem list as soon as it sees such a modem and repeats the read every 5 seconds, up to 3 times (a turn that only found another read still running does not count); after that the regular 30-second status poll takes over (`modem-unlisted-read.ts`). The modem connects on its stored settings meanwhile. A dialog opened before the settings arrived takes them over when they do: fields nobody changed show the stored values, and edits stay. **Save** before that sends nothing and says that the modem is not ready yet, also when the device has read the settings by then but the dialog has not received them: the form still holds defaults, which would replace the stored settings.

These rules have component-level ordering coverage. Real-browser outage recovery and carrier connectivity require separate qualification.
