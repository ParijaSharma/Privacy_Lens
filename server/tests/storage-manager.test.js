const assert = require('assert');

function createMockChromeStorage(options = {}) {
  const store = {};
  let failOnceWithQuota = Boolean(options.failOnceWithQuota);
  global.chrome = {
    runtime: { lastError: null },
    storage: {
      local: {
        get(keys, cb) {
          const result = {};
          for (const k of keys) {
            if (Object.prototype.hasOwnProperty.call(store, k)) {
              result[k] = store[k];
            }
          }
          cb(result);
        },
        set(items, cb) {
          if (failOnceWithQuota) {
            failOnceWithQuota = false;
            global.chrome.runtime.lastError = { message: 'QUOTA_BYTES quota exceeded' };
            cb();
            global.chrome.runtime.lastError = null;
            return;
          }
          Object.assign(store, items);
          cb();
        }
      }
    }
  };
  return store;
}

function makeSampleResponse(overrides = {}) {
  return {
    promptVersion: 'v3',
    provider: 'ollama',
    model: 'qwen2.5:3b',
    verificationStatus: 'verified_by_stage4',
    verified: true,
    durationMs: 4200,
    stageCount: 4,
    tokenUsage: { promptTokens: 100, completionTokens: 50, thoughtsTokens: 0, totalTokens: 150 },
    stages: [{ stageNumber: 1, stageName: 'stage1_clause_extraction' }],
    chunking: null,
    analysis: {
      promptVersion: 'v3',
      summary: { overview: 'Sample privacy summary.', keyTakeaways: ['Collects email.'] },
      verificationAudit: {
        verificationStatus: 'verified_by_stage4',
        verified: true,
        unsupportedClaimsRemoved: 0,
        auditNotes: ['Verified.']
      }
    },
    ...overrides
  };
}

