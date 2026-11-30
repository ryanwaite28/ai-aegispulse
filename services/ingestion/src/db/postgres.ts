// PostgreSQL pool for the `ingestion` schema, connected as svc_ingestion (§5.7.2). Repositories live next to it.
import pg from "pg";
import type { Logger } from "@aegispulse/ts-platform/logging";
import type { Config } from "../config.js";

/**
 * The pool logs and drops an idle client whose connection died (DB restart, failover, an admin's
 * pg_terminate_backend, e.g. `make migrate`): without an 'error' listener node-postgres' pool error is an uncaught
 * exception and the whole runtime exits (NFR-11: dependency loss degrades readiness, it never crashes the process).
 */
export function createPostgresPool(config: Config, logger: Logger): pg.Pool {
  const pool = new pg.Pool({
    host: config.PG_HOST,
    port: config.PG_PORT,
    database: config.PG_DATABASE,
    user: config.PG_USER,
    password: config.PG_PASSWORD,
    max: 10,
    connectionTimeoutMillis: 5_000,
    application_name: "aegispulse-ingestion",
  });
  pool.on("error", (error) => {
    logger.warn({ dependency: "postgres", err: error.message }, "idle postgres client lost; the pool replaces it");
  });
  return pool;
}
