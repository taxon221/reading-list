import { decodeHtmlEntities } from "./html-entities";

export type PageDetails = { title: string; author: string };

const MAX_AUTHORS = 3;
const collapse = (value: unknown) =>
	typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
/** Reduces a name to letters and digits, so "The Verge" matches "theverge". */
const simplify = (value: string) =>
	value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

function hostOf(url: string) {
	try {
		return new URL(url).hostname.replace(/^www\./, "");
	} catch {
		return "";
	}
}

// Titles of login walls, bot checks and error pages, never of an article.
const PLACEHOLDER_TITLE =
	/^(just a moment\W*|one moment,? please\W*|please wait\W*|attention required!?( \| cloudflare)?|access (to this page has been )?denied|(sign|log) ?in|subscribe to read|are you a robot\?|robot check|security (check|checkpoint)|vercel security checkpoint|verify(ing)? (that )?you are (a )?human\W*|(error )?40[134]\b.*|(page )?not found|untitled( document)?|home|x)$/i;

const BOT_CHECK_TITLE =
	/^(just a moment|attention required|access (to this page has been )?denied|are you a robot|robot check|security check|vercel security|verify(ing)? (that )?you are|one moment,? please)/i;

/** True for a "prove you're human" page served in place of the real one. */
export function isBotCheck(document: Document) {
	return BOT_CHECK_TITLE.test(collapse(document.title));
}

function metaValues(document: Document, ...names: string[]) {
	const values: string[] = [];
	const nodes = [...document.querySelectorAll("meta[content]")];
	for (const name of names)
		for (const node of nodes) {
			const key = node.getAttribute("property") || node.getAttribute("name");
			const value = collapse(node.getAttribute("content"));
			if (key?.toLowerCase() === name && value) values.push(value);
		}
	return values;
}

type JsonNode = Record<string, unknown>;

function structuredData(document: Document) {
	const nodes: JsonNode[] = [];
	const byId = new Map<string, JsonNode>();
	const visit = (value: unknown, depth = 0) => {
		if (depth > 6 || !value || typeof value !== "object") return;
		if (Array.isArray(value)) {
			for (const entry of value) visit(entry, depth + 1);
			return;
		}
		const node = value as JsonNode;
		nodes.push(node);
		if (typeof node["@id"] === "string" && node.name)
			byId.set(node["@id"], node);
		visit(node["@graph"], depth + 1);
		visit(node.mainEntity, depth + 1);
		visit(node.author, depth + 1);
	};
	for (const script of document.querySelectorAll(
		'script[type="application/ld+json"]',
	)) {
		try {
			visit(JSON.parse(script.textContent || ""));
		} catch {
			// Plenty of sites publish broken JSON; the other sources still apply.
		}
	}
	const works = nodes.filter((node) =>
		[node["@type"]]
			.flat()
			.some((type) =>
				/(Article|Posting|Report|Review|VideoObject|Episode|Book)$/.test(
					String(type),
				),
			),
	);
	return { works, byId };
}

function structuredAuthors(document: Document) {
	const { works, byId } = structuredData(document);
	for (const work of works) {
		const names = [work.author].flat().map((entry) => {
			if (typeof entry === "string") return entry;
			if (!entry || typeof entry !== "object") return "";
			const node = entry as JsonNode;
			return collapse(node.name || byId.get(String(node["@id"]))?.name);
		});
		if (names.some(Boolean)) return names;
	}
	return [];
}

/** True for page text or links that were once mistaken for an author. */
export function isJunkAuthor(author: string) {
	return /^(https?:\/\/|(published|posted|updated) on\b|follow the author$|contributors to wikimedia)/i.test(
		author,
	);
}

