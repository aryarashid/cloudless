import { formatBytes, formatEta } from "@cloudless/shared";
import type { ImageModelState, ModelLicense, ModelRole, ModelState, SetupStatus } from "@cloudless/shared";

export function pictureSetupLabel(model: ImageModelState | undefined): string | undefined {
  if (!model) return undefined;
  const name = model.definition.shortName || model.definition.displayName;
  if (model.status === "installed") return `${name} · Ready on this computer`;
  if (model.status === "verifying") return `Verifying ${name} on this computer`;
  const total = model.totalBytes || model.definition.sizeBytes;
  const size = formatBytes(total);
  if (model.status === "downloading") return `Downloading ${name} · ${formatBytes(model.downloadedBytes)} of ${size}`;
  const partial = model.downloadedBytes > 0 && model.downloadedBytes < total;
  const amount = partial ? `${formatBytes(total - model.downloadedBytes)} left` : size;
  if (model.status === "queued") return `${name} · Download queued (${amount})`;
  if (model.status === "error") return `${name} download failed. Send to retry (${amount}).`;
  return partial ? `Send to resume downloading ${name} (${amount}).` : `Send to download ${name} (${size}).`;
}

export const ROLE_ORDER: readonly ModelRole[] = ["fast", "balanced", "smart"];

export const ROLE_LABEL: Record<ModelRole, string> = {
  fast: "Fast",
  balanced: "Balanced",
  smart: "Smart",
};

export const ROLE_BLURB: Record<ModelRole, string> = {
  fast: "Quick answers for everyday questions",
  balanced: "A thoughtful all-rounder for most things",
  smart: "Takes its time on harder problems",
};

/** The role a model plays on this computer: its recommended slot, else its catalogue role. */
export function modelRole(model: ModelState): ModelRole {
  return model.recommendedRole ?? model.definition.role;
}

/**
 * A model's licence, ready to show. Null when the server sent none or sent a link that is not
 * a plain https address: the name is shown as a link, so the link has to be safe to open.
 */
