import { desc } from "drizzle-orm";
import { sql } from "drizzle-orm";
import { db } from "../../database";
import { databaseBackup } from "../../database/schema/shared";
import type { Principal } from "../../shared/auth";
import { prefixedId } from "../../shared/ulid";

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

type DatabaseValue = string | number | bigint | Uint8Array | Buffer | Date | null | undefined;
type DatabaseRow = Record<string, DatabaseValue>;
type SchemaRow = { type: string; name: string; sql: string | null };

function quoteIdentifier(value: string, mysql = process.env.DATABASE_DRIVER === "mysql"): string {
  if (!IDENTIFIER.test(value)) throw new Error("Unexpected database identifier.");
  return mysql ? `\`${value}\`` : `"${value}"`;
}

function quoteValue(value: DatabaseValue): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
    return `X'${Array.from(value, (byte) => byte.toString(16).padStart(2, "0")).join("")}'`;
  }
  const text = String(value).replaceAll("'", "''");
  return `'${text}'`;
}

function commitMetadata() {
  return {
    gitCommit: process.env.GIT_COMMIT_SHA ?? process.env.COMMIT_SHA ?? "unknown",
    gitCommitDate: process.env.GIT_COMMIT_DATE ?? process.env.COMMIT_DATE ?? null,
  };
}

/**
 * Creates a logical SQLite dump through the configured libSQL connection.
 * This never writes business tables and never includes the database URL/token.
 * It is intentionally a logical dump rather than a filesystem copy because
 * production may use a remote Turso/libSQL database.
 */
export async function buildDatabaseDump(): Promise<string> {
  const mysql = process.env.DATABASE_DRIVER === "mysql";
  let schemaRows: SchemaRow[];
  if (mysql) {
    const tableRows = (await db.all(
      sql`SELECT TABLE_NAME AS name FROM information_schema.tables WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME`,
    )) as unknown as Array<{ name: string }>;
    schemaRows = [];
    for (const table of tableRows) {
      const [definition] = (await db.all(sql.raw(`SHOW CREATE TABLE ${quoteIdentifier(table.name, true)}`))) as unknown as Array<Record<string, string>>;
      schemaRows.push({ type: "table", name: table.name, sql: definition?.["Create Table"] ?? null });
    }
  } else {
    schemaRows = (await db.all(
      sql`SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, name`,
    )) as unknown as SchemaRow[];
  }
  const tables = schemaRows.filter((row) => row.type === "table");
  const statements: string[] = [
    "-- NatEx logical database backup",
    `-- Created at ${new Date().toISOString()}`,
    mysql ? "SET FOREIGN_KEY_CHECKS=0;" : "PRAGMA foreign_keys=OFF;",
    mysql ? "START TRANSACTION;" : "BEGIN TRANSACTION;",
  ];

  for (const row of schemaRows) {
    if (!row.sql) continue;
    statements.push(`${row.sql};`);
  }

  for (const table of tables) {
    const rows = (await db.all(sql.raw(`SELECT * FROM ${quoteIdentifier(table.name, mysql)}`))) as unknown as DatabaseRow[];
    for (const row of rows) {
      const columns = Object.keys(row);
      if (columns.length === 0) continue;
      statements.push(
        `INSERT INTO ${quoteIdentifier(table.name, mysql)} (${columns.map((column) => quoteIdentifier(column, mysql)).join(", ")}) VALUES (${columns.map((column) => quoteValue(row[column])).join(", ")});`,
      );
    }
  }

  statements.push("COMMIT;", mysql ? "SET FOREIGN_KEY_CHECKS=1;" : "PRAGMA foreign_keys=ON;", "");
  return statements.join("\n");
}

/**
 * Build the download payload without materialising every MySQL row and every
 * generated INSERT statement at once. The old logical builder is retained for
 * Turso/libSQL, but MySQL production backups use mysqldump's streaming cursor
 * and gzip so the console download remains safe on the VPS memory budget.
 */
export async function buildDatabaseBackupArchive(): Promise<{ contentBase64: string; contentType: string; extension: "sql" | "sql.gz"; sizeBytes: number }> {
  if (process.env.DATABASE_DRIVER !== "mysql") {
    const dump = await buildDatabaseDump();
    const bytes = Buffer.from(dump, "utf8");
    return {
      contentBase64: bytes.toString("base64"),
      contentType: "application/sql",
      extension: "sql",
      sizeBytes: bytes.byteLength,
    };
  }

  const rawUrl = process.env.MYSQL_URL;
  if (!rawUrl) throw new Error("MYSQL_URL is required for a MySQL backup.");
  const url = new URL(rawUrl);
  const database = decodeURIComponent(url.pathname.replace(/^\//, ""));
  if (!database || !url.hostname || !url.username) throw new Error("MYSQL_URL is incomplete.");

  const dumpProcess = Bun.spawn([
    "/usr/bin/mysqldump",
    "--single-transaction",
    "--quick",
    "--routines",
    "--triggers",
    "--hex-blob",
    "--set-gtid-purged=OFF",
    `--host=${url.hostname}`,
    `--port=${url.port || "3306"}`,
    `--user=${decodeURIComponent(url.username)}`,
    database,
  ], {
    env: { ...process.env, MYSQL_PWD: decodeURIComponent(url.password) },
    stdout: "pipe",
    stderr: "pipe",
  });
  const gzipProcess = Bun.spawn(["/bin/gzip", "-1"], {
    stdin: dumpProcess.stdout,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [compressed, dumpError, gzipError] = await Promise.all([
    new Response(gzipProcess.stdout).arrayBuffer(),
    new Response(dumpProcess.stderr).text(),
    new Response(gzipProcess.stderr).text(),
  ]);
  const [dumpExit, gzipExit] = await Promise.all([dumpProcess.exited, gzipProcess.exited]);
  if (dumpExit !== 0 || gzipExit !== 0) {
    throw new Error((dumpError || gzipError || "mysqldump failed").trim().slice(0, 500));
  }
  const bytes = Buffer.from(compressed);
  return {
    contentBase64: bytes.toString("base64"),
    contentType: "application/gzip",
    extension: "sql.gz",
    sizeBytes: bytes.byteLength,
  };
}

export async function listDatabaseBackups() {
  return db.select().from(databaseBackup).orderBy(desc(databaseBackup.createdAt)).limit(100);
}

export async function recordDatabaseBackup(input: {
  actor: Principal;
  filename: string;
  status: "success" | "failed";
  sizeBytes?: number;
  error?: string;
}) {
  const metadata = commitMetadata();
  const row = {
    id: prefixedId("bak"),
    actorId: input.actor.userId,
    filename: input.filename,
    status: input.status,
    sizeBytes: input.sizeBytes ?? null,
    gitCommit: metadata.gitCommit,
    gitCommitDate: metadata.gitCommitDate,
    error: input.error?.slice(0, 500) ?? null,
    createdAt: new Date(),
  };
  await db.insert(databaseBackup).values(row);
  return row;
}

export function databaseBuildMetadata() {
  return commitMetadata();
}
