import { z } from "zod";
import { nosConsoleProc, mutate } from "../middleware/pipeline";
import { buildDatabaseBackupArchive, databaseBuildMetadata, listDatabaseBackups, recordDatabaseBackup } from "../modules/database-backup/service";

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
        const stamp = new Date().toISOString().replaceAll(/[-:.TZ]/g, "").slice(0, 14);
        try {
          const archive = await buildDatabaseBackupArchive();
          const filename = `natex-database-${stamp}.${archive.extension}`;
          const record = await recordDatabaseBackup({
            actor: context.principal,
            filename,
            status: "success",
            sizeBytes: archive.sizeBytes,
          });
          return { backupId: record.id, filename, contentType: archive.contentType, contentBase64: archive.contentBase64 };
        } catch (error) {
          const filename = `natex-database-${stamp}.sql.gz`;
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
