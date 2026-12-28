import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { JSDOM as JSDOMInstance } from "jsdom";
import { decodeHtmlEntities } from "./html-entities";
import {
	getOfficialLookup,
	isBotCheck,
	readPageDetails,
	titleFromUrl,
} from "./page-details";

// Loaded on first use: these are large and most requests never parse HTML.
export const loadJsdom = () => require("jsdom") as typeof import("jsdom");
const loadReadability = () =>
	require("@mozilla/readability") as typeof import("@mozilla/readability");

function createDom(html: string, url?: string): JSDOMInstance {
	const { JSDOM, VirtualConsole } = loadJsdom();
	return new JSDOM(html, {
		...(url ? { url } : {}),
		virtualConsole: new VirtualConsole(),
	});
}

export function detectType(url: string, contentType?: string): string {
	const urlLower = url.toLowerCase();

	if (
		urlLower.includes("youtube.com") ||
		urlLower.includes("youtu.be") ||
		urlLower.includes("vimeo.com") ||
		urlLower.includes("twitch.tv") ||
		urlLower.includes("dailymotion.com")
	) {
		return "video";
	}

	if (
		urlLower.includes("podcasts.apple.com") ||
		urlLower.includes("open.spotify.com/episode") ||
		urlLower.includes("open.spotify.com/show") ||
		urlLower.includes("overcast.fm") ||
		urlLower.includes("pocketcasts.com") ||
		urlLower.includes("castro.fm") ||
		urlLower.includes("anchor.fm")
	) {
		return "podcast";
	}

	if (urlLower.endsWith(".pdf")) {
		return "pdf";
	}

	if (urlLower.endsWith(".epub")) {
		return "ebook";
	}

	if (contentType) {
		if (contentType.includes("application/pdf")) return "pdf";
		if (contentType.includes("application/epub+zip")) return "ebook";
		if (contentType.includes("video/")) return "video";
		if (contentType.includes("audio/")) return "podcast";
	}

	return "article";
}

type DocumentSource = (() => Document) & { close: () => void };

/** Parses the HTML into a DOM on first use, so several readers can share it. */
function htmlDocumentSource(html: string, url?: string): DocumentSource {
	let dom: JSDOMInstance | undefined;
	const getDocument = (() => {
		dom ??= createDom(html, url);
		return dom.window.document;
	}) as DocumentSource;
	getDocument.close = () => {
		dom?.window.close();
		dom = undefined;
	};
	return getDocument;
}

export function readHtmlTitle(html: string, url: string) {
	const dom = createDom(html, url);
	try {
		return (
			readPageDetails(dom.window.document, url).title || getFallbackTitle(url)
		);
	} finally {
		dom.window.close();
	}
}

export function getFallbackTitle(url: string): string {
	try {
		return new URL(url).hostname.replace("www.", "");
	} catch {
		return url;
	}
}

function absoluteAttributeUrl(baseUrl: URL, value: string): string {
	if (!value || value.startsWith("#")) return value;
	if (
		value.startsWith("data:") ||
		value.startsWith("javascript:") ||
		value.startsWith("mailto:") ||
		value.startsWith("tel:")
	) {
		return value;
	}

	if (URL.canParse(value)) {
		return value;
	}

	if (URL.canParse(value, baseUrl)) {
		return new URL(value, baseUrl).toString();
	}

	return value;
}

function normalizePreviewImageUrl(
	sourceUrl: string,
	value: string | null,
): string | null {
	const trimmed = decodeHtmlEntities(value?.trim() || "");
	if (!trimmed) return null;
	if (
		trimmed.startsWith("data:") ||
		trimmed.startsWith("blob:") ||
		trimmed.startsWith("javascript:")
	) {
		return null;
	}

	try {
		return absoluteAttributeUrl(new URL(sourceUrl), trimmed);
	} catch {
		return null;
	}
}

function getPreviewImageCandidateValue(
	document: Document,
	selector: string,
): string | null {
	const node = document.querySelector(selector);
	if (!node) return null;

	if (node.tagName === "META") return node.getAttribute("content");
	if (node.tagName === "LINK") return node.getAttribute("href");
	return node.getAttribute("src");
}

