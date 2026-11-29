/**
 * PrivacyLens — Token-Aware Policy Chunker & Multi-Chunk Merger
 *
 * Enables analysis of long privacy policies (up to 180,000 characters) while
 * preserving the local Ollama `qwen2.5:3b` context window at `num_ctx: 8192`.
 *
 * Responsibilities:
 * 1. Short-policy fast path (<= 12,000 chars -> 1 chunk, zero chunking overhead).
 * 2. Token-aware, boundary-respecting splitting with configurable overlap.
 * 3. Cross-chunk deduplication and section/clause preservation.
 * 4. Global missing-information reconciliation across all chunks.
 * 5. Whole-policy grounding context builder for V3 Stage 4 verification.
 */

const SHORT_POLICY_MAX_CHARS = 12000;
const DEFAULT_CHUNK_TARGET_CHARS = 10500;
const DEFAULT_CHUNK_MAX_CHARS = 12000;
const DEFAULT_OVERLAP_CHARS = 500;
const MAX_POLICY_CHARS = 180000;
const CHARS_PER_TOKEN_ESTIMATE = 4;

/**
 * Estimates token count conservatively (~4 characters per token).
 *
 * @param {string} text
 * @returns {number}
 */
function estimateTokens(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return 0;
  }
  return Math.ceil(text.length / CHARS_PER_TOKEN_ESTIMATE);
}

/**
 * Normalizes text for deterministic duplicate comparison.
 *
 * @param {string} value
 * @returns {string}
 */
