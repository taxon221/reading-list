import { db } from "../db";

export type ImageData = { body: Uint8Array<ArrayBuffer>; contentType: string };

// Rows show images at 46 CSS pixels; this stays sharp on high-density screens.
const THUMBNAIL_SIZE = 200;
// Each decoded pixel needs 4 bytes, so this bounds memory for hostile images.
const MAX_PIXELS = 24_000_000;
const MAX_STORED_BYTES = 256 * 1024;
const MAX_STORED_PER_USER = 5000;
const MISSING_TTL_MS = 7 * 24 * 60 * 60 * 1000;

type ImagePipeline = {
	resize(
		width: number,
		height: number,
		options: { fit: "inside"; withoutEnlargement: boolean },
	): ImagePipeline;
	webp(options: { quality: number }): ImagePipeline;
	bytes(): Promise<Uint8Array<ArrayBuffer>>;
};
// Missing from the installed type package, and from older Bun releases.
const BunImage = (
	Bun as unknown as {
		Image?: new (
			input: Uint8Array,
			options: { maxPixels: number },
		) => ImagePipeline;
	}
).Image;

/** Returns a cached thumbnail, "missing" for a known dead image, or null. */
export function getThumbnail(
	userId: number,
	url: string,
): ImageData | "missing" | null {
	const row = db
		.query(
			"SELECT body,content_type,saved_at FROM thumbnail_cache WHERE user_id=? AND url=?",
		)
		.get(userId, url) as {
		body: Uint8Array;
		content_type: string;
		saved_at: number;
	} | null;
	if (!row) return null;
	if (row.content_type)
		return { body: new Uint8Array(row.body), contentType: row.content_type };
	return Date.now() - row.saved_at < MISSING_TTL_MS ? "missing" : null;
}

function store(
	userId: number,
	url: string,
	contentType: string,
	body: Uint8Array,
) {
	db.query("INSERT OR REPLACE INTO thumbnail_cache VALUES (?,?,?,?,?)").run(
		userId,
		url,
		contentType,
		body,
		Date.now(),
	);
	db.query(
		"DELETE FROM thumbnail_cache WHERE user_id=? AND url IN (SELECT url FROM thumbnail_cache WHERE user_id=? ORDER BY saved_at DESC LIMIT -1 OFFSET ?)",
	).run(userId, userId, MAX_STORED_PER_USER);
}

/** Remembers that a site has no such image, so visits stop asking it again. */
export function rememberMissingThumbnail(userId: number, url: string) {
	store(userId, url, "", new Uint8Array());
}

async function shrink(image: ImageData): Promise<ImageData> {
	if (!BunImage) return image;
	try {
		const body = await new BunImage(image.body, { maxPixels: MAX_PIXELS })
			.resize(THUMBNAIL_SIZE, THUMBNAIL_SIZE, {
				fit: "inside",
				withoutEnlargement: true,
			})
			.webp({ quality: 75 })
			.bytes();
		return body.byteLength < image.body.byteLength
			? { body, contentType: "image/webp" }
			: image;
	} catch {
		// Formats Bun can't decode, such as .ico, are served as they are.
		return image;
	}
}

// One at a time, so a page full of new images can't exhaust memory.
let queue: Promise<unknown> = Promise.resolve();

export async function createThumbnail(
	userId: number,
	url: string,
	original: ImageData,
): Promise<ImageData> {
	const work = queue.then(() => shrink(original));
	queue = work;
	const thumbnail = await work;
	if (thumbnail.body.byteLength <= MAX_STORED_BYTES)
		store(userId, url, thumbnail.contentType, thumbnail.body);
	return thumbnail;
}