export function parsePreviewImage(
	html: string,
	sourceUrl: string,
	getDocument?: DocumentSource,
): string | null {
	const owned = !getDocument;
	const source = getDocument ?? htmlDocumentSource(html, sourceUrl);
	try {
		const document = source();

		const prioritizedSelectors = [
			'meta[property="og:image:secure_url"]',
			'meta[property="og:image"]',
			'meta[name="twitter:image"]',
			'meta[name="twitter:image:src"]',
			'link[rel="image_src"]',
		];

		for (const selector of prioritizedSelectors) {
			const normalized = normalizePreviewImageUrl(
				sourceUrl,
				getPreviewImageCandidateValue(document, selector),
			);
			if (normalized) return normalized;
		}

		const imageNodes = document.querySelectorAll(
			"article img[src], main img[src], img[src]",
		);
		const candidates = Array.from(imageNodes).slice(0, 8) as Element[];
		for (const node of candidates) {
			const rawSrc = node.getAttribute("src");
			const normalized = normalizePreviewImageUrl(sourceUrl, rawSrc);
			if (!normalized) continue;
			if (/\b(icon|logo|avatar)\b/i.test(normalized)) continue;
			return normalized;
		}

		return null;
	} finally {
		if (owned) source.close();
	}
}

export function normalizeStoredPreviewImage(value: unknown): string {
	const trimmed = String(value || "").trim();
	if (!trimmed) return "";

	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol === "http:" || parsed.protocol === "https:") {
			return parsed.toString();
		}
	} catch {}

	return "";
}

type RemoteMetadata = {
	title: string;
	type: string;
	author: string | null;
	image: string | null;
	reading_time_minutes: number | null;
};

function buildRemoteMetadataFallback(url: string): RemoteMetadata {
	return {
		title: "",
		type: detectType(url),
		author: null,
		image: null,
		reading_time_minutes: null,
	};
}

function estimateReadingTimeMinutes(
	html: string,
	sourceUrl: string,
	getDocument?: DocumentSource,
): number | null {
	const owned = !getDocument;
	const source = getDocument ?? htmlDocumentSource(html, sourceUrl);
	try {
		const { Readability } = loadReadability();
		const document = source();
		const article = new Readability(document).parse();
		const text = String(
			article?.textContent || document.body?.textContent || "",
		)
			.replace(/\s+/g, " ")
			.trim();
		if (!text) return null;

		const wordCount = text.split(" ").filter(Boolean).length;
		if (wordCount <= 0) return null;
		return Math.max(1, Math.ceil(wordCount / 200));
	} finally {
		if (owned) source.close();
	}
}

const METADATA_USER_AGENT = "Mozilla/5.0 (compatible; ReadingListBot/1.0)";

async function fetchPageMetadata(
	rawUrl: string,
): Promise<RemoteMetadata | null> {
	// An arXiv PDF has no readable details, but its abstract page does.
	const pageUrl = rawUrl.replace(
		/^(https?:\/\/(?:www\.)?arxiv\.org)\/pdf\/(.+?)(?:\.pdf)?$/i,
		"$1/abs/$2",
	);
	return withRemoteResponse(
		pageUrl,
		{
			timeoutMs: 8000,
			headers: {
				"User-Agent": METADATA_USER_AGENT,
				Accept:
					"text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
			},
		},
		async (response, finalUrl) => {
			if (!response.ok) return buildRemoteMetadataFallback(finalUrl);
			const contentType = response.headers.get("content-type") || "";
			const type =
				pageUrl === rawUrl ? detectType(finalUrl, contentType) : "pdf";
			const metadata = { ...buildRemoteMetadataFallback(finalUrl), type };
			if (
				!contentType.includes("text/html") &&
				!contentType.includes("application/xhtml")
			)
				return metadata;

			const html = await readResponseText(response);
			const getDocument = htmlDocumentSource(html, finalUrl);
			try {
				const document = getDocument();
				if (isBotCheck(document)) return metadata;
				const { title, author } = readPageDetails(document, finalUrl);
				metadata.title = title;
				metadata.author = author || null;
				metadata.image = parsePreviewImage(html, finalUrl, getDocument);
				if (type === "article")
					metadata.reading_time_minutes = estimateReadingTimeMinutes(
						html,
						finalUrl,
						getDocument,
					);
				return metadata;
			} finally {
				getDocument.close();
			}
		},
	);
}

async function fetchOfficialDetails(rawUrl: string) {
	const lookup = getOfficialLookup(rawUrl);
	if (!lookup) return null;
	return withRemoteResponse(
		lookup.url,
		{
			timeoutMs: 6000,
			headers: {
				"User-Agent": METADATA_USER_AGENT,
				Accept: "application/json",
			},
		},
		async (response) =>
			response.ok
				? lookup.read(JSON.parse(await readResponseText(response, 512 * 1024)))
				: null,
	).catch(() => null);
}

/**
 * Looks up what a link points to. The title is "" when nothing could be found,
 * so callers can tell that apart from a real title.
 */