function normalizeForDedupe(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^\w\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Finds the best natural split index <= maxEnd and >= minStart.
 * Priority: double newline (paragraph/section) -> single newline -> sentence end -> space -> hard cap.
 *
 * @param {string} text
 * @param {number} start
 * @param {number} targetEnd
 * @param {number} maxEnd
 * @returns {number}
 */
function findNaturalSplitIndex(text, start, targetEnd, maxEnd) {
  const minReasonable = Math.min(
    maxEnd,
    start + Math.floor((targetEnd - start) * 0.55)
  );
  const windowText = text.slice(start, maxEnd);

  // 1. Prefer paragraph / section breaks near targetEnd
  const searchFrom = Math.max(0, targetEnd - start - 1500);
  const paraIdx = windowText.lastIndexOf('\n\n', targetEnd - start);
  if (paraIdx !== -1 && start + paraIdx >= minReasonable) {
    return start + paraIdx + 2;
  }

  // Also check slightly past targetEnd up to maxEnd for a paragraph break
  const nextParaIdx = windowText.indexOf('\n\n', Math.max(0, targetEnd - start - 400));
  if (nextParaIdx !== -1 && start + nextParaIdx + 2 <= maxEnd) {
    return start + nextParaIdx + 2;
  }

  // 2. Single newline
  const lineIdx = windowText.lastIndexOf('\n', maxEnd - start);
  if (lineIdx !== -1 && start + lineIdx >= minReasonable && lineIdx >= searchFrom) {
    return start + lineIdx + 1;
  }

  // 3. Sentence boundary (. ! ?)
  const sentenceSlice = windowText.slice(0, maxEnd - start);
  const sentenceMatch = sentenceSlice.match(/[\s\S]*[.!?]\s+/);
  if (sentenceMatch && start + sentenceMatch[0].length >= minReasonable) {
    return start + sentenceMatch[0].length;
  }

  // 4. Word boundary
  const spaceIdx = windowText.lastIndexOf(' ', maxEnd - start);
  if (spaceIdx !== -1 && start + spaceIdx >= minReasonable) {
    return start + spaceIdx + 1;
  }

  // 5. Hard character boundary
  return maxEnd;
}

/**
 * Extracts a clean overlap prefix from the tail of the previous chunk,
 * snapped to a word or sentence boundary so words are not cut in half.
 *
 * @param {string} prevText
 * @param {number} overlapChars
 * @returns {string}
 */
function extractCleanOverlap(prevText, overlapChars) {
  if (!prevText || overlapChars <= 0) {
    return '';
  }
  const rawStart = Math.max(0, prevText.length - overlapChars);
  let tail = prevText.slice(rawStart);
  if (rawStart > 0) {
    const firstSpace = tail.search(/\s+/);
    if (firstSpace !== -1 && firstSpace < tail.length - 40) {
      tail = tail.slice(firstSpace).trimStart();
    }
  }
  return tail.trim();
}

/**
 * Splits a privacy policy into token-aware chunks with boundary overlap.
 * Policies <= shortPolicyMaxChars take the fast path (single chunk, no splitting).
 *
 * @param {string} policyText
 * @param {Object} [options={}]
 * @returns {{
 *   needsChunking: boolean,
 *   totalChars: number,
 *   estimatedTotalTokens: number,
 *   chunks: Array<{
 *     index: number,
 *     chunkNumber: number,
 *     totalChunks: number,
 *     text: string,
 *     coreText: string,
 *     charLength: number,
 *     estimatedTokens: number,
 *     hasOverlapPrefix: boolean,
 *     startOffset: number,
 *     endOffset: number
 *   }>
 * }}
 */
function splitPolicyIntoChunks(policyText, options = {}) {
  const cleanText = typeof policyText === 'string' ? policyText.trim() : '';
  if (!cleanText) {
    throw new Error('[PolicyChunker] Cannot chunk empty policy text.');
  }

  const shortPolicyMaxChars = options.shortPolicyMaxChars || SHORT_POLICY_MAX_CHARS;
  const targetChars = options.targetChars || DEFAULT_CHUNK_TARGET_CHARS;
  const maxChars = options.maxChars || DEFAULT_CHUNK_MAX_CHARS;
  const overlapChars =
    typeof options.overlapChars === 'number' ? options.overlapChars : DEFAULT_OVERLAP_CHARS;

  const estimatedTotalTokens = estimateTokens(cleanText);

  // Fast path: short policies need zero chunking
  if (cleanText.length <= shortPolicyMaxChars) {
    return {
      needsChunking: false,
      totalChars: cleanText.length,
      estimatedTotalTokens,
      chunks: [
        {
          index: 0,
          chunkNumber: 1,
          totalChunks: 1,
          text: cleanText,
          coreText: cleanText,
          charLength: cleanText.length,
          estimatedTokens: estimatedTotalTokens,
          hasOverlapPrefix: false,
          startOffset: 0,
          endOffset: cleanText.length
        }
      ]
    };
  }

  const rawSlices = [];
  let cursor = 0;

  while (cursor < cleanText.length) {
    const remaining = cleanText.length - cursor;
    if (remaining <= maxChars) {
      rawSlices.push({
        startOffset: cursor,
        endOffset: cleanText.length,
        coreText: cleanText.slice(cursor)
      });
      break;
    }

    const effectiveTarget = Math.min(cleanText.length, cursor + targetChars);
    const effectiveMax = Math.min(cleanText.length, cursor + maxChars);
    let splitIdx = findNaturalSplitIndex(cleanText, cursor, effectiveTarget, effectiveMax);

    if (splitIdx <= cursor) {
      splitIdx = effectiveMax;
    }

    rawSlices.push({
      startOffset: cursor,
      endOffset: splitIdx,
      coreText: cleanText.slice(cursor, splitIdx)
    });

    cursor = splitIdx;
    // Skip leading whitespace at the next slice boundary
    while (cursor < cleanText.length && /\s/.test(cleanText[cursor])) {
      cursor += 1;
    }
  }

  const totalChunks = rawSlices.length;
  const chunks = rawSlices.map((slice, idx) => {
    let chunkText = slice.coreText.trim();
    let hasOverlapPrefix = false;

    if (idx > 0 && overlapChars > 0) {
      const prevCore = rawSlices[idx - 1].coreText;
      const maxOverlapAllowed = Math.max(0, maxChars - chunkText.length - 10);
      const overlap = extractCleanOverlap(prevCore, Math.min(overlapChars, maxOverlapAllowed));
      if (overlap) {
        chunkText = `${overlap}\n\n${chunkText}`;
        hasOverlapPrefix = true;
      }
    }

    return {
      index: idx,
      chunkNumber: idx + 1,
      totalChunks,
      text: chunkText,
      coreText: slice.coreText,
      charLength: chunkText.length,
      estimatedTokens: estimateTokens(chunkText),
      hasOverlapPrefix,
      startOffset: slice.startOffset,
      endOffset: slice.endOffset
    };
  });

  return {
    needsChunking: totalChunks > 1,
    totalChars: cleanText.length,
    estimatedTotalTokens,
    chunks
  };
}

/**
 * Deduplicates an array of structured finding objects using a key builder.
 *
 * @template T
 * @param {Array<T>} items
 * @param {(item: T) => string} keyFn
 * @returns {{ unique: Array<T>, removedCount: number }}
 */
function deduplicateItems(items, keyFn) {
  const seen = new Set();
  const unique = [];
  let removedCount = 0;

  for (const item of items) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const rawKey = keyFn(item);
    const normKey = normalizeForDedupe(rawKey);
    if (!normKey) {
      unique.push(item);
      continue;
    }
    if (seen.has(normKey)) {
      removedCount += 1;
      continue;
    }
    seen.add(normKey);
    unique.push(item);
  }

  return { unique, removedCount };
}

