import { decodeHtmlEntities } from "./html-entities";

export type ParsedFeedItem = {
	externalId: string;
	url: string;
	title: string;
	author: string;
	publishedAt: string;
};

export type ParsedFeed = {
	title: string;
	siteUrl: string;
	items: ParsedFeedItem[];
};

function decodeXml(value: string): string {
	// CDATA sections are literal text; only decode entities outside them.
	return value
		.split(/(<!\[CDATA\[[\s\S]*?\]\]>)/)
		.map((part) =>
			part.startsWith("<![CDATA[")
				? part.slice(9, -3)
				: decodeHtmlEntities(part),
		)
		.join("")
		.trim();
}

function stripTags(value: string): string {
	return value
		.replace(/<[^>]+>/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

function readTag(xml: string, tagName: string): string {
	const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const match = xml.match(
		new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, "i"),
	);
	return match ? stripTags(decodeXml(match[1] || "")) : "";
}

/** Reads an RSS <link>url</link>, or the page an Atom <link href="url"/> points to. */
function readLink(xml: string): string {
	const text = readTag(xml, "link");
	if (text) return text;
	for (const [, attributes = ""] of xml.matchAll(
		/<(?:atom:)?link\s([^>]*)>/gi,
	)) {
		const rel = attributes.match(/\brel=["']([^"']*)["']/i)?.[1];
		const href = attributes.match(/\bhref=["']([^"']+)["']/i)?.[1];
		if (href && (!rel || rel.toLowerCase() === "alternate"))
			return decodeXml(href);
	}
	return "";
}

/** Atom marks HTML titles with type="html"; their entities are escaped twice. */
function readTitle(xml: string): string {
	const title = readTag(xml, "title");
	return /<title\s[^>]*\btype=["']html["']/i.test(xml)
		? decodeHtmlEntities(title)
		: title;
}

function readAuthor(xml: string): string {
	const person = xml.match(/<author(?:\s[^>]*)?>([\s\S]*?)<\/author>/i)?.[1];
	return (
		readTag(xml, "dc:creator") ||
		(person && readTag(person, "name")) ||
		readTag(xml, "author")
	);
}

function resolveLink(link: string, baseUrl?: string): string {
	if (!link || !baseUrl || URL.canParse(link) || !URL.canParse(link, baseUrl))
		return link;
	return new URL(link, baseUrl).href;
}

const FEED_ITEM = /<(item|entry)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi;

/**
 * Parses RSS 2.0, RSS 1.0 (whose items sit beside the channel) and Atom.
 * Relative links resolve against `feedUrl`.
 */
export function parseRssFeed(xml: string, feedUrl?: string): ParsedFeed {
	const items: ParsedFeedItem[] = [];
	for (const [, element, itemXml] of xml.matchAll(FEED_ITEM)) {
		const link = readLink(itemXml);
		const id = readTag(
			itemXml,
			element.toLowerCase() === "entry" ? "id" : "guid",
		);
		const externalId = id || link;
		if (!link || !externalId) continue;
		items.push({
			externalId,
			url: resolveLink(link, feedUrl),
			title: readTitle(itemXml) || link,
			author: readAuthor(itemXml),
			publishedAt: readTag(itemXml, "pubDate") || readTag(itemXml, "published"),
		});
	}

	const header = xml.replace(FEED_ITEM, "");
	return {
		title: readTitle(header),
		siteUrl: resolveLink(readLink(header), feedUrl),
		items,
	};
}
