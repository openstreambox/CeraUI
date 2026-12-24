# System updates paused after an interrupted download

A system update downloads the new system into the device's second system copy while you keep using the first. If the connection drops in the middle, the device may not be able to tell right away what the download left on that second copy. Until it can show that the second copy holds nothing it would start from, it keeps system updates paused and shows a notice that the staged version "ended in a state the device could not verify".

You can keep streaming while this notice is shown. **Start Stream** is not blocked by it, and neither is SSH access.

**What the device does on its own.** It checks again when it starts, every few minutes while the notice is up, and when you press **Check for updates** in the Software Updates dialog. When it can show that the device will keep starting from the copy it runs now and that the second copy holds no version it could start, the notice clears and system updates resume. The next system update then waits for you to start it.

**Restart and power off.** While the notice is up, the device reads its boot settings again right before each restart or power off. It goes ahead only when the download has stopped and the copy it runs now is the one it will start next. Otherwise it refuses the request as an update in progress and keeps running.

**When you press Check for updates.** If the device still cannot show it, the check does not start. The Software Updates dialog says **Not started** with the reason, and the page shows the same message as a warning. Check again later. If the message stays, contact support and include the system log. Do not reflash or switch system copies yourself.

**If another update step is running.** If you press **Check for updates** while another update step is still running, it does not start either. The page shows **Not started** with "Another update step is already running." Wait for that step to finish and press the button again.

**Devices that already show the notice.** This behavior comes with a newer device software package. Package updates keep working while system updates are paused, so **Check packages** and **Update** in the Software Updates dialog install it. A notice that was already up before that package was installed stays, because the device did not record which copy that download started from. Restart, power off and SSH follow the rules above. Contact support to clear the notice.
