// Run on the server with the application DB_PATH and filesystem permissions.
import { db } from "../src/db.js";

const [action = "list", id] = process.argv.slice(2);
if (action === "list") {
  const rows = db.prepare(`SELECT r.comment_id, r.created_at AS reported_at,
    c.title_slug, c.episode_num, c.content FROM comment_reports r
    JOIN comments c ON c.id = r.comment_id ORDER BY r.created_at`).all();
  // JSON escaping preserves control characters as text in terminal output.
  process.stdout.write(JSON.stringify(rows, null, 2) + "\n");
} else if (["dismiss", "delete"].includes(action) && /^[1-9]\d*$/.test(id || "")) {
  if (action === "dismiss") db.prepare("DELETE FROM comment_reports WHERE comment_id = ?").run(id);
  else db.prepare("DELETE FROM comments WHERE id = ? AND id IN (SELECT comment_id FROM comment_reports)").run(id);
} else {
  console.error("Usage: node scripts/moderate-comments.mjs [list|dismiss ID|delete ID]");
  process.exitCode = 1;
}
db.close();
