const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const app = require('../src/app');
const { resetAnalyzeRateLimiter } = require('../src/routes/analyze.routes');
const OllamaProvider = require('../src/services/ai/ollama.provider');
const GeminiProvider = require('../src/services/ai/gemini.provider');
const BaseAIProvider = require('../src/services/ai/provider-interface');
const {
  runPromptAnalysis,
  normalizeV1Output,
  parseAndValidateStageJson
} = require('../src/services/prompt/prompt-runner');
const { stage1ExtractionSchema } = require('../src/services/prompt/schemas');

/**
 * Minimal Mock DOM for testing `extension/content/extractor.js` in Node.js.
 */
function runExtractorInMockDom({ title = 'Privacy Policy', url = 'https://example.com/privacy', htmlText = '', containerTag = 'ARTICLE', hasBody = true }) {
  const makeTextNode = (text) => ({
    nodeType: 3,
    nodeValue: text,
    childNodes: [],
    remove() {}
  });

  const makeClutterNode = (tag) => ({
    nodeType: 1,
    tagName: tag,
    childNodes: [makeTextNode('IGNORE_CLUTTER_NAV_COOKIE_BANNER')],
    removed: false,
    remove() {
      this.removed = true;
    }
  });

  const makeContainer = (tag, textContent) => {
    const navClutter = makeClutterNode('NAV');
    const pNode = {
      nodeType: 1,
      tagName: 'P',
      childNodes: [makeTextNode(textContent)],
      remove() {}
    };
    const element = {
      nodeType: 1,
      tagName: tag,
      get childNodes() {
        return [navClutter, pNode].filter((n) => !n.removed);
      },
      querySelectorAll() {
        return [navClutter];
      },
      cloneNode() {
        return makeContainer(tag, textContent);
      }
    };
    return element;
  };

  const articleEl = makeContainer(containerTag, htmlText);
  const bodyEl = hasBody ? makeContainer('BODY', htmlText) : null;

  const sandbox = {
    Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 },
    window: {
      location: {
        href: url,
        hostname: 'example.com'
      }
    },
    document: {
      title,
      body: bodyEl,
      querySelectorAll(selector) {
        if (selector === 'article' && containerTag === 'ARTICLE') {
          return [articleEl];
        }
        return [];
      }
    }
  };

  const extractorPath = path.resolve(__dirname, '../../extension/content/extractor.js');
  const extractorCode = fs.readFileSync(extractorPath, 'utf8');
  return vm.runInNewContext(extractorCode, sandbox);
}

class MalformedMockProvider extends BaseAIProvider {
  constructor(mode = 'invalid_json') {
    super('ollama', true, 'qwen2.5:3b');
    this.executionEnabled = true;
    this.mode = mode;
  }

  async complete() {
    if (this.mode === 'invalid_json') {
      return {
        provider: 'ollama',
        model: 'qwen2.5:3b',
        text: '{not valid json at all',
        usage: { promptTokens: 10, completionTokens: 5, thoughtsTokens: 0, totalTokens: 15 }
      };
    }
    if (this.mode === 'schema_mismatch') {
      return {
        provider: 'ollama',
        model: 'qwen2.5:3b',
        text: JSON.stringify({ unexpectedField: true }),
        usage: { promptTokens: 10, completionTokens: 5, thoughtsTokens: 0, totalTokens: 15 }
      };
    }
    return {
      provider: 'ollama',
      model: 'qwen2.5:3b',
      text: '',
      usage: { promptTokens: 10, completionTokens: 0, thoughtsTokens: 0, totalTokens: 10 }
    };
  }
}

