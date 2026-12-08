import { ACTIONS, ENVELOPE_TYPES, createRequest } from '../shared/protocol.js';

/**
 * Unified Bridge abstracting Android Native Java JSBridge (window.DshAndroid)
 * vs Browser WebSocket fallback (when testing mobile UI at /mobile/).
 */
class MobileBridge {
  constructor() {
    this.isNative = Boolean(window.DshAndroid);
    this.eventHandlers = new Set();
    this.stateHandlers = new Set();
    this.pendingRpc = new Map();
    this.reqCounter = 0;
    this.ws = null;
    this.connected = false;
    this.activeNode = null;
    this.lastSeq = 0;
    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this.manualDisconnect = false;

    window.__dshNativeBridge = {
      onEvent: (jsonStr) => {
        try {
          const msg = JSON.parse(jsonStr);
          if (!msg || typeof msg !== 'object') return;
          if (typeof msg.seq === 'number') this.lastSeq = Math.max(this.lastSeq, msg.seq);
          for (const fn of this.eventHandlers) fn(msg);
        } catch {
          // ignore malformed native event
        }
      },
      onConnectionState: (jsonStr) => {
        try {
          const info = JSON.parse(jsonStr);
          if (!info || typeof info !== 'object') return;
          this.connected = Boolean(info.connected);
          for (const fn of this.stateHandlers) fn(info);
        } catch {
          // ignore malformed native state
        }
      }
    };
  }

