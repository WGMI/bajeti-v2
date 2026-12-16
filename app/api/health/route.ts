import { sql } from "@/lib/db";
import { apiJson } from "@/lib/api-response";

const HEALTH_TIMEOUT_MS = 4_000;

/**
 * Database reachability for clients in offline mode. Signed-in only (the Clerk middleware
 * protects /api). Always 200 so clients read the body; `db` says whether a query got through.
 */
export async function GET() {
  try {
    await Promise.race([
      sql`SELECT 1`,
      new Promise((_, reject) =>
        setTimeout(
          () => reject(Object.assign(new Error("Health check timed out"), { name: "TimeoutError" })),
          HEALTH_TIMEOUT_MS
        )
      ),
    ]);
    return apiJson({ db: "ok" });
  } catch (error) {
    // Any failure (outage, timeout, misconfiguration) means clients should stay offline.
    console.error("[GET /api/health]", error instanceof Error ? error.message : error);
    return apiJson({ db: "unavailable" });
  }
}
