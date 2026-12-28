import { Database } from "bun:sqlite";
import { createEnhancementsSchema } from "./server/enhancements-schema";
import { existsSync, mkdirSync } from "node:fs";
import { defaultDisplayName, normalizeEmail } from "./identity";

export const dataDir = Bun.env.DATA_DIR || "./data";
if (!existsSync(dataDir)) {
	mkdirSync(dataDir, { recursive: true });
}

export const db = new Database(`${dataDir}/reading-list.db`);
// WAL lets the RSS importer and backups run alongside the server without
// blocking readers; the timeout waits out brief write locks instead of failing.
db.exec("PRAGMA journal_mode = WAL");
db.exec("PRAGMA synchronous = NORMAL");
db.exec("PRAGMA busy_timeout = 5000");
db.exec("PRAGMA temp_store = MEMORY");
db.exec("PRAGMA cache_size = -16000");
db.exec("PRAGMA mmap_size = 268435456");

const changesQuery = db.query("SELECT total_changes() AS count");
const dataVersionQuery = db.query("PRAGMA data_version");

/** Returns a stamp that changes whenever this or another process writes to SQLite. */
export function dbStamp(): string {
	const changes = (changesQuery.get() as { count: number }).count;
	const version = (dataVersionQuery.get() as { data_version: number })
		.data_version;
	return `${version}:${changes}`;
}

type TableColumn = {
	name: string;
};

function tableExists(name: string): boolean {
	return !!db
		.query(
			"SELECT name FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
		)
		.get(name);
}

function getTableColumns(table: string): string[] {
	if (!tableExists(table)) return [];
	return (db.query(`PRAGMA table_info(${table})`).all() as TableColumn[]).map(
		(column) => column.name,
	);
}