export async function fetchRemoteMetadata(
	rawUrl: string,
): Promise<RemoteMetadata | null> {
	const [page, official] = await Promise.all([
		fetchPageMetadata(rawUrl).catch(async () => {
			const safeUrl = await getSafeRemoteUrl(rawUrl);
			return safeUrl ? buildRemoteMetadataFallback(safeUrl) : null;
		}),
		fetchOfficialDetails(rawUrl),
	]);
	if (!page && !official) return null;
	const metadata = page ?? buildRemoteMetadataFallback(rawUrl);
	return {
		...metadata,
		title: official?.title || metadata.title || titleFromUrl(rawUrl),
		author: official?.author || metadata.author,
	};
}

function absolutizeDocumentUrls(document: Document, baseUrl: URL) {
	for (const attribute of ["src", "href", "poster"]) {
		const nodes = document.querySelectorAll<HTMLElement>(`[${attribute}]`);
		for (const node of Array.from(nodes)) {
			const value = node.getAttribute(attribute);
			if (!value) continue;
			node.setAttribute(attribute, absoluteAttributeUrl(baseUrl, value));
		}
	}
}

export function serializeDocumentHtml(html: string, sourceUrl: string) {
	const dom = createDom(html, sourceUrl);
	const { document } = dom.window;
	const baseUrl = new URL(sourceUrl);

	absolutizeDocumentUrls(document, baseUrl);

	if (!document.querySelector("base")) {
		const base = document.createElement("base");
		base.href = baseUrl.toString();
		document.head?.prepend(base);
	}

	const serialized = `<!DOCTYPE html>\n${document.documentElement.outerHTML}`;
	dom.window.close();
	return serialized;
}

/** Returns the readable article, or null for a bot check instead of a page. */
export function extractArticleContent(html: string, sourceUrl: string) {
	const dom = createDom(html, sourceUrl);
	try {
		const { document } = dom.window;
		if (isBotCheck(document)) return null;
		// Read these first: Readability removes parts of the page as it works.
		const { title, author } = readPageDetails(document, sourceUrl);
		const image = parsePreviewImage(
			html,
			sourceUrl,
			Object.assign(() => document, { close() {} }),
		);
		absolutizeDocumentUrls(document, new URL(sourceUrl));
		const body = document.body?.innerHTML?.trim() || "";
		let article: { excerpt?: string | null; content?: string | null } | null =
			null;
		try {
			const { Readability } = loadReadability();
			article = new Readability(document).parse();
		} catch {
			// Fall back to the whole page below.
		}
		return {
			title,
			byline: author,
			image,
			excerpt: (article?.content && article.excerpt) || "",
			content: article?.content || body,
		};
	} finally {
		dom.window.close();
	}
}

function isPrivateIpAddress(address: string): boolean {
	let normalized = address.toLowerCase().replace(/^\[|\]$/g, "");
	// URL parsing rewrites [::ffff:127.0.0.1] to ::ffff:7f00:1; unwrap both forms.
	const mappedHex = normalized.match(
		/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/,
	);
	if (mappedHex) {
		const [high, low] = mappedHex.slice(1).map((part) => parseInt(part, 16));
		normalized = [high >> 8, high & 255, low >> 8, low & 255].join(".");
	}
	normalized = normalized.replace(/^::ffff:/, "");
	const version = isIP(normalized);

	if (version === 4) {
		const [a, b] = normalized.split(".").map((part) => Number(part));
		return (
			a === 0 ||
			a === 10 ||
			(a === 100 && b >= 64 && b <= 127) ||
			a === 127 ||
			(a === 169 && b === 254) ||
			(a === 172 && b >= 16 && b <= 31) ||
			(a === 192 && (b === 0 || b === 168)) ||
			(a === 198 && (b === 18 || b === 19)) ||
			a >= 224
		);
	}

	if (version === 6) {
		return (
			normalized === "::" ||
			normalized === "::1" ||
			normalized.startsWith("fc") ||
			normalized.startsWith("fd") ||
			/^fe[89ab]/.test(normalized) ||
			normalized.startsWith("ff")
		);
	}

	return false;
}

type RemoteTarget = { addresses: string[] | null; url: string };

async function getSafeRemoteTarget(
	rawUrl: string,
): Promise<RemoteTarget | null> {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		return null;
	}

	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		return null;
	}

	if (parsed.username || parsed.password) {
		return null;
	}

	const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
	if (
		!hostname ||
		hostname === "localhost" ||
		hostname.endsWith(".localhost") ||
		hostname.endsWith(".local")
	) {
		return null;
	}

	if (isPrivateIpAddress(hostname)) {
		return null;
	}

	let addresses: string[];
	try {
		const records = await lookup(hostname, { all: true, verbatim: true });
		if (
			records.length === 0 ||
			records.some((record) => isPrivateIpAddress(record.address))
		) {
			return null;
		}
		addresses = [...new Set(records.map((record) => record.address))];
	} catch {
		return null;
	}

	return { addresses, url: parsed.toString() };
}

