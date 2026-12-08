import WebSocket from 'ws';

/**
 * Outbound connector allowing PC IDE Master to register with an optional
 * public relay server when mobile client and PC are on separate networks.
 */
export class RelayClient {
  constructor({ onVirtualMessage, onVirtualDisconnect, logger = console } = {}) {
    this.onVirtualMessage = onVirtualMessage;
    this.onVirtualDisconnect = onVirtualDisconnect;
    this.logger = logger;
    this.ws = null;
    this.enabled = false;
    this.config = null;
    this.retryCount = 0;
    this.reconnectTimer = null;
    this.status = 'disabled';
  }

  configure(relayConfig) {
    this.config = relayConfig;
    this.stop();
    if (relayConfig?.enabled && relayConfig.url && relayConfig.nodeId && relayConfig.secret) {
      this.enabled = true;
      this.connect();
    } else {
      this.enabled = false;
      this.status = 'disabled';
    }
  }

  connect() {
    if (!this.enabled || !this.config) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const parsed = this.#parseRelayUrl(this.config.url);
    if (!parsed) {
      this.status = 'error';
      this.logger.warn?.('[relay-client] invalid relay URL; expected ws:// loopback or wss://');
      return;
    }
    const targetUrl = `${parsed.origin}/`;
    this.status = 'connecting';

    const ws = new WebSocket(targetUrl);
    this.ws = ws;

    ws.on('open', () => {
      if (this.ws !== ws) return;
      ws.send(JSON.stringify({
        relayType: 'auth',
        role: 'host',
        nodeId: this.config.nodeId,
        secret: this.config.secret
      }));
    });

    ws.on('message', (raw) => {
      if (this.ws !== ws) return;
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      if (msg.relayType === 'auth_ok' && msg.role === 'host') {
        this.retryCount = 0;
        this.status = 'connected';
        return;
      }
      if (msg.relayType === 'auth_error') {
        this.logger.warn?.(`[relay-client] relay authentication rejected (${msg.code || 'unknown'})`);
        ws.close(4003, 'Relay authentication failed');
        return;
      }
      if (msg.relayType === 'to_host' && msg.clientId) {
        this.onVirtualMessage?.(msg.clientId, msg.payload, (responseStr) => {
          this.sendToClient(msg.clientId, responseStr);
        });
      } else if (msg.relayType === 'client_disconnected' && msg.clientId) {
        this.onVirtualDisconnect?.(msg.clientId);
      }
    });

    ws.on('close', () => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (!this.enabled) {
        this.status = 'disabled';
        return;
      }
      this.status = 'reconnecting';
      const delay = Math.min(30_000, 1000 * 2 ** this.retryCount);
      this.retryCount += 1;
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.connect();
      }, delay);
    });

    ws.on('error', (err) => {
      this.logger.warn?.(`[relay-client] connection error: ${err.message}`);
    });
  }

  #parseRelayUrl(raw) {
    try {
      const url = new URL(String(raw || ''));
      if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
      if (url.pathname !== '/' && url.pathname !== '') return null;
      if (url.protocol === 'ws:' && !this.#isLoopback(url.hostname)) return null;
      return url;
    } catch {
      return null;
    }
  }

  #isLoopback(hostname) {
    const host = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
    return host === 'localhost' || host === '::1' || /^127(?:\.\d{1,3}){3}$/.test(host);
  }

  sendToClient(clientId, payloadStr) {
    if (this.ws && this.ws.readyState === 1) {
      this.ws.send(JSON.stringify({ relayType: 'to_client', clientId, payload: payloadStr }));
    }
  }

  broadcast(payloadStr) {
    if (this.ws && this.ws.readyState === 1) {
      this.ws.send(JSON.stringify({ relayType: 'broadcast', payload: payloadStr }));
    }
  }

  stop() {
    this.enabled = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.status = 'disabled';
  }
}
