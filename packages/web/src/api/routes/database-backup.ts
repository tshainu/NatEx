import { z } from "zod";
import { nosConsoleProc, mutate } from "../middleware/pipeline";
import { buildDatabaseDump, databaseBuildMetadata, listDatabaseBackups, recordDatabaseBackup } from "../modules/database-backup/service";

export const list = nosConsoleProc.handler(() => listDatabaseBackups());

export const metadata = nosConsoleProc.handler(() => databaseBuildMetadata());

/**
 * Complete backup download. It is an audited write because the download itself
 * is a sensitive data access and creates a history row. No business-table
 * mutation occurs; only the append-only backup-history record is written.
 */
export const download = nosConsoleProc
  .input(z.object({ confirm: z.literal(true) }))
  .handler(({ context, input }) =>
    mutate(
      context,
      input,
      {
        route: "databaseBackup.download",
        entity: "database_backup",
        entityId: (result) => (result as { backupId: string }).backupId,
        action: "database_backup.downloaded",
        idempotency: false,
        auditAfter: (result) => {
          const out = result as { backupId: string; filename: string; contentType: string };
          return { backupId: out.backupId, filename: out.filename, contentType: out.contentType };
        },
      },
      async () => {
        const filename = `natex-database-${new Date().toISOString().replaceAll(/[-:.TZ]/g, "").slice(0, 14)}.sql`;
        try {
          const dump = await buildDatabaseDump();
          const record = await recordDatabaseBackup({
            actor: context.principal,
            filename,
            status: "success",
            sizeBytes: new TextEncoder().encode(dump).byteLength,
          });
          return { backupId: record.id, filename, contentType: "application/sql", dump };
        } catch (error) {
          await recordDatabaseBackup({
            actor: context.principal,
            filename,
            status: "failed",
            error: error instanceof Error ? error.message : "Backup generation failed.",
          });
          throw error;
        }
      },
    ),
  );

export const databaseBackup = { list, metadata, download };