export function modelLicense(definition: { license?: ModelLicense }): ModelLicense | null {
  const license = definition.license;
  if (!license || typeof license.name !== "string" || typeof license.url !== "string") return null;
  const name = license.name.trim();
  if (!name || !/^https:\/\/[^\s<>"']+$/.test(license.url)) return null;
  const notice = typeof license.notice === "string" ? license.notice.trim() : "";
  return notice ? { name, url: license.url, notice } : { name, url: license.url };
}

/** Lines the picture models' licences ask to be shown, once each, in the order the models are listed. */
export function licenseNotices(definitions: readonly { license?: ModelLicense }[]): string[] {
  const seen = new Set<string>();
  for (const definition of definitions) {
    const notice = modelLicense(definition)?.notice;
    if (notice) seen.add(notice);
  }
  return [...seen];
}

/** What people call a model: "Fast", "Balanced" or "Smart" for the trio, its short name otherwise. */
export function modelLabel(model: ModelState): string {
  if (model.recommended) return ROLE_LABEL[modelRole(model)];
  return model.definition.shortName || model.definition.displayName;
}

/** The line under a model's label. A model shown by its role gets the role's line, so the two always agree. */
export function modelTagline(model: ModelState): string {
  if (model.recommended) return ROLE_BLURB[modelRole(model)];
  return model.definition.tagline || ROLE_BLURB[modelRole(model)];
}

export function isInstalled(model: ModelState): boolean {
  return model.status === "installed";
}

/** Queued, downloading or being checked after a download. */
export function isInProgress(model: ModelState): boolean {
  return model.status === "queued" || model.status === "downloading" || model.status === "verifying";
}

/** Download progress from 0 to 1, taken from bytes when known so the server's scale never matters. */
export function downloadFraction(model: ModelState): number {
  if (model.status === "installed" || model.status === "verifying") return 1;
  const total = model.totalBytes || model.definition.sizeBytes;
  if (total > 0 && model.downloadedBytes > 0) {
    return Math.min(1, Math.max(0, model.downloadedBytes / total));
  }
  const reported = Number.isFinite(model.progress) ? model.progress : 0;
  return Math.min(1, Math.max(0, reported > 1 ? reported / 100 : reported));
}

export function percentLabel(fraction: number): string {
  return `${Math.floor(Math.min(1, Math.max(0, fraction)) * 100)}%`;
}

/**
 * The line shown while a reply waits on a model. Most waits are the model starting. One is a
 * download: the file a model needs before it can see pictures, fetched the first time it is asked to.
 * `short` is for the narrow slot beside the model pill, which cuts a long line off at its end.
 */
export function waitingOnModelText(
  name: string | null | undefined,
  download?: { receivedBytes: number; totalBytes: number } | null,
  short = false,
): string {
  const who = name || "the model";
  if (!download || !(download.totalBytes > 0)) return `Warming up ${who}`;
  const done = `${percentLabel(download.receivedBytes / download.totalBytes)} of ${formatBytes(download.totalBytes)}`;
  return short ? `Download to see pictures: ${done}` : `Downloading what ${who} needs to see pictures (${done}, one time)`;
}

export function modelSizeLabel(model: ModelState): string {
  return formatBytes(model.totalBytes || model.definition.sizeBytes);
}

/**
 * Turns a download error into a short, plain-language reason suitable for Settings.
 * Avoids technical jargon while preserving actionable hints like storage limits or offline errors.
 */
export function modelErrorLabel(error: string | null | undefined): string {
  const raw = typeof error === "string" ? error.trim() : "";
  if (!raw) return "The download didn't finish";
  if (/storage limit/i.test(raw)) {
    return "Not enough room in your storage limit. Raise it or remove a model in Storage.";
  }
  if (/disk is full|not enough (disk )?space|free up some (disk )?space/i.test(raw)) {
    return "Not enough free disk space. Free up space or remove a model in Storage.";
  }
  if (/internet connection|couldn't reach|connection (dropped|stalled)/i.test(raw)) {
    return "The connection dropped. Check your internet and try again.";
  }
  if (/404|410|moved or is temporarily unavailable/i.test(raw)) {
    return "This model is temporarily unavailable. Check for new models and try again.";
  }
  if (/429|server is busy/i.test(raw)) {
    return "The download server is busy right now. Try again in a moment.";
  }
  if (/integrity|sha-?256|incomplete|valid model/i.test(raw)) {
    return "The download was incomplete. Try again.";
  }
  if (/web page instead/i.test(raw)) {
    return "Your network blocked the download. Check your connection and try again.";
  }
  return "The download didn't finish";
}

/** "1.2 GB of 4.1 GB, 24 MB/s, 2m left", leaving out whatever is not known yet. */
export function downloadDetail(model: ModelState): string {
  const total = model.totalBytes || model.definition.sizeBytes;
  const parts: string[] = [];
  if (total > 0) parts.push(`${formatBytes(model.downloadedBytes)} of ${formatBytes(total)}`);
  if (model.speedBytesPerSec > 0) parts.push(`${formatBytes(model.speedBytesPerSec)}/s`);
  const eta = formatEta(model.etaSeconds);
  if (eta) parts.push(eta);
  return parts.join(", ");
}

function byRole(a: ModelState, b: ModelState): number {
  return ROLE_ORDER.indexOf(modelRole(a)) - ROLE_ORDER.indexOf(modelRole(b));
}

/** The models picked for this computer, ordered Fast, Balanced, Smart. */
export function recommendedModels(models: ModelState[], setup?: SetupStatus | null): ModelState[] {
  const ids = setup?.recommendedModelIds ?? [];
  const picked = models.filter((model) => model.recommended || ids.includes(model.definition.id));
  return [...picked].sort(byRole);
}

export type ModelFilter = "all" | "coding" | "reasoning" | "vision";

/** True when this computer has enough memory to run the model comfortably or tightly. */
export function fitsThisComputer(model: ModelState, memoryGB: number): boolean {
  if (model.rank) return model.rank.fit !== "too_large";
  return memoryGB <= 0 || model.definition.minRamGB <= memoryGB;
}

/** Plain-language fit note for a model on this computer. */
export function modelFitLabel(model: ModelState, memoryGB: number): string | null {
  if (model.rank) {
    if (model.recommended && (model.rank.fit === "best" || model.rank.fit === "great" || model.rank.fit === "good")) {
      return null;
    }
    return model.rank.fitLabel;
  }
  if (memoryGB > 0 && model.definition.minRamGB > memoryGB) return "Needs more memory";
  if (memoryGB > 0 && model.definition.recommendedRamGB > memoryGB) return "May run slowly here";
  return null;
}

export function matchesModelFilter(model: ModelState, filter: ModelFilter): boolean {
  if (filter === "all") return true;
  if (filter === "coding") return model.definition.specialty === "coding";
  if (filter === "reasoning") {
    return (
      model.definition.specialty === "reasoning" ||
      (model.definition.supportsReasoning && model.definition.role === "smart")
    );
  }
  return Boolean(model.definition.mmproj);
}

/** Everything else in the library, ranked best-for-this-computer first when scores are available. */
export function otherModels(models: ModelState[], setup?: SetupStatus | null): ModelState[] {
  const recommended = new Set(recommendedModels(models, setup).map((model) => model.definition.id));
  return models
    .filter((model) => !recommended.has(model.definition.id))
    .sort((a, b) => {
      if (a.rank && b.rank) {
        const aTooLarge = a.rank.fit === "too_large" ? 1 : 0;
        const bTooLarge = b.rank.fit === "too_large" ? 1 : 0;
        if (aTooLarge !== bTooLarge) return aTooLarge - bTooLarge;
        if (a.rank.score !== b.rank.score) return b.rank.score - a.rank.score;
      }
      return byRole(a, b) || a.definition.sizeBytes - b.definition.sizeBytes;
    });
}

/** What is sent as the model when the app should pick one for each message. */
export const AUTO_MODEL_ID = "auto";
export const AUTO_LABEL = "Auto";
export const AUTO_TAGLINE = "Picks the best model for each message automatically";

export const isAutoModel = (modelId: string | null | undefined): boolean => modelId === AUTO_MODEL_ID;

export function findModel(models: ModelState[], modelId: string | null | undefined): ModelState | undefined {
  return modelId ? models.find((model) => model.definition.id === modelId) : undefined;
}

/**
 * The model setup is loading before the first chat opens. It is one that is already downloaded,
 * so never the next one waiting to download.
 */
export function warmingModel(models: ModelState[], loadingModelId: string | null | undefined): ModelState | undefined {
  return findModel(models, loadingModelId) ?? models.find(isInstalled);
}

/** The download the person is most likely waiting on: the active one, else the next in the queue. */
export function activeDownload(models: ModelState[]): ModelState | undefined {
  return (
    models.find((model) => model.status === "downloading") ??
    models.find((model) => model.status === "verifying") ??
    models.find((model) => model.status === "queued")
  );
}

/** Picks the model to chat with: the person's choice when it is ready, else the best one that is. */
export function resolveSelectedModel(
  models: ModelState[],
  setup: SetupStatus | null,
  preferredId: string | null,
): ModelState | undefined {
  const ready = (modelId: string | null | undefined) => {
    const model = findModel(models, modelId);
    return model && isInstalled(model) ? model : undefined;
  };
  return (
    ready(preferredId) ??
    ready(setup?.activeModelId) ??
    recommendedModels(models, setup).find(isInstalled) ??
    models.find(isInstalled)
  );
}
