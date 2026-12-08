import assert from 'node:assert/strict';
import { StreamRenderScheduler } from '../mobile-web/js/stream-scheduler.js';

let lastRendered = '';
const scheduler = new StreamRenderScheduler({
  batchMs: 25,
  onFlush: (text) => {
    lastRendered = text;
  }
});

const chunks = [];
for (let i = 0; i < 200; i += 1) {
  const token = `[${i}]`;
  chunks.push(token);
  scheduler.push(token);
}

await new Promise((r) => setTimeout(r, 80));

const metrics = scheduler.getMetrics();
const expected = chunks.join('');
assert.equal(lastRendered, expected, 'Coalesced output must preserve every character');
assert.equal(metrics.incomingChunks, 200);
assert.ok(metrics.renderFrames <= 10, `Expected <= 10 render frames, got ${metrics.renderFrames}`);
assert.ok(metrics.coalesceRatio >= 0.9, `Expected coalesceRatio >= 0.9, got ${metrics.coalesceRatio}`);

console.log(
  `[PASS] stream-scheduler.test.js: incoming=${metrics.incomingChunks}, renderFrames=${metrics.renderFrames}, coalesceRatio=${metrics.coalesceRatio}`
);
