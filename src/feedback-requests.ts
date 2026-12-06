import { createHash } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { CONFIG_INPUT_LIMITS, parseJsonInput, readBoundedFile } from "./input-limits.js";
import { BulletMaturityEnum } from "./types.js";
import { canonicalStoragePath, resolveGlobalDir, resolveRepoDir } from "./utils.js";
import { resolveProjectRoot } from "./workspace.js";

const FeedbackResultSchema = z.object({
  type: z.enum(["helpful", "harmful"]),
  score: z.number().finite(),
  state: BulletMaturityEnum,
});
export type FeedbackResult = z.infer<typeof FeedbackResultSchema>;

export const FeedbackRequestSchema = z.object({
  version: z.literal(1),
  key: z.string().regex(/^fr1:[0-9a-f]{64}$/),
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  workspace: z.string().min(1),
  globalPlaybookPath: z.string().min(1),
  playbookPath: z.string().min(1),
  bulletId: z.string().min(1),
  definitionHash: z.string().regex(/^[0-9a-f]{64}$/),
  timestamp: z.string().datetime(),
  result: FeedbackResultSchema,
  complete: z.boolean(),
}).strict();
export type FeedbackRequest = z.infer<typeof FeedbackRequestSchema>;

export function feedbackRequestPath(workspace: string, requestId: string): string {
  const hash = createHash("sha256").update(JSON.stringify([workspace, requestId])).digest("hex");
  return path.join(resolveGlobalDir(), "feedback", "requests", `${hash}.json`);
}

/** Missing receipts permit imported feedback; corrupt receipts never change owners. */
export async function loadFeedbackRequest(receiptPath: string): Promise<FeedbackRequest | undefined> {
  try {
    const text = await readBoundedFile(receiptPath, CONFIG_INPUT_LIMITS.maxBytes, { privateFile: true });
    return FeedbackRequestSchema.parse(parseJsonInput(text, CONFIG_INPUT_LIMITS, receiptPath));
  } catch (error: any) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
}

/** A workspace may own global feedback and either local or shared worktree feedback. */
export async function feedbackRequestOwners(workspace: string, globalPath: string): Promise<Set<string>> {
  const repoDir = await resolveRepoDir(workspace);
  return new Set([globalPath, ...(repoDir ? [
    path.join(repoDir, "playbook.yaml"),
    path.join(resolveProjectRoot(path.dirname(repoDir)), ".cass", "playbook.yaml"),
  ].map(canonicalStoragePath) : [])]);
}

/** A stored path is evidence of ownership only within the caller's authorized locations. */
export async function assertFeedbackRequestOwner(
  receipt: FeedbackRequest,
  workspace: string,
  globalPath: string,
): Promise<void> {
  if (receipt.workspace !== workspace) {
    throw new Error("Feedback request does not belong to the selected workspace");
  }
  if (receipt.globalPlaybookPath !== globalPath) {
    throw new Error("Feedback request was recorded with a different global playbook; retry with its original owner");
  }
  const owners = await feedbackRequestOwners(workspace, globalPath);
  if (!owners.has(receipt.playbookPath) || receipt.playbookPath !== canonicalStoragePath(receipt.playbookPath)) {
    throw new Error("Feedback request target does not belong to its recorded workspace and global playbook");
  }
}
