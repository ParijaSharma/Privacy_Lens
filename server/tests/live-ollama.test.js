const assert = require('assert');
const fs = require('fs');
const path = require('path');
const app = require('../src/app');
const { resetAnalyzeRateLimiter } = require('../src/routes/analyze.routes');

const synthPolicyPath = path.resolve(
  __dirname,
  '../../evaluation/test-cases/synthetic-policy.json'
);
const synthPolicyData = JSON.parse(fs.readFileSync(synthPolicyPath, 'utf8'));
const shortPolicyText = synthPolicyData.policyText;

// Build a ~13,500-char policy (> 12,000-char short-policy threshold -> 2 chunks)
// by combining distinct sections so chunk 1 has data collection/usage and chunk 2 has sharing/rights
const longPolicyText = [
  'NOVANOTE CLOUD WORKSPACE — MASTER PRIVACY POLICY & TERMS OF SERVICE',
  '',
  'SECTION 1: PERSONAL INFORMATION COLLECTION & TELEMETRY',
  shortPolicyText,
  '',
  'SECTION 2: EXTENDED WORKSPACE & ENTERPRISE COLLABORATION DISCLOSURES',
  (
    'When enterprise or academic teams collaborate in shared NovaNote workspaces, we collect workspace audit logs, ' +
    'document revision timestamps, collaborator email addresses, and session security tokens to maintain workspace integrity ' +
    'and provide real-time synchronization across browser and desktop clients. '
  ).repeat(35),
  '',
  'SECTION 3: ADDITIONAL DATA RETENTION & INTERNATIONAL TRANSFER PROVISIONS',
  (
    'Account profile records and workspace notes are retained for the duration of your active subscription plus 30 days ' +
    'following account cancellation to allow recovery from accidental deletion, after which workspace notes are purged from active storage. ' +
    'Users may exercise their access, export, and deletion rights at any time by contacting privacy-requests@novanote.example. '
  ).repeat(15)
].join('\n');

