import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import type { Context } from "hono";

type CachedAsset = {
	raw: Uint8Array<ArrayBuffer>;
	gzip: Uint8Array<ArrayBuffer> | null;
	contentType: string;
	etag: string;
	mtimeMs: number;
	size: number;
};

type CachedBundle = {
	stamp: string;
	asset: CachedAsset;
};

const PUBLIC_ROOT = resolve("public");
const JS_ENTRY = "./public/static/app.js";
const WEBAUTHN_PATH = "/static/vendor/webauthn.js";
const JS_APP_DIR = "public/static/app";
const CSS_FILES = [
	"public/static/styles/base.css",
	"public/static/styles/search.css",
	"public/static/styles/filters.css",
	"public/static/styles.css",
];

const MIME_TYPES: Record<string, string> = {
	".js": "text/javascript; charset=UTF-8",
	".mjs": "text/javascript; charset=UTF-8",
	".css": "text/css; charset=UTF-8",
	".html": "text/html; charset=UTF-8",
	".json": "application/json; charset=UTF-8",
	".webmanifest": "application/manifest+json; charset=UTF-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".ico": "image/x-icon",
	".woff2": "font/woff2",
	".woff": "font/woff",
	".wasm": "application/wasm",
	".txt": "text/plain; charset=UTF-8",
	".xml": "application/xml; charset=UTF-8",
};

const COMPRESSIBLE_EXTS = new Set([
	".js",
	".mjs",
	".css",
	".html",
	".json",
	".webmanifest",
	".svg",
	".txt",
	".xml",
]);

const diskCache = new Map<string, CachedAsset>();
let jsBundleCache: CachedBundle | null = null;
let jsBundleInFlight: Promise<CachedBundle> | null = null;
let cssBundleCache: CachedBundle | null = null;
let cssBundleInFlight: Promise<CachedBundle> | null = null;