/** Turns a raw byline into a name, or "" when it isn't one. */
function cleanAuthor(raw: string) {
	let name = collapse(raw)
		.replace(/^(written |words |story )?by[:\s]+/i, "")
		.replace(/^authors?:\s*/i, "")
		.replace(/\s+[|·•∙]\s.*$/, "")
		.trim();
	// RSS-style "someone@example.com (Jane Doe)".
	name = name.match(/^\S+@\S+\s+\((.+)\)$/)?.[1] ?? name;
	name = name.replace(/\s+[(<]\S+@\S+[)>]$/, "");
	if (
		isJunkAuthor(name) ||
		!/\p{L}/u.test(name) ||
		name.length > 80 ||
		name.split(" ").length > 8 ||
		/^(https?:|www\.|@)|:\/\/|^\S+@\S+$/i.test(name) ||
		/^(admin|administrator|editor|editors|staff|author|authors|unknown|anonymous|guest|null|undefined)$/i.test(
			name,
		)
	)
		return "";
	return name;
}

function joinAuthors(raw: string[], title: string) {
	const names = new Map<string, string>();
	for (const value of raw) {
		const name = cleanAuthor(value);
		if (name && simplify(name) !== simplify(title))
			names.set(simplify(name), name);
	}
	const list = [...names.values()];
	return list.length > MAX_AUTHORS
		? `${list.slice(0, MAX_AUTHORS).join(", ")} et al.`
		: list.join(", ");
}

const BYLINE_SELECTORS = [
	'[itemprop~="author"] [itemprop~="name"]',
	'[rel~="author"]',
	'[itemprop~="author"]',
	'a[href*="/author/"], a[href*="/authors/"]',
	'[class*="authorname" i], [class*="author-name" i], [class*="author_name" i]',
	'[class*="byline" i], .entry-author, .post-author, .authors',
];
// Names in these places belong to commenters or to other stories.
const UNRELATED =
	'[class*="comment" i], [id*="comment" i], [class*="card" i], [class*="related" i], aside, nav, footer';

function visibleAuthor(document: Document, title: string) {
	for (const selector of BYLINE_SELECTORS)
		for (const node of [...document.querySelectorAll(selector)].slice(0, 20)) {
			if (node.closest(UNRELATED)) continue;
			const author = joinAuthors(
				[node.getAttribute("content") || node.textContent || ""],
				title,
			);
			if (author) return author;
		}
	return "";
}

function readAuthor(document: Document, title: string) {
	const flipped = metaValues(document, "citation_author").map((name) =>
		name.replace(/^([^,]+),\s*([^,]+)$/, "$2 $1"),
	);
	const sources = [
		() => structuredAuthors(document),
		() => flipped,
		() => metaValues(document, "author"),
		() => metaValues(document, "article:author", "og:article:author"),
		() => metaValues(document, "parsely-author", "byl", "ft:article-author"),
		() => metaValues(document, "dc.creator", "sailthru.author", "book:author"),
	];
	for (const source of sources) {
		const author = joinAuthors(source(), title);
		if (author) return author;
	}
	const visible = visibleAuthor(document, title);
	if (visible) return visible;
	// Usually the publication's handle, so only use it when it's a real name.
	return joinAuthors(
		metaValues(document, "twitter:creator").filter((name) => /\s/.test(name)),
		title,
	);
}

function readTitle(document: Document, url: string) {
	const host = hostOf(url);
	const siteNames = new Set(
		[
			...metaValues(document, "og:site_name", "application-name"),
			host,
			// "lesswrong" from lesswrong.com, "samaltman" from blog.samaltman.com.
			...host.split(".").filter((part) => part.length > 3),
		]
			.map(simplify)
			.filter(Boolean),
	);
	const isSiteName = (value: string) => siteNames.has(simplify(value));
	const clean = (raw: string) => {
		let title = collapse(raw).replace(/\s+\(Published \d{4}\)$/, "");
		for (let pass = 0; pass < 3; pass++) {
			const end = title.match(/^(.+)\s+[|–—\-·•«:]\s+(.+?)$/);
			const start = title.match(/^(.+?)\s+[|–—\-·•»:]\s+(.+)$/);
			if (end && isSiteName(end[2])) title = end[1].trim();
			else if (start && isSiteName(start[1])) title = start[2].trim();
			else break;
		}
		return isSiteName(title) || PLACEHOLDER_TITLE.test(title) ? "" : title;
	};
	const candidates = [
		() => metaValues(document, "og:title", "twitter:title", "citation_title"),
		() =>
			structuredData(document).works.map((work) =>
				collapse(work.headline || work.name),
			),
		() =>
			[
				...document.querySelectorAll(
					'h1.entry-title, h1.post-title, [itemprop="headline"], article h1, main h1',
				),
			].map((node) => node.textContent || ""),
		() => [document.title],
	];
	for (const candidate of candidates)
		for (const raw of candidate()) {
			const title = clean(raw);
			if (title) return title;
		}
	return "";
}

