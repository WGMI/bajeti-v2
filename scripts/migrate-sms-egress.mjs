import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { neon } from "@neondatabase/serverless";

for (const name of [".env.local", ".env"]) {
  const path = resolve(process.cwd(), name);
  if (existsSync(path)) process.loadEnvFile(path);
}
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
const sql = neon(process.env.DATABASE_URL);
const source = readFileSync(new URL("./migrate-sms-egress.sql", import.meta.url), "utf8");

// Split on semicolons outside $$-quoted function bodies.
const statements = [];
let current = "", quoted = false;
for (const line of source.split("\n")) {
  if (/^\s*--/.test(line) && !quoted) continue;
  current += line + "\n";
  if ((line.match(/\$\$/g) ?? []).length % 2 === 1) quoted = !quoted;
  if (!quoted && /;\s*$/.test(line)) { statements.push(current.trim()); current = ""; }
}
if (current.trim()) statements.push(current.trim());

await sql.transaction(statements.map(s => sql.query(s)));
console.log(`SMS egress schema is ready (${statements.length} statements). Match keys fill in on the next inbox request.`);