async function runTests() {
  const tests = [];
  const test = (name, fn) => tests.push({ name, fn });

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
    test('1. [Integration] GET /api/health returns healthy status and Ollama default provider config', async () => {
      const res = await fetch(`${baseUrl}/api/health`);
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.strictEqual(body.success, true);
      assert.strictEqual(body.application, 'PrivacyLens');
      assert.strictEqual(body.status, 'healthy');
      assert.strictEqual(body.defaultProvider, 'ollama');
      assert.strictEqual(body.providersConfigured.ollamaModel, 'qwen2.5:3b');
      assert.strictEqual(body.providersConfigured.ollamaContextLength, 8192);
      // Verify no secret keys are exposed in /api/health
      const rawJson = JSON.stringify(body);
      assert.ok(!rawJson.includes('secrets'));
      assert.ok(!rawJson.includes('geminiApiKey'));
    });

    test('2. [Integration] CORS allows chrome-extension:// origin and blocks untrusted websites', async () => {
      const extRes = await fetch(`${baseUrl}/api/health`, {
        headers: { Origin: 'chrome-extension://abcdefghijklmnop' }
      });
      assert.strictEqual(extRes.status, 200);
      assert.strictEqual(
        extRes.headers.get('access-control-allow-origin'),
        'chrome-extension://abcdefghijklmnop'
      );

      const blockedRes = await fetch(`${baseUrl}/api/health`, {
        headers: { Origin: 'https://evil-tracker.example.com' }
      });
      assert.strictEqual(blockedRes.status, 500);
    });

    test('3. [Integration] POST /api/analyze rejects empty or short policyText (< 40 chars)', async () => {
      resetAnalyzeRateLimiter();
      const res = await fetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          policyText: 'Too short policy.',
          promptVersion: 'v1'
        })
      });
      assert.strictEqual(res.status, 400);
      const body = await res.json();
      assert.strictEqual(body.success, false);
      assert.strictEqual(body.error.code, 'INVALID_REQUEST_BODY');
      assert.ok(body.error.message.includes('at least 40 characters'));
    });

    test('4. [Integration] POST /api/analyze rejects oversized policyText (> 180,000 chars) without silent truncation', async () => {
      resetAnalyzeRateLimiter();
      const oversized = 'A'.repeat(180005);
      const res = await fetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          policyText: oversized,
          promptVersion: 'v1'
        })
      });
      assert.strictEqual(res.status, 400);
      const body = await res.json();
      assert.strictEqual(body.success, false);
      assert.ok(body.error.message.includes('exceeds the maximum allowed length of 180000'));
    });

    test('5. [Integration] POST /api/analyze rejects unsupported promptVersion and unsupported provider', async () => {
      resetAnalyzeRateLimiter();
      const resVer = await fetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          policyText: 'We collect your email address and usage logs to provide the service.',
          promptVersion: 'v99'
        })
      });
      assert.strictEqual(resVer.status, 400);
      const bodyVer = await resVer.json();
      assert.strictEqual(bodyVer.error.code, 'UNSUPPORTED_PROMPT_VERSION');

      const resProv = await fetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          policyText: 'We collect your email address and usage logs to provide the service.',
          promptVersion: 'v1',
          provider: 'invalid_provider'
        })
      });
      assert.strictEqual(resProv.status, 400);
      const bodyProv = await resProv.json();
      assert.strictEqual(bodyProv.error.code, 'UNSUPPORTED_PROVIDER');
    });

    test('6. [Integration] POST /api/analyze rejects malformed JSON request body', async () => {
      resetAnalyzeRateLimiter();
      const res = await fetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"policyText": "unterminated'
      });
      assert.strictEqual(res.status, 400);
      const body = await res.json();
      assert.strictEqual(body.error.code, 'INVALID_JSON_BODY');
    });

    test('7. [Integration] Provider selection: manual Gemini without GEMINI_API_KEY returns 503 PROVIDER_NOT_CONFIGURED', async () => {
      resetAnalyzeRateLimiter();
      const res = await fetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          policyText: 'We collect your email address and device identifiers to provide our cloud workspace service.',
          promptVersion: 'v1',
          provider: 'gemini'
        })
      });
      assert.strictEqual(res.status, 503);
      const body = await res.json();
      assert.strictEqual(body.error.code, 'PROVIDER_NOT_CONFIGURED');
    });

    test('8. [Unit] Provider configuration & security: Ollama enforces localhost-only URLs and never falls back to cloud', async () => {
      assert.throws(
        () => new OllamaProvider({ baseUrl: 'https://remote-server.example.com:11434' }),
        (err) => err.code === 'LOCAL_ONLY_VIOLATION'
      );

      // Verify unreachable Ollama port returns OLLAMA_UNAVAILABLE (503) and does NOT switch to Gemini
      const unreachableOllama = new OllamaProvider({
        baseUrl: 'http://127.0.0.1:65432',
        timeoutMs: 1500
      });
      await assert.rejects(
        () =>
          unreachableOllama.complete({
            userPrompt: 'Analyze this policy.'
          }),
        (err) => err.code === 'OLLAMA_UNAVAILABLE' && err.statusCode === 503
      );

      // Verify GeminiProvider sanitizes API keys from error messages
      const gemini = new GeminiProvider({ apiKey: 'AIzaSyFakeSecretKey1234567890' });
      const sanitized = gemini.sanitizeErrorMessage(
        'Request failed with key=AIzaSyFakeSecretKey1234567890',
        ['AIzaSyFakeSecretKey1234567890']
      );
      assert.ok(!sanitized.includes('AIzaSyFakeSecretKey1234567890'));
      assert.ok(sanitized.includes('[REDACTED'));
    });

    test('9. [Unit] Malformed AI response handling: invalid JSON and schema violation throw structured errors', async () => {
      assert.throws(
        () => parseAndValidateStageJson('{bad json', stage1ExtractionSchema, 'stage1_clause_extraction'),
        (err) => err.code === 'STAGE_JSON_PARSE_ERROR' && err.stage === 'stage1_clause_extraction'
      );

      assert.throws(
        () =>
          parseAndValidateStageJson(
            JSON.stringify({ wrongKey: [] }),
            stage1ExtractionSchema,
            'stage1_clause_extraction'
          ),
        (err) =>
          err.code === 'STAGE_SCHEMA_VALIDATION_ERROR' &&
          Array.isArray(err.validationIssues) &&
          err.validationIssues.length > 0
      );

      await assert.rejects(
        () =>
          runPromptAnalysis({
            policyText: 'We collect your email address and usage logs to provide the service.',
            promptVersion: 'v2',
            provider: new MalformedMockProvider('invalid_json')
          }),
        (err) => err.code === 'STAGE_JSON_PARSE_ERROR'
      );

      await assert.rejects(
        () =>
          runPromptAnalysis({
            policyText: 'We collect your email address and usage logs to provide the service.',
            promptVersion: 'v2',
            provider: new MalformedMockProvider('schema_mismatch')
          }),
        (err) => err.code === 'STAGE_SCHEMA_VALIDATION_ERROR'
      );
    });

    test('10. [Unit] Prompt V1 deterministic normalizer maps sections into unified schema', () => {
      const sampleV1Text = [
        '## What Data the Company Collects',
        '- Collects your email address, full name, and device identifiers ("We collect your full name, email address, and device identifiers").',
        '## How Data Is Used',
        '- Uses your information to synchronize notes across devices.',
        '## Third-Party Sharing',
        '- Shares email addresses with advertising partners.',
        '## User Rights',
        '- You can request account deletion by emailing privacy@example.com.',
        '## Data Retention',
        '- Retains account data while your account remains active.',
        '## Risky or Unclear Clauses',
        '- Mandatory arbitration waives class-action lawsuits.',
        '## Missing Information',
        '- Does not specify exact retention periods for backup logs.'
      ].join('\n');

      const normalized = normalizeV1Output(sampleV1Text);
      assert.strictEqual(normalized.promptVersion, 'v1');
      assert.strictEqual(normalized.verificationAudit.verificationStatus, 'unverified_baseline');
      assert.strictEqual(normalized.verificationAudit.verified, false);
      assert.strictEqual(normalized.dataCollection.status, 'Specified');
      assert.strictEqual(normalized.dataCollection.items.length, 1);
      assert.strictEqual(
        normalized.dataCollection.items[0].supportingExcerpt,
        'We collect your full name, email address, and device identifiers'
      );
      assert.strictEqual(normalized.dataUsage.status, 'Specified');
      assert.strictEqual(normalized.thirdPartySharing.status, 'Specified');
      assert.strictEqual(normalized.userRightsAndRetention.userRightsStatus, 'Specified');
      assert.strictEqual(normalized.userRightsAndRetention.dataRetentionStatus, 'Specified');
      assert.strictEqual(normalized.concerningOrUnclearClauses.length, 1);
      assert.strictEqual(normalized.missingInformation.length, 1);
    });

    test('11. [Unit] Extension content extractor extracts policy text, strips clutter, and handles truncation & insufficient text', () => {
      // Standard policy extraction
      const samplePolicy =
        'Privacy Policy: We collect your personal data including email address and IP address when you use our services. ' +
        'We share information with third-party service providers and retain data for 12 months. You have the right to request deletion.';
      const extracted = runExtractorInMockDom({
        title: 'Example Privacy Policy',
        url: 'https://example.com/privacy',
        htmlText: samplePolicy
      });
      assert.strictEqual(extracted.extractorStatus, 'success');
      assert.strictEqual(extracted.containerUsed, 'article');
      assert.strictEqual(extracted.hasPolicyKeywords, true);
      assert.strictEqual(extracted.wasTruncated, false);
      assert.ok(extracted.extractedText.includes('We collect your personal data'));
      assert.ok(!extracted.extractedText.includes('IGNORE_CLUTTER_NAV_COOKIE_BANNER'));

      // Insufficient text (< 80 chars)
      const shortRes = runExtractorInMockDom({
        htmlText: 'Short page.'
      });
      assert.strictEqual(shortRes.extractorStatus, 'insufficient_text');

      // Oversized text truncation (> 178,000 chars)
      const hugePolicy = ('Section: We collect personal information and cookies. '.repeat(3600)).trim();
      assert.ok(hugePolicy.length > 178000);
      const truncatedRes = runExtractorInMockDom({
        htmlText: hugePolicy
      });
      assert.strictEqual(truncatedRes.extractorStatus, 'success');
      assert.strictEqual(truncatedRes.wasTruncated, true);
      assert.ok(truncatedRes.characterCount <= 178000);
      assert.ok(
        /1,?78,?000-character limit/.test(truncatedRes.message),
        `Unexpected message: ${truncatedRes.message}`
      );
    });

    test('12. [Unit] Extension popup.js uses zero innerHTML assignments (XSS-safe DOM rendering)', () => {
      const popupJsPath = path.resolve(__dirname, '../../extension/popup/popup.js');
      const popupCode = fs.readFileSync(popupJsPath, 'utf8');
      // Strip comments and verify no .innerHTML or insertAdjacentHTML usage exists
      const withoutComments = popupCode
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      assert.ok(!withoutComments.includes('.innerHTML'), 'popup.js must not use innerHTML');
      assert.ok(
        !withoutComments.includes('insertAdjacentHTML'),
        'popup.js must not use insertAdjacentHTML'
      );
    });

    let passed = 0;
    for (const t of tests) {
      await t.fn();
      passed += 1;
      console.log(`PASS: ${t.name}`);
    }
    console.log(`\nBackend & Extractor Test Suite: ${passed}/${tests.length} passed`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

runTests().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
