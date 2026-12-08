# System updates paused after an interrupted download

A system update downloads the new system into the device's second system copy while you keep using the first. If the connection drops in the middle, the device may not be able to tell right away whether that second copy was changed. Until it can, it keeps system updates paused and shows a notice that the staged version "ended in a state the device could not verify".

You can keep streaming while this notice is shown. **Start Stream** is not blocked by it.

**What the device does on its own.** It checks again when it starts, every few minutes while the notice is up, and when you press **Check system and packages** in the Updates dialog. Once the download has fully stopped, restart, power off and SSH access are available again, even while the notice stays. When the device can show that the other system copy was left unchanged, the notice clears and system updates resume. The next system update then waits for you to start it.

**When you press Check system and packages.** If the device still cannot show that the other copy is unchanged, the check does not start. The Updates dialog says **Not started** with the reason, and the page shows the same message as a warning. Restart the device, wait for it to come back, then check again.

**If the message stays after a restart.** The device found a problem that a restart cannot fix, for example the other system copy is set to start next or holds the version that was being downloaded. Do not reflash or switch copies yourself. Contact support and include the system log.

**If another update step is running.** If you press the check while another update step is still running, it does not start either. The page shows **Not started** with "Another update step is already running." Wait for that step to finish and press the button again.

**Devices that already show the notice.** This behavior comes with a newer device software package. A device that was already paused this way before getting that package cannot install packages from the Updates page while it is paused; support can install the package for you. After that, a restart is usually enough.