/** Reads the title and author a page states about itself; "" when unknown. */
export function readPageDetails(document: Document, url: string): PageDetails {
	const title = readTitle(document, url);
	return { title, author: readAuthor(document, title) };
}

/** Makes a title from the words in a link, or "" when it has none. */
export function titleFromUrl(url: string) {
	let path: string;
	try {
		path = decodeURIComponent(new URL(url).pathname);
	} catch {
		return "";
	}
	const file = path.split("/").filter(Boolean).at(-1) ?? "";
	const isDocument = /\.(pdf|epub)$/i.test(file);
	const words = file
		.replace(/\.[a-z0-9]{2,5}$/i, "")
		.split(/[-_+\s]+/)
		.filter(Boolean);
	// Drop trailing ids such as "18b2c4d5e6f" or "1234567".
	while (words.length && /^(?=.*\d)[a-z0-9]{6,}$/i.test(words.at(-1) ?? ""))
		words.pop();
	if (
		words.filter((word) => /^\p{L}+$/u.test(word)).length < (isDocument ? 2 : 3)
	)
		return "";
	const title = words.join(" ");
	return title.charAt(0).toUpperCase() + title.slice(1);
}

type Lookup = { url: string; read: (data: JsonNode) => PageDetails };

/**
 * Public lookup services run by sites whose own pages hide these details from
 * other servers.
 */
export function getOfficialLookup(rawUrl: string): Lookup | null {
	const host = hostOf(rawUrl).replace(/^(m|mobile|music)\./, "");
	const url = encodeURIComponent(rawUrl);
	const read = (data: JsonNode) => ({
		title: collapse(data.title).replace(/\s+\(Published \d{4}\)$/, ""),
		// YouTube names its automatic music channels "Artist - Topic".
		author: cleanAuthor(collapse(data.author_name).replace(/ - Topic$/, "")),
	});
	if (host === "youtube.com" || host === "youtu.be")
		return {
			url: `https://www.youtube.com/oembed?format=json&url=${url}`,
			read,
		};
	if (host === "vimeo.com")
		return { url: `https://vimeo.com/api/oembed.json?url=${url}`, read };
	if (host === "nytimes.com")
		return { url: `https://www.nytimes.com/svc/oembed/json/?url=${url}`, read };
	if (host === "x.com" || host === "twitter.com")
		return {
			url: `https://publish.x.com/oembed?omit_script=1&dnt=1&url=${encodeURIComponent(rawUrl.replace(/\/?([?#].*)?$/, ""))}`,
			read: (data) => ({
				title: postText(collapse(data.html)),
				author: cleanAuthor(collapse(data.author_name)),
			}),
		};
	return null;
}

/** The text of an embedded post, shortened to title length. */
function postText(html: string) {
	const text = decodeHtmlEntities(
		(html.match(/<p[^>]*>(.*?)<\/p>/i)?.[1] ?? "")
			.replace(/<a [^>]*>(https?:|pic\.)[^<]*<\/a>/gi, "")
			.replace(/<[^>]+>/g, " "),
	)
		.replace(/\s+/g, " ")
		.trim();
	return text.length > 120
		? `${text.slice(0, 120).replace(/\s+\S*$/, "")}…`
		: text;
}
