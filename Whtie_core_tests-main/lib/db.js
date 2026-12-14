import pg from "pg";

let pool = null;

function connectionString() {
  const url = process.env.DATABASE_URL || process.env.SUPABASE_DB_URL;
  if (!url) {
    throw new Error(
      "DATABASE_URL is not set. Add the Supabase connection string to your environment.",
    );
  }
  return url;
}

export function getPool() {
  if (pool) return pool;

  pool = new pg.Pool({
    connectionString: connectionString(),
    // Supabase requires TLS. The pooler certificate is not signed by a CA
    // trusted by Node, so verification is disabled (standard for Supabase).
    ssl:
      process.env.DATABASE_SSL === "false"
        ? false
        : { rejectUnauthorized: false },
    // Serverless functions are short lived, so keep the pool small.
    max: Number(process.env.PG_POOL_MAX || 3),
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 10_000,
  });

  pool.on("error", (error) => {
    console.error("Unexpected database pool error:", error);
  });

  return pool;
}

export function query(text, params) {
  return getPool().query(text, params);
}

export async function withTransaction(callback) {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const result = await callback(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // The connection may already be broken; nothing else to do.
    }
    throw error;
  } finally {
    client.release();
  }
}
