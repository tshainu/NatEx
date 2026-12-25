// TEMPLATE-MANAGED (__ prefix) — do not edit. Define tables in ./schema.ts
// and query via: import { db } from "./database";
import mysql from "mysql2/promise";
import { drizzle as drizzleMysql } from "drizzle-orm/mysql2";
import { drizzle as drizzleLibsql } from "drizzle-orm/libsql";
import { createClient } from "@libsql/client";
import * as schema from "./schema";

const driver = process.env.DATABASE_DRIVER ?? "turso";

if (driver !== "turso" && driver !== "mysql") {
  throw new Error(`Unsupported DATABASE_DRIVER: ${driver}`);
}

if (driver === "mysql" && !process.env.MYSQL_URL) {
  throw new Error("MYSQL_URL is required when DATABASE_DRIVER=mysql");
}

const mysqlUrl = driver === "mysql" ? new URL(process.env.MYSQL_URL!) : null;
mysqlUrl?.searchParams.set("allowPublicKeyRetrieval", "true");

/**
 * Turso remains the default. MySQL is intentionally opt-in while the
 * compatibility migration is being validated against an isolated database.
 * The application still has write-path differences (notably RETURNING) that
 * must be removed before DATABASE_DRIVER=mysql is enabled in Production.
 */
export const db: any = driver === "mysql"
  ? drizzleMysql(mysql.createPool(mysqlUrl!.toString()), { schema, mode: "default" })
  : drizzleLibsql(createClient({
    url: process.env.DATABASE_URL!,
    authToken: process.env.DATABASE_AUTH_TOKEN,
  }), { schema });
