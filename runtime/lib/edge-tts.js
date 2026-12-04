/**
 * Microsoft Edge Read Aloud (Edge TTS) 纯 Node.js 客户端。
 * 使用原生 tls + crypto 实现 RFC 6455 WebSocket 与 Sec-MS-GEC v2 DRM 校验，
 * 无第三方依赖，供 BetterHeyboxChat 主进程 IPC 调用。
 */
'use strict';

const tls = require('tls');
const crypto = require('crypto');

const EDGE_HOST = 'speech.platform.bing.com';
const EDGE_PATH = '/consumer/speech/synthesize/readaloud/edge/v1';
const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const CHROMIUM_FULL_VERSION = '143.0.3650.75';
const CHROMIUM_MAJOR_VERSION = CHROMIUM_FULL_VERSION.split('.')[0];
const SEC_MS_GEC_VERSION = `2-${CHROMIUM_FULL_VERSION}`;
const ORIGIN = 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold';
const USER_AGENT =
  `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ` +
  `(KHTML, like Gecko) Chrome/${CHROMIUM_MAJOR_VERSION}.0.0.0 Safari/537.36 ` +
  `Edg/${CHROMIUM_MAJOR_VERSION}.0.0.0`;

const WIN_EPOCH = 11644473600;
const DEFAULT_VOICE = 'zh-CN-XiaoxiaoNeural';
const OUTPUT_FORMAT = 'audio-24khz-48kbitrate-mono-mp3';

const SHA256_INITIAL = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];
const SHA256_STATE = [
  0xfd9fbea2, 0x91243ce7, 0xbe499094, 0xcd2e1e0a,
  0x6c006f49, 0x04bd35ab, 0xfeb0a7e4, 0x03effbd2,
];
const SHA256_SCHEDULE = [
  0xeb24bf9e, 0x1558691f, 0xa0c09ee2, 0x0cfa32ba,
  0xa622ee8c, 0xd1dd9491, 0xc0dd25a0, 0xf9e70ab6,
  0xf0c31573, 0x7058ce4e, 0x7188e606, 0x00e5ab33,
  0xd258b060, 0x72766564,
];
const SHA256_ROUND_CONSTANTS = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];
const SHA256_ADJUSTMENT = 0xc9dc06a7;
const SHA256_BLOCK_CONSTANTS = SHA256_ROUND_CONSTANTS.slice(0, 14)
  .concat([SHA256_ADJUSTMENT], SHA256_ROUND_CONSTANTS.slice(15));
const SHA256_SIGMA0_ADJUSTMENT = 0x059c0b80;
const SHA256_SIGMA1_ADJUSTMENT = 0x000b92c0;
const CS64_COEFFICIENTS = [
  [0xe82e91b1, 0xb32700d0], [0x44de24c6, 0x88dff51d], [0x3beb65bc, 0x29514038], [0xc89c5933, 0xb328cbdf],
  [0x8d1ec211, 0xd405b4d5], [0x314ef5d5, 0x26e55f3c], [0xe92491b1, 0x607801c6], [0xf0a5b9d5, 0x82b2c1fb],
  [0x06064cf3, 0xfa51a3da], [0xda79fa60, 0x207cc464], [0xbed20560, 0x3c3c74f3], [0x89f9c9f8, 0xd2d14b61],
  [0x35fa38c6, 0xbb04a2c1], [0xcb49e3c6, 0xc5626167],
];
const CS64_FACTOR = 0x82893933;
const CS64_ADJUSTMENT0 = 0xf2f90b1a;
const CS64_ADJUSTMENT1 = 0x0b1a0000;

let clockSkewSeconds = 0;

function rotr(x, n) {
  return ((x >>> n) | (x << (32 - n))) >>> 0;
}

function rol16(x) {
  return ((x << 16) | (x >>> 16)) >>> 0;
}

function sigma0(x) {
  return (rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3)) >>> 0;
}

function sigma1(x) {
  return (rotr(x, 17) ^ rotr(x, 19) ^ (x >>> 10)) >>> 0;
}

function bigSigma0(x) {
  return (rotr(x, 2) ^ rotr(x, 13) ^ rotr(x, 22)) >>> 0;
}

function bigSigma1(x) {
  return (rotr(x, 6) ^ rotr(x, 11) ^ rotr(x, 25)) >>> 0;
}

function expandSchedule(words, firstWord) {
  for (let i = firstWord; i < 64; i++) {
    words[i] = (sigma1(words[i - 2]) + words[i - 7] + sigma0(words[i - 15]) + words[i - 16]) >>> 0;
  }
}

