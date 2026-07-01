/*!
 * Multipayer — tiny 2-player relay client for browser games.
 *
 * Connects to a multipayer_server.py relay. The relay assigns each client a
 * slot (0 = first to connect, 1 = second) and forwards every JSON message to
 * the other client. By convention slot 0 is the "host" (authoritative game
 * state) and slot 1 is the "guest" (sends action intents, receives state
 * snapshots).
 *
 * The library knows nothing about your game state structure — it just moves
 * JSON between two browsers. You decide what to send and how to redact hidden
 * info (opponent's hand, etc.) before calling sendState().
 *
 * Works as a classic <script> (exposes window.Multipayer) or as an ES module.
 *
 * MIT License — (c) Nikita Kosachev
 */
(function (root, factory) {
  if (typeof define === 'function' && define.amd) define([], factory);
  else if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Multipayer = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Protocol message types (exchanged with the relay).
  const PT = {
    SLOT: 'slot',         // relay → client: your slot number
    READY: 'ready',       // relay → both clients: both players connected
    PEER_LEFT: 'peer_left',
    ERROR: 'error',
    STATE: 'state',       // host → guest: full state snapshot
    ACTION: 'action',     // guest → host: { action, payload }
  };

  /**
   * Deep clone a JSON-serializable value (no functions/Date/symbols).
   * Use this to clone your state before redacting opponent-only fields.
   */
  function clone(obj) {
    return obj === undefined ? undefined : JSON.parse(JSON.stringify(obj));
  }

  /**
   * Walk a clone and replace every item in arrays found at `paths` with
   * `replacement`. `paths` is an array of dot/bracket strings like
   * "players[0].hand". Convenient for redacting the host's hidden fields
   * before sending state to the guest. Returns the passed-in object.
   *
   * Example:
   *   redact(s, ['players[0].hand'], () => ({back:true}))
   */
  function redact(obj, paths, replacement) {
    paths.forEach(p => {
      const parts = parsePath(p);
      let node = obj;
      for (let i = 0; i < parts.length - 1; i++) node = node[parts[i]];
      const last = parts[parts.length - 1];
      const arr = node[last];
      if (Array.isArray(arr)) node[last] = arr.map(() => replacement());
    });
    return obj;
  }

  function parsePath(p) {
    // "a.b[0].c" → ['a','b','0','c']
    const out = [];
    const re = /([^.\[\]]+)|\[(\d+)\]/g;
    let m;
    while ((m = re.exec(p)) !== null) out.push(m[1] != null ? m[1] : m[2]);
    return out;
  }

  class Multipayer {
    /**
     * @param {Object} handlers
     * @param {(slot:number)=>void} [handlers.onReady]    both players connected; slot 0 = host, 1 = guest
     * @param {(state:any)=>void}    [handlers.onState]   guest receives a state snapshot
     * @param {(action:string,payload:any)=>void} [handlers.onAction] host receives an action intent
     * @param {()=>void}             [handlers.onPeerLeft]
     * @param {(msg:string,kind?:string)=>void} [handlers.onStatus] connection lifecycle updates (kind: 'info'|'wait'|'err')
     * @param {(err:string)=>void}   [handlers.onError]
     * @param {()=>void}             [handlers.onClose]
     */
    constructor(handlers = {}) {
      this.handlers = handlers;
      this.ws = null;
      this.url = null;
      this.slot = null;       // 0 or 1
      this.isHost = null;     // slot === 0
      this.ready = false;     // both players connected
      this.connected = false;
    }

    /** Open the WebSocket connection to the relay. */
    connect(url) {
      this.url = url;
      this._status('Подключение к ' + url + '…', 'wait');
      try {
        this.ws = new WebSocket(url);
      } catch (e) {
        this._status('Ошибка: ' + e.message, 'err');
        if (this.handlers.onError) this.handlers.onError(e.message);
        return;
      }
      this.ws.onopen = () => {
        this.connected = true;
        this._status('Подключено. Ожидание второго игрока…', 'wait');
      };
      this.ws.onmessage = (ev) => {
        let msg;
        try { msg = JSON.parse(ev.data); } catch (e) { return; }
        this._dispatch(msg);
      };
      this.ws.onerror = () => {
        this._status('Ошибка соединения. Проверьте адрес и порт.', 'err');
        if (this.handlers.onError) this.handlers.onError('socket error');
      };
      this.ws.onclose = () => {
        const wasReady = this.ready;
        this.connected = false;
        this._status('Соединение закрыто', 'err');
        if (this.handlers.onClose) this.handlers.onClose(wasReady);
      };
    }

    /** Generic send — delivers a JSON message to the other client via the relay. */
    send(msg) {
      if (!this.ws || this.ws.readyState !== 1) return false;
      this.ws.send(JSON.stringify(msg));
      return true;
    }

    /** Host → guest: ship a (redacted) state snapshot. */
    sendState(state) { return this.send({ type: PT.STATE, state }); }

    /** Guest → host: send an action intent. */
    sendAction(action, payload) {
      return this.send({ type: PT.ACTION, action, payload: payload || {} });
    }

    close() {
      if (this.ws) { try { this.ws.close(); } catch (e) {} this.ws = null; }
    }

    _status(msg, kind) {
      if (this.handlers.onStatus) this.handlers.onStatus(msg, kind || 'info');
    }

    _dispatch(msg) {
      switch (msg.type) {
        case PT.SLOT:
          this.slot = msg.slot;
          this.isHost = (this.slot === 0);
          this._status('Вы — ' + (this.isHost ? 'хост (игрок 1)' : 'гость (игрок 2)') + '. Ждём соперника…', 'wait');
          break;
        case PT.READY:
          this.ready = true;
          this._status('Игра началась!', 'info');
          if (this.handlers.onReady) this.handlers.onReady(this.slot);
          break;
        case PT.PEER_LEFT:
          this.ready = false;
          this._status('Соперник отключился', 'err');
          if (this.handlers.onPeerLeft) this.handlers.onPeerLeft();
          break;
        case PT.ERROR:
          this._status('Сервер: ' + (msg.msg || 'ошибка'), 'err');
          if (this.handlers.onError) this.handlers.onError(msg.msg || 'server error');
          break;
        case PT.STATE:
          if (this.handlers.onState) this.handlers.onState(msg.state);
          break;
        case PT.ACTION:
          if (this.handlers.onAction) this.handlers.onAction(msg.action, msg.payload);
          break;
        default:
          // forward unknown types to a generic handler if provided
          if (this.handlers.onMessage) this.handlers.onMessage(msg);
      }
    }
  }

  return { Multipayer, clone, redact, PT };
});
