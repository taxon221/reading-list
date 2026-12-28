import { expect, test } from "bun:test";
import { parseRssFeed } from "./rss-parser";

test("reads Atom feeds with HTML titles, link relations and relative links", () => {
	expect(
		parseRssFeed(
			`<?xml version="1.0"?>
			<feed xmlns="http://www.w3.org/2005/Atom">
				<title>Example blog</title>
				<link rel="self" href="https://example.com/feed.atom"/>
				<link href="/" rel="alternate"/>
				<entry>
					<id>tag:example.com,2026:1</id>
					<title type="html">Tom &amp;amp; Jerry</title>
					<link rel="edit" href="https://example.com/edit/1"/>
					<link rel="alternate" href="/posts/1?a=1&amp;b=2"/>
					<author><name>Ada</name><email>ada@example.com</email></author>
					<published>2026-12-01T00:00:00Z</published>
				</entry>
			</feed>`,
			"https://example.com/feed.atom",
		),
	).toEqual({
		title: "Example blog",
		siteUrl: "https://example.com/",
		items: [
			{
				externalId: "tag:example.com,2026:1",
				url: "https://example.com/posts/1?a=1&b=2",
				title: "Tom & Jerry",
				author: "Ada",
				publishedAt: "2026-12-01T00:00:00Z",
			},
		],
	});
});

test("reads RSS 1.0 items beside the channel", () => {
	const feed = parseRssFeed(`<rdf:RDF>
		<channel rdf:about="x"><title>Old feed</title><link>https://example.com</link>
			<items><rdf:Seq><rdf:li resource="1"/></rdf:Seq></items></channel>
		<item rdf:about="1"><title>One</title><link>https://example.com/1</link></item>
	</rdf:RDF>`);
	expect(feed.title).toBe("Old feed");
	expect(feed.siteUrl).toBe("https://example.com");
	expect(feed.items.map((item) => item.url)).toEqual(["https://example.com/1"]);
});

test("keeps RSS 2.0 identifiers stable so followed feeds are not re-imported", () => {
	const feed = parseRssFeed(
		`<rss><channel><title>Feed</title><link>https://example.com</link>
		<item><title>No guid</title><id>ignored</id><link>https://example.com</link></item>
		<item><guid>post-2</guid><title>Guid</title><link>https://example.com/2</link></item>
		</channel></rss>`,
		"https://example.com/feed.xml",
	);
	expect(feed.items.map((item) => item.externalId)).toEqual([
		"https://example.com",
		"post-2",
	]);
});
