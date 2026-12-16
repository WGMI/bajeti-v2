import test from "node:test";
import assert from "node:assert/strict";
import { neon, NeonDbError } from "@neondatabase/serverless";
import { isDbUnavailableError } from "../lib/db-availability.ts";

const neonError = (message, fields = {}) => Object.assign(new NeonDbError(message), fields);

test("fetch to Neon failing counts as unavailable", () => {
  const err = neonError("Error connecting to database: TypeError: fetch failed", { sourceError: new TypeError("fetch failed") });
  assert.equal(isDbUnavailableError(err), true);
});

test("Neon proxy 5xx and 429 count as unavailable", () => {
  assert.equal(isDbUnavailableError(neonError("Server error (HTTP status 502): Bad Gateway")), true);
  assert.equal(isDbUnavailableError(neonError("Server error (HTTP status 429): rate limited")), true);
  assert.equal(isDbUnavailableError(neonError("Server error (HTTP status 401): auth failed")), false);
});

test("connection-class SQLSTATEs and compute messages count as unavailable", () => {
  for (const code of ["08006", "08001", "57P01", "57P03", "53300"]) {
    assert.equal(isDbUnavailableError(neonError("x", { code })), true, code);
  }
  assert.equal(isDbUnavailableError(neonError("Couldn't connect to compute node", { code: "XX000" })), true);
  assert.equal(isDbUnavailableError(neonError("The endpoint has been disabled. Enable it using Neon API and retry.", { code: "XX000" })), true);
  assert.equal(isDbUnavailableError(neonError("Endpoint is disabled", { code: "XX000" })), true);
});

test("bad input and bugs are not outages", () => {
  assert.equal(isDbUnavailableError(neonError("duplicate key value", { code: "23505" })), false);
  assert.equal(isDbUnavailableError(neonError("syntax error", { code: "42601" })), false);
  assert.equal(isDbUnavailableError(neonError("permission denied", { code: "42501" })), false);
});

test("non-Neon errors are not outages, unless they wrap one", () => {
  assert.equal(isDbUnavailableError(new Error("Forbidden")), false);
  assert.equal(isDbUnavailableError(Object.assign(new Error("fetch failed"), { code: "ECONNRESET" })), false);
  assert.equal(isDbUnavailableError(Object.assign(new Error("timeout"), { name: "AbortError" })), false);
  assert.equal(isDbUnavailableError(null), false);
  assert.equal(isDbUnavailableError("oops"), false);
  const wrapped = new Error("load failed", { cause: neonError("Error connecting to database: x", { sourceError: new Error("x") }) });
  assert.equal(isDbUnavailableError(wrapped), true);
});

test("a real query against an unreachable host is classified as unavailable", async () => {
  const sql = neon("postgresql://user:pass@bajeti-offline-test.invalid/db");
  await assert.rejects(sql`SELECT 1`, (err) => {
    assert.equal(isDbUnavailableError(err), true, `${err?.name}: ${err?.message}`);
    return true;
  });
});
