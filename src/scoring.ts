import type { BulletMaturity, Config, FeedbackEvent, PlaybookBullet } from "./types.js";

// ---------------------------------------------------------------------------
// Internal helpers to tolerate config drift (scoring section vs legacy fields)
// ---------------------------------------------------------------------------

function getHalfLifeDays(config: Config, bullet: PlaybookBullet): number {
  // Stored policies belong to the rule, including an explicit 90-day value.
  // Only an absent or invalid legacy policy inherits the current defaults.
  const fromBullet = bullet.confidenceDecayHalfLifeDays;
  if (typeof fromBullet === "number" && Number.isFinite(fromBullet) && fromBullet > 0) return fromBullet;
  const fromScoring = (config as any)?.scoring?.decayHalfLifeDays;
  if (typeof fromScoring === "number" && Number.isFinite(fromScoring) && fromScoring > 0) return fromScoring;
  const legacy = (config as any)?.defaultDecayHalfLife;
  if (typeof legacy === "number" && Number.isFinite(legacy) && legacy > 0) return legacy;
  return 90;
}

/** Describe the effective policy without converting inheritance into a stored override. */
export function getConfidenceDecayPolicy(
  bullet: PlaybookBullet,
  config: Config,
): { mode: "inherit" | "custom"; halfLifeDays: number } {
  const days = bullet.confidenceDecayHalfLifeDays;
  return {
    mode: typeof days === "number" && Number.isFinite(days) && days > 0 ? "custom" : "inherit",
    halfLifeDays: getHalfLifeDays(config, bullet),
  };
}

function getHarmfulMultiplier(config: Config): number {
  const fromScoring = (config as any)?.scoring?.harmfulMultiplier;
  if (typeof fromScoring === "number" && fromScoring > 0) return fromScoring;
  return 4;
}

// ---------------------------------------------------------------------------
// Decay
// ---------------------------------------------------------------------------

export function calculateDecayedValue(event: FeedbackEvent, now: Date, halfLifeDays = 90): number {
  const eventDate = new Date(event.timestamp);
  const ageMs = now.getTime() - eventDate.getTime();
  const ageDays = ageMs / (1000 * 60 * 60 * 24);

  if (!Number.isFinite(ageDays) || halfLifeDays <= 0) return 0;

  // Clamp future events to 0 age (value 1.0)
  return 0.5 ** (Math.max(0, ageDays) / halfLifeDays);
}

export function getDecayedCounts(
  bullet: PlaybookBullet,
  config: Config,
): { decayedHelpful: number; decayedHarmful: number } {
  const now = new Date();
  const halfLifeDays = getHalfLifeDays(config, bullet);
  let decayedHelpful = 0;
  let decayedHarmful = 0;

  const allHelpful = (bullet.feedbackEvents || []).filter((e) => e.type === "helpful");
  const allHarmful = (bullet.feedbackEvents || []).filter((e) => e.type === "harmful");

  for (const event of allHelpful) {
    const base = calculateDecayedValue(event, now, halfLifeDays);
    // `decayedValue` is an optional per-event weight used by implicit feedback
    // (e.g., outcomes) to represent stronger/weaker signals. Default weight is 1.
    const weight =
      typeof event.decayedValue === "number" && Number.isFinite(event.decayedValue)
        ? Math.max(0, event.decayedValue)
        : 1;
    const val = base * weight;
    if (Number.isFinite(val)) decayedHelpful += val;
  }
  for (const event of allHarmful) {
    const base = calculateDecayedValue(event, now, halfLifeDays);
    const weight =
      typeof event.decayedValue === "number" && Number.isFinite(event.decayedValue)
        ? Math.max(0, event.decayedValue)
        : 1;
    const val = base * weight;
    if (Number.isFinite(val)) decayedHarmful += val;
  }

  return { decayedHelpful, decayedHarmful };
}

// ---------------------------------------------------------------------------
// Effective score
// ---------------------------------------------------------------------------

