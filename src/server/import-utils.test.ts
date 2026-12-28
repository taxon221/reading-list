import { expect, test } from "bun:test";
import { extractUrlFromText } from "./import-utils";

test("leaves sentence punctuation out of shared links", () => {
	expect(extractUrlFromText("Read https://example.com/post.")).toBe(
		"https://example.com/post",
	);
	expect(
		extractUrlFromText("https://en.wikipedia.org/wiki/Bun_(software) is neat"),
	).toBe("https://en.wikipedia.org/wiki/Bun_(software)");
	expect(extractUrlFromText("https://example.com/?q=a.b")).toBe(
		"https://example.com/?q=a.b",
	);
});