/** The ETag without its wrapper, used as ?v= in the page's asset links. */
function assetVersion(asset: CachedAsset) {
	return asset.etag.replace(/^W\/|"/g, "");
}

function acceptsGzip(c: Context): boolean {
	return (c.req.header("Accept-Encoding") || "").includes("gzip");
}

function matchesIfNoneMatch(ifNoneMatch: string | undefined, etag: string) {
	if (!ifNoneMatch) return false;
	const normalize = (tag: string) => tag.trim().replace(/^W\//, "");
	const target = normalize(etag);
	return ifNoneMatch
		.split(",")
		.some((tag) => tag.trim() === "*" || normalize(tag) === target);
}

function buildAsset(
	raw: Uint8Array<ArrayBuffer>,
	contentType: string,
	etag: string,
	compressible: boolean,
	mtimeMs = 0,
): CachedAsset {
	return {
		raw,
		gzip: compressible && raw.byteLength >= 256 ? Bun.gzipSync(raw) : null,
		contentType,
		etag,
		mtimeMs,
		size: raw.byteLength,
	};
}

function sendAsset(c: Context, asset: CachedAsset, revalidate: boolean) {
	const headers = new Headers();
	if (revalidate) {
		headers.set("ETag", asset.etag);
		// A link naming this exact version never needs checking again.
		headers.set(
			"Cache-Control",
			c.req.query("v") === assetVersion(asset)
				? "private, max-age=31536000, immutable"
				: "no-cache",
		);
		headers.set("CDN-Cache-Control", "no-store");
		headers.set("Vary", "Accept-Encoding");
		if (matchesIfNoneMatch(c.req.header("If-None-Match"), asset.etag)) {
			return new Response(null, { status: 304, headers });
		}
	} else {
		headers.set("Cache-Control", "no-store, max-age=0");
		headers.set("CDN-Cache-Control", "no-store");
		headers.set("Vary", "Accept-Encoding");
	}

	headers.set("Content-Type", asset.contentType);
	const useGzip = Boolean(asset.gzip) && acceptsGzip(c);
	const body = useGzip && asset.gzip ? asset.gzip : asset.raw;
	if (useGzip) {
		headers.set("Content-Encoding", "gzip");
	}
	headers.set("Content-Length", String(body.byteLength));
	return new Response(c.req.method === "HEAD" ? null : body, {
		status: 200,
		headers,
	});
}

let cachedPage: { key: string; asset: CachedAsset } | null = null;

/** Sends the page with its asset links pinned to the current versions. */
export async function servePage(c: Context, html: string) {
	const assets = await Promise.all([
		loadJsBundle().catch(() => null),
		loadCssBundle().catch(() => null),
		loadDiskAsset(resolve(PUBLIC_ROOT, WEBAUTHN_PATH.slice(1))),
	]);
	const versions = assets.map((asset) => (asset ? assetVersion(asset) : ""));
	const key = versions.join();
	if (cachedPage?.key !== key) {
		let page = html;
		for (const [index, path] of [
			"/static/app.bundle.js",
			"/static/styles.bundle.css",
			WEBAUTHN_PATH,
		].entries())
			if (versions[index])
				page = page.replaceAll(`"${path}"`, `"${path}?v=${versions[index]}"`);
		cachedPage = {
			key,
			asset: buildAsset(
				new TextEncoder().encode(page),
				"text/html; charset=UTF-8",
				"",
				true,
			),
		};
	}
	const { raw, gzip } = cachedPage.asset;
	const headers = new Headers({
		"Content-Type": "text/html; charset=UTF-8",
		"Cache-Control": "no-store, max-age=0",
		"CDN-Cache-Control": "no-store",
		Vary: "Accept-Encoding",
	});
	const useGzip = Boolean(gzip) && acceptsGzip(c);
	const body = useGzip && gzip ? gzip : raw;
	if (useGzip) {
		headers.set("Content-Encoding", "gzip");
	}
	headers.set("Content-Length", String(body.byteLength));
	return new Response(c.req.method === "HEAD" ? null : body, {
		status: 200,
		headers,
	});
}

export function serveDiskAsset(
	c: Context,
	relativePath: string,
	revalidate = true,
) {
	const resolved = resolve(PUBLIC_ROOT, relativePath);
	if (resolved !== PUBLIC_ROOT && !resolved.startsWith(PUBLIC_ROOT + sep)) {
		return c.notFound();
	}
	const asset = loadDiskAsset(resolved);
	return asset ? sendAsset(c, asset, revalidate) : c.notFound();
}

function loadDiskAsset(resolved: string): CachedAsset | null {
	let stats: ReturnType<typeof statSync>;
	try {
		stats = statSync(resolved);
		if (!stats.isFile()) return null;
	} catch {
		return null;
	}

	const cached = diskCache.get(resolved);
	if (
		cached &&
		cached.mtimeMs === stats.mtimeMs &&
		cached.size === stats.size
	) {
		return cached;
	}

	const ext = extname(resolved).toLowerCase();
	const contentType = MIME_TYPES[ext] || "application/octet-stream";
	const raw = Uint8Array.from(readFileSync(resolved));
	const etag = `W/"${stats.size.toString(36)}-${Math.trunc(stats.mtimeMs).toString(36)}"`;
	const asset = buildAsset(
		raw,
		contentType,
		etag,
		COMPRESSIBLE_EXTS.has(ext),
		stats.mtimeMs,
	);
	diskCache.set(resolved, asset);
	return asset;
}

function getSourceStamp(files: string[]): string {
	let maxMtime = 0;
	let totalSize = 0;
	for (const file of files) {
		try {
			const stats = statSync(file);
			if (stats.mtimeMs > maxMtime) maxMtime = stats.mtimeMs;
			totalSize += stats.size;
		} catch {
			// Ignore missing files; Bun.build will surface real errors.
		}
	}
	return `${files.length}:${totalSize}:${Math.trunc(maxMtime)}`;
}

function getJsSourceStamp(): string {
	const files = [JS_ENTRY];
	try {
		for (const name of readdirSync(JS_APP_DIR)) {
			if (name.endsWith(".js")) files.push(`${JS_APP_DIR}/${name}`);
		}
	} catch {
		// Directory check fallback
	}
	return getSourceStamp(files);
}

async function loadJsBundle(): Promise<CachedAsset> {
	const stamp = getJsSourceStamp();
	if (jsBundleCache && jsBundleCache.stamp === stamp) {
		return jsBundleCache.asset;
	}
	if (!jsBundleInFlight) {
		jsBundleInFlight = (async () => {
			const result = await Bun.build({
				entrypoints: [JS_ENTRY],
				target: "browser",
				format: "esm",
				minify: true,
			});
			if (!result.success || result.outputs.length === 0) {
				throw new Error(
					`Failed to bundle ${JS_ENTRY}: ${result.logs.map((l) => l.message).join("; ")}`,
				);
			}
			const raw = new Uint8Array(await result.outputs[0].arrayBuffer());
			const hash = Bun.hash(raw).toString(36);
			const asset = buildAsset(
				raw,
				"text/javascript; charset=UTF-8",
				`W/"js-${raw.byteLength.toString(36)}-${hash}"`,
				true,
			);
			const built = { stamp, asset };
			jsBundleCache = built;
			return built;
		})().finally(() => {
			jsBundleInFlight = null;
		});
	}
	return (await jsBundleInFlight).asset;
}

async function loadCssBundle(): Promise<CachedAsset> {
	const stamp = getSourceStamp(CSS_FILES);
	if (cssBundleCache && cssBundleCache.stamp === stamp) {
		return cssBundleCache.asset;
	}
	if (!cssBundleInFlight) {
		cssBundleInFlight = (async () => {
			const chunks = await Promise.all(
				CSS_FILES.map(async (file) => {
					const result = await Bun.build({
						entrypoints: [file],
						minify: true,
					});
					if (!result.success || result.outputs.length === 0) {
						throw new Error(
							`Failed to bundle ${file}: ${result.logs.map((l) => l.message).join("; ")}`,
						);
					}
					return (await result.outputs[0].text()).trim();
				}),
			);
			const raw = new TextEncoder().encode(chunks.join("\n"));
			const hash = Bun.hash(raw).toString(36);
			const asset = buildAsset(
				raw,
				"text/css; charset=UTF-8",
				`W/"css-${raw.byteLength.toString(36)}-${hash}"`,
				true,
			);
			const built = { stamp, asset };
			cssBundleCache = built;
			return built;
		})().finally(() => {
			cssBundleInFlight = null;
		});
	}
	return (await cssBundleInFlight).asset;
}

export async function serveJsBundle(c: Context) {
	return sendAsset(c, await loadJsBundle(), true);
}

export async function serveCssBundle(c: Context) {
	return sendAsset(c, await loadCssBundle(), true);
}
