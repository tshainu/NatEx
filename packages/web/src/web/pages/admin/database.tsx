import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Download } from "lucide-react";
import { apiMessage, orpc } from "@/lib/api";
import { dateTime } from "@/lib/format";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Card, ErrorNote, KeyValue, KeyValueGrid, Page, SuccessNote } from "@/components/natex/page";
import { DataTable, MonoCell, type Column } from "@/components/natex/data-table";
import { useDatabaseBackups, type DatabaseBackupRow } from "@/queries/admin";

function bytes(value: number | null) {
  if (value === null) return "—";
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(2)} MB`;
}

export default function AdminDatabase() {
  const queryClient = useQueryClient();
  const history = useDatabaseBackups();
  const metadata = useQuery(orpc.databaseBackup.metadata.queryOptions());
  const download = useMutation(orpc.databaseBackup.download.mutationOptions());
  const [confirmOpen, setConfirmOpen] = React.useState(false);
  const [success, setSuccess] = React.useState<string | null>(null);

  const startDownload = () => {
    setSuccess(null);
    download.mutate(
      { confirm: true },
      {
        onSuccess: (result) => {
          const binary = atob(result.contentBase64);
          const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
          const url = URL.createObjectURL(new Blob([bytes], { type: result.contentType }));
          const anchor = document.createElement("a");
          anchor.href = url;
          anchor.download = result.filename;
          anchor.click();
          URL.revokeObjectURL(url);
          setConfirmOpen(false);
          setSuccess(`Backup downloaded: ${result.filename}`);
          void queryClient.invalidateQueries({ queryKey: orpc.databaseBackup.list.queryKey() });
        },
      },
    );
  };

  const columns: Column<DatabaseBackupRow>[] = [
    { key: "createdAt", header: "Downloaded at", width: "w-[170px]", cell: (row) => dateTime(row.createdAt) },
    { key: "status", header: "Status", width: "w-[100px]", cell: (row) => <Badge variant={row.status === "success" ? "good" : "bad"}>{row.status}</Badge> },
    { key: "filename", header: "File", cell: (row) => <MonoCell>{row.filename}</MonoCell> },
    { key: "sizeBytes", header: "Size", width: "w-[100px]", cell: (row) => bytes(row.sizeBytes) },
    { key: "gitCommit", header: "Git commit", width: "w-[150px]", cell: (row) => <MonoCell>{row.gitCommit}</MonoCell> },
    { key: "gitCommitDate", header: "Commit date", width: "w-[170px]", cell: (row) => row.gitCommitDate ?? "—" },
    { key: "actorId", header: "Downloaded by", cell: (row) => <MonoCell>{row.actorId}</MonoCell> },
  ];

  return (
    <Page
      title="Backup Database"
      description="Controlled, logical backups for disaster recovery. This screen is restricted to NOS administrators; downloads contain sensitive business data and must be stored securely."
      actions={
        <Button onClick={() => setConfirmOpen(true)} disabled={download.isPending}>
          <Download aria-hidden />
          Backup current database
        </Button>
      }
    >
      {download.error ? <ErrorNote>{apiMessage(download.error, "The database backup could not be created.")}</ErrorNote> : null}
      {success ? <SuccessNote>{success}</SuccessNote> : null}
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Backup safety" description="A logical SQL export is created from the configured database connection. Business data is not changed, and database credentials are never included in the export metadata.">
          <KeyValueGrid>
            <KeyValue label="Access">NOS administrators only</KeyValue>
            <KeyValue label="Database">Configured Production database connection</KeyValue>
            <KeyValue label="Export">Logical SQL backup</KeyValue>
            <KeyValue label="Audit">Download and result recorded</KeyValue>
          </KeyValueGrid>
        </Card>
        <Card title="Build identity" description="Recorded with each backup so the backup can be tied to the deployed code version.">
          {metadata.isError ? <ErrorNote>{apiMessage(metadata.error, "Build metadata is unavailable.")}</ErrorNote> : (
            <KeyValueGrid>
              <KeyValue label="Git commit"><MonoCell>{metadata.data?.gitCommit ?? "Loading…"}</MonoCell></KeyValue>
              <KeyValue label="Last updated">{metadata.data?.gitCommitDate ?? "Not configured"}</KeyValue>
            </KeyValueGrid>
          )}
        </Card>
      </div>
      <DataTable
        columns={columns}
        rows={history.data ?? []}
        rowKey={(row) => row.id}
        loading={history.isPending}
        error={history.isError ? "Backup history could not be loaded." : null}
        emptyTitle="No database backups recorded"
        emptyDescription="The first confirmed backup download will appear here."
      />
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title="Download complete database backup?"
        objectName="the complete NatEx database"
        destructive={false}
        confirmLabel="Create and download backup"
        pending={download.isPending}
        body="This export may contain confidential customer, merchant, employee, authentication, and operational records. Store it in an access-controlled encrypted location. The action is recorded in the audit log and backup history."
        onConfirm={startDownload}
      />
    </Page>
  );
}
