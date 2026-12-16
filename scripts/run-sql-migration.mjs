// Usage: node scripts/run-sql-migration.mjs <file.sql>
// Runs every statement in one transaction. Semicolons inside $$-quoted bodies are kept.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { neon } from "@neondatabase/serverless";

for (const name of [".env.local", ".env"]) {
  const path = resolve(process.cwd(), name);
  if (existsSync(path)) process.loadEnvFile(path);
}
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
const file = process.argv[2];
if (!file) throw new Error("Pass the .sql file to run");
const source = readFileSync(resolve(process.cwd(), file), "utf8");

const statements = [];
let current = "", quoted = false;
for (const line of source.split("\n")) {
  if (/^\s*--/.test(line) && !quoted) continue;
  current += line + "\n";
  if ((line.match(/\$\$/g) ?? []).length % 2 === 1) quoted = !quoted;
  if (!quoted && /;\s*$/.test(line)) { statements.push(current.trim()); current = ""; }
}
if (current.trim()) statements.push(current.trim());

const sql = neon(process.env.DATABASE_URL);
await sql.transaction(statements.map(s => sql.query(s)));
console.log(`${file}: ${statements.length} statements applied.`);
