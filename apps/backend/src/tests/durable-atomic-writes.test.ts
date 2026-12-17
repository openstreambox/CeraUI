import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	loadCacheFile,
	loadJsonConfig,
	writeFileAtomicSync,
} from "../helpers/config-loader.ts";
import {
	type AuthTokens,
	authTokensSchema,
	RELAYS_CACHE_DEFAULTS,
	type RelaysCache,
	relaysCacheSchema,
} from "../helpers/config-schemas.ts";
import { logger } from "../helpers/logger.ts";
import { writeTextFileAtomic } from "../helpers/text-files.ts";

const sampleTokens: AuthTokens = {
	"token-a": true,
	"token-b": true,
};

const sampleRelays: RelaysCache = {
	servers: {
		s1: { type: "srtla", name: "Frankfurt", addr: "de.example.tv", port: 5000 },
	},
	accounts: {
		a1: { name: "Primary", ingest_key: "abc123" },
	},
};

describe("durable/cache atomic writers", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "durable-atomic-"));
	});

	afterEach(() => {
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	it("flushes the complete temp file before rename and its parent directory after rename", () => {
		const filePath = path.join(tempDir, "config.json");
		// The writer picks a random sibling temp name, so find it while it exists.
		const tempName = new RegExp(
			`^\\.config\\.json\\.[0-9a-f-]{36}\\.${process.pid}\\.tmp$`,
		);
		let tmpPath = "";
		fs.writeFileSync(filePath, "{}");
		const contents = '{"bitrate":5000}';
		const fsync = fs.fsyncSync;
		const syncedPaths: string[] = [];
		const sync = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
			const { dev, ino } = fs.fstatSync(fd);
			const target = fs.readFileSync(filePath, "utf8");
			expect(target).toBe(syncedPaths.length === 0 ? "{}" : contents);
			if (target !== contents) {
				const temps = fs.readdirSync(tempDir).filter((n) => tempName.test(n));
				expect(temps).toHaveLength(1);
				tmpPath = path.join(tempDir, temps[0] as string);
			}
			const syncedPath = target === contents ? tempDir : tmpPath;
			const expected = fs.statSync(syncedPath);
			expect({ dev, ino }).toEqual({ dev: expected.dev, ino: expected.ino });
			if (syncedPath === tmpPath) {
				expect(fs.readFileSync(tmpPath, "utf8")).toBe(contents);
			}
			syncedPaths.push(syncedPath);
			fsync(fd);
		});

		try {
			writeFileAtomicSync(filePath, contents);
			expect(syncedPaths).toEqual([tmpPath, tempDir]);
			expect(fs.readFileSync(filePath, "utf8")).toBe(contents);
			expect(fs.readdirSync(tempDir)).toEqual(["config.json"]);
		} finally {
			sync.mockRestore();
		}
	});

	it("closes the directory and logs, without throwing, a failed sync after publishing the file", () => {
		const filePath = path.join(tempDir, "config.json");
		const error = Object.assign(new Error("directory sync failed"), {
			code: "EIO",
		});
		const fsync = fs.fsyncSync;
		let directoryFd = -1;
		const sync = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
			if (fs.fstatSync(fd).isDirectory()) {
				directoryFd = fd;
				throw error;
			}
			fsync(fd);
		});
		const logged = spyOn(logger, "error").mockImplementation(() => logger);

		try {
			// A throw would tell callers the target is unchanged, so they could undo a saved file.
			writeFileAtomicSync(filePath, "{}");
			expect(logged).toHaveBeenCalledTimes(1);
			expect(directoryFd).toBeGreaterThanOrEqual(0);
			expect(() => fs.fstatSync(directoryFd)).toThrow(
				expect.objectContaining({ code: "EBADF" }),
			);
			expect(fs.readFileSync(filePath, "utf8")).toBe("{}");
			expect(fs.readdirSync(tempDir)).toEqual(["config.json"]);
		} finally {
			sync.mockRestore();
			logged.mockRestore();
		}
	});

	it("logs, without throwing, a failed directory close after publishing the file", () => {
		const filePath = path.join(tempDir, "config.json");
		const error = Object.assign(new Error("directory close failed"), {
			code: "EIO",
		});
		const close = fs.closeSync;
		let directoryClosed = false;
		const closing = spyOn(fs, "closeSync").mockImplementation((fd) => {
			const directory = fs.fstatSync(fd).isDirectory();
			close(fd);
			if (directory) {
				directoryClosed = true;
				throw error;
			}
		});
		const logged = spyOn(logger, "error").mockImplementation(() => logger);

		try {
			// The rename already published the file, so callers must see a save.
			writeFileAtomicSync(filePath, '{"saved":true}');
			expect(directoryClosed).toBe(true);
			expect(logged).toHaveBeenCalledTimes(1);
			expect(fs.readFileSync(filePath, "utf8")).toBe('{"saved":true}');
			expect(fs.readdirSync(tempDir)).toEqual(["config.json"]);
		} finally {
			closing.mockRestore();
			logged.mockRestore();
		}
	});

	it("sets a requested mode on the temp file before the rename publishes it", () => {
		// Given a leftover temp file that kept a world-readable mode.
		const filePath = path.join(tempDir, "secret.json");
		const tmpPath = path.join(tempDir, `.secret.json.${process.pid}.tmp`);
		fs.writeFileSync(tmpPath, "stale");
		fs.chmodSync(tmpPath, 0o644);
		const fsync = fs.fsyncSync;
		const modesAtFlush: number[] = [];
		const sync = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
			const stat = fs.fstatSync(fd);
			if (stat.isFile()) modesAtFlush.push(stat.mode & 0o777);
			fsync(fd);
		});
		// When a secret is written with mode 0600.
		try {
			writeFileAtomicSync(filePath, '{"secret":true}', { mode: 0o600 });
		} finally {
			sync.mockRestore();
		}
		// Then the unpublished temp already had 0600, and so does the published file.
		expect(modesAtFlush).toEqual([0o600]);
		expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
		// The writer opens a fresh exclusive temp, so the leftover is neither reused nor removed.
		expect(fs.readdirSync(tempDir).sort()).toEqual([
			`.secret.json.${process.pid}.tmp`,
			"secret.json",
		]);
		expect(fs.readFileSync(tmpPath, "utf8")).toBe("stale");
	});

	it("narrows the temp file to a private target's mode before any byte is written", () => {
		// Given a private file, replaced without an explicit mode under a umask that creates 0644.
		const umask = process.umask(0o022);
		const filePath = path.join(tempDir, "private.json");
		fs.writeFileSync(filePath, "old");
		fs.chmodSync(filePath, 0o600);
		const write = fs.writeFileSync;
		const modesAtWrite: number[] = [];
		const writing = spyOn(fs, "writeFileSync").mockImplementation(
			(target, data, options) => {
				if (typeof target === "number")
					modesAtWrite.push(fs.fstatSync(target).mode & 0o777);
				write(target, data, options);
			},
		);
		try {
			writeFileAtomicSync(filePath, '{"secret":true}');
		} finally {
			writing.mockRestore();
			process.umask(umask);
		}
		// Then the bytes never sat in a file wider than the target's 0600.
		expect(modesAtWrite).toEqual([0o600]);
		expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
		expect(fs.readFileSync(filePath, "utf8")).toBe('{"secret":true}');
	});

	describe("auth_tokens.json", () => {
		it("round-trips through an atomic write with no surviving temp artifact", async () => {
			const filePath = path.join(tempDir, "auth_tokens.json");
			writeFileAtomicSync(filePath, JSON.stringify(sampleTokens), {
				mode: 0o600,
			});

			const loaded = await loadCacheFile(filePath, authTokensSchema);

			expect(loaded).toEqual(sampleTokens);
			expect(fs.readdirSync(tempDir)).toEqual(["auth_tokens.json"]);
		});

		it("leaves the original file intact when a write is interrupted before rename", () => {
			const filePath = path.join(tempDir, "auth_tokens.json");
			writeFileAtomicSync(filePath, JSON.stringify(sampleTokens), {
				mode: 0o600,
			});

			// Simulate a crash mid-write: new bytes land in the sibling temp file and
			// fsync, but the process dies before the atomic rename runs.
			const tmpPath = path.join(
				tempDir,
				`.auth_tokens.json.${process.pid}.tmp`,
			);
			const fd = fs.openSync(tmpPath, "w");
			fs.writeFileSync(fd, '{"token-a":true,"token-');
			fs.fsyncSync(fd);
			fs.closeSync(fd);

			const onDisk = JSON.parse(fs.readFileSync(filePath, "utf8"));
			expect(onDisk).toEqual(sampleTokens);
			expect(authTokensSchema.safeParse(onDisk).success).toBe(true);
		});
	});

	describe("relays_cache.json", () => {
		it("round-trips through the atomic wrapper with no surviving temp artifact", async () => {
			const filePath = path.join(tempDir, "relays_cache.json");
			expect(
				writeTextFileAtomic(filePath, JSON.stringify(sampleRelays), {
					mode: 0o600,
				}),
			).toBe(true);

			const result = await loadJsonConfig(
				filePath,
				relaysCacheSchema,
				RELAYS_CACHE_DEFAULTS,
			);

			expect(result.data).toEqual(sampleRelays);
			expect(fs.readdirSync(tempDir)).toEqual(["relays_cache.json"]);
		});

		it("leaves the original file intact when a write is interrupted before rename", () => {
			const filePath = path.join(tempDir, "relays_cache.json");
			writeTextFileAtomic(filePath, JSON.stringify(sampleRelays), {
				mode: 0o600,
			});

			// Simulate a crash mid-write: new bytes land in the sibling temp file and
			// fsync, but the process dies before the atomic rename runs.
			const tmpPath = path.join(
				tempDir,
				`.relays_cache.json.${process.pid}.tmp`,
			);
			const fd = fs.openSync(tmpPath, "w");
			fs.writeFileSync(fd, '{"servers":{"s1":{"type":"srtla","na');
			fs.fsyncSync(fd);
			fs.closeSync(fd);

			const onDisk = JSON.parse(fs.readFileSync(filePath, "utf8"));
			expect(onDisk).toEqual(sampleRelays);
			expect(relaysCacheSchema.safeParse(onDisk).success).toBe(true);
		});
	});
});
