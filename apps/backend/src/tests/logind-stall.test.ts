import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

for (const mode of ["acquire", "init"] as const) {
	test.skipIf(process.platform !== "linux")(
		`stuck bus keeps timers and watchdog alive during ${mode}`,
		async () => {
			// Abstract socket: a path under a long TMPDIR can exceed sun_path, and
			// sd-bus then fails at once instead of meeting a stuck bus.
			const bus = `ceraui-logind-stall-${process.pid}-${randomUUID()}`;
			const sockets = new Set<import("bun").Socket>();
			const server = Bun.listen({
				unix: `\0${bus}`,
				socket: {
					open(socket) {
						sockets.add(socket);
					},
					data() {},
					close(socket) {
						sockets.delete(socket);
					},
				},
			});
			const native = new URL(
				"../modules/system/logind-inhibitor.ts",
				import.meta.url,
			).pathname;
			const protection = new URL(
				"../modules/system/shutdown-protection.ts",
				import.meta.url,
			).pathname;
			const watchdog = new URL(
				"../helpers/systemd-watchdog.ts",
				import.meta.url,
			).pathname;
			// Per gap between timer callbacks, wall time minus on-CPU and run-queue
			// time (schedstat) is time the loop slept although a timer was due:
			// a blocking call shows there, a starved or preempted host does not.
			const program = `import { acquireLogindInhibitor } from ${JSON.stringify(native)};
   import { initShutdownProtection, setShutdownProtection } from ${JSON.stringify(protection)};
   import { startServiceWatchdog } from ${JSON.stringify(watchdog)};
   import { readFileSync } from "node:fs";
   const sched=()=>{ try { const [cpu,wait]=readFileSync('/proc/thread-self/schedstat','utf8').split(' ').map(Number); return (cpu+wait)/1e6; } catch { return Number.NaN; } };
   let mark=null, maxSleep=0;
   const sample=()=>{ const now={t:performance.now(),s:sched()}; if (mark) maxSleep=Math.max(maxSleep,(now.t-mark.t)-(now.s-mark.s)); if (mark) mark=now; };
   let ticks=0, pulses=0; const timer=setInterval(()=>{ ticks++; sample(); },10);
   const stop=startServiceWatchdog({env:{NODE_ENV:'production',NOTIFY_SOCKET:'/unused',WATCHDOG_USEC:'40000'},notify:()=>pulses++});
   const start=performance.now(), ticksBefore=ticks, pulsesBefore=pulses; let failed=false, error='';
   mark={t:performance.now(),s:sched()};
   if (${JSON.stringify(mode)}==='init') { setShutdownProtection('encoder',true); await initShutdownProtection(); await Bun.sleep(350); }
   else { try { const close=await acquireLogindInhibitor(); close(); } catch (cause) { failed=true; error=String(cause?.message ?? cause); } }
   sample(); const schedstat=Number.isFinite(mark.s); mark=null;
   const elapsed=performance.now()-start, ticksDuring=ticks-ticksBefore, pulsesDuring=pulses-pulsesBefore;
   stop(); clearInterval(timer); console.log(JSON.stringify({ticks,pulses,ticksDuring,pulsesDuring,maxSleep,schedstat,elapsed,failed,error}));`;
			const child = Bun.spawn([process.execPath, "-e", program], {
				env: {
					...process.env,
					DBUS_SYSTEM_BUS_ADDRESS: `unix:abstract=${bus}`,
				},
				stdout: "pipe",
				stderr: "pipe",
			});
			try {
				const outcome = await Promise.race([
					child.exited,
					Bun.sleep(2000).then(() => "timeout"),
				]);
				expect(outcome).toBe(0);
				const result = JSON.parse(
					(await new Response(child.stdout).text()).trim().split("\n").at(-1) ??
						"",
				);
				expect(result.elapsed).toBeLessThan(1000);
				if (mode === "acquire") {
					// The stuck bus, not a connect error, must end the attempt.
					expect(result).toMatchObject({
						failed: true,
						error: "Shutdown protection acquisition timed out",
					});
					// A blocking exchange runs no timer until it returns. Counting
					// callbacks inside the 200 ms window measures that, while a
					// floor tied to the nominal rate would measure scheduler load.
					expect(result.ticksDuring).toBeGreaterThanOrEqual(2);
					expect(result.pulsesDuring).toBeGreaterThanOrEqual(1);
				} else {
					expect(result.ticks).toBeGreaterThan(5);
					expect(result.pulses).toBeGreaterThan(3);
				}
				// No blocking stretch may reach the 40 ms watchdog window.
				if (result.schedstat) expect(result.maxSleep).toBeLessThan(40);
			} finally {
				child.kill();
				await child.exited;
				for (const socket of sockets) socket.terminate();
				server.stop(true);
			}
		},
		5000,
	);
}
