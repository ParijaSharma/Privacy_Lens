const assert = require('assert');
const {
  SHORT_POLICY_MAX_CHARS,
  estimateTokens,
  splitPolicyIntoChunks,
  deduplicateItems,
  reconcileMissingInformation,
  mergeChunkAnalyses,
  buildWholePolicyGroundingContext
} = require('../src/services/prompt/policy-chunker');
const { runPromptAnalysis } = require('../src/services/prompt/prompt-runner');
const BaseAIProvider = require('../src/services/ai/provider-interface');

function makeLongPolicy(totalChars = 28000) {
  const sections = [
    'Section 1: Data Collection\nWe collect your email address, username, device identifiers, and IP address when you register an account.\n\n',
    'Section 2: Data Usage\nWe use your information to provide, maintain, and improve our services, personalize content, and prevent fraud.\n\n',
    'Section 3: Third-Party Sharing\nWe share aggregated or personal data with cloud hosting providers, analytics partners, and payment processors.\n\n',
    'Section 4: User Rights & Retention\nYou may request access to, correction of, or deletion of your personal data at any time. We retain account data while your account is active.\n\n'
  ];
  let text = '';
  let i = 0;
  while (text.length < totalChars) {
    text += `Clause ${i + 1}: ` + sections[i % sections.length];
    i += 1;
  }
  return text.slice(0, totalChars);
}

class MockChunkProvider extends BaseAIProvider {
  constructor(options = {}) {
    super('ollama', true, 'qwen2.5:3b');
    this.executionEnabled = true;
    this.failOnCallSubstring = options.failOnCallSubstring || null;
    this.calls = [];
  }