function sha256Rounds(state, words, firstRound) {
  let [a, b, c, d, e, f, g, h] = state;
  const k = firstRound === 14 ? SHA256_BLOCK_CONSTANTS : SHA256_ROUND_CONSTANTS;
  for (let i = firstRound; i < 64; i++) {
    const ch = (e & f) ^ (~e & g);
    const t1 = (h + bigSigma1(e) + ch + k[i] + words[i]) >>> 0;
    const maj = (a & b) ^ (a & c) ^ (b & c);
    const t2 = (bigSigma0(a) + maj) >>> 0;
    h = g;
    g = f;
    f = e;
    e = (d + t1) >>> 0;
    d = c;
    c = b;
    b = a;
    a = (t1 + t2) >>> 0;
  }
  return [a, b, c, d, e, f, g, h];
}

function sha256Init(data7) {
  const words = new Array(64).fill(0);
  words[14] = (data7[0] << 16) | (data7[1] << 8) | data7[2];
  words[15] = ((data7[3] << 24) | (data7[4] << 16) | (data7[5] << 8) | data7[6]) >>> 0;
  for (let i = 16; i < 30; i++) {
    let v = SHA256_SCHEDULE[i - 16];
    if (i - 2 >= 14) {
      const s1 = sigma1(words[i - 2]);
      v = (v + (i === 16 ? (s1 ^ SHA256_SIGMA1_ADJUSTMENT) >>> 0 : s1)) >>> 0;
    }
    if (i - 7 >= 14) v = (v + words[i - 7]) >>> 0;
    if (i - 15 >= 14) {
      const s0 = sigma0(words[i - 15]);
      v = (v + (i === 29 ? (s0 ^ SHA256_SIGMA0_ADJUSTMENT) >>> 0 : s0)) >>> 0;
    }
    words[i] = v >>> 0;
  }
  words[30] =
    (sigma1(words[28]) +
      words[23] +
      sigma0(words[15]) +
      words[14] +
      SHA256_ADJUSTMENT -
      SHA256_ROUND_CONSTANTS[14]) >>>
    0;
  expandSchedule(words, 31);
  const w = sha256Rounds(SHA256_STATE, words, 14);
  return SHA256_INITIAL.map((x, i) => (x + w[i]) >>> 0);
}

function sha256Digest(data) {
  const totalLen = 57 + data.length;
  const tail = data.slice(7);
  const zeroCount = (55 - (totalLen % 64) + 64) % 64;
  const padded = Buffer.alloc(tail.length + 1 + zeroCount + 8);
  tail.copy(padded, 0);
  padded[tail.length] = 0x80;
  padded.writeBigUInt64BE(BigInt(totalLen) * 8n, padded.length - 8);
  let state = sha256Init(data.slice(0, 7));
  for (let off = 0; off < padded.length; off += 64) {
    const words = new Array(64);
    for (let i = 0; i < 16; i++) words[i] = padded.readUInt32BE(off + i * 4);
    expandSchedule(words, 16);
    const w = sha256Rounds(state, words, 0);
    state = state.map((x, i) => (x + w[i]) >>> 0);
  }
  const out = Buffer.alloc(32);
  for (let i = 0; i < 8; i++) out.writeUInt32BE(state[i], i * 4);
  return out;
}

