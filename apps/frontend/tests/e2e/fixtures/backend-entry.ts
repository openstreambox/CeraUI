import '../../../../../scripts/dev-safety.ts';
// The private child channel proves listener ownership without a product endpoint.
if (!process.send) throw new Error('worker backend requires an IPC parent');
process.once('disconnect', () => process.kill(process.pid, 'SIGTERM'));

const { resolve } = await import('node:path');
const { setOrchestratorStateFilePathForTest } = await import(
	'../../../../backend/src/modules/system/update-orchestrator/persistence.js'
);
const { defaultOrchestratorRuntimeDeps, startUpdateOrchestrator } = await import(
	'../../../../backend/src/modules/system/update-orchestrator/runtime.js'
);
const { acquireTestOsStageControl } = await import(
	'../../../../backend/src/tests/helpers/os-stage-test-control.js'
);

// This child owns no installed OS updater. Supply its explicit test ports before
// boot, so production startup admission cannot borrow host /run or /data authority.
setOrchestratorStateFilePathForTest(resolve('update-agent.json'));
await startUpdateOrchestrator({
	...defaultOrchestratorRuntimeDeps,
	acquireOsStageControl: acquireTestOsStageControl,
});

// A worker backend is a fresh process on a host that has been up for a while,
// which the backend treats as a restart: for its first seconds an empty Wi-Fi or
// modem list says "looking" (modules/network/link-discovery.ts). The specs drive
// a settled box, so both lists are final from the first frame.
const { linkDiscoveryClock } = await import(
	'../../../../backend/src/modules/network/link-discovery-clock.js'
);
linkDiscoveryClock.kernelUptimeS = () => Number.POSITIVE_INFINITY;
linkDiscoveryClock.processAgeMs = () => Number.POSITIVE_INFINITY;

await import('../../../../backend/src/main.js');
const { getMockState } = await import('../../../../backend/src/mocks/mock-service.js');
// Read-only: what the mock engine runs, for tests comparing it with what is saved.
process.on('message', (message: unknown) => {
	if (
		typeof message !== 'object' || message === null ||
		!('type' in message) || message.type !== 'mock-engine' || !('id' in message)
	)
		return;
	const state = getMockState();
	process.send?.({
		type: 'mock-engine',
		id: message.id,
		streaming: state.streaming.isActive,
		composition: state.engineStart?.composition ?? null,
		audioInputs: state.engineStart?.audio?.inputs ?? [],
		lastStartParams: state.lastStartParams,
	});
});
const { getServer } = await import('../../../../backend/src/rpc/server.js');
const { getMockPreviewServer } = await import('../../../../backend/src/mocks/providers/preview.js');
const server = getServer();
const preview = getMockPreviewServer();
if (!server || !preview) throw new Error('worker backend did not bind both listeners');

process.send({
	type: 'backend-ready',
	port: server.port,
	previewPort: preview.port,
});

export {};