  #rejectAllPending(reason) {
    for (const [id, entry] of [...this.pendingRpc.entries()]) {
      this.pendingRpc.delete(id);
      try {
        entry.reject(new Error(reason || 'WebSocket 连接已关闭'));
      } catch {}
    }
  }

  onEvent(fn) {
    this.eventHandlers.add(fn);
    return () => this.eventHandlers.delete(fn);
  }

  onConnectionState(fn) {
    this.stateHandlers.add(fn);
    return () => this.stateHandlers.delete(fn);
  }

  #emitState(info) {
    this.connected = Boolean(info.connected);
    for (const fn of this.stateHandlers) fn(info);
  }

  // --- Auth ---
  async login(username, password) {
    if (this.isNative) {
      return JSON.parse(window.DshAndroid.loginUser(username, password));
    }
    const users = JSON.parse(localStorage.getItem('dsh_web_users') || '{"admin":"admin123"}');
    if (users[username] && users[username] === password) {
      localStorage.setItem('dsh_web_session', username);
      return { ok: true, username };
    }
    return { ok: false, error: '用户名或密码错误（默认 admin / admin123）' };
  }

  async register(username, password) {
    if (this.isNative) {
      return JSON.parse(window.DshAndroid.registerUser(username, password));
    }
    const users = JSON.parse(localStorage.getItem('dsh_web_users') || '{"admin":"admin123"}');
    if (users[username]) return { ok: false, error: '账号已存在' };
    users[username] = password;
    localStorage.setItem('dsh_web_users', JSON.stringify(users));
    return { ok: true, username };
  }

  async getSavedNodes() {
    if (this.isNative) {
      return JSON.parse(window.DshAndroid.listNodes());
    }
    const list = JSON.parse(localStorage.getItem('dsh_web_nodes') || '[]');
    if (list.length === 0) {
      try {
        const res = await fetch('/api/local-bootstrap');
        if (res.ok) {
          const info = await res.json();
          const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
          const starter = {
            id: info.nodeId || 'local-pc-ide',
            name: info.nodeName || '本地 PC IDE 总控台',
            wsUrl: `${proto}//${location.host}/ws`,
            relayUrl: info.relay?.url || '',
            certFingerprint: info.certFingerprint || '',
            token: info.accessToken || '',
            useRelay: false
          };
          list.push(starter);
          localStorage.setItem('dsh_web_nodes', JSON.stringify(list));
        }
      } catch {
        // ignore if not served from loopback
      }
    }
    return list;
  }

  async saveNode(node) {
    if (this.isNative) {
      return JSON.parse(window.DshAndroid.saveNode(JSON.stringify(node)));
    }
    const list = JSON.parse(localStorage.getItem('dsh_web_nodes') || '[]');
    const id = node.id || `node-${Date.now()}`;
    const item = { ...node, id };
    const idx = list.findIndex((n) => n.id === id);
    if (idx >= 0) list[idx] = item;
    else list.push(item);
    localStorage.setItem('dsh_web_nodes', JSON.stringify(list));
    return item;
  }

  async deleteNode(nodeId) {
    if (this.isNative) {
      return JSON.parse(window.DshAndroid.deleteNode(nodeId));
    }
    const list = JSON.parse(localStorage.getItem('dsh_web_nodes') || '[]').filter((n) => n.id !== nodeId);
    localStorage.setItem('dsh_web_nodes', JSON.stringify(list));
    return { ok: true };
  }

  async connectNode(node) {
    this.activeNode = node;
    this.manualDisconnect = false;
    if (this.isNative) {
      return JSON.parse(window.DshAndroid.connectNode(node.id));
    }
    return this.#connectBrowserWs(node);
  }

  async disconnectNode() {
    this.manualDisconnect = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.#rejectAllPending('已主动断开连接');
    if (this.isNative) {
      return JSON.parse(window.DshAndroid.disconnectNode());
    }
    const oldWs = this.ws;
    this.ws = null;
    if (oldWs) {
      oldWs.onopen = oldWs.onmessage = oldWs.onclose = oldWs.onerror = null;
      try {
        oldWs.close();
      } catch {}
    }
    this.#emitState({ connected: false, status: 'disconnected', rttMs: 0 });
    return { ok: true };
  }

  #connectBrowserWs(node) {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      const prev = this.ws;
      this.ws = null;
      prev.onopen = prev.onmessage = prev.onclose = prev.onerror = null;
      try {
        prev.close();
      } catch {}
    }
    this.#rejectAllPending('正在重新建立连接');
    return new Promise((resolve, reject) => {
      const relayNodeId = node.relayNodeId || node.id;
      const relayMode = Boolean(node.useRelay && node.relayUrl);
      const relayClientId = `mobile-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
      const targetUrl = relayMode
        ? `${node.relayUrl.replace(/\/+$/, '')}/`
        : node.wsUrl;

      this.#emitState({ connected: false, status: 'connecting', nodeName: node.name });
      const ws = new WebSocket(targetUrl);
      this.ws = ws;
      let settled = false;
      let opened = false;

      ws.onopen = () => {
        if (this.ws !== ws) return;
        opened = true;
        if (relayMode) {
          ws.send(JSON.stringify({
            relayType: 'auth',
            role: 'client',
            nodeId: relayNodeId,
            clientId: relayClientId,
            secret: node.relaySecret || ''
          }));
          return;
        }
        ws.send(JSON.stringify({ type: ENVELOPE_TYPES.AUTH, token: node.token, clientKind: 'mobile-web' }));
      };

      ws.onmessage = async (ev) => {
        if (this.ws !== ws) return;
        let msg;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
        if (!msg || typeof msg !== 'object') return;
        if (relayMode && msg.relayType === 'auth_ok' && msg.role === 'client') {
          ws.send(JSON.stringify({ type: ENVELOPE_TYPES.AUTH, token: node.token, clientKind: 'mobile-web' }));
          return;
        }
        if (relayMode && msg.relayType === 'auth_error') {
          this.manualDisconnect = true;
          const error = `公网中继认证失败 (${msg.code || 'unknown'})`;
          this.#emitState({ connected: false, status: 'auth_failed', error });
          if (!settled) {
            settled = true;
            reject(new Error(error));
          }
          ws.close(4003, 'Relay authentication failed');
          return;
        }
        if (msg.type === ENVELOPE_TYPES.AUTH_OK) {
          this.reconnectAttempts = 0;
          this.#emitState({ connected: true, status: 'connected', nodeName: node.name, rttMs: 2 });
          if (this.lastSeq > 0 && msg.latestEventSeq > this.lastSeq) {
            try {
              const syncRes = await this.rpc(ACTIONS.CONNECTION_SYNC_SINCE, { lastSeq: this.lastSeq });
              for (const missed of syncRes.events || []) {
                this.lastSeq = Math.max(this.lastSeq, missed.seq || 0);
                for (const fn of this.eventHandlers) fn(missed);
              }
            } catch {
              // ignore sync failure
            }
          } else {
            this.lastSeq = msg.latestEventSeq || this.lastSeq;
          }
          if (!settled) {
            settled = true;
            resolve({ ok: true });
          }
          return;
        }
        if (msg.type === ENVELOPE_TYPES.AUTH_ERR) {
          this.manualDisconnect = true;
          this.#emitState({ connected: false, status: 'auth_failed', error: msg.message });
          if (!settled) {
            settled = true;
            reject(new Error(msg.message));
          }
          return;
        }
        if (msg.type === ENVELOPE_TYPES.RES && msg.id && this.pendingRpc.has(msg.id)) {
          const p = this.pendingRpc.get(msg.id);
          this.pendingRpc.delete(msg.id);
          if (msg.ok) p.resolve(msg.data);
          else p.reject(new Error(msg.error?.message || 'RPC Error'));
          return;
        }
        if (msg.type === ENVELOPE_TYPES.EVENT) {
          if (typeof msg.seq === 'number') this.lastSeq = Math.max(this.lastSeq, msg.seq);
          for (const fn of this.eventHandlers) fn(msg);
        }
      };

      ws.onclose = () => {
        if (this.ws !== ws) return;
        this.ws = null;
        const isWssTlsHandshakeFail = !opened && targetUrl.startsWith('wss://');
        const closeHint = isWssTlsHandshakeFail
          ? 'WSS 加密握手失败（常见原因：浏览器尚未信任自签名 TLS 证书）。请先在新标签页打开对应 https://.../api/health 点击「高级 → 继续前往」信任证书；本机调试请改用 ws://127.0.0.1:9440/ws'
          : 'WebSocket 连接关闭';
        this.#rejectAllPending(closeHint);
        if (!settled) {
          settled = true;
          reject(new Error(closeHint));
        }
        if (isWssTlsHandshakeFail && this.reconnectAttempts >= 1) {
          this.manualDisconnect = true;
          this.#emitState({ connected: false, status: 'tls_error', error: closeHint, nodeName: node.name });
          return;
        }
        this.#emitState({
          connected: false,
          status: isWssTlsHandshakeFail ? 'tls_error' : 'disconnected',
          error: isWssTlsHandshakeFail ? closeHint : undefined,
          nodeName: node.name
        });
        if (!this.manualDisconnect && this.activeNode) {
          const delayMs = Math.min(30_000, 1000 * 2 ** this.reconnectAttempts);
          this.reconnectAttempts += 1;
          this.#emitState({
            connected: false,
            status: 'reconnecting',
            retryInSec: Math.round(delayMs / 1000),
            nodeName: node.name
          });
          if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
          this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this.#connectBrowserWs(this.activeNode).catch(() => {});
          }, delayMs);
        }
      };
    });
  }

  rpc(action, payload = {}) {
    if (this.isNative) {
      return new Promise((resolve, reject) => {
        const reqId = `m-${++this.reqCounter}`;
        const timer = setTimeout(() => {
          this.pendingRpc.delete(reqId);
          reject(new Error(`请求超时: ${action}`));
        }, 20_000);
        window.__dshNativeRpcDone = window.__dshNativeRpcDone || ((id, resJson) => {
          const h = this.pendingRpc.get(id);
          if (!h) return;
          this.pendingRpc.delete(id);
          try {
            const parsed = JSON.parse(resJson);
            if (parsed.ok) h.resolve(parsed.data);
            else h.reject(new Error(parsed.error?.message || parsed.error || 'Native RPC Error'));
          } catch (err) {
            h.reject(new Error(`原生桥响应解析失败: ${err.message}`));
          }
        });
        this.pendingRpc.set(reqId, {
          resolve: (d) => {
            clearTimeout(timer);
            resolve(d);
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          }
        });
        window.DshAndroid.sendRpcAsync(reqId, action, JSON.stringify(payload));
      });
    }

    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== 1) {
        reject(new Error('未连接 PC IDE 节点，当前仅可查看本地缓存'));
        return;
      }
      const id = `m-${++this.reqCounter}`;
      const timer = setTimeout(() => {
        this.pendingRpc.delete(id);
        reject(new Error(`请求超时: ${action}`));
      }, 15_000);
      this.pendingRpc.set(id, {
        resolve: (d) => {
          clearTimeout(timer);
          resolve(d);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        }
      });
      this.ws.send(JSON.stringify(createRequest(id, action, payload)));
    });
  }
}

export const bridge = new MobileBridge();