async function runTests() {
  createMockChromeStorage();
  const storage = require('../../extension/popup/storage-manager');

  const tests = [];
  const test = (name, fn) => tests.push({ name, fn });

  test('1. normalizeUrlKey strips tracking params, fragments, and trailing slash', () => {
    const normalized = storage.normalizeUrlKey(
      'https://Example.com/privacy/?utm_source=test&fbclid=123&lang=en#section2'
    );
    assert.strictEqual(normalized, 'https://example.com/privacy?lang=en');
  });

  test('2. saveCompletedAnalysis stores valid payload', async () => {
    createMockChromeStorage();
    const res = await storage.saveCompletedAnalysis({
      responseData: makeSampleResponse(),
      pageMetadata: { title: 'Example Privacy', url: 'https://example.com/privacy' }
    });
    assert.strictEqual(res.saved, true);
    assert.strictEqual(res.historyCount, 1);
  });

  test('3. getLatestAnalysisForUrl restores matching URL entry', async () => {
    const found = await storage.getLatestAnalysisForUrl('https://example.com/privacy/?utm_medium=email');
    assert.ok(found);
    assert.strictEqual(found.pageTitle, 'Example Privacy');
  });

  test('4. getLatestAnalysisForUrl returns null for unanalyzed URL', async () => {
    const found = await storage.getLatestAnalysisForUrl('https://other-site.org/terms');
    assert.strictEqual(found, null);
  });

  test('5. Deduplicates identical (normalizedUrlKey, promptVersion, provider)', async () => {
    await storage.saveCompletedAnalysis({
      responseData: makeSampleResponse(),
      pageMetadata: { title: 'Example Privacy Updated', url: 'https://example.com/privacy' }
    });
    const hist = await storage.getAnalysisHistory();
    assert.strictEqual(hist.length, 1);
    assert.strictEqual(hist[0].pageTitle, 'Example Privacy Updated');
  });

  test('6. Keeps distinct prompt versions for same URL separate', async () => {
    await storage.saveCompletedAnalysis({
      responseData: makeSampleResponse({
        promptVersion: 'v2',
        verificationStatus: 'unverified_candidate',
        verified: false,
        analysis: {
          promptVersion: 'v2',
          summary: { overview: 'V2 summary', keyTakeaways: ['Item'] },
          verificationAudit: {
            verificationStatus: 'unverified_candidate',
            verified: false,
            unsupportedClaimsRemoved: 0,
            auditNotes: []
          }
        }
      }),
      pageMetadata: { title: 'Example Privacy', url: 'https://example.com/privacy' }
    });
    const hist = await storage.getAnalysisHistory();
    assert.strictEqual(hist.length, 2);
  });

  test('7. Persists chunking metadata in history entries', async () => {
    const chunkMeta = {
      chunked: true,
      totalChunks: 5,
      completedChunks: 5,
      failedChunks: 0,
      failedChunkIndices: [],
      partialResult: false,
      deduplicatedCount: 3,
      reconciledMissingCount: 2,
      warning: null
    };
    const res = await storage.saveCompletedAnalysis({
      responseData: makeSampleResponse({ chunking: chunkMeta }),
      pageMetadata: { title: 'Discord Privacy', url: 'https://discord.com/privacy' }
    });
    assert.strictEqual(res.saved, true);
    assert.deepStrictEqual(res.entry.chunking, chunkMeta);
  });

  test('8. Enforces MAX_HISTORY_ENTRIES (20) cap', async () => {
    createMockChromeStorage();
    for (let i = 0; i < 25; i += 1) {
      await storage.saveCompletedAnalysis({
        responseData: makeSampleResponse(),
        pageMetadata: { title: `Site ${i}`, url: `https://site${i}.com/privacy` }
      });
    }
    const hist = await storage.getAnalysisHistory();
    assert.strictEqual(hist.length, storage.MAX_HISTORY_ENTRIES);
    assert.strictEqual(hist[0].pageTitle, 'Site 24');
  });

  test('9. Refuses to save incomplete analysis payload', async () => {
    const res = await storage.saveCompletedAnalysis({
      responseData: { analysis: {} },
      pageMetadata: { title: 'Broken', url: 'https://broken.com' }
    });
    assert.strictEqual(res.saved, false);
  });

  test('10. deleteHistoryEntry removes specific entry', async () => {
    const histBefore = await storage.getAnalysisHistory();
    const targetId = histBefore[0].entryId;
    await storage.deleteHistoryEntry(targetId);
    const after = await storage.getAnalysisHistory();
    assert.strictEqual(after.length, histBefore.length - 1);
    assert.ok(!after.some((e) => e.entryId === targetId));
  });

  test('11. clearAllHistory empties history', async () => {
    await storage.clearAllHistory();
    const hist = await storage.getAnalysisHistory();
    assert.strictEqual(hist.length, 0);
  });

  test('12. Quota error triggers oldest-entry pruning and retry', async () => {
    createMockChromeStorage();
    for (let i = 0; i < 6; i += 1) {
      await storage.saveCompletedAnalysis({
        responseData: makeSampleResponse(),
        pageMetadata: { title: `QSite ${i}`, url: `https://qsite${i}.com/privacy` }
      });
    }
    // Simulate quota error on next save by wrapping chrome.storage.local.set once
    const origSet = global.chrome.storage.local.set;
    let failedOnce = false;
    global.chrome.storage.local.set = (items, cb) => {
      if (!failedOnce) {
        failedOnce = true;
        global.chrome.runtime.lastError = { message: 'QUOTA_BYTES quota exceeded' };
        cb();
        global.chrome.runtime.lastError = null;
        return;
      }
      origSet(items, cb);
    };
    const res = await storage.saveCompletedAnalysis({
      responseData: makeSampleResponse(),
      pageMetadata: { title: 'QSite Latest', url: 'https://qsite-latest.com/privacy' }
    });
    assert.strictEqual(res.saved, true);
    assert.strictEqual(res.quotaRecovered, true);
  });

  test('13. setRuntimeState and getRuntimeState persist session status', async () => {
    createMockChromeStorage();
    await storage.setRuntimeState({ status: 'in_progress', promptVersion: 'v3', pageUrl: 'https://a.com' });
    const state = await storage.getRuntimeState();
    assert.strictEqual(state.status, 'in_progress');
    assert.strictEqual(state.promptVersion, 'v3');
  });

  test('14. setRuntimeState resets runtime state to idle', async () => {
    await storage.setRuntimeState({ status: 'idle', promptVersion: null });
    const state = await storage.getRuntimeState();
    assert.strictEqual(state.status, 'idle');
  });

  let passed = 0;
  for (const t of tests) {
    await t.fn();
    passed += 1;
    console.log(`PASS: ${t.name}`);
  }
  console.log(`\nStorage Manager Test Suite: ${passed}/${tests.length} passed`);
}

runTests().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
