import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { YAML } from 'bun';

const workflow = YAML.parse(readFileSync('.github/workflows/fork-build.yml', 'utf8'));
const buildCheck = YAML.parse(readFileSync('.github/workflows/build-check.yml', 'utf8'));
const {
	artifacts,
	check,
	'test-be': backend,
	'test-fe': frontend,
	'merge-fe-reports': reports,
} = workflow.jobs;

test('every push and manual dispatch uses the read-only fork workflow', () => {
	expect(workflow.on).toEqual({ workflow_dispatch: null, push: { branches: ['**'] } });
	expect(workflow.permissions).toEqual({ contents: 'read' });
});

test('both artifact builds require the parallel checks, backend, and complete frontend fan-out', () => {
	expect(Object.keys(workflow.jobs).sort()).toEqual([
		'artifacts',
		'check',
		'merge-fe-reports',
		'test-be',
		'test-fe',
	]);
	for (const job of [check, backend, frontend]) {
		expect(job.needs).toBeUndefined();
		expect(job.if).toBeUndefined();
		expect(job['continue-on-error']).toBeUndefined();
	}
	expect(artifacts.needs.toSorted()).toEqual(['check', 'merge-fe-reports', 'test-be', 'test-fe']);
	expect(artifacts.if).toBeUndefined();
	expect(artifacts.strategy.matrix.architecture).toEqual(['amd64', 'arm64']);
});

test('shared checks retain lint, all workspace package tests, and hardware preflight', () => {
	const commands = check.steps.filter((step) => step.run && !step.name);
	expect(commands).toEqual([
		{ run: 'bun install --frozen-lockfile' },
		{ run: 'bun run lint' },
		{ run: 'bun run check:tech-debt' },
		{ run: 'bun test scripts/ci/fork-build.test.mjs' },
		{ run: 'bun run --filter @ceraui/rpc test' },
		{ run: 'bun run --filter @ceraui/i18n test' },
		{ run: 'bun run --filter @ceraui/srtla-send test' },
		{ run: 'bun run --filter frontend test:hardware-preflight' },
		{ run: 'bun run test:release-package-contracts' },
	]);
	expect(check.steps.map((step) => step.run ?? '').join('\n')).not.toMatch(
		/scripts\/esim|esim-helper|lpac/,
	);
});

test('backend runs with full history, generated catalogs, and its pinned runtime', () => {
	for (const job of [check, backend]) {
		const checkout = job.steps.find((step) => step.uses?.startsWith('actions/checkout@'));
		expect(checkout.with).toEqual({ 'fetch-depth': 0 });
	}
	const { run: runtime, ...stepOptions } = backend.steps.find(
		(step) => step.name === 'Prepare backend runtime',
	);
	expect(stepOptions).toEqual({ name: 'Prepare backend runtime' });
	expect(backend.steps.slice(-4)).toEqual([
		{ run: 'bun install --frozen-lockfile' },
		{ run: 'bun run --filter @ceraui/i18n generate:i18n' },
		{ name: 'Prepare backend runtime', run: runtime },
		{ run: 'bun run --filter backend test' },
	]);
	expect(runtime).toContain('kernel.apparmor_restrict_unprivileged_userns=0');
	expect(runtime).toContain('/run/ceralive /var/run/bcrpt');
	expect(runtime).toContain('496217e93cde36eeac0bde1b742c21fed6347a198f05a8cd898be116946b1eb8');
	expect(runtime).toContain('SRTLA_SEND_BIN=$PWD/.ci-runtime/root/usr/bin/srtla_send');
});

test('fork checks use the Build Check four-shard and blob-merge contract on the current run', () => {
	const buildCheckFrontend = buildCheck.jobs['test-fe'];
	const buildCheckReports = buildCheck.jobs['merge-fe-reports'];
	expect(frontend.strategy.matrix.shard).toEqual([1, 2, 3, 4]);
	expect({ ...frontend, needs: buildCheckFrontend.needs, if: buildCheckFrontend.if }).toEqual(
		buildCheckFrontend,
	);
	expect(reports).toEqual({
		...buildCheckReports,
		needs: 'test-fe',
		if: `${'$'}{{ !cancelled() }}`,
	});
});

test('delivery fails on missing artifacts and uses the reviewed packaging entrypoint', () => {
	const steps = workflow.jobs.artifacts.steps;
	expect(steps.some((step) => step.run === 'scripts/fork/package.sh artifacts')).toBe(true);
	for (const job of ['artifacts']) {
		const uploads = workflow.jobs[job].steps.filter((step) =>
			step.uses?.startsWith('actions/upload-artifact@'),
		);
		expect(uploads.length).toBe(1);
		expect(uploads[0].with['if-no-files-found']).toBe('error');
	}
});

test('all fork job runtimes agree with the repository Bun pin', () => {
	const pin = readFileSync('.bun-version', 'utf8').trim();
	for (const job of Object.values(workflow.jobs)) {
		for (const step of job.steps.filter((step) => step.uses?.startsWith('oven-sh/setup-bun@'))) {
			expect(step.with['bun-version']).toBe(pin);
		}
	}
});