export async function getSafeRemoteUrl(rawUrl: string): Promise<string | null> {
	return (await getSafeRemoteTarget(rawUrl))?.url || null;
}

function getAllowedRemoteTarget(rawUrl: string): RemoteTarget | null {
	try {
		const parsed = new URL(rawUrl);
		if (
			!["http:", "https:"].includes(parsed.protocol) ||
			parsed.username ||
			parsed.password
		) {
			return null;
		}
		return { addresses: null, url: parsed.toString() };
	} catch {
		return null;
	}
}

type RemoteFetchOptions = Omit<RequestInit, "redirect" | "signal"> & {
	allowPrivate?: boolean;
	maxRedirects?: number;
	timeoutMs?: number;
};

async function fetchRemoteTarget(
	target: RemoteTarget,
	options: Omit<RequestInit, "redirect" | "signal">,
	signal: AbortSignal,
): Promise<Response> {
	if (!target.addresses) {
		return fetch(target.url, { ...options, redirect: "manual", signal });
	}

	const originalUrl = new URL(target.url);
	let lastError: unknown;
	for (const address of target.addresses) {
		try {
			const requestUrl = new URL(target.url);
			requestUrl.hostname = isIP(address) === 6 ? `[${address}]` : address;
			const headers = new Headers(options.headers);
			headers.set("Host", originalUrl.host);
			const tls =
				originalUrl.protocol === "https:" && !isIP(originalUrl.hostname)
					? { serverName: originalUrl.hostname }
					: undefined;
			return await fetch(requestUrl, {
				...options,
				headers,
				redirect: "manual",
				signal,
				tls,
			});
		} catch (error) {
			if (signal.aborted) throw error;
			lastError = error;
		}
	}
	throw lastError || new Error("Remote request failed");
}

export async function withRemoteResponse<T>(
	rawUrl: string,
	options: RemoteFetchOptions,
	consume: (response: Response, finalUrl: string) => Promise<T>,
): Promise<T | null> {
	const {
		allowPrivate = false,
		maxRedirects = 5,
		timeoutMs = 15000,
		...fetchOptions
	} = options;
	const validate = allowPrivate ? getAllowedRemoteTarget : getSafeRemoteTarget;
	let target = await validate(rawUrl);
	if (!target) return null;

	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), timeoutMs);
	try {
		for (let redirects = 0; redirects <= maxRedirects; redirects++) {
			const response = await fetchRemoteTarget(
				target,
				fetchOptions,
				controller.signal,
			);
			if (![301, 302, 303, 307, 308].includes(response.status)) {
				return await consume(response, target.url);
			}

			const location = response.headers.get("location");
			await response.body?.cancel().catch(() => undefined);
			if (!location || redirects === maxRedirects) {
				throw new Error("Remote resource redirected too many times");
			}
			target = await validate(new URL(location, target.url).toString());
			if (!target) throw new Error("Remote redirect is not allowed");
		}
		throw new Error("Remote resource redirected too many times");
	} finally {
		clearTimeout(timeout);
	}
}

/** Decodes text with the encoding the server or page declares. */
export function decodeText(bytes: Uint8Array, contentType = "") {
	const head = new TextDecoder("latin1").decode(bytes.subarray(0, 2048));
	const charset =
		contentType.match(/charset=["']?([\w-]+)/i)?.[1] ??
		head.match(/<meta[^>]+charset=["']?([\w-]+)/i)?.[1] ??
		"utf-8";
	try {
		return new TextDecoder(charset).decode(bytes);
	} catch {
		return new TextDecoder().decode(bytes);
	}
}

export async function readResponseText(
	response: Response,
	maxBytes = 8 * 1024 * 1024,
): Promise<string> {
	const bytes = await readBoundedBytes(
		response,
		maxBytes,
		`Remote response exceeds ${maxBytes} bytes`,
	);
	return decodeText(bytes, response.headers.get("content-type") || "");
}

export async function readBoundedBytes(
	response: Response,
	limit: number,
	tooLargeMessage = "File too large",
) {
	const declaredSize = Number(response.headers.get("content-length"));
	if (Number.isFinite(declaredSize) && declaredSize > limit)
		throw new Error(tooLargeMessage);
	const reader = response.body?.getReader();
	if (!reader) return new Uint8Array();
	const chunks: Uint8Array[] = [];
	let length = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			length += value.byteLength;
			if (length > limit) {
				await reader.cancel();
				throw new Error(tooLargeMessage);
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	const result = new Uint8Array(length);
	let offset = 0;
	for (const chunk of chunks) {
		result.set(chunk, offset);
		offset += chunk.length;
	}
	return result;
}
