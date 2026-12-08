import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startPcIdePlatform } from '../pc-ide/src/index.js';
import {
  formatAttachmentsPromptBlock,
  loadVisionImagesFromAttachments,
  normalizeAttachmentsForDispatch
} from '../pc-ide/src/core/attachment-store.js';
import { buildCodexExecArgs } from '../pc-ide/src/core/codex-cli-runner.js';
import { invokeThirdPartyLlm } from '../pc-ide/src/core/llm-client.js';

const TEST_SID = `verify-att-${Date.now()}`;
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-attachment-test-'));
const dataDir = path.join(tempRoot, 'data');
const workspaceRoot = path.join(tempRoot, 'workspace');
const DATA_ATTACHMENTS_DIR = path.join(dataDir, 'attachments');
let BASE = '';
let platform = null;

async function waitForHealth(retries = 20) {
  for (let i = 0; i < retries; i += 1) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return await r.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('PC IDE health check did not come ready');
}

async function main() {
  fs.mkdirSync(workspaceRoot, { recursive: true });
  platform = await startPcIdePlatform({
    dataDir,
    configOverrides: {
      host: '127.0.0.1',
      port: 0,
      loopbackHttpPort: 0,
      workspaceRoot,
      relay: { enabled: false }
    }
  });
  BASE = `http://127.0.0.1:${platform.ports.loopbackHttpPort}`;
  const health = await waitForHealth();
  assert.equal(health.ok, true, 'health.ok should be true');

  // 1. Live upload PNG image, UTF-8 Markdown file, and binary PDF
  const pngBytes = Buffer.from(
    '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f80f000101010018dd8d210000000049454e44ae426082',
    'hex'
  );
  const upImgResp = await fetch(
    `${BASE}/api/attachments/upload?sessionId=${encodeURIComponent(TEST_SID)}&name=${encodeURIComponent('截图测试.png')}&mime=${encodeURIComponent('image/png')}`,
    { method: 'POST', body: pngBytes }
  );
  assert.equal(upImgResp.status, 200);
  const upImg = await upImgResp.json();
  assert.equal(upImg.ok, true);
  assert.equal(upImg.attachment.kind, 'image');
  assert.equal(upImg.attachment.size, pngBytes.length);

  const mdBytes = Buffer.from('# 设计需求\n请优化输入体验并支持多模态附件。\n', 'utf8');
  const upTextResp = await fetch(
    `${BASE}/api/attachments/upload?sessionId=${encodeURIComponent(TEST_SID)}&name=${encodeURIComponent('notes.md')}&mime=${encodeURIComponent('text/markdown')}`,
    { method: 'POST', body: mdBytes }
  );
  assert.equal(upTextResp.status, 200);
  const upText = await upTextResp.json();
  assert.equal(upText.attachment.kind, 'text');
  assert.match(upText.attachment.textExcerpt, /设计需求/);

  const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n', 'utf8');
  const upPdfResp = await fetch(
    `${BASE}/api/attachments/upload?sessionId=${encodeURIComponent(TEST_SID)}&name=${encodeURIComponent('spec.pdf')}&mime=${encodeURIComponent('application/pdf')}`,
    { method: 'POST', body: pdfBytes }
  );
  assert.equal(upPdfResp.status, 200);
  const upPdf = await upPdfResp.json();
  assert.equal(upPdf.attachment.kind, 'file');

  // 2. Live GET /api/attachments/raw + path traversal guard
  const rawImgResp = await fetch(`${BASE}${upImg.attachment.previewUrl}`);
  assert.equal(rawImgResp.status, 200);
  const rawBuf = Buffer.from(await rawImgResp.arrayBuffer());
  assert.equal(Buffer.compare(rawBuf, pngBytes), 0, 'downloaded image bytes must match uploaded');

  const traversalResp = await fetch(`${BASE}/api/attachments/raw?sessionId=${encodeURIComponent(TEST_SID)}&file=${encodeURIComponent('../evil.txt')}`);
  assert.equal(traversalResp.status, 404, 'path traversal must be rejected');

  // 3. Dispatch normalization (reject forged absPath) & prompt formatting & vision image load
  const normalized = normalizeAttachmentsForDispatch(
    [
      { ...upImg.attachment, absPath: 'C:\\Windows\\System32\\drivers\\etc\\hosts' },
      upText.attachment,
      upPdf.attachment,
      { id: 'att-fake', sessionId: TEST_SID, storedName: '../escape.txt', name: 'escape.txt' }
    ],
    { attachmentsDir: DATA_ATTACHMENTS_DIR }
  );
  assert.equal(normalized.length, 3, 'invalid path-traversal attachment must be dropped');
  assert.equal(
    normalized[0].absPath.startsWith(DATA_ATTACHMENTS_DIR),
    true,
    'server must recompute absPath under attachmentsDir and ignore forged client absPath'
  );

  const visionImages = loadVisionImagesFromAttachments(normalized);
  assert.equal(visionImages.length, 1);
  assert.equal(visionImages[0].mimeType, 'image/png');
  assert.equal(visionImages[0].base64, pngBytes.toString('base64'));

  const promptBlock = formatAttachmentsPromptBlock(normalized);
  assert.match(promptBlock, /\[用户附带附件\]/);
  assert.match(promptBlock, /notes\.md/);
  assert.match(promptBlock, /设计需求/);
  assert.match(promptBlock, /spec\.pdf/);

  // 4. invokeThirdPartyLlm multimodal image_url payload + automatic HTTP 400 fallback
  const recordedBodies = [];
  const mockFetch = async (_url, opts) => {
    const parsed = JSON.parse(opts.body);
    recordedBodies.push(parsed);
    if (recordedBodies.length === 1) {
      return {
        ok: false,
        status: 400,
        async text() {
          return JSON.stringify({ error: { message: 'unknown variant `image_url`, expected a text string' } });
        }
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Map([['content-type', 'application/json']]),
      body: null,
      async json() {
        return {
          choices: [{ message: { content: '已收到附件路径并完成文本降级回复' } }],
          usage: { prompt_tokens: 12, completion_tokens: 8 }
        };
      }
    };
  };

  const llmRes = await invokeThirdPartyLlm({
    baseUrl: 'https://mock.example.com',
    apiKey: 'sk-test',
    model: 'deepseek-chat',
    apiProtocol: 'openai_chat',
    systemPrompt: 'sys',
    prompt: '看看这张图',
    images: visionImages,
    fetchImpl: mockFetch
  });
  assert.equal(recordedBodies.length, 2, 'should try multimodal first and fallback to text-only once');
  const firstUserMsg = recordedBodies[0].messages.find((m) => m.role === 'user');
  assert.equal(Array.isArray(firstUserMsg.content), true);
  assert.equal(firstUserMsg.content[1].type, 'image_url');
  const secondUserMsg = recordedBodies[1].messages.find((m) => m.role === 'user');
  assert.equal(typeof secondUserMsg.content, 'string');
  assert.match(secondUserMsg.content, /不支持直接图像多模态输入/);
  assert.match(llmRes.content, /文本降级回复/);

  // 5. buildCodexExecArgs includes -i <imagePath>
  const codexArgs = buildCodexExecArgs({
    prompt: 'inspect ui',
    imagePaths: [normalized[0].absPath],
    useStdin: true
  });
  const iIdx = codexArgs.indexOf('-i');
  assert.notEqual(iIdx, -1, 'codex args must include -i flag for image attachments');
  assert.equal(codexArgs[iIdx + 1], normalized[0].absPath);

  console.log('[PASS] verify-composer-attachments.mjs: HTTP upload/raw, traversal block, normalization, multimodal + fallback, codex -i');
}

try {
  await main();
} finally {
  await platform?.shutdown().catch(() => {});
  fs.rmSync(path.join(DATA_ATTACHMENTS_DIR, TEST_SID), { recursive: true, force: true });
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
