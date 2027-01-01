/* Bingo Virtual fora do Muse: canal gratuito (MQTT) + criptografia.
   A jogadora gera as cartelas; nome/telefone/cartelas vão CIFRADOS e só o
   anfitrião (dono da chave privada) consegue ler. */
(function (global) {
  'use strict';
  var BROKERS = [
    'wss://broker.emqx.io:8084/mqtt',
    'wss://broker.hivemq.com:8884/mqtt'
  ];
  var LETRAS = ['B', 'I', 'N', 'G', 'O'];
  var CORES = { B: '#2563eb', I: '#dc2626', N: '#16a34a', G: '#f59e0b', O: '#9333ea' };

  function letraDoNumero(n) { return LETRAS[Math.min(4, Math.floor((n - 1) / 15))]; }
  function b64(buf) {
    var bytes = new Uint8Array(buf), s = '';
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s);
  }
  function unb64(s) {
    var bin = atob(s), bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
  }
  function aleatorio(n) {
    var a = new Uint8Array(n); crypto.getRandomValues(a);
    return Array.prototype.map.call(a, function (x) { return ('0' + x.toString(16)).slice(-2); }).join('');
  }
  function codigoCartela() {
    var chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789', out = '';
    var a = new Uint8Array(6); crypto.getRandomValues(a);
    for (var i = 0; i < 6; i++) out += chars[a[i] % chars.length];
    return out;
  }
  function gerarCartela() {
    var cols = [];
    for (var c = 0; c < 5; c++) {
      var nums = [];
      while (nums.length < 5) {
        var n = c * 15 + 1 + Math.floor(Math.random() * 15);
        if (nums.indexOf(n) < 0) nums.push(n);
      }
      cols.push(nums);
    }
    cols[2][2] = 0; // centro livre
    return { code: codigoCartela(), cols: cols };
  }
  function linhasDaCartela(card) {
    var linhas = [], r, c;
    for (r = 0; r < 5; r++) linhas.push([0, 1, 2, 3, 4].map(function (cc) { return card.cols[cc][r]; }));
    for (c = 0; c < 5; c++) linhas.push(card.cols[c].slice());
    linhas.push([0, 1, 2, 3, 4].map(function (i) { return card.cols[i][i]; }));
    linhas.push([0, 1, 2, 3, 4].map(function (i) { return card.cols[i][4 - i]; }));
    return linhas;
  }
  function faltamNaCartela(card, drawnSet, mode) {
    if (mode === 'cheia') {
      var total = 0;
      card.cols.forEach(function (col) {
        col.forEach(function (n) { if (n && !drawnSet[n]) total++; });
      });
      return total;
    }
    var melhor = 99;
    linhasDaCartela(card).forEach(function (linha) {
      var f = 0;
      linha.forEach(function (n) { if (n && !drawnSet[n]) f++; });
      if (f < melhor) melhor = f;
    });
    return melhor;
  }

  /* ---------- criptografia ---------- */
  async function cifrarCadastro(obj, encPublicJwk) {
    var hostPub = await crypto.subtle.importKey('jwk', encPublicJwk,
      { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    var eph = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey']);
    var aes = await crypto.subtle.deriveKey(
      { name: 'ECDH', public: hostPub }, eph.privateKey,
      { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
    var iv = crypto.getRandomValues(new Uint8Array(12));
    var ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, aes,
      new TextEncoder().encode(JSON.stringify(obj)));
    return JSON.stringify({
      v: 1,
      epk: await crypto.subtle.exportKey('jwk', eph.publicKey),
      iv: b64(iv.buffer), ct: b64(ct)
    });
  }
  async function decifrarCadastro(texto, encPrivateJwk) {
    var env = JSON.parse(texto);
    var priv = await crypto.subtle.importKey('jwk', encPrivateJwk,
      { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveKey']);
    var epk = await crypto.subtle.importKey('jwk', env.epk,
      { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    var aes = await crypto.subtle.deriveKey(
      { name: 'ECDH', public: epk }, priv,
      { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
    var pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(unb64(env.iv)) }, aes, unb64(env.ct));
    return JSON.parse(new TextDecoder().decode(pt));
  }
  async function assinarEstado(obj, sigPrivateJwk) {
    var key = await crypto.subtle.importKey('jwk', sigPrivateJwk,
      { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
    var data = new TextEncoder().encode(JSON.stringify(obj));
    var sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, data);
    return JSON.stringify({ data: obj, sig: b64(sig) });
  }
  async function verificarEstado(texto, sigPublicJwk) {
    var env = JSON.parse(texto);
    var key = await crypto.subtle.importKey('jwk', sigPublicJwk,
      { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    var data = new TextEncoder().encode(JSON.stringify(env.data));
    var ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, unb64(env.sig), data);
    if (!ok) throw new Error('assinatura invalida');
    return env.data;
  }

  /* ---------- MQTT mínimo sobre WebSocket ---------- */
  function encVarint(n) {
    var out = [];
    do { var b = n % 128; n = Math.floor(n / 128); if (n > 0) b |= 128; out.push(b); } while (n > 0);
    return out;
  }
  function encStr(s) {
    var bytes = new TextEncoder().encode(s);
    return [Math.floor(bytes.length / 256), bytes.length % 256].concat(Array.prototype.slice.call(bytes));
  }
  function packet(typeFlags, body) {
    return new Uint8Array([typeFlags].concat(encVarint(body.length), body));
  }

  function MqttClient(url, onMessage, onStatus) {
    this.url = url; this.onMessage = onMessage; this.onStatus = onStatus;
    this.ws = null; this.connected = false; this.subs = [];
    this.pending = {}; this.nextId = 1; this.queue = [];
    this.closed = false; this.retryMs = 1000;
  }
  MqttClient.prototype.connect = function () {
    var self = this;
    try { this.ws = new WebSocket(this.url, 'mqtt'); } catch (e) { this.scheduleReconnect(); return; }
    this.ws.binaryType = 'arraybuffer';
    this.ws.onopen = function () {
      var clientId = 'wnbingo-' + aleatorio(6);
      var body = encStr('MQTT').concat([4, 2, 0, 60], encStr(clientId));
      self.ws.send(packet(0x10, body));
    };
    this.ws.onmessage = function (ev) { self.handle(new Uint8Array(ev.data)); };
    this.ws.onclose = function () {
      self.connected = false; self.onStatus(false);
      if (!self.closed) self.scheduleReconnect();
    };
    this.ws.onerror = function () { try { self.ws.close(); } catch (e) {} };
  };
  MqttClient.prototype.scheduleReconnect = function () {
    var self = this;
    setTimeout(function () { if (!self.closed) self.connect(); }, this.retryMs);
    this.retryMs = Math.min(15000, this.retryMs * 2);
  };
  MqttClient.prototype.handle = function (data) {
    var offset = 0;
    while (offset < data.length) {
      var typeFlags = data[offset++];
      var mult = 1, len = 0, b;
      do { b = data[offset++]; len += (b & 127) * mult; mult *= 128; } while (b & 128);
      var body = data.slice(offset, offset + len); offset += len;
      var type = typeFlags >> 4;
      if (type === 2) { // CONNACK
        this.connected = true; this.retryMs = 1000; this.onStatus(true);
        var self = this;
        this.subs.forEach(function (t) { self.sendSubscribe(t); });
        var q = this.queue; this.queue = [];
        q.forEach(function (item) { self.publishNow(item.topic, item.payload, item.retain, item.resolve, item.reject); });
        clearInterval(this.pingTimer);
        this.pingTimer = setInterval(function () {
          if (self.connected) { try { self.ws.send(packet(0xc0, [])); } catch (e) {} }
        }, 30000);
      } else if (type === 3) { // PUBLISH
        var qos = (typeFlags >> 1) & 3;
        var tlen = body[0] * 256 + body[1];
        var topic = new TextDecoder().decode(body.slice(2, 2 + tlen));
        var pos = 2 + tlen, pid = null;
        if (qos > 0) { pid = body[pos] * 256 + body[pos + 1]; pos += 2; }
        var payload = new TextDecoder().decode(body.slice(pos));
        if (qos === 1 && pid !== null) {
          try { this.ws.send(packet(0x40, [Math.floor(pid / 256), pid % 256])); } catch (e) {}
        }
        this.onMessage(topic, payload);
      } else if (type === 4) { // PUBACK
        var id = body[0] * 256 + body[1];
        if (this.pending[id]) { this.pending[id](); delete this.pending[id]; }
      }
    }
  };
  MqttClient.prototype.sendSubscribe = function (topic) {
    var id = this.nextId = (this.nextId % 60000) + 1;
    var body = [Math.floor(id / 256), id % 256].concat(encStr(topic), [1]);
    try { this.ws.send(packet(0x82, body)); } catch (e) {}
  };
  MqttClient.prototype.subscribe = function (topic) {
    if (this.subs.indexOf(topic) < 0) this.subs.push(topic);
    if (this.connected) this.sendSubscribe(topic);
  };
  MqttClient.prototype.publishNow = function (topic, payload, retain, resolve, reject) {
    var id = this.nextId = (this.nextId % 60000) + 1;
    var self = this;
    var timer = setTimeout(function () {
      if (self.pending[id]) { delete self.pending[id]; reject(new Error('sem confirmacao')); }
    }, 10000);
    this.pending[id] = function () { clearTimeout(timer); resolve(true); };
    var body = encStr(topic).concat([Math.floor(id / 256), id % 256],
      Array.prototype.slice.call(new TextEncoder().encode(payload)));
    try { this.ws.send(packet(0x32 | (retain ? 1 : 0), body)); }
    catch (e) { clearTimeout(timer); delete this.pending[id]; reject(e); }
  };
  MqttClient.prototype.publish = function (topic, payload, retain) {
    var self = this;
    return new Promise(function (resolve, reject) {
      if (self.connected) self.publishNow(topic, payload, retain, resolve, reject);
      else {
        self.queue.push({ topic: topic, payload: payload, retain: retain, resolve: resolve, reject: reject });
        setTimeout(function () { reject(new Error('sem conexao')); }, 12000);
      }
    });
  };

  /* Canal: publica nos dois servidores gratuitos; basta um confirmar. */
  function Canal(room, onMessage, onStatus) {
    this.room = room;
    var statuses = {};
    this.clients = BROKERS.map(function (url) {
      var c = new MqttClient(url, onMessage, function (ok) {
        statuses[url] = ok;
        onStatus(Object.keys(statuses).some(function (k) { return statuses[k]; }));
      });
      c.connect();
      return c;
    });
  }
  Canal.prototype.topicReg = function (id) { return 'wnbingo/' + this.room + '/reg/' + id; };
  Canal.prototype.topicState = function () { return 'wnbingo/' + this.room + '/state'; };
  Canal.prototype.subscribeRegs = function () {
    var t = 'wnbingo/' + this.room + '/reg/+';
    this.clients.forEach(function (c) { c.subscribe(t); });
  };
  Canal.prototype.subscribeState = function () {
    var t = this.topicState();
    this.clients.forEach(function (c) { c.subscribe(t); });
  };
  Canal.prototype.publish = function (topic, payload, retain) {
    var tries = this.clients.map(function (c) {
      return c.publish(topic, payload, retain).catch(function () { return false; });
    });
    return Promise.all(tries).then(function (rs) {
      if (!rs.some(Boolean)) throw new Error('nao foi possivel enviar');
      return true;
    });
  };

  var api = {
    LETRAS: LETRAS, CORES: CORES, letraDoNumero: letraDoNumero,
    gerarCartela: gerarCartela, faltamNaCartela: faltamNaCartela,
    cifrarCadastro: cifrarCadastro, decifrarCadastro: decifrarCadastro,
    assinarEstado: assinarEstado, verificarEstado: verificarEstado,
    Canal: Canal, aleatorio: aleatorio
  };
  global.Bingo = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