function cs64Digest(data, digest) {
  const keyA = (digest.readUInt32LE(0) | 1) >>> 0;
  const keyB = (digest.readUInt32LE(4) | 1) >>> 0;
  const fA = Math.imul(keyA, CS64_FACTOR) >>> 0;
  const fB = Math.imul(keyB, CS64_FACTOR) >>> 0;
  const terms = [];
  const offsets = [];
  for (let i = 0; i < CS64_COEFFICIENTS.length; i++) {
    terms.push(Math.imul(CS64_COEFFICIENTS[i][0], i % 2 === 0 ? fA : fB) >>> 0);
    offsets.push(CS64_COEFFICIENTS[i][1] >>> 0);
  }
  const src = Buffer.concat([Buffer.from([0]), data]);
  const padLen = (4 - (src.length % 4)) % 4;
  const wBuf = Buffer.concat([src, Buffer.alloc(padLen)]);
  const words = [];
  for (let i = 0; i < wBuf.length; i += 4) words.push(wBuf.readUInt32LE(i));
  if (words.length % 2 === 1) words.push(0);
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    let term = Math.imul(w, i % 2 === 0 ? keyA : keyB) >>> 0;
    let offset = Math.imul(rol16(w), i % 2 === 0 ? 0xef0569fb : 0xc31713db) >>> 0;
    if (i === 0) {
      term = (term + (Math.imul(CS64_ADJUSTMENT0, fA) >>> 0)) >>> 0;
      offset = (offset + CS64_ADJUSTMENT1) >>> 0;
    }
    terms.push(term);
    offsets.push(offset);
  }
  let swapAcc = 0;
  let swapLast = 0;
  let state = 0;
  let acc = 0;
  for (let i = 0; i < terms.length; i += 2) {
    const x = terms[i];
    const y = terms[i + 1];
    let t = rol16((offsets[i] + x) >>> 0);
    let q = Math.imul(t, 0x76f50f34) >>> 0;
    swapAcc = (swapAcc + ((Math.imul(rol16(q), 0xc3efea97) + q) >>> 0)) >>> 0;
    t = rol16((offsets[i + 1] + y) >>> 0);
    q = Math.imul(t, 0x1881ce3c) >>> 0;
    swapLast = (Math.imul(rol16(q), 0x35bd1ec9) + q) >>> 0;
    swapAcc = (swapAcc + swapLast) >>> 0;

    state = (Math.imul(state, keyA) + x) >>> 0;
    state = Math.imul(rol16(state), 0xcf98b111) >>> 0;
    state = Math.imul(rol16(state), 0x87085b9f) >>> 0;
    state = Math.imul(rol16(state), 0x12ceb96d) >>> 0;
    state = Math.imul(rol16(state), 0x257e1d83) >>> 0;
    acc = (acc + state) >>> 0;
    t = (Math.imul(state, keyB) + y) >>> 0;
    t = Math.imul(rol16(t), 0xa27416f5) >>> 0;
    t = Math.imul(rol16(t), 0xd38396ff) >>> 0;
    state = Math.imul(rol16(Math.imul(rol16(t), 0x7c932b89) >>> 0), 0xbfa49f69) >>> 0;
    acc = (acc + state) >>> 0;
  }
  const out = Buffer.alloc(8);
  out.writeUInt32LE((swapLast ^ state) >>> 0, 0);
  out.writeUInt32LE((swapAcc ^ acc) >>> 0, 4);
  return out.toString('hex').toUpperCase();
}

function genSecMsGecV2(unixSeconds) {
  const nowSec = typeof unixSeconds === 'number' ? unixSeconds : Date.now() / 1000 + clockSkewSeconds;
  let ticks = Math.floor(nowSec) + WIN_EPOCH;
  ticks -= ticks % 300;
  const ticks100ns = BigInt(ticks) * 10000000n;
  const data = Buffer.from(`${ticks100ns}${TRUSTED_CLIENT_TOKEN}`, 'ascii');
  const digest = sha256Digest(data);
  const cs64 = cs64Digest(data, digest);
  return `${cs64}-${digest.toString('hex').toUpperCase()}`;
}

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function formatRate(rate) {
  const num = Number(rate);
  if (!Number.isFinite(num)) return '+0%';
  const clamped = Math.max(0.5, Math.min(2.0, num));
  const pct = Math.round((clamped - 1) * 100);
  return (pct >= 0 ? '+' : '') + pct + '%';
}

function buildSsml(text, voice, rate) {
  const safeVoice = /^[a-zA-Z0-9-]+$/.test(String(voice || '')) ? voice : DEFAULT_VOICE;
  const langMatch = safeVoice.match(/^([a-z]{2,3}-[A-Z]{2})/);
  const lang = langMatch ? langMatch[1] : 'zh-CN';
  return (
    `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${lang}">` +
    `<voice name="${safeVoice}">` +
    `<prosody pitch="+0Hz" rate="${formatRate(rate)}" volume="+0%">${escapeXml(text)}</prosody>` +
    `</voice></speak>`
  );
}

function encodeWsTextFrame(str) {
  const payload = Buffer.from(str, 'utf8');
  const mask = crypto.randomBytes(4);
  let header;
  if (payload.length < 126) {
    header = Buffer.from([0x81, 0x80 | payload.length]);
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) {
    masked[i] = payload[i] ^ mask[i % 4];
  }
  return Buffer.concat([header, mask, masked]);
}

