import { randomBytes } from "node:crypto";

export const PREVIEW_LIMITS = {
  maxScopes: 128,
  maxScopeKeyCodeUnits: 1_024,
  maxPayloadCodeUnits: 64 * 1_024,
  completePreviewMaterialCodePoints: 1_200,
  previewEdgeCodePoints: 360,
  showPageCodePoints: 2_000,
  maxShowPageCodePoints: 8_000,
} as const;

type PreviewDraft = {
  previewId: string;
  question: string;
  material: string;
  totalCodePoints: number;
};

export type PreparedPreview = {
  previewId: string;
  sent: false;
  question: string;
  materialCodePoints: number;
} & (
  | { complete: true; text: string }
  | { complete: false; materialStart: string; materialEnd: string }
);

export class PreviewStoreError extends Error {
  readonly code:
    | "invalid_scope"
    | "invalid_input"
    | "preview_not_found"
    | "preview_conflict"
    | "capacity_exceeded"
    | "payload_too_large";

  constructor(code: PreviewStoreError["code"], message: string) {
    super(message);
    this.name = "PreviewStoreError";
    this.code = code;
  }
}

const PREVIEW_ERRORS = {
  invalid_scope: "Preview scope is invalid.",
  invalid_input: "Preview input is invalid.",
  preview_not_found: "Preview is unavailable or has expired.",
  preview_conflict: "A different preview is active for this scope.",
  capacity_exceeded: "Preview capacity has been reached.",
  payload_too_large: "Preview payload exceeds the allowed size.",
} as const;

function fail(code: PreviewStoreError["code"]): never {
  throw new PreviewStoreError(code, PREVIEW_ERRORS[code]);
}

function validateScope(key: string): void {
  if (
    typeof key !== "string" ||
    key.length === 0 ||
    key.length > PREVIEW_LIMITS.maxScopeKeyCodeUnits
  )
    fail("invalid_scope");
}

function validateId(id: string): void {
  if (typeof id !== "string" || id.length === 0) fail("preview_not_found");
}

function slicePayloadCodePoints(
  draft: PreviewDraft,
  start: number,
  end: number,
): string {
  if (start === end) return "";
  const parts = [draft.question, "\n\n", draft.material];
  const output: string[] = [];
  let index = 0;
  for (const part of parts) {
    for (const character of part) {
      if (index >= end) return output.join("");
      if (index >= start) output.push(character);
      index += 1;
    }
  }
  return output.join("");
}

/** Holds one unconsumed preview per scope. Construct one store per MCP server. */
export class PreviewStore {
  private readonly drafts = new Map<string, PreviewDraft>();

  prepare(
    key: string,
    question: string,
    material?: string,
    previousId?: string,
  ): PreparedPreview {
    validateScope(key);
    if (
      typeof question !== "string" ||
      (previousId !== undefined &&
        (typeof previousId !== "string" || previousId.length === 0))
    )
      fail("invalid_input");

    const current = this.drafts.get(key);
    let resolvedMaterial = material;
    if (previousId !== undefined) {
      if (!current) fail("preview_not_found");
      if (current.previewId !== previousId) fail("preview_conflict");
      if (resolvedMaterial === undefined) resolvedMaterial = current.material;
    }

    if (typeof resolvedMaterial !== "string") fail("invalid_input");
    if (
      question.length + 2 + resolvedMaterial.length >
      PREVIEW_LIMITS.maxPayloadCodeUnits
    )
      fail("payload_too_large");
    if (!question.trim() || !resolvedMaterial.trim()) fail("invalid_input");

    if (!current && this.drafts.size >= PREVIEW_LIMITS.maxScopes)
      fail("capacity_exceeded");
    const previewId = randomBytes(32).toString("hex");
    const materialCharacters = Array.from(resolvedMaterial);
    const materialCodePoints = materialCharacters.length;
    const questionCodePoints = Array.from(question).length;
    const totalCodePoints = questionCodePoints + 2 + materialCodePoints;
    const result: PreparedPreview =
      materialCodePoints <= PREVIEW_LIMITS.completePreviewMaterialCodePoints
        ? {
            previewId,
            sent: false,
            question,
            materialCodePoints,
            complete: true,
            text: `${question}\n\n${resolvedMaterial}`,
          }
        : {
            previewId,
            sent: false,
            question,
            materialCodePoints,
            complete: false,
            materialStart: materialCharacters
              .slice(0, PREVIEW_LIMITS.previewEdgeCodePoints)
              .join(""),
            materialEnd: materialCharacters
              .slice(-PREVIEW_LIMITS.previewEdgeCodePoints)
              .join(""),
          };

    this.drafts.set(key, {
      previewId,
      question,
      material: resolvedMaterial,
      totalCodePoints,
    });
    return result;
  }

  inspect(
    key: string,
    id: string,
  ): { previewId: string; totalCodePoints: number } {
    const draft = this.getDraft(key, id);
    return {
      previewId: draft.previewId,
      totalCodePoints: draft.totalCodePoints,
    };
  }

  show(key: string, id: string, offset?: number, limit?: number) {
    const draft = this.getDraft(key, id);
    if (
      (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0)) ||
      (limit !== undefined &&
        (!Number.isSafeInteger(limit) ||
          limit <= 0 ||
          limit > PREVIEW_LIMITS.maxShowPageCodePoints))
    )
      fail("invalid_input");

    if (offset === undefined && limit === undefined) {
      return {
        previewId: draft.previewId,
        text: `${draft.question}\n\n${draft.material}`,
        nextOffset: null,
        totalCodePoints: draft.totalCodePoints,
      };
    }

    const start = offset ?? 0;
    if (start > draft.totalCodePoints) fail("invalid_input");
    const pageLimit = limit ?? PREVIEW_LIMITS.showPageCodePoints;
    const end = Math.min(start + pageLimit, draft.totalCodePoints);
    return {
      previewId: draft.previewId,
      text: slicePayloadCodePoints(draft, start, end),
      nextOffset: end < draft.totalCodePoints ? end : null,
      totalCodePoints: draft.totalCodePoints,
    };
  }

  discard(
    key: string,
    id: string,
  ): { previewId: string; status: "discarded"; sent: false } {
    const draft = this.getDraft(key, id);
    this.drafts.delete(key);
    return { previewId: draft.previewId, status: "discarded", sent: false };
  }

  take(key: string, id: string): string {
    return this.takePayload(key, id).text;
  }

  takePayload(key: string, id: string) {
    const draft = this.getDraft(key, id);
    this.drafts.delete(key);
    return {
      text: `${draft.question}\n\n${draft.material}`,
      questionCodePoints: Array.from(draft.question).length,
    };
  }

  private getDraft(key: string, id: string): PreviewDraft {
    validateScope(key);
    validateId(id);
    const draft = this.drafts.get(key);
    if (!draft || draft.previewId !== id) fail("preview_not_found");
    return draft;
  }
}
