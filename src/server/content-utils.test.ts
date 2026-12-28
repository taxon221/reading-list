import { describe, expect, test } from "bun:test";
import {
	decodeText,
	extractArticleContent,
	getSafeRemoteUrl,
	readHtmlTitle,
} from "./content-utils";
import { decodeHtmlEntities } from "./html-entities";

describe("article metadata parsing", () => {
	test("prefers an article heading over a site-decorated document title", () => {
		const html = `<!doctype html>
			<html><head>
				<title>Self-hosting in the era of LLMs and cheap compute &#8211; Xkeeper&#039;s blog</title>
			</head><body><article>
				<h1 class="entry-title">Self-hosting in the era of LLMs and cheap compute</h1>
			</article></body></html>`;

		expect(readHtmlTitle(html, "https://example.com/")).toBe(
			"Self-hosting in the era of LLMs and cheap compute",
		);
	});

	test("stays fast on large pages without a heading", () => {
		const html = `<title>Index</title>${'<article class="card">x</article>'.repeat(20_000)}`;
		const start = performance.now();
		expect(readHtmlTitle(html, "https://example.com/")).toBe("Index");
		expect(performance.now() - start).toBeLessThan(2000);
	});

	test("rejects private remote targets", async () => {
		expect(await getSafeRemoteUrl("http://127.0.0.1/private")).toBeNull();
		expect(
			await getSafeRemoteUrl("http://[::ffff:127.0.0.1]/private"),
		).toBeNull();
		expect(await getSafeRemoteUrl("http://[::ffff:a00:1]/private")).toBeNull();
		expect(
			await getSafeRemoteUrl("https://user:pass@example.com/private"),
		).toBeNull();
	});

	test("decodes entities once, including hex, emoji and typographic names", () => {
		expect(decodeHtmlEntities("Tom &amp;amp; Jerry &amp;lt;3")).toBe(
			"Tom &amp; Jerry &lt;3",
		);
		expect(decodeHtmlEntities("Ship it &#x1F680; &#128640;")).toBe(
			"Ship it \u{1F680} \u{1F680}",
		);
		expect(decodeHtmlEntities("A &ndash; B&hellip; &rsquo;s &unknown;")).toBe(
			"A \u2013 B\u2026 \u2019s &unknown;",
		);
		expect(decodeHtmlEntities("Bad &#xD800; &#57343;")).toBe(
			"Bad \ufffd \ufffd",
		);
	});

	test("decodes pages that aren't UTF-8", () => {
		const latin = new Uint8Array([0x43, 0x61, 0x66, 0xe9]);
		expect(decodeText(latin, "text/html; charset=ISO-8859-1")).toBe("Café");
		const page = Buffer.from(
			'<meta charset="windows-1252"><p>Caf\xe9',
			"latin1",
		);
		expect(decodeText(page)).toContain("Café");
		expect(decodeText(new TextEncoder().encode("Café"))).toBe("Café");
		expect(decodeText(new TextEncoder().encode("ok"), "x; charset=nope")).toBe(
			"ok",
		);
	});

	test("doesn't save a bot check as an article", () => {
		const url = "https://example.com/story";
		expect(
			extractArticleContent(
				"<title>Just a moment...</title><p>Checking your browser</p>",
				url,
			),
		).toBeNull();
		const article = extractArticleContent(
			`<title>Story</title><meta name="author" content="Jane Doe"><article><p>${"Real words here. ".repeat(60)}</p></article>`,
			url,
		);
		expect(article?.title).toBe("Story");
		expect(article?.byline).toBe("Jane Doe");
		expect(article?.content).toContain("Real words here.");
	});
});