function addColumnIfMissing(table: string, column: string, definition: string) {
	if (getTableColumns(table).includes(column)) return;
	db.run(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
}

function getTableSql(table: string): string {
	const row = db
		.query(
			"SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
		)
		.get(table) as { sql: string } | undefined;
	return row?.sql || "";
}

function getBootstrapAdminEmail(): string {
	const email = normalizeEmail(Bun.env.BOOTSTRAP_ADMIN_EMAIL);
	if (!email) {
		throw new Error("BOOTSTRAP_ADMIN_EMAIL is required.");
	}
	return email;
}

function ensureBootstrapAdmin(email: string): number {
	db.query(
		`
      INSERT INTO users (email, display_name, is_admin)
      VALUES (?, ?, 1)
      ON CONFLICT(email) DO UPDATE SET is_admin = 1
    `,
	).run(email, defaultDisplayName(email));

	const user = db.query("SELECT id FROM users WHERE email = ?").get(email) as
		| { id: number }
		| undefined;

	if (!user) {
		throw new Error(`Failed to create bootstrap admin user for ${email}.`);
	}

	return user.id;
}

function createUsersTable() {
	db.run(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL DEFAULT '',
      is_admin INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
}

function createUserPreferencesTable() {
	db.run(`
    CREATE TABLE IF NOT EXISTS user_preferences (
      user_id INTEGER PRIMARY KEY,
      saved_views TEXT NOT NULL DEFAULT '[]',
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);
}

function createItemsTable() {
	db.run(`
    CREATE TABLE IF NOT EXISTS items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      url TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      author TEXT NOT NULL DEFAULT '',
      type TEXT NOT NULL DEFAULT 'article',
      preview_image TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      is_read INTEGER DEFAULT 0,
      reading_time_minutes INTEGER DEFAULT NULL,
      reading_progress TEXT NOT NULL DEFAULT '',
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);
}

function createTagsTable() {
	db.run(`
    CREATE TABLE IF NOT EXISTS tags (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      UNIQUE (user_id, name),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);
}

function createItemTagsTable() {
	db.run(`
    CREATE TABLE IF NOT EXISTS item_tags (
      item_id INTEGER NOT NULL,
      tag_id INTEGER NOT NULL,
      PRIMARY KEY (item_id, tag_id),
      FOREIGN KEY (item_id) REFERENCES items(id) ON DELETE CASCADE,
      FOREIGN KEY (tag_id) REFERENCES tags(id) ON DELETE CASCADE
    )
  `);
}

function createUploadedFilesTable() {
	db.run(`
    CREATE TABLE IF NOT EXISTS uploaded_files (
      item_id INTEGER PRIMARY KEY,
      filename TEXT NOT NULL UNIQUE,
      media_type TEXT NOT NULL CHECK (media_type IN ('pdf', 'epub')),
      FOREIGN KEY (item_id) REFERENCES items(id) ON DELETE CASCADE
    )
  `);
}

function syncUploadedFilesSchema() {
	createUploadedFilesTable();
	const insertUpload = db.query(
		"INSERT OR IGNORE INTO uploaded_files (item_id, filename, media_type) VALUES (?, ?, ?)",
	);
	const items = db
		.query("SELECT id, url FROM items WHERE url LIKE '/uploads/%' ORDER BY id")
		.all() as Array<{ id: number; url: string }>;

	for (const item of items) {
		const filename = item.url.slice("/uploads/".length);
		if (!/^[a-zA-Z0-9._-]+$/.test(filename)) continue;
		const mediaType = filename.toLowerCase().endsWith(".pdf") ? "pdf" : "epub";
		if (!filename.toLowerCase().endsWith(`.${mediaType}`)) continue;
		insertUpload.run(item.id, filename, mediaType);
	}
}

function createHighlightsTable() {
	db.run(`
    CREATE TABLE IF NOT EXISTS highlights (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      item_id INTEGER NOT NULL,
      selected_text TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (item_id) REFERENCES items(id) ON DELETE CASCADE
    )
  `);
}

function createRssSubscriptionsTable() {
	db.run(`
    CREATE TABLE IF NOT EXISTS rss_subscriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      feed_url TEXT NOT NULL,
      site_url TEXT NOT NULL DEFAULT '',
      last_checked_at DATETIME DEFAULT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (user_id, feed_url),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);
}

function createRssSubscriptionSeenTable() {
	db.run(`
    CREATE TABLE IF NOT EXISTS rss_subscription_seen (
      subscription_id INTEGER NOT NULL,
      external_id TEXT NOT NULL,
      published_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (subscription_id, external_id),
      FOREIGN KEY (subscription_id) REFERENCES rss_subscriptions(id) ON DELETE CASCADE
    )
  `);
}

function migrateTagsTable(bootstrapAdminId: number) {
	const columns = getTableColumns("tags");
	const sql = getTableSql("tags");
	const hasScopedUnique = /UNIQUE\s*\(\s*user_id\s*,\s*name\s*\)/i.test(sql);
	const needsRebuild = !columns.includes("user_id") || !hasScopedUnique;

	if (!needsRebuild) return;

	db.run("ALTER TABLE tags RENAME TO tags_legacy");
	createTagsTable();

	const legacyColumns = getTableColumns("tags_legacy");
	const legacyTags = legacyColumns.includes("user_id")
		? (db
				.query(
					"SELECT id, name, COALESCE(user_id, ?) AS user_id FROM tags_legacy",
				)
				.all(bootstrapAdminId) as Array<{
				id: number;
				name: string;
				user_id: number;
			}>)
		: (db
				.query("SELECT id, name, ? AS user_id FROM tags_legacy")
				.all(bootstrapAdminId) as Array<{
				id: number;
				name: string;
				user_id: number;
			}>);

	const insertTag = db.query(
		"INSERT INTO tags (id, user_id, name) VALUES (?, ?, ?)",
	);

	for (const tag of legacyTags) {
		insertTag.run(tag.id, tag.user_id || bootstrapAdminId, tag.name);
	}

	db.run("DROP TABLE tags_legacy");
}

function createIndexes() {
	db.run(
		"CREATE INDEX IF NOT EXISTS idx_items_user_created_at ON items(user_id, created_at DESC, id DESC)",
	);
	db.run(
		"CREATE INDEX IF NOT EXISTS idx_item_tags_tag_item ON item_tags(tag_id, item_id)",
	);
	db.run(
		"CREATE INDEX IF NOT EXISTS idx_highlights_user_item ON highlights(user_id, item_id)",
	);
	// Deleting an item checks highlights by item_id for its foreign key.
	db.run(
		"CREATE INDEX IF NOT EXISTS idx_highlights_item ON highlights(item_id)",
	);
	// Each of these duplicated a primary key or the leading column of another index.
	for (const name of [
		"idx_user_preferences_user_id",
		"idx_items_user_id",
		"idx_tags_user_id",
		"idx_highlights_user_id",
		"idx_rss_subscriptions_user_id",
		"idx_rss_subscription_seen_subscription_id",
	])
		db.run(`DROP INDEX IF EXISTS ${name}`);
}

function syncItemsSchema(bootstrapAdminId: number) {
	createItemsTable();
	addColumnIfMissing("items", "notes", "notes TEXT NOT NULL DEFAULT ''");
	addColumnIfMissing("items", "author", "author TEXT NOT NULL DEFAULT ''");
	addColumnIfMissing(
		"items",
		"preview_image",
		"preview_image TEXT NOT NULL DEFAULT ''",
	);
	addColumnIfMissing(
		"items",
		"reading_time_minutes",
		"reading_time_minutes INTEGER DEFAULT NULL",
	);
	addColumnIfMissing(
		"items",
		"reading_progress",
		"reading_progress TEXT NOT NULL DEFAULT ''",
	);
	addColumnIfMissing(
		"items",
		"user_id",
		"user_id INTEGER REFERENCES users(id)",
	);
	db.query("UPDATE items SET user_id = ? WHERE user_id IS NULL").run(
		bootstrapAdminId,
	);
}

function syncTagsSchema(bootstrapAdminId: number) {
	if (tableExists("tags")) {
		migrateTagsTable(bootstrapAdminId);
		return;
	}

	createTagsTable();
}

function syncHighlightsSchema(bootstrapAdminId: number) {
	createHighlightsTable();
	addColumnIfMissing(
		"highlights",
		"user_id",
		"user_id INTEGER REFERENCES users(id)",
	);
	db.query(
		`
        UPDATE highlights
        SET user_id = COALESCE(
          user_id,
          (SELECT items.user_id FROM items WHERE items.id = highlights.item_id),
          ?
        )
        WHERE user_id IS NULL
      `,
	).run(bootstrapAdminId);
}

export function initDb() {
	const bootstrapAdminEmail = getBootstrapAdminEmail();

	db.exec("PRAGMA foreign_keys = OFF");

	try {
		db.transaction(() => {
			createUsersTable();
			createUserPreferencesTable();
			const bootstrapAdminId = ensureBootstrapAdmin(bootstrapAdminEmail);

			syncItemsSchema(bootstrapAdminId);
			syncTagsSchema(bootstrapAdminId);
			createItemTagsTable();
			syncUploadedFilesSchema();
			syncHighlightsSchema(bootstrapAdminId);
			createRssSubscriptionsTable();
			createRssSubscriptionSeenTable();
			createIndexes();
			createEnhancementsSchema(db);
		})();
	} finally {
		db.exec("PRAGMA foreign_keys = ON");
	}
}