  async complete({ systemPrompt, userPrompt, jsonMode }) {
    this.calls.push({ systemPrompt, userPrompt, jsonMode });

    if (this.failOnCallSubstring && userPrompt.includes(this.failOnCallSubstring)) {
      const err = new Error('Simulated chunk failure');
      err.statusCode = 502;
      throw err;
    }

    // Stage 4 (Whole-policy verification)
    if (userPrompt.includes('<CANDIDATE_ANALYSIS_JSON>')) {
      return {
        provider: 'ollama',
        model: 'qwen2.5:3b',
        text: JSON.stringify({
          promptVersion: 'v3',
          summary: {
            overview: 'Verified summary across the full policy.',
            keyTakeaways: ['Collects email address and IP address for account registration.']
          },
          dataCollection: {
            status: 'Specified',
            items: [
              {
                clauseId: 'C1-CL01',
                category: 'Account & Device Data',
                dataTypes: ['email address', 'IP address'],
                purpose: 'Account registration and security',
                supportingExcerpt: 'We collect your email address, username, device identifiers, and IP address.'
              }
            ]
          },
          dataUsage: {
            status: 'Specified',
            purposes: [
              {
                clauseId: 'C1-CL01',
                purpose: 'Service Operation',
                plainExplanation: 'Used to run and improve the service.',
                supportingExcerpt: 'We use your information to provide, maintain, and improve our services.'
              }
            ]
          },
          thirdPartySharing: { status: 'Not specified', disclosures: [] },
          userRightsAndRetention: {
            userRightsStatus: 'Not specified',
            dataRetentionStatus: 'Not specified',
            retentionSummary: 'Not specified in the analyzed policy.',
            rights: []
          },
          concerningOrUnclearClauses: [],
          missingInformation: [
            {
              topic: 'Third-Party Sharing',
              status: 'Not specified',
              explanation: 'Not specified across the policy.'
            }
          ],
          verificationAudit: {
            verificationStatus: 'verified_by_stage4',
            verified: true,
            unsupportedClaimsRemoved: 0,
            auditNotes: ['Verified against policy excerpts.']
          }
        }),
        usage: { promptTokens: 200, completionTokens: 110, thoughtsTokens: 0, totalTokens: 310 }
      };
    }

    // Stage 3
    if (userPrompt.includes('"collectedDataAndPurposes"') && !userPrompt.includes('"extractedClauses"')) {
      return {
        provider: 'ollama',
        model: 'qwen2.5:3b',
        text: JSON.stringify({
          promptVersion: 'v2',
          summary: {
            overview: 'The policy describes account data collection and service operation purposes.',
            keyTakeaways: ['Collects email address and IP address for account registration.']
          },
          dataCollection: {
            status: 'Specified',
            items: [
              {
                clauseId: 'CL01',
                category: 'Account & Device Data',
                dataTypes: ['email address', 'IP address'],
                purpose: 'Account registration and security',
                supportingExcerpt: 'We collect your email address, username, device identifiers, and IP address.'
              }
            ]
          },
          dataUsage: {
            status: 'Specified',
            purposes: [
              {
                clauseId: 'CL01',
                purpose: 'Service Operation',
                plainExplanation: 'Used to run and improve the service.',
                supportingExcerpt: 'We use your information to provide, maintain, and improve our services.'
              }
            ]
          },
          thirdPartySharing: { status: 'Not specified', disclosures: [] },
          userRightsAndRetention: {
            userRightsStatus: 'Not specified',
            dataRetentionStatus: 'Not specified',
            retentionSummary: 'Not specified in this section.',
            rights: []
          },
          concerningOrUnclearClauses: [],
          missingInformation: [
            {
              topic: 'Third-Party Sharing',
              status: 'Not specified',
              explanation: 'Not mentioned in this chunk.'
            }
          ],
          verificationAudit: {
            verificationStatus: 'unverified_candidate',
            verified: false,
            unsupportedClaimsRemoved: 0,
            auditNotes: ['Unverified Stage 3 candidate.']
          }
        }),
        usage: { promptTokens: 130, completionTokens: 90, thoughtsTokens: 0, totalTokens: 220 }
      };
    }

    // Stage 2
    if (!userPrompt.includes('<UNTRUSTED_POLICY_TEXT>') && userPrompt.includes('"extractedClauses"')) {
      return {
        provider: 'ollama',
        model: 'qwen2.5:3b',
        text: JSON.stringify({
          collectedDataAndPurposes: {
            status: 'Specified',
            items: [
              {
                clauseId: 'CL01',
                category: 'Account & Device Data',
                dataTypes: ['email address', 'IP address'],
                statedPurpose: 'Account registration and security',
                supportingExcerpt: 'We collect your email address, username, device identifiers, and IP address.'
              }
            ]
          },
          dataUsagePurposes: {
            status: 'Specified',
            purposes: [
              {
                clauseId: 'CL01',
                purpose: 'Service Operation',
                details: 'Provide and improve services.',
                supportingExcerpt: 'We use your information to provide, maintain, and improve our services.'
              }
            ]
          },
          thirdPartySharing: { status: 'Not specified', disclosures: [] },
          userRightsAndRetention: {
            userRightsStatus: 'Not specified',
            dataRetentionStatus: 'Not specified',
            retentionDetails: 'Not specified in this section.',
            rights: []
          },
          notableOrConcerningClauses: [],
          missingTopics: [
            { topic: 'Third-Party Sharing', groundedExplanation: 'Not mentioned in this chunk.' }
          ]
        }),
        usage: { promptTokens: 120, completionTokens: 80, thoughtsTokens: 0, totalTokens: 200 }
      };
    }

    // Stage 1
    return {
      provider: 'ollama',
      model: 'qwen2.5:3b',
      text: JSON.stringify({
        extractedClauses: [
          {
            clauseId: 'CL01',
            sectionHeading: 'Data Collection',
            categories: ['DATA_COLLECTION', 'DATA_USAGE'],
            verbatimExcerpt: 'We collect your email address, username, device identifiers, and IP address.'
          }
        ],
        unmentionedCategories: ['THIRD_PARTY_SHARING']
      }),
      usage: { promptTokens: 100, completionTokens: 50, thoughtsTokens: 0, totalTokens: 150 }
    };
  }
}

