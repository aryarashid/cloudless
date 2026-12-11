const HF_REPO_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/;
const HF_REVISION_RE = /^[A-Za-z0-9][A-Za-z0-9_.\/-]{0,127}$/;
const HF_ORIGIN = "https://huggingface.co";

export class CustomModelError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export interface HuggingFaceLink {
  repo: string;
  revision: string | null;
  file: string | null;
  folder?: string;
}

/** Reads `owner/repo`, or a huggingface.co link to a repo, a folder, or one file. Null when it isn't one. */
export function parseHuggingFaceLink(input: string): HuggingFaceLink | null {
  const text = input.trim();
  if (!text || text.length > 600) return null;
  if (HF_REPO_RE.test(text)) return { repo: text, revision: null, file: null };
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (host !== "huggingface.co" && host !== "www.huggingface.co" && host !== "hf.co") return null;
  let parts: string[];
  try { parts = url.pathname.split("/").filter(Boolean).map(part => decodeURIComponent(part)); }
  catch { return null; }
  if (parts[0] === "models") parts.shift();
  if (parts.length < 2) return null;
  const repo = `${parts[0]}/${parts[1]}`;
  if (!HF_REPO_RE.test(repo)) return null;
  const kind = parts[2];
  if (!kind) return { repo, revision: null, file: null };
  if (kind !== "blob" && kind !== "resolve" && kind !== "tree") return { repo, revision: null, file: null };
  const revision = parts[3] ?? null;
  if (revision !== null && !HF_REVISION_RE.test(revision)) return null;
  if (parts.some((part) => part === "." || part === ".." || part.includes("/") || part.includes("\\"))) return null;
  const rest = parts.slice(4).join("/");
  if (kind === "tree") return { repo, revision, file: null, ...(rest ? { folder: rest } : {}) };
  if (!/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.(?:gguf|safetensors)$/i.test(rest)) return null;
  return { repo, revision, file: rest };
}

export async function hfJson(url: string, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<{ body: unknown; next: string | null }> {
  let response: Response;
  try {
    response = await fetchImpl(url, { headers: { Accept: "application/json" }, ...(signal ? { signal } : {}) });
  } catch {
    throw new CustomModelError("Cloudless couldn't reach Hugging Face. Check your internet connection.", 502);
  }
  if (response.status === 401 || response.status === 403 || response.status === 404) {
    await response.body?.cancel().catch(() => undefined);
    throw new CustomModelError("Hugging Face doesn't have a public model at that link. It may be private, gated, or misspelled.", 404);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new CustomModelError(`Hugging Face replied ${response.status}. Try again in a moment.`, 502);
  }
  const link = response.headers.get("link") ?? "";
  const next = /<([^>]+)>;\s*rel="next"/.exec(link)?.[1] ?? null;
  return { body: await response.json(), next: next && next.startsWith(`${HF_ORIGIN}/api/`) ? next : null };
}
