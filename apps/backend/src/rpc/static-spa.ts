import path from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";

import { logger } from "../helpers/logger.ts";

const mimeTypes: Record<string, string> = {
	".html": "text/html",
	".js": "application/javascript",
	".css": "text/css",
	".json": "application/json",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".svg": "image/svg+xml",
	".ico": "image/x-icon",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".ttf": "font/ttf",
	".webmanifest": "application/manifest+json",
};

const ASSETS_PREFIX = path.join("public", "assets") + path.sep;

const gzipAsync = promisify(gzip);

/** Text formats worth compressing; images and woff fonts already are. */
const compressible = new Set([
	".html",
	".js",
	".css",
	".json",
	".svg",
	".webmanifest",
]);
/** Below this a response fits in one packet anyway. */
const MIN_COMPRESS_BYTES = 1024;

/** Compressed bodies of files whose name changes with their content. */
const gzipCache = new Map<string, Promise<Uint8Array<ArrayBuffer>>>();

function gzipped(
	filePath: string,
	file: Bun.BunFile,
	immutable: boolean,
): Promise<Uint8Array<ArrayBuffer>> {
	const cached = gzipCache.get(filePath);
	if (cached) return cached;
	const body = file.arrayBuffer().then((raw) => gzipAsync(raw));
	if (immutable) {
		gzipCache.set(filePath, body);
		body.catch(() => gzipCache.delete(filePath));
	}
	return body;
}

function acceptsGzip(request: Headers): boolean {
	// Byte ranges count in the plain file, which Bun slices by itself.
	if (request.has("range")) return false;
	return (request.get("accept-encoding") ?? "").split(",").some((part) => {
		const [name, ...params] = part
			.trim()
			.toLowerCase()
			.split(/\s*;\s*/);
		return name === "gzip" && !params.some((p) => /^q=0(\.0*)?$/.test(p));
	});
}

async function fileResponse(
	filePath: string,
	file: Bun.BunFile,
	request: Headers,
): Promise<Response> {
	const extension = path.extname(filePath).toLowerCase();
	const immutable = filePath.startsWith(ASSETS_PREFIX);
	const headers: Record<string, string> = {
		"Content-Type": mimeTypes[extension] || "application/octet-stream",
		// The build puts a content hash in every name under assets/. Everything
		// else keeps its name across versions, so it has to be checked again.
		"Cache-Control": immutable
			? "public, max-age=31536000, immutable"
			: "no-cache",
	};
	if (!compressible.has(extension) || file.size < MIN_COMPRESS_BYTES) {
		return new Response(file, { headers });
	}
	headers.Vary = "Accept-Encoding";
	if (!acceptsGzip(request)) return new Response(file, { headers });
	headers["Content-Encoding"] = "gzip";
	return new Response(await gzipped(filePath, file, immutable), { headers });
}

export async function serveStatic(
	pathname: string,
	request: Headers = new Headers(),
): Promise<Response | null> {
	const safePath = path.normalize(pathname).replace(/^(\.\.(\/|\\|$))+/, "");
	const indexPath = path.join("public", "index.html");
	const filePath =
		safePath === "/" || safePath === ""
			? indexPath
			: path.join("public", safePath);

	try {
		const file = Bun.file(filePath);
		if (!(await file.exists())) {
			// A page from before an update still asks for files the update
			// removed. The page itself in their place would read as a broken
			// script, and the service worker would keep it under that name.
			if (filePath.startsWith(ASSETS_PREFIX)) {
				return new Response("Not Found", {
					status: 404,
					headers: { "Cache-Control": "no-store" },
				});
			}
			const indexFile = Bun.file(indexPath);
			if (await indexFile.exists()) {
				return await fileResponse(indexPath, indexFile, request);
			}
			return null;
		}

		return await fileResponse(filePath, file, request);
	} catch (error) {
		logger.error(`Static file error: ${error}`);
		return null;
	}
}
