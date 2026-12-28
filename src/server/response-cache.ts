import type { Context } from "hono";
import { dbStamp } from "../db";

const encoder = new TextEncoder();
const MAX_CACHE_ENTRIES = 500;

type CachedResponse = {
	raw: Uint8Array;
	gzip: Uint8Array | null;
};

const responseCache = new Map<string, CachedResponse>();
let cacheStamp = "";

/**
 * Caches a pre-serialized (and pre-gzipped) JSON response until SQLite sees
 * any write in this or another process.
 */
export function cachedJson(c: Context, key: string, compute: () => unknown) {
	const stamp = dbStamp();
	// A write makes every entry stale, so drop them all instead of holding on
	// to old copies of the library.
	if (stamp !== cacheStamp) {
		responseCache.clear();
		cacheStamp = stamp;
	}
	let entry = responseCache.get(key);

	if (!entry) {
		if (responseCache.size >= MAX_CACHE_ENTRIES) responseCache.clear();
		const raw = encoder.encode(JSON.stringify(compute()));
		entry = {
			raw,
			gzip: raw.byteLength > 512 ? Bun.gzipSync(raw) : null,
		};
		responseCache.set(key, entry);
	}

	const acceptsGzip = (c.req.header("accept-encoding") || "").includes("gzip");
	const headers: Record<string, string> = {
		"Content-Type": "application/json; charset=utf-8",
		"Cache-Control": "no-store, max-age=0",
		"CDN-Cache-Control": "no-store",
	};

	if (entry.gzip && acceptsGzip) {
		headers["Content-Encoding"] = "gzip";
		headers.Vary = "Accept-Encoding";
		return new Response(entry.gzip as Uint8Array<ArrayBuffer>, { headers });
	}

	return new Response(entry.raw as Uint8Array<ArrayBuffer>, { headers });
}