export function getEffectiveScore(bullet: PlaybookBullet, config: Config): number {
  const { decayedHelpful, decayedHarmful } = getDecayedCounts(bullet, config);

  const harmfulMultiplier = getHarmfulMultiplier(config);
  const rawScore = decayedHelpful - harmfulMultiplier * decayedHarmful;

  const maturityMultiplier: Record<BulletMaturity, number> = {
    candidate: 0.5,
    established: 1.0,
    proven: 1.5,
    deprecated: 0,
  };

  const multiplier = maturityMultiplier[bullet.maturity] ?? 1.0;
  // No floor at 0 for raw score? A very harmful rule should be negative.
  return rawScore * multiplier;
}

// ---------------------------------------------------------------------------
// Retrieval ranking
// ---------------------------------------------------------------------------

/** Pseudo-count of feedback before a bullet's track record carries half its weight. */
const FEEDBACK_PRIOR_EVENTS = 3;
/** Net (decayed, harmful-weighted) score at which the feedback signal is ~76% saturated. */
const FEEDBACK_SATURATION = 4;

/**
 * Bounded multiplier that lets a bullet's track record reorder results that
 * are already relevant, without letting it override relevance (#89).
 *
 * Returns a value in `[1 - w, 1 + w]` with `w = config.feedbackWeight`
 * (default 0.1, so marks act as a tiebreak among near-equally relevant rules). An unmarked bullet is exactly neutral (1.0). The signal is
 * the decayed net score squashed through `tanh`, then shrunk toward neutral
 * while the decayed event count is small (`n / (n + 3)`), so one or two marks
 * barely move a bullet and no amount of marks lets a weakly relevant general
 * rule outrank a strongly relevant specific one. Pinned bullets get the full
 * positive weight; they were endorsed explicitly.
 */
export function getFeedbackMultiplier(bullet: PlaybookBullet, config: Config): number {
  const configured = (config as any)?.feedbackWeight;
  const w =
    typeof configured === "number" && Number.isFinite(configured)
      ? Math.min(0.9, Math.max(0, configured))
      : 0.1;
  if (w === 0) return 1;
  if (bullet.pinned) return 1 + w;

  const { decayedHelpful, decayedHarmful } = getDecayedCounts(bullet, config);
  const events = decayedHelpful + decayedHarmful;
  if (!(events > 0)) return 1;

  const net = decayedHelpful - getHarmfulMultiplier(config) * decayedHarmful;
  const confidence = events / (events + FEEDBACK_PRIOR_EVENTS);
  const signal = Math.tanh(net / FEEDBACK_SATURATION);
  const multiplier = 1 + w * confidence * signal;
  return Number.isFinite(multiplier) ? multiplier : 1;
}

// ---------------------------------------------------------------------------
// Maturity transitions
// ---------------------------------------------------------------------------

export const FEEDBACK_DEPRECATION_REASON = "Automatically deprecated due to harmful feedback ratio";
export const SCORE_FEEDBACK_DEPRECATION_REASON = "Auto-deprecated due to negative score";

export function calculateMaturityState(bullet: PlaybookBullet, config: Config): BulletMaturity {
  if (bullet.maturity === "deprecated" || bullet.deprecated) return "deprecated";

  // Pinned bullets should not be auto-deprecated or demoted by feedback
  if (bullet.pinned) return bullet.maturity;

  const { decayedHelpful, decayedHarmful } = getDecayedCounts(bullet, config);

  const total = decayedHelpful + decayedHarmful;
  // Use epsilon for float comparisons
  const epsilon = 0.01;
  const safeTotal = total > epsilon ? total : 0;

  const harmfulRatio = safeTotal > 0 ? decayedHarmful / safeTotal : 0;

  const { minFeedbackForActive, minHelpfulForProven, maxHarmfulRatioForProven } = config.scoring;

  // If we have enough signal and it's bad -> deprecated
  // We use minFeedbackForActive (default 3) as threshold for automatic deprecation too?
  // Yes, to give it a chance to recover if just 1 bad event?
  // But 1 bad event might be enough if ratio > 0.3.
  // Let's stick to minFeedbackForActive - epsilon to be consistent.
  if (harmfulRatio > 0.3 && safeTotal >= minFeedbackForActive - epsilon) return "deprecated";

  // If not enough signal yet -> candidate
  if (safeTotal < minFeedbackForActive - epsilon) return "candidate";

  // If strong positive signal -> proven
  if (decayedHelpful >= minHelpfulForProven - epsilon && harmfulRatio < maxHarmfulRatioForProven)
    return "proven";

  // Otherwise -> established
  return "established";
}