async function runTests() {
  const tests = [];
  const test = (name, fn) => tests.push({ name, fn });

  test('1. estimateTokens computes ~4 chars per token', () => {
    assert.strictEqual(estimateTokens(''), 0);
    assert.strictEqual(estimateTokens('abcd'), 1);
    assert.strictEqual(estimateTokens('a'.repeat(12000)), 3000);
  });

  test('2. Short-policy fast path returns 1 chunk without splitting', () => {
    const shortText = 'We collect your email address. '.repeat(100);
    assert.ok(shortText.length <= SHORT_POLICY_MAX_CHARS);
    const plan = splitPolicyIntoChunks(shortText);
    assert.strictEqual(plan.needsChunking, false);
    assert.strictEqual(plan.chunks.length, 1);
    assert.strictEqual(plan.chunks[0].hasOverlapPrefix, false);
  });

  test('3. Long policy splits into multiple bounded chunks', () => {
    const longText = makeLongPolicy(28000);
    const plan = splitPolicyIntoChunks(longText);
    assert.strictEqual(plan.needsChunking, true);
    assert.ok(plan.chunks.length >= 3);
    for (const c of plan.chunks) {
      assert.ok(c.charLength <= 12000, `Chunk ${c.chunkNumber} exceeded 12000 chars: ${c.charLength}`);
    }
  });

  test('4. Subsequent chunks include boundary overlap prefix', () => {
    const longText = makeLongPolicy(25000);
    const plan = splitPolicyIntoChunks(longText);
    assert.strictEqual(plan.chunks[0].hasOverlapPrefix, false);
    assert.strictEqual(plan.chunks[1].hasOverlapPrefix, true);
  });

  test('5. deduplicateItems removes duplicate findings across chunks', () => {
    const items = [
      { supportingExcerpt: 'We collect your email address.' },
      { supportingExcerpt: 'We collect your EMAIL address!' },
      { supportingExcerpt: 'We collect device identifiers.' }
    ];
    const { unique, removedCount } = deduplicateItems(items, (x) => x.supportingExcerpt);
    assert.strictEqual(unique.length, 2);
    assert.strictEqual(removedCount, 1);
  });

  test('6. reconcileMissingInformation removes false missing markers found in other chunks', () => {
    const merged = {
      dataCollection: { status: 'Specified', items: [{ clauseId: 'C1-CL01' }] },
      dataUsage: { status: 'Specified', purposes: [{ clauseId: 'C1-CL01' }] },
      thirdPartySharing: { status: 'Specified', disclosures: [{ clauseId: 'C2-CL01' }] },
      userRightsAndRetention: {
        userRightsStatus: 'Not specified',
        dataRetentionStatus: 'Not specified',
        rights: []
      }
    };
    const chunkResults = [
      {
        chunkNumber: 1,
        analysis: {
          missingInformation: [
            { topic: 'Third-Party Sharing', status: 'Not specified', explanation: 'Missing in chunk 1.' },
            { topic: 'Data Retention', status: 'Not specified', explanation: 'Not specified.' }
          ]
        }
      }
    ];
    const res = reconcileMissingInformation(merged, chunkResults);
    assert.strictEqual(res.reconciledRemovedCount, 1);
    assert.strictEqual(res.missingInformation.length, 1);
    assert.strictEqual(res.missingInformation[0].topic, 'Data Retention');
  });

  test('7. buildWholePolicyGroundingContext bounds output to maxContextChars', () => {
    const longText = makeLongPolicy(35000);
    const candidate = {
      dataCollection: {
        items: [{ supportingExcerpt: 'We collect your email address, username, device identifiers, and IP address' }]
      }
    };
    const ctx = buildWholePolicyGroundingContext(longText, candidate, 5000);
    assert.ok(ctx.length <= 5000);
    assert.ok(ctx.includes('We collect your email address'));
  });

  test('8. [Mocked LLM] Short-policy V3 fast path runs 4 calls and chunked=false', async () => {
    const provider = new MockChunkProvider();
    const res = await runPromptAnalysis({
      policyText: 'We collect your email address, username, device identifiers, and IP address to operate the service.',
      promptVersion: 'v3',
      provider
    });
    assert.strictEqual(res.chunking.chunked, false);
    assert.strictEqual(res.modelCallCount, 4);
    assert.strictEqual(res.analysis.verificationAudit.verified, true);
  });

  test('9. [Mocked LLM] Multi-chunk V2 runs per-chunk Stages 1-3 and merges with deduplication', async () => {
    const provider = new MockChunkProvider();
    const longText = makeLongPolicy(24000);
    const res = await runPromptAnalysis({
      policyText: longText,
      promptVersion: 'v2',
      provider
    });
    assert.strictEqual(res.chunking.chunked, true);
    assert.ok(res.chunking.totalChunks >= 2);
    assert.ok(res.chunking.deduplicatedCount >= 1);
    assert.strictEqual(res.analysis.verificationAudit.verificationStatus, 'unverified_candidate');
    assert.strictEqual(res.analysis.verificationAudit.verified, false);
  });

  test('10. [Mocked LLM] Multi-chunk V3 runs whole-policy Stage 4 verification', async () => {
    const provider = new MockChunkProvider();
    const longText = makeLongPolicy(24000);
    const progressEvents = [];
    const res = await runPromptAnalysis({
      policyText: longText,
      promptVersion: 'v3',
      provider,
      onProgress: (p) => progressEvents.push(p)
    });
    assert.strictEqual(res.chunking.chunked, true);
    assert.strictEqual(res.analysis.verificationAudit.verificationStatus, 'verified_by_stage4');
    assert.strictEqual(res.analysis.verificationAudit.verified, true);
    assert.ok(progressEvents.some((e) => e.phase === 'chunking'));
    assert.ok(progressEvents.some((e) => e.phase === 'verifying'));
    assert.ok(progressEvents.some((e) => e.phase === 'completed'));
  });

  test('11. [Mocked LLM] Partial-result safeguard preserves completed chunks when one chunk fails', async () => {
    const longText = makeLongPolicy(24000);
    const uniqueMarker = 'UNIQUE_FAIL_MARKER_CHUNK2';
    const injected = longText.slice(0, 14000) + ` ${uniqueMarker} ` + longText.slice(14000);
    const provider = new MockChunkProvider({ failOnCallSubstring: uniqueMarker });
    const res = await runPromptAnalysis({
      policyText: injected,
      promptVersion: 'v2',
      provider,
      options: { maxChunkRetries: 1 }
    });
    assert.strictEqual(res.chunking.chunked, true);
    assert.strictEqual(res.chunking.partialResult, true);
    assert.ok(res.chunking.failedChunks >= 1);
    assert.ok(res.chunking.completedChunks >= 1);
    assert.ok(typeof res.chunking.warning === 'string' && res.chunking.warning.includes('Partial result'));
  });

  test('12. [Mocked LLM] Partial V3 result is never marked as fully verified (verified=false)', async () => {
    const longText = makeLongPolicy(24000);
    const uniqueMarker = 'UNIQUE_FAIL_MARKER_V3_CHUNK2';
    const injected = longText.slice(0, 14000) + ` ${uniqueMarker} ` + longText.slice(14000);
    const provider = new MockChunkProvider({ failOnCallSubstring: uniqueMarker });
    const res = await runPromptAnalysis({
      policyText: injected,
      promptVersion: 'v3',
      provider,
      options: { maxChunkRetries: 1 }
    });
    assert.strictEqual(res.chunking.chunked, true);
    assert.strictEqual(res.chunking.partialResult, true);
    assert.strictEqual(res.analysis.verificationAudit.verified, false);
    assert.strictEqual(
      res.analysis.verificationAudit.verificationStatus,
      'partially_verified_by_stage4'
    );
  });

  let passed = 0;
  for (const t of tests) {
    await t.fn();
    passed += 1;
    console.log(`PASS: ${t.name}`);
  }
  console.log(`\nPolicy Chunker Test Suite: ${passed}/${tests.length} passed`);
}

runTests().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