function synthesizeOnce(opts) {
  const text = String((opts && opts.text) || '').trim();
  if (!text) {
    return Promise.resolve({ ok: false, error: 'empty text' });
  }
  const voice = (opts && opts.voice) || DEFAULT_VOICE;
  const rate = opts && opts.rate != null ? opts.rate : 1;
  const timeoutMs = Math.max(2000, Math.min(30000, Number(opts && opts.timeoutMs) || 10000));

  return new Promise((resolve) => {
    const connId = crypto.randomUUID().replace(/-/g, '');
    const gec = genSecMsGecV2();
    const muid = crypto.randomBytes(16).toString('hex').toUpperCase();
    const reqPath =
      `${EDGE_PATH}?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}` +
      `&Sec-MS-GEC=${gec}&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}&ConnectionId=${connId}`;
    const wsKey = crypto.randomBytes(16).toString('base64');

    let settled = false;
    let upgraded = false;
    let buf = Buffer.alloc(0);
    const audioChunks = [];
    let sock = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (sock) {
        try {
          sock.destroy();
        } catch (err) {}
      }
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({ ok: false, error: 'edge-tts timeout' });
    }, timeoutMs);

    sock = tls.connect(443, EDGE_HOST, { servername: EDGE_HOST }, () => {
      const req = [
        `GET ${reqPath} HTTP/1.1`,
        `Host: ${EDGE_HOST}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${wsKey}`,
        'Sec-WebSocket-Version: 13',
        'Pragma: no-cache',
        'Cache-Control: no-cache',
        `Origin: ${ORIGIN}`,
        `User-Agent: ${USER_AGENT}`,
        'Accept-Language: en-US,en;q=0.9',
        `Cookie: muid=${muid};`,
        '',
        '',
      ].join('\r\n');
      sock.write(req);
    });

    sock.on('error', (err) => {
      finish({ ok: false, error: err && err.message ? err.message : String(err) });
    });

    sock.on('close', () => {
      if (!settled) {
        if (audioChunks.length) {
          finish({ ok: true, audio: Buffer.concat(audioChunks), mime: 'audio/mpeg' });
        } else {
          finish({ ok: false, error: 'edge-tts connection closed without audio' });
        }
      }
    });

    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        const head = buf.slice(0, idx).toString('utf8');
        const statusLine = head.split('\r\n')[0] || '';
        if (!statusLine.includes('101')) {
          const dateMatch = head.match(/^Date:\s*(.+)$/im);
          const serverMs = dateMatch ? Date.parse(dateMatch[1].trim()) : NaN;
          finish({
            ok: false,
            status: statusLine,
            serverMs: Number.isFinite(serverMs) ? serverMs : null,
            error: `handshake failed: ${statusLine}`,
          });
          return;
        }
        upgraded = true;
        buf = buf.slice(idx + 4);
        const ts = new Date().toUTCString();
        sock.write(
          encodeWsTextFrame(
            `X-Timestamp:${ts}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n` +
              JSON.stringify({
                context: {
                  synthesis: {
                    audio: {
                      metadataoptions: {
                        sentenceBoundaryEnabled: 'false',
                        wordBoundaryEnabled: 'false',
                      },
                      outputFormat: OUTPUT_FORMAT,
                    },
                  },
                },
              }),
          ),
        );
        const reqId = crypto.randomUUID().replace(/-/g, '');
        const ssml = buildSsml(text, voice, rate);
        sock.write(
          encodeWsTextFrame(
            `X-RequestId:${reqId}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${ts}\r\nPath:ssml\r\n\r\n${ssml}`,
          ),
        );
      }

      while (upgraded && buf.length >= 2) {
        const b0 = buf[0];
        const b1 = buf[1];
        const opcode = b0 & 0x0f;
        let len = b1 & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buf.length < 4) break;
          len = buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buf.length < 10) break;
          len = Number(buf.readBigUInt64BE(2));
          offset = 10;
        }
        if (buf.length < offset + len) break;
        const payload = buf.slice(offset, offset + len);
        buf = buf.slice(offset + len);

        if (opcode === 2 && payload.length >= 2) {
          const hdrLen = payload.readUInt16BE(0);
          if (2 + hdrLen < payload.length) {
            audioChunks.push(payload.slice(2 + hdrLen));
          }
        } else if (opcode === 1) {
          const msg = payload.toString('utf8');
          if (msg.includes('Path:turn.end')) {
            if (audioChunks.length) {
              finish({ ok: true, audio: Buffer.concat(audioChunks), mime: 'audio/mpeg' });
            } else {
              finish({ ok: false, error: 'edge-tts returned empty audio' });
            }
            return;
          }
        } else if (opcode === 8) {
          if (audioChunks.length) {
            finish({ ok: true, audio: Buffer.concat(audioChunks), mime: 'audio/mpeg' });
          } else {
            finish({ ok: false, error: 'edge-tts closed by server' });
          }
          return;
        }
      }
    });
  });
}

async function synthesize(opts) {
  const res = await synthesizeOnce(opts);
  if (
    !res.ok &&
    res.status &&
    res.status.includes('403') &&
    typeof res.serverMs === 'number'
  ) {
    clockSkewSeconds = res.serverMs / 1000 - Date.now() / 1000;
    return synthesizeOnce(opts);
  }
  return res;
}

module.exports = {
  DEFAULT_VOICE,
  genSecMsGecV2,
  formatRate,
  escapeXml,
  buildSsml,
  synthesize,
};