/**
 * Prefixes clauseId with chunk number (e.g., C2-CL01) so IDs remain unique across chunks.
 *
 * @param {string} clauseId
 * @param {number} chunkNumber
 * @returns {string}
 */
function scopeClauseId(clauseId, chunkNumber) {
  const base = String(clauseId || 'CL').trim();
  if (/^C\d+-/i.test(base)) {
    return base;
  }
  return `C${chunkNumber}-${base}`;
}

/**
 * Reconciles missingInformation across all chunks so topics found in ANY chunk
 * are not falsely reported as missing globally.
 *
 * @param {Object} mergedAnalysis
 * @param {Array<{ chunkNumber: number, analysis: Object }>} chunkResults
 * @returns {{ missingInformation: Array<Object>, reconciledRemovedCount: number }}
 */
function reconcileMissingInformation(mergedAnalysis, chunkResults) {
  const allMissing = [];
  for (const entry of chunkResults) {
    const list = entry?.analysis?.missingInformation;
    if (Array.isArray(list)) {
      allMissing.push(...list);
    }
  }

  const hasDataCollection =
    mergedAnalysis.dataCollection?.status === 'Specified' &&
    Array.isArray(mergedAnalysis.dataCollection?.items) &&
    mergedAnalysis.dataCollection.items.length > 0;
  const hasDataUsage =
    mergedAnalysis.dataUsage?.status === 'Specified' &&
    Array.isArray(mergedAnalysis.dataUsage?.purposes) &&
    mergedAnalysis.dataUsage.purposes.length > 0;
  const hasThirdParty =
    mergedAnalysis.thirdPartySharing?.status === 'Specified' &&
    Array.isArray(mergedAnalysis.thirdPartySharing?.disclosures) &&
    mergedAnalysis.thirdPartySharing.disclosures.length > 0;
  const hasUserRights =
    mergedAnalysis.userRightsAndRetention?.userRightsStatus === 'Specified' &&
    Array.isArray(mergedAnalysis.userRightsAndRetention?.rights) &&
    mergedAnalysis.userRightsAndRetention.rights.length > 0;
  const hasRetention =
    mergedAnalysis.userRightsAndRetention?.dataRetentionStatus === 'Specified';

  const seenTopics = new Set();
  const kept = [];
  let reconciledRemovedCount = 0;

  for (const item of allMissing) {
    if (!item || typeof item !== 'object' || !item.topic) {
      continue;
    }
    const topicNorm = normalizeForDedupe(item.topic);
    if (!topicNorm) {
      continue;
    }

    const coveredGlobally =
      (hasDataCollection && /\b(data collection|collected data|personal data|information collected)\b/.test(topicNorm)) ||
      (hasDataUsage && /\b(data usage|purpose|purposes|how data is used|processing)\b/.test(topicNorm)) ||
      (hasThirdParty && /\b(third party|third-party|sharing|disclos|partners|affiliates)\b/.test(topicNorm)) ||
      (hasUserRights && /\b(user rights|privacy rights|access|deletion|opt out|opt-out|gdpr|ccpa)\b/.test(topicNorm)) ||
      (hasRetention && /\b(retention|how long|storage duration|delete after|keep data)\b/.test(topicNorm));

    if (coveredGlobally) {
      reconciledRemovedCount += 1;
      continue;
    }

    if (seenTopics.has(topicNorm)) {
      reconciledRemovedCount += 1;
      continue;
    }

    seenTopics.add(topicNorm);
    kept.push({
      topic: item.topic,
      status: 'Not specified',
      explanation: item.explanation || 'Not specified across the analyzed policy sections.'
    });
  }

  return { missingInformation: kept, reconciledRemovedCount };
}