async function runLiveOllamaTests() {
  let server;
  let baseUrl;

  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });

  try {
    console.log(`[Live Ollama Test] Express backend started at ${baseUrl}`);

    // 1. Live Health Check
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.strictEqual(healthRes.status, 200);
    const healthData = await healthRes.json();
    assert.strictEqual(healthData.success, true);
    assert.strictEqual(healthData.ollama.reachable, true, 'Local Ollama must be reachable');
    assert.strictEqual(
      healthData.ollama.modelInstalled,
      true,
      'qwen2.5:3b must be installed in local Ollama'
    );
    console.log(
      `PASS: 1. [Live Ollama] GET /api/health confirms reachable=true, modelInstalled=true (${healthData.ollama.defaultModel}, num_ctx=${healthData.ollama.contextLength})`
    );

    // 2. Live Prompt V1 (Short Policy Fast Path)
    resetAnalyzeRateLimiter();
    const v1Res = await fetch(`${baseUrl}/api/analyze`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'chrome-extension://privacylenslivecheck'
      },
      body: JSON.stringify({
        policyText: shortPolicyText,
        promptVersion: 'v1',
        provider: 'ollama',
        pageMetadata: {
          title: 'NovaNote Privacy Policy (SYNTH-001)',
          url: 'https://novanote.example/privacy'
        }
      })
    });
    assert.strictEqual(v1Res.status, 200);
    const v1Body = await v1Res.json();
    assert.strictEqual(v1Body.success, true);
    assert.strictEqual(v1Body.data.promptVersion, 'v1');
    assert.strictEqual(v1Body.data.provider, 'ollama');
    assert.strictEqual(v1Body.data.stageCount, 1);
    assert.strictEqual(v1Body.data.verificationStatus, 'unverified_baseline');
    assert.strictEqual(v1Body.data.verified, false);
    assert.strictEqual(v1Body.data.chunking.chunked, false);
    assert.ok(typeof v1Body.data.rawText === 'string' && v1Body.data.rawText.length > 40);
    console.log(
      `PASS: 2. [Live Ollama] POST /api/analyze Prompt V1 short policy (${v1Body.data.durationMs}ms, tokens=${v1Body.data.tokenUsage.totalTokens})`
    );

    // 3. Live Prompt V2 (3-Stage Chained Pipeline, Short Policy Fast Path)
    const v2Res = await fetch(`${baseUrl}/api/analyze`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'chrome-extension://privacylenslivecheck'
      },
      body: JSON.stringify({
        policyText: shortPolicyText,
        promptVersion: 'v2',
        provider: 'ollama',
        pageMetadata: {
          title: 'NovaNote Privacy Policy (SYNTH-001)',
          url: 'https://novanote.example/privacy'
        }
      })
    });
    assert.strictEqual(v2Res.status, 200);
    const v2Body = await v2Res.json();
    assert.strictEqual(v2Body.success, true);
    assert.strictEqual(v2Body.data.promptVersion, 'v2');
    assert.strictEqual(v2Body.data.stageCount, 3);
    assert.strictEqual(v2Body.data.verificationStatus, 'unverified_candidate');
    assert.strictEqual(v2Body.data.verified, false);
    assert.strictEqual(v2Body.data.chunking.chunked, false);
    assert.ok(v2Body.data.analysis.dataCollection.items.length > 0);
    assert.ok(v2Body.data.analysis.dataUsage.purposes.length > 0);
    console.log(
      `PASS: 3. [Live Ollama] POST /api/analyze Prompt V2 3-stage chained short policy (${v2Body.data.durationMs}ms, calls=${v2Body.data.stageCount}, tokens=${v2Body.data.tokenUsage.totalTokens})`
    );

    // 4. Live Prompt V3 (4-Stage Verified Pipeline, Short Policy Fast Path)
    const v3ReqId = 'live-v3-short-test';
    const v3Res = await fetch(`${baseUrl}/api/analyze`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'chrome-extension://privacylenslivecheck'
      },
      body: JSON.stringify({
        policyText: shortPolicyText,
        promptVersion: 'v3',
        provider: 'ollama',
        requestId: v3ReqId,
        pageMetadata: {
          title: 'NovaNote Privacy Policy (SYNTH-001)',
          url: 'https://novanote.example/privacy'
        }
      })
    });
    assert.strictEqual(v3Res.status, 200);
    const v3Body = await v3Res.json();
    assert.strictEqual(v3Body.success, true);
    assert.strictEqual(v3Body.data.promptVersion, 'v3');
    assert.strictEqual(v3Body.data.stageCount, 4);
    assert.strictEqual(v3Body.data.verificationStatus, 'verified_by_stage4');
    assert.strictEqual(v3Body.data.verified, true);
    assert.strictEqual(v3Body.data.chunking.chunked, false);
    assert.ok(v3Body.data.analysis.summary.overview.length > 20);
    assert.ok(v3Body.data.analysis.dataCollection.items.length > 0);

    // Verify progress endpoint recorded completion for requestId
    const progRes = await fetch(`${baseUrl}/api/analyze/progress/${v3ReqId}`);
    assert.strictEqual(progRes.status, 200);
    const progBody = await progRes.json();
    assert.strictEqual(progBody.data.phase, 'completed');
    console.log(
      `PASS: 4. [Live Ollama] POST /api/analyze Prompt V3 4-stage verified short policy (${v3Body.data.durationMs}ms, calls=${v3Body.data.stageCount}, tokens=${v3Body.data.tokenUsage.totalTokens})`
    );

    // 5. Live Long-Policy Multi-Chunk Analysis (> 12,000 chars -> 2 chunks)
    assert.ok(
      longPolicyText.length > 12500,
      `Expected longPolicyText > 12500 chars, got ${longPolicyText.length}`
    );
    const longReqId = 'live-long-policy-test';
    const longRes = await fetch(`${baseUrl}/api/analyze`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'chrome-extension://privacylenslivecheck'
      },
      body: JSON.stringify({
        policyText: longPolicyText,
        promptVersion: 'v1',
        provider: 'ollama',
        requestId: longReqId,
        pageMetadata: {
          title: 'NovaNote Extended Enterprise Policy (Multi-Chunk)',
          url: 'https://novanote.example/enterprise-privacy'
        }
      })
    });
    assert.strictEqual(longRes.status, 200);
    const longBody = await longRes.json();
    assert.strictEqual(longBody.success, true);
    assert.strictEqual(longBody.data.chunking.chunked, true);
    assert.strictEqual(longBody.data.chunking.totalChunks, 2);
    assert.strictEqual(longBody.data.chunking.completedChunks, 2);
    assert.strictEqual(longBody.data.chunking.failedChunks, 0);
    assert.strictEqual(longBody.data.chunking.partialResult, false);
    console.log(
      `PASS: 5. [Live Ollama] POST /api/analyze Long-Policy Multi-Chunk (${longPolicyText.length} chars -> ${longBody.data.chunking.totalChunks} chunks, ${longBody.data.durationMs}ms)`
    );

    console.log('\nLive Ollama Integration Suite: 5/5 passed');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

runLiveOllamaTests().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
