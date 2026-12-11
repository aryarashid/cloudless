import { formatBytes } from "@cloudless/shared";
import type { CustomModelInspection, CustomModelRequest, ModelState } from "@cloudless/shared";
import { AlertTriangleIcon, CheckIcon, ChevronRightIcon, FileIcon, LinkIcon } from "lucide-react";
import { useState, type FormEvent, type ReactNode } from "react";

import { Button } from "~/components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
import { Input } from "~/components/ui/input";
import { Spinner } from "~/components/ui/spinner";
import { api } from "~/lib/api";
import { showError, showToast } from "~/lib/toast";
import { cn, desktopBridge, errorMessage } from "~/lib/utils";

import { Card, SectionHeading } from "./pieces";

function Tag({ children }: { children: ReactNode }) {
  return <span className="rounded-[4px] bg-foreground/6 px-1.5 text-[11px] text-muted-foreground leading-4">{children}</span>;
}

function contextLabel(tokens: number): string {
  return tokens >= 1024 ? `${Math.round(tokens / 1024)}K` : String(tokens);
}

/** What Cloudless found about a model, and whether it fits this computer. */
export function InspectionCard({
  inspection,
  adding,
  onAdd,
  onPickAlternative,
}: {
  inspection: CustomModelInspection;
  adding: boolean;
  onAdd: () => void;
  onPickAlternative?: (fileName: string) => void;
}) {
  const alreadyAdded = Boolean(inspection.existingModelId);
  const picture = inspection.picture;
  const details = picture ? ["Picture model", formatBytes(inspection.sizeBytes), `about ${inspection.estimatedMemoryGB} GB of memory`] : [
    inspection.parameterLabel,
    inspection.quantization,
    formatBytes(inspection.sizeBytes),
    inspection.ok ? `${contextLabel(inspection.contextLength)} context` : null,
    inspection.ok ? `about ${inspection.estimatedMemoryGB} GB of memory` : null,
  ].filter(Boolean);
  const otherFiles = inspection.alternatives?.filter((file) => file.fileName !== inspection.fileName && file.fits) ?? [];

  const pictureAction = picture?.missingBytes ? `Fetch ${formatBytes(picture.missingBytes)} and add` : "Add picture model";
  const action = inspection.ok && (
    <Button className="shrink-0" disabled={adding || alreadyAdded} onClick={onAdd} size="sm">
      {adding && <Spinner />}
      {alreadyAdded ? "Already added" : picture ? pictureAction : inspection.source === "user-link" ? "Download and add" : "Add"}
    </Button>
  );

  return (
    <div className="px-3.5 py-3">
      <div className="flex items-start gap-3 narrow:flex-wrap">
        <span
          className={cn(
            "mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full",
            inspection.ok ? "bg-primary-soft text-primary" : "bg-destructive/10 text-destructive-foreground",
          )}
        >
          {inspection.ok ? <CheckIcon aria-hidden="true" className="size-4" /> : <AlertTriangleIcon aria-hidden="true" className="size-4" />}
        </span>
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-baseline gap-1.5">
            <span className="font-medium text-foreground text-sm">{inspection.name}</span>
            {inspection.fitLabel && <Tag>{inspection.fitLabel}</Tag>}
            {inspection.vision && <Tag>Vision</Tag>}
            {inspection.supportsReasoning && <Tag>Thinking</Tag>}
          </p>
          <p className="truncate text-muted-foreground text-xs leading-4.5" title={inspection.fileName}>
            {inspection.repo ? `${inspection.repo} · ` : ""}
            {inspection.fileName}
          </p>
          <p className="mt-0.5 text-secondary-label text-xs tabular-nums">{details.join(" · ")}</p>
          {picture && (
            <ul aria-label="Picture model files" className="my-3 divide-y text-xs">
              {picture.files.map(file => (
                <li className="py-2" key={file.sha256}>
                  <p className="flex flex-wrap justify-between gap-x-2">
                    <strong>{{ diffusion: "Image model", text_encoder: "Text encoder", vae: "VAE", checkpoint: "Checkpoint" }[file.role]}</strong>
                    <span>{file.available ? "Already on this computer" : file.remainingBytes === 0 ? "Ready to verify" : file.remainingBytes !== undefined && file.remainingBytes < file.sizeBytes ? "Left to download" : "Needs download"} · {formatBytes(file.available ? file.sizeBytes : file.remainingBytes ?? file.sizeBytes)}</span>
                  </p>
                  <p className="break-all text-muted-foreground">{file.name}</p>
                </li>
              ))}
            </ul>
          )}
          {inspection.reasons.length > 0 && (
            <ul className="mt-2 space-y-1 text-destructive-foreground text-xs leading-relaxed">
              {inspection.reasons.map((reason) => (
                <li key={reason}>{reason}</li>
              ))}
            </ul>
          )}
          {inspection.notes.length > 0 && (
            <ul className="mt-2 space-y-1 text-muted-foreground text-xs leading-relaxed">
              {inspection.notes.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          )}
          {onPickAlternative && otherFiles.length > 0 && (
            <label className="mt-2 flex items-center gap-2 text-muted-foreground text-xs">
              <span className="shrink-0">Other versions that fit</span>
              <select
                className="min-w-0 rounded-md border bg-transparent px-1.5 py-1 text-foreground text-xs focus-visible:outline-2 focus-visible:outline-ring"
                onChange={(event) => {
                  if (event.target.value) onPickAlternative(event.target.value);
                }}
                value=""
              >
                <option value="">Choose…</option>
                {otherFiles.map((file) => (
                  <option key={file.fileName} value={file.fileName}>
                    {file.quantization} · {formatBytes(file.sizeBytes)}
                  </option>
                ))}
              </select>
            </label>
          )}
          {picture && <div className="mt-2">{action}</div>}
        </div>
        {!picture && action}
      </div>
    </div>
  );
}

/**
 * Lets the person add a model Cloudless doesn't list: a .gguf file on this computer, or a Hugging
 * Face link. Cloudless checks it first, says whether it fits this computer and with how much context,
 * and only then copies or downloads it.
 */
export function CustomModelSection({ webAccessEnabled = true, installed = [] }: { webAccessEnabled?: boolean; installed?: ModelState[] }) {
  const [open, setOpen] = useState(false);
  const bridge = desktopBridge();
  const canPickFile = Boolean(bridge?.pickModelFile);
  const [link, setLink] = useState("");
  const [request, setRequest] = useState<CustomModelRequest | null>(null);
  const [inspection, setInspection] = useState<CustomModelInspection | null>(null);
  const [checking, setChecking] = useState(false);
  const [adding, setAdding] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const inspect = async (next: CustomModelRequest) => {
    setChecking(true);
    setProblem(null);
    setInspection(null);
    setRequest(next);
    try {
      setInspection(await api.inspectCustomModel(next));
    } catch (error) {
      setProblem(errorMessage(error, "Cloudless couldn't check that model."));
    } finally {
      setChecking(false);
    }
  };

  const pickFile = async () => {
    const filePath = await bridge?.pickModelFile?.();
    if (filePath) await inspect({ path: filePath });
  };

  const submitLink = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = link.trim();
    if (trimmed) void inspect({ url: trimmed });
  };

  const add = async () => {
    if (!request || !inspection?.ok) return;
    setAdding(true);
    try {
      const picture = inspection.picture;
      await api.addCustomModel(picture ? { ...request, pictureDownload: { modelId: picture.modelId,
        hashes: picture.files.filter(f => !f.available).map(f => f.sha256) } } : request);
      showToast(`Added ${inspection.name}`, {
        detail: picture ? "Choose it under Settings → Models → Pictures." :
          inspection.source === "user-link"
            ? "Downloading now. Pick it from the model menu in the message box once it's ready."
            : "Pick it from the model menu in the message box.",
      });
      setInspection(null);
      setRequest(null);
      setLink("");
    } catch (error) {
      showError(errorMessage(error, "Cloudless couldn't add that model."));
    } finally {
      setAdding(false);
    }
  };

  const pickAlternative = (fileName: string) => {
    if (!inspection?.repo || !inspection.revision) return;
    void inspect({ url: `https://huggingface.co/${inspection.repo}/blob/${inspection.revision}/${fileName}` });
  };

  return (
    <section>
      <SectionHeading
        description="Choose a local file or paste a Hugging Face link. For picture models, review which files you already have and how much is left to download."
        title="Add your own model"
      />
      {installed.filter(m => m.status === "installed" && m.definition.pictureImportName).map(model =>
        <Button className="mb-1 h-auto max-w-full whitespace-normal text-left" key={model.definition.id} disabled={checking || adding} size="sm" variant="outline"
          onClick={() => { setOpen(true); void inspect({ installedModelId: model.definition.id }); }}>
          Set up {model.definition.pictureImportName} for pictures
        </Button>
      )}
      <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger className="group flex items-center gap-1.5 rounded-md py-1 text-muted-foreground text-xs transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
          <ChevronRightIcon
            aria-hidden="true"
            className="size-3.5 transition-transform duration-150 group-data-[panel-open]:rotate-90"
          />
          <span>Add a model</span>
        </CollapsibleTrigger>
        <CollapsiblePanel className="mt-2">
      <Card className="divide-y">
        <div className="flex flex-col gap-2.5 px-3.5 py-3">
          <form className="flex items-center gap-2 narrow:flex-wrap" onSubmit={submitLink}>
            <LinkIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground narrow:hidden" />
            <Input
              aria-label="Hugging Face link"
              autoCapitalize="off"
              autoComplete="off"
              className="min-w-0 flex-1 narrow:basis-full"
              disabled={!webAccessEnabled || checking || adding}
              font="mono"
              onChange={(event) => setLink(event.target.value)}
              placeholder={webAccessEnabled ? "huggingface.co/owner/model-GGUF" : "Web access is off in This computer"}
              size="sm"
              spellCheck={false}
              value={link}
            />
            <Button disabled={!webAccessEnabled || checking || adding || !link.trim()} size="sm" type="submit" variant="outline">
              Check
            </Button>
          </form>
          {canPickFile && (
            <div className="flex items-center gap-2">
              <FileIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
              <p className="min-w-0 flex-1 text-muted-foreground text-xs">Or choose a GGUF model or a complete Stable Diffusion .safetensors checkpoint.</p>
              <Button disabled={checking || adding} onClick={() => void pickFile()} size="sm" variant="outline">
                Choose file…
              </Button>
            </div>
          )}
        </div>
        {checking && (
          <div className="flex items-center gap-2 px-3.5 py-3 text-muted-foreground text-xs">
            <Spinner />
            Checking the model…
          </div>
        )}
        {problem && !checking && <p className="px-3.5 py-3 text-destructive-foreground text-xs leading-relaxed">{problem}</p>}
        {inspection && !checking && (
          <InspectionCard
            adding={adding}
            inspection={inspection}
            onAdd={() => void add()}
            {...(inspection.source === "user-link" ? { onPickAlternative: pickAlternative } : {})}
          />
        )}
      </Card>
      <p className="mt-2 text-muted-foreground text-xs leading-relaxed">
        Choose added chat models from the message box. Choose picture models under Pictures.
      </p>
        </CollapsiblePanel>
      </Collapsible>
    </section>
  );
}