/**
 * Merges successful chunk analyses into a single unified PrivacyLensUnifiedAnalysis object.
 *
 * @param {Array<{ chunkNumber: number, analysis: Object }>} chunkResults
 * @param {Object} [options={}]
 * @returns {{
 *   analysis: Object,
 *   deduplicatedCount: number,
 *   reconciledMissingCount: number
 * }}
 */
function mergeChunkAnalyses(chunkResults, options = {}) {
  if (!Array.isArray(chunkResults) || chunkResults.length === 0) {
    throw new Error('[PolicyChunker] Cannot merge empty chunkResults.');
  }

  const targetPromptVersion = options.promptVersion || chunkResults[0].analysis.promptVersion || 'v2';
  const totalChunks = options.totalChunks || chunkResults.length;
  const failedChunks = options.failedChunks || 0;

  const rawDataCollection = [];
  const rawDataUsage = [];
  const rawThirdParty = [];
  const rawRights = [];
  const rawConcerning = [];
  const rawTakeaways = [];
  const overviews = [];
  const retentionSummaries = [];
  const auditNotes = [];
  let totalUnsupportedRemoved = 0;

  for (const entry of chunkResults) {
    const { chunkNumber, analysis } = entry;
    if (!analysis) {
      continue;
    }

    if (analysis.summary?.overview) {
      overviews.push(analysis.summary.overview.trim());
    }
    if (Array.isArray(analysis.summary?.keyTakeaways)) {
      for (const tk of analysis.summary.keyTakeaways) {
        if (typeof tk === 'string' && tk.trim()) {
          rawTakeaways.push(tk.trim());
        }
      }
    }

    for (const item of analysis.dataCollection?.items || []) {
      rawDataCollection.push({
        ...item,
        clauseId: scopeClauseId(item.clauseId, chunkNumber)
      });
    }
    for (const p of analysis.dataUsage?.purposes || []) {
      rawDataUsage.push({
        ...p,
        clauseId: scopeClauseId(p.clauseId, chunkNumber)
      });
    }
    for (const d of analysis.thirdPartySharing?.disclosures || []) {
      rawThirdParty.push({
        ...d,
        clauseId: scopeClauseId(d.clauseId, chunkNumber)
      });
    }
    for (const r of analysis.userRightsAndRetention?.rights || []) {
      rawRights.push({
        ...r,
        clauseId: scopeClauseId(r.clauseId, chunkNumber)
      });
    }
    if (
      analysis.userRightsAndRetention?.dataRetentionStatus === 'Specified' &&
      analysis.userRightsAndRetention?.retentionSummary
    ) {
      retentionSummaries.push(analysis.userRightsAndRetention.retentionSummary.trim());
    }
    for (const c of analysis.concerningOrUnclearClauses || []) {
      rawConcerning.push({
        ...c,
        clauseId: scopeClauseId(c.clauseId, chunkNumber)
      });
    }

    if (typeof analysis.verificationAudit?.unsupportedClaimsRemoved === 'number') {
      totalUnsupportedRemoved += analysis.verificationAudit.unsupportedClaimsRemoved;
    }
    for (const note of analysis.verificationAudit?.auditNotes || []) {
      if (typeof note === 'string' && note.trim()) {
        auditNotes.push(note.trim());
      }
    }
  }

  const dcDedupe = deduplicateItems(
    rawDataCollection,
    (x) => x.supportingExcerpt || `${x.category}:${(x.dataTypes || []).join(',')}`
  );
  const duDedupe = deduplicateItems(
    rawDataUsage,
    (x) => x.supportingExcerpt || `${x.purpose}:${x.plainExplanation}`
  );
  const tpDedupe = deduplicateItems(
    rawThirdParty,
    (x) => x.supportingExcerpt || `${x.recipientCategory}:${x.sharedData}`
  );
  const rtDedupe = deduplicateItems(
    rawRights,
    (x) => x.supportingExcerpt || `${x.right}:${x.howToExercise}`
  );
  const ccDedupe = deduplicateItems(
    rawConcerning,
    (x) => x.supportingExcerpt || `${x.topic}:${x.plainExplanation}`
  );

  // Deduplicate takeaways
  const seenTakeaways = new Set();
  const uniqueTakeaways = [];
  let takeawayDupes = 0;
  for (const tk of rawTakeaways) {
    const norm = normalizeForDedupe(tk);
    if (!norm) continue;
    if (seenTakeaways.has(norm)) {
      takeawayDupes += 1;
      continue;
    }
    seenTakeaways.add(norm);
    uniqueTakeaways.push(tk);
  }

  const deduplicatedCount =
    dcDedupe.removedCount +
    duDedupe.removedCount +
    tpDedupe.removedCount +
    rtDedupe.removedCount +
    ccDedupe.removedCount +
    takeawayDupes;

  const uniqueRetentionSummaries = [...new Set(retentionSummaries)];
  const hasRetentionSpecified = uniqueRetentionSummaries.length > 0;

  const partialResult = failedChunks > 0;
  const combinedOverview =
    overviews.length === 1
      ? overviews[0]
      : `Combined analysis across ${chunkResults.length} of ${totalChunks} policy chunks: ${overviews[0] || 'See structured sections below for full details.'}`;

  const merged = {
    promptVersion: targetPromptVersion,
    summary: {
      overview: combinedOverview,
      keyTakeaways:
        uniqueTakeaways.length > 0
          ? uniqueTakeaways.slice(0, 8)
          : ['Policy analyzed across multiple sections; see detailed findings below.']
    },
    dataCollection: {
      status: dcDedupe.unique.length > 0 ? 'Specified' : 'Not specified',
      items: dcDedupe.unique
    },
    dataUsage: {
      status: duDedupe.unique.length > 0 ? 'Specified' : 'Not specified',
      purposes: duDedupe.unique
    },
    thirdPartySharing: {
      status: tpDedupe.unique.length > 0 ? 'Specified' : 'Not specified',
      disclosures: tpDedupe.unique
    },
    userRightsAndRetention: {
      userRightsStatus: rtDedupe.unique.length > 0 ? 'Specified' : 'Not specified',
      dataRetentionStatus: hasRetentionSpecified ? 'Specified' : 'Not specified',
      retentionSummary: hasRetentionSpecified
        ? uniqueRetentionSummaries.join(' ')
        : 'Not specified in the analyzed policy text.',
      rights: rtDedupe.unique
    },
    concerningOrUnclearClauses: ccDedupe.unique,
    missingInformation: [],
    verificationAudit: {
      verificationStatus:
        targetPromptVersion === 'v1'
          ? 'unverified_baseline'
          : targetPromptVersion === 'v2'
          ? 'unverified_candidate'
          : partialResult
          ? 'partially_verified_by_stage4'
          : 'verified_by_stage4',
      verified: targetPromptVersion === 'v3' && !partialResult,
      unsupportedClaimsRemoved: totalUnsupportedRemoved,
      auditNotes: [
        ...new Set([
          ...auditNotes,
          `Merged ${chunkResults.length} of ${totalChunks} chunks (${deduplicatedCount} duplicate entries removed).`,
          ...(partialResult
            ? [`Partial result warning: ${failedChunks} of ${totalChunks} chunks failed after retry.`]
            : [])
        ])
      ]
    }
  };

  const reconciled = reconcileMissingInformation(merged, chunkResults);
  merged.missingInformation = reconciled.missingInformation;

  return {
    analysis: merged,
    deduplicatedCount,
    reconciledMissingCount: reconciled.reconciledRemovedCount
  };
}

