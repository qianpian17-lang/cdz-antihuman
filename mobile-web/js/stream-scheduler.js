/**
 * StreamRenderScheduler coalesces high-frequency streaming text chunks into
 * bounded UI frame updates (using requestAnimationFrame when in browser/WebView,
 * or setTimeout fallback in headless Node test environments).
 */
export class StreamRenderScheduler {
  constructor({ onFlush, batchMs = 36, scheduleFrame = null, cancelFrame = null } = {}) {
    this.onFlush = onFlush;
    this.batchMs = batchMs;
    this.scheduleFrame =
      scheduleFrame ||
      (typeof globalThis.requestAnimationFrame === 'function'
        ? (cb) => globalThis.requestAnimationFrame(cb)
        : (cb) => setTimeout(cb, this.batchMs));
    this.cancelFrame =
      cancelFrame ||
      (typeof globalThis.cancelAnimationFrame === 'function'
        ? (id) => globalThis.cancelAnimationFrame(id)
        : (id) => clearTimeout(id));

    this.buffer = '';
    this.dirty = false;
    this.pendingHandle = null;
    this.incomingChunks = 0;
    this.renderFrames = 0;
  }

  push(delta) {
    if (!delta) return;
    this.buffer += delta;
    this.incomingChunks += 1;
    this.dirty = true;
    if (!this.pendingHandle) {
      this.pendingHandle = this.scheduleFrame(() => {
        this.pendingHandle = null;
        this.flush();
      });
    }
  }

  flush() {
    if (!this.dirty) return;
    this.dirty = false;
    this.renderFrames += 1;
    this.onFlush?.(this.buffer, this.getMetrics());
  }

  reset(initialText = '') {
    if (this.pendingHandle) {
      this.cancelFrame(this.pendingHandle);
      this.pendingHandle = null;
    }
    this.buffer = initialText;
    this.dirty = false;
  }

  getMetrics() {
    const ratio =
      this.incomingChunks > 0
        ? Number((1 - this.renderFrames / this.incomingChunks).toFixed(3))
        : 0;
    return {
      incomingChunks: this.incomingChunks,
      renderFrames: this.renderFrames,
      coalesceRatio: Math.max(0, ratio)
    };
  }
}