/** Apply the same retirement and recovery semantics to marks, outcomes and their retractions. */
export function updateFeedbackMaturity(bullet: PlaybookBullet, config: Config, reconsiderRetirement = false): void {
  // Older outcome writers changed only maturity when the feedback threshold was crossed.
  const legacyRetirement = bullet.maturity === "deprecated" && !bullet.deprecated &&
    bullet.state !== "retired" && !bullet.deprecationReason;
  const scoreRetirement = bullet.deprecationReason === SCORE_FEEDBACK_DEPRECATION_REASON;
  const reconsider = reconsiderRetirement && !bullet.replacedBy &&
    (legacyRetirement || bullet.deprecationReason === FEEDBACK_DEPRECATION_REASON || scoreRetirement);
  let maturity = calculateMaturityState(
    reconsider ? { ...bullet, deprecated: false, maturity: "candidate" } : bullet, config,
  );
  // Retraction can clear the harmful ratio while the remaining score still
  // warrants the original retirement. Evaluate it at the recovered maturity;
  // a deprecated rule's score is always zero and cannot establish recovery.
  if (reconsider && scoreRetirement && maturity !== "deprecated" &&
    checkForDemotion({ ...bullet, deprecated: false, maturity }, config) === "auto-deprecate") {
    maturity = "deprecated";
  }
  bullet.maturity = maturity;
  if (maturity === "deprecated" && !bullet.deprecated) {
    bullet.deprecated = true;
    bullet.deprecatedAt = new Date().toISOString();
    bullet.state = "retired";
    bullet.deprecationReason ||= FEEDBACK_DEPRECATION_REASON;
  } else if (reconsider && maturity !== "deprecated") {
    bullet.deprecated = false;
    bullet.deprecatedAt = undefined;
    bullet.deprecationReason = undefined;
    if (bullet.state === "retired") bullet.state = "active";
  }
}

export function checkForPromotion(bullet: PlaybookBullet, config: Config): BulletMaturity {
  const current = bullet.maturity;
  if (current === "proven" || current === "deprecated") return current;

  const newState = calculateMaturityState(bullet, config);

  // Allow promotion sequence: candidate -> established -> proven
  // Also allow candidate -> proven directly if signal is strong enough
  const isPromotion =
    (current === "candidate" && (newState === "established" || newState === "proven")) ||
    (current === "established" && newState === "proven");

  return isPromotion ? newState : current;
}

export function checkForDemotion(
  bullet: PlaybookBullet,
  config: Config,
): BulletMaturity | "auto-deprecate" {
  if (bullet.pinned) return bullet.maturity;

  const score = getEffectiveScore(bullet, config);

  if (score < -config.pruneHarmfulThreshold) {
    return "auto-deprecate";
  }

  if (score < 0) {
    if (bullet.maturity === "proven") return "established";
    if (bullet.maturity === "established") return "candidate";
  }

  return bullet.maturity;
}

// ---------------------------------------------------------------------------
// Staleness
// ---------------------------------------------------------------------------

export function isStale(bullet: PlaybookBullet, staleDays = 90): boolean {
  const events = bullet.feedbackEvents || [];

  if (events.length === 0) {
    return Date.now() - new Date(bullet.createdAt).getTime() > staleDays * 86_400_000;
  }

  const lastTs = Math.max(...events.map((e) => new Date(e.timestamp).getTime()));
  return Date.now() - lastTs > staleDays * 86_400_000;
}

// ---------------------------------------------------------------------------
// Score Distribution Analysis
// ---------------------------------------------------------------------------

export function analyzeScoreDistribution(
  bullets: PlaybookBullet[],
  config: Config,
): { excellent: number; good: number; neutral: number; atRisk: number } {
  let excellent = 0;
  let good = 0;
  let neutral = 0;
  let atRisk = 0;

  for (const bullet of bullets) {
    const score = getEffectiveScore(bullet, config);
    if (score >= 10) excellent++;
    else if (score >= 5) good++;
    else if (score >= 0) neutral++;
    else atRisk++;
  }

  return { excellent, good, neutral, atRisk };
}
