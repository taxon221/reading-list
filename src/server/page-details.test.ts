import { describe, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import {
	getOfficialLookup,
	readPageDetails,
	titleFromUrl,
} from "./page-details";

const read = (html: string, url = "https://www.example.com/post") =>
	readPageDetails(new JSDOM(html, { url }).window.document, url);
const jsonLd = (data: unknown) =>
	`<script type="application/ld+json">${JSON.stringify(data)}</script>`;

describe("page titles", () => {
	test("keeps apostrophes and quotes", () => {
		expect(
			read(
				`<meta property="og:title" content="There's Foamtime like &quot;now&quot;">`,
			).title,
		).toBe(`There's Foamtime like "now"`);
	});

	test("removes the site's name but keeps other separators", () => {
		const site = '<meta property="og:site_name" content="The Daily">';
		expect(read(`${site}<title>Cats | The Daily</title>`).title).toBe("Cats");
		expect(read(`${site}<title>The Daily - Cats</title>`).title).toBe("Cats");
		expect(read(`${site}<title>Cats - Part 2 — The Daily</title>`).title).toBe(
			"Cats - Part 2",
		);
		expect(read(`${site}<title>Cats | Dogs</title>`).title).toBe("Cats | Dogs");
		expect(
			read("<title>Fiction — LessWrong</title>", "https://www.lesswrong.com/a")
				.title,
		).toBe("Fiction");
	});

	test("skips site names, login walls and errors", () => {
		expect(
			read(
				`<meta property="og:site_name" content="System Magazine"><meta property="og:title" content="System Magazine"><title>Issue 20 - System Magazine</title>`,
			).title,
		).toBe("Issue 20");
		expect(
			read(
				`<title>Subscribe to read</title>${jsonLd({ "@type": "NewsArticle", headline: "Real headline" })}`,
			).title,
		).toBe("Real headline");
		for (const title of [
			"Just a moment...",
			"Access Denied",
			"X",
			"404 Not Found",
		])
			expect(read(`<title>${title}</title>`).title).toBe("");
	});
});

describe("page authors", () => {
	test("reads structured data, including references and several authors", () => {
		expect(
			read(
				jsonLd({
					"@graph": [
						{ "@type": "WebPage", author: { name: "Site" } },
						{ "@type": "NewsArticle", author: [{ "@id": "#jane" }] },
						{ "@type": "Person", "@id": "#jane", name: "Jane Doe" },
					],
				}),
			).author,
		).toBe("Jane Doe");
		expect(
			read(
				jsonLd({
					"@type": "Article",
					author: ["A One", "B Two", "C Three", "D Four"].map((name) => ({
						name,
					})),
				}),
			).author,
		).toBe("A One, B Two, C Three et al.");
		expect(
			read(
				`<script type="application/ld+json">{broken</script><meta name="author" content="Jane Doe">`,
			).author,
		).toBe("Jane Doe");
	});

	test("cleans bylines and ignores links, handles and placeholders", () => {
		const meta = (name: string, content: string) =>
			`<meta name="${name}" content="${content}">`;
		expect(read(meta("author", "By Jane Doe | Senior Writer")).author).toBe(
			"Jane Doe",
		);
		expect(read(meta("citation_author", "Doe, Jane")).author).toBe("Jane Doe");
		expect(read(meta("author", "Jane Doe (jane@a.com)")).author).toBe(
			"Jane Doe",
		);
		for (const value of [
			"https://www.facebook.com/jane",
			"@publication",
			"admin",
			"jane@example.com",
			"Published on June 19, 2024",
			"Follow the author",
			"Contributors to Wikimedia projects",
		])
			expect(read(meta("author", value)).author).toBe("");
		expect(read(meta("twitter:creator", "publication")).author).toBe("");
	});

	test("reads a visible byline but not commenters or other stories", () => {
		expect(
			read(
				`<div class="comment-author">Troll</div><div class="card"><span class="byline">By Other</span></div><p class="byline">By Jane Doe · Dec 3</p>`,
			).author,
		).toBe("Jane Doe");
		expect(read(`<div class="comment-author">Troll</div>`).author).toBe("");
	});
});

test("makes a title from a link only when it contains words", () => {
	expect(
		titleFromUrl("https://a.test/2025/my-great-long-story-18b2c4d5e6f"),
	).toBe("My great long story");
	expect(titleFromUrl("https://a.test/files/Annual_Report.pdf")).toBe(
		"Annual Report",
	);
	for (const url of ["https://a.test/", "https://archive.is/AbC12", "nope"])
		expect(titleFromUrl(url)).toBe("");
});

test("reads official lookups for sites that hide their details", () => {
	const post = getOfficialLookup("https://twitter.com/jack/status/20/?x=1");
	expect(post?.url).toEndWith(
		encodeURIComponent("https://twitter.com/jack/status/20"),
	);
	expect(
		post?.read({
			author_name: "jack",
			html: '<blockquote><p lang="en">just &amp; only<br>setting up <a href="https://t.co/x">https://t.co/x</a></p>&mdash; jack</blockquote>',
		}),
	).toEqual({ title: "just & only setting up", author: "jack" });
	expect(
		getOfficialLookup("https://www.nytimes.com/a")?.read({
			title: "Headline (Published 2025)",
			author_name: "By Jane Doe",
		}),
	).toEqual({ title: "Headline", author: "Jane Doe" });
	expect(getOfficialLookup("https://example.com/a")).toBeNull();
	expect(getOfficialLookup("https://notx.com/a")).toBeNull();
});
