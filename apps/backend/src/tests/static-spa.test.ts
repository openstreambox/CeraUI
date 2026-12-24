import { afterAll, beforeAll, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";

import { serveStatic } from "../rpc/static-spa.ts";

const SCRIPT = `export const text = ${JSON.stringify("abc ".repeat(2000))};\n`;
const PAGE = `<!doctype html><title>Page</title>${"<p>row</p>".repeat(300)}`;
const IMAGE = new Uint8Array(4096).fill(7);
const IMMUTABLE = "public, max-age=31536000, immutable";

const cwd = process.cwd();
let root: string;

beforeAll(() => {
	root = mkdtempSync(path.join(tmpdir(), "static-spa-"));
	mkdirSync(path.join(root, "public", "assets"), { recursive: true });
	const put = (name: string, body: string | Uint8Array) =>
		writeFileSync(path.join(root, "public", name), body);
	put("index.html", PAGE);
	put("sw.js", SCRIPT);
	put("assets/app-AbCd1234.js", SCRIPT);
	put("assets/tiny-AbCd1234.js", "1;");
	put("assets/photo-AbCd1234.png", IMAGE);
	process.chdir(root);
});

afterAll(() => {
	process.chdir(cwd);
	rmSync(root, { recursive: true, force: true });
});

async function get(pathname: string, acceptEncoding: string | null = "gzip") {
	const response = await serveStatic(
		pathname,
		new Headers(
			acceptEncoding === null ? {} : { "accept-encoding": acceptEncoding },
		),
	);
	if (!response) throw new Error(`No response for ${pathname}`);
	return {
		status: response.status,
		header: (name: string) => response.headers.get(name),
		body: new Uint8Array(await response.arrayBuffer()),
	};
}
const text = (body: Uint8Array) => new TextDecoder().decode(body);

test("a script is compressed for a browser that accepts gzip", async () => {
	const { header, body } = await get(
		"/assets/app-AbCd1234.js",
		"gzip, deflate, br",
	);
	expect(header("content-type")).toBe("application/javascript");
	expect(header("content-encoding")).toBe("gzip");
	expect(header("vary")).toBe("Accept-Encoding");
	expect(body.byteLength).toBeLessThan(SCRIPT.length / 10);
	expect(text(gunzipSync(body))).toBe(SCRIPT);
});

test.each([null, "", "br", "gzip;q=0", "gzip; q=0.0, br"])(
	"Accept-Encoding %p gets the plain file",
	async (acceptEncoding) => {
		const { header, body } = await get(
			"/assets/app-AbCd1234.js",
			acceptEncoding,
		);
		expect(header("content-encoding")).toBeNull();
		expect(header("vary")).toBe("Accept-Encoding");
		expect(text(body)).toBe(SCRIPT);
	},
);

test("images and very small files stay as they are", async () => {
	const image = await get("/assets/photo-AbCd1234.png");
	expect(image.header("content-encoding")).toBeNull();
	expect(image.body).toEqual(IMAGE);
	const tiny = await get("/assets/tiny-AbCd1234.js");
	expect(tiny.header("content-encoding")).toBeNull();
	expect(text(tiny.body)).toBe("1;");
});

test("only files with a content hash may be kept without asking again", async () => {
	expect((await get("/assets/app-AbCd1234.js")).header("cache-control")).toBe(
		IMMUTABLE,
	);
	for (const pathname of ["/", "/index.html", "/sw.js", "/network"]) {
		expect((await get(pathname)).header("cache-control")).toBe("no-cache");
	}
});

test("a missing asset is reported missing instead of answered with the page", async () => {
	const { status, header, body } = await get("/assets/old-AbCd1234.js");
	expect(status).toBe(404);
	expect(header("cache-control")).toBe("no-store");
	expect(text(body)).not.toContain("<!doctype html>");
});

test("an address inside the app still gets the page", async () => {
	const { status, header, body } = await get("/network");
	expect(status).toBe(200);
	expect(header("content-type")).toBe("text/html");
	expect(text(gunzipSync(body))).toBe(PAGE);
});

test("a replaced file is not answered from the earlier compressed copy", async () => {
	const file = path.join(root, "public", "sw.js");
	expect(text(gunzipSync((await get("/sw.js")).body))).toBe(SCRIPT);
	const { atime, mtime } = statSync(file);
	const next = SCRIPT.replace("text", "next");
	writeFileSync(file, next);
	utimesSync(file, atime, mtime);
	expect(text(gunzipSync((await get("/sw.js")).body))).toBe(next);
});

test("a byte range is cut from the plain file", async () => {
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: async (req) =>
			(await serveStatic(new URL(req.url).pathname, req.headers)) ??
			new Response(null, { status: 404 }),
	});
	try {
		const response = await fetch(
			new URL("/assets/app-AbCd1234.js", server.url),
			{
				headers: { "accept-encoding": "gzip", range: "bytes=0-9" },
			},
		);
		expect(response.status).toBe(206);
		expect(response.headers.get("content-encoding")).toBeNull();
		expect(await response.text()).toBe(SCRIPT.slice(0, 10));
	} finally {
		await server.stop(true);
	}
});
