const namedEntities: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: "\u00a0",
	ndash: "\u2013",
	mdash: "\u2014",
	hellip: "\u2026",
	lsquo: "\u2018",
	rsquo: "\u2019",
	ldquo: "\u201c",
	rdquo: "\u201d",
};

/** Decodes entities in one pass, so "&amp;lt;" stays "&lt;" and emoji survive. */
export function decodeHtmlEntities(text: string): string {
	return text.replace(
		/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi,
		(entity, name: string) => {
			if (name[0] !== "#") return namedEntities[name.toLowerCase()] ?? entity;
			const code =
				name[1] === "x" || name[1] === "X"
					? parseInt(name.slice(2), 16)
					: parseInt(name.slice(1), 10);
			if (code >= 0xd800 && code <= 0xdfff) return "\ufffd";
			return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
		},
	);
}