/**
 * Builds a bounded grounding context for V3 whole-policy Stage 4 verification
 * so the 8,192-token Ollama context window is respected even for 180,000-char policies.
 *
 * @param {string} cleanPolicyText
 * @param {Object} candidateAnalysis
 * @param {number} [maxContextChars=11000]
 * @returns {string}
 */
function buildWholePolicyGroundingContext(cleanPolicyText, candidateAnalysis, maxContextChars = 11000) {
  if (cleanPolicyText.length <= maxContextChars) {
    return cleanPolicyText;
  }

  const excerpts = new Set();
  const addExcerpt = (ex) => {
    if (typeof ex === 'string' && ex.trim().length > 0) {
      excerpts.add(ex.trim());
    }
  };

  for (const item of candidateAnalysis?.dataCollection?.items || []) addExcerpt(item.supportingExcerpt);
  for (const p of candidateAnalysis?.dataUsage?.purposes || []) addExcerpt(p.supportingExcerpt);
  for (const d of candidateAnalysis?.thirdPartySharing?.disclosures || []) addExcerpt(d.supportingExcerpt);
  for (const r of candidateAnalysis?.userRightsAndRetention?.rights || []) addExcerpt(r.supportingExcerpt);
  for (const c of candidateAnalysis?.concerningOrUnclearClauses || []) addExcerpt(c.supportingExcerpt);

  // Keep only excerpts that actually appear (or closely match) in the source policy
  const verifiedExcerpts = [];
  const lowerPolicy = cleanPolicyText.toLowerCase();
  for (const ex of excerpts) {
    const snippet = ex.slice(0, 60).toLowerCase();
    if (lowerPolicy.includes(snippet)) {
      verifiedExcerpts.push(ex);
    }
  }

  const headerSlice = cleanPolicyText.slice(0, 1500);
  const combined = [
    '[POLICY OPENING]',
    headerSlice,
    '[VERIFIED SOURCE POLICY EXCERPTS FOR WHOLE-POLICY GROUNDING]',
    ...verifiedExcerpts
  ].join('\n\n');

  return combined.slice(0, maxContextChars);
}

module.exports = {
  SHORT_POLICY_MAX_CHARS,
  DEFAULT_CHUNK_TARGET_CHARS,
  DEFAULT_CHUNK_MAX_CHARS,
  DEFAULT_OVERLAP_CHARS,
  MAX_POLICY_CHARS,
  estimateTokens,
  normalizeForDedupe,
  splitPolicyIntoChunks,
  deduplicateItems,
  reconcileMissingInformation,
  mergeChunkAnalyses,
  buildWholePolicyGroundingContext
};
