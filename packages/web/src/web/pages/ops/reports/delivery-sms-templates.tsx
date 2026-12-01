import { Badge } from "@/components/ui/badge";
import { Card, ErrorNote, Page } from "@/components/natex/page";
import { apiMessage } from "@/lib/api";
import { useTemplates, type TemplateRow } from "@/queries/admin";

const DELIVERY_TEMPLATE_KEYS = [
  "parcel.out_for_delivery",
  "parcel.delivery_failed",
  "parcel.delivered",
] as const;

const TEMPLATE_LABELS: Record<(typeof DELIVERY_TEMPLATE_KEYS)[number], string> = {
  "parcel.out_for_delivery": "Delivery notification",
  "parcel.delivery_failed": "Rescheduled / delivery attempt notice",
  "parcel.delivered": "Successful delivery notification",
};

export default function OpsDeliverySmsTemplates() {
  const templates = useTemplates();
  const rows = DELIVERY_TEMPLATE_KEYS
    .map((key) => templates.data?.find((template) => template.key === key))
    .filter((template): template is TemplateRow => Boolean(template));

  return (
    <Page
      title="Delivery SMS templates"
      description="Read-only copies of the existing delivery notifications used by the delivery workflow. Operations users cannot edit or send templates from this screen."
    >
      {templates.error ? <ErrorNote>{apiMessage(templates.error, "SMS templates are unavailable.")}</ErrorNote> : null}
      {templates.isLoading ? <p className="text-[13px] text-muted-foreground">Loading templates…</p> : null}
      {!templates.isLoading && !templates.error && rows.length === 0 ? (
        <Card title="No delivery templates found">
          <p className="text-[13px] text-muted-foreground">The configured delivery templates are not available.</p>
        </Card>
      ) : null}
      <div className="grid gap-5 xl:grid-cols-3">
        {rows.map((template) => (
          <TemplateCard key={template.key} template={template} />
        ))}
      </div>
    </Page>
  );
}

function TemplateCard({ template }: { template: TemplateRow }) {
  const label = DELIVERY_TEMPLATE_KEYS.includes(template.key as (typeof DELIVERY_TEMPLATE_KEYS)[number])
    ? TEMPLATE_LABELS[template.key as (typeof DELIVERY_TEMPLATE_KEYS)[number]]
    : template.name;
  return (
    <Card
      title={label}
      description={template.description ?? template.name}
      actions={template.active ? <Badge>Active</Badge> : <Badge variant="warn">Off</Badge>}
    >
      <dl className="grid gap-3 text-[13px]">
        <div>
          <dt className="label-xs text-muted-foreground">Template key</dt>
          <dd className="mt-1 font-mono text-[12px]">{template.key}</dd>
        </div>
        <div>
          <dt className="label-xs text-muted-foreground">Audience</dt>
          <dd className="mt-1">{template.audience}</dd>
        </div>
        <div>
          <dt className="label-xs text-muted-foreground">Channel order</dt>
          <dd className="mt-1 font-mono text-[12px]">{template.channelOrder}</dd>
        </div>
        <div>
          <dt className="label-xs text-muted-foreground">SMS body</dt>
          <dd className="mt-1 whitespace-pre-wrap rounded-md bg-muted/40 px-3 py-2 leading-relaxed">{template.bodySms || "No SMS body configured"}</dd>
        </div>
        <div>
          <dt className="label-xs text-muted-foreground">Version</dt>
          <dd className="mt-1">v{template.version}</dd>
        </div>
      </dl>
    </Card>
  );
}
