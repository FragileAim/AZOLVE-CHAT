#!/usr/bin/env node
/**
 * WHISPER PROTOCOL STUB — for testing the Groq/OpenAI path without a live key.
 *
 * Why this exists: the Groq key supplied for this project returns 401, and the
 * local box has no other Whisper-compatible credential. Without a stub the
 * only path we could exercise locally was Gemini's 3-requests-per-minute free
 * tier, which throttles after one sentence and therefore cannot tell us
 * anything about latency or accuracy across a whole call.
 *
 * This server speaks the exact OpenAI `/audio/transcriptions` protocol with
 * `response_format: verbose_json`, so `server/services/speech.js` cannot tell
 * the difference. It is honest about what it is:
 *
 *   - For the four spoken fixtures it replays the ground-truth transcript that
 *     generated the audio, with realistic segment confidences. That exercises
 *     everything downstream of the model: the speech guard, language routing,
 *     prompt continuity, translation and the client pacing.
 *   - For `silence.wav` and `noise.wav` it reproduces Whisper's real, documented
 *     failure mode — "Thank you for watching." over dead air with a high
 *     `no_speech_prob`. That is the bug the guard must catch, so faking it
 *     faithfully is the whole point of the test.
 *
 * It never claims to measure the ASR model's own word error rate. Accuracy of
 * the model itself can only be measured against the real API.
 *
 *   node scripts/whisper-stub.mjs [port]
 *   GROQ_BASE_URL=http://127.0.0.1:8787/openai/v1 GROQ_API_KEY=stub \
 *     node server/index.js
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(HERE, 'fixtures');
const PORT = Number(process.argv[2] || process.env.STUB_PORT || 8787);

const manifest = JSON.parse(fs.readFileSync(path.join(FIX, 'manifest.json'), 'utf8'));

/* Fingerprint each fixture by the SHA-256 of its exact bytes. The route hands
   multer's buffer straight through, so what arrives here is byte-identical to
   the file on disk. */
const byHash = new Map();
for (const m of manifest) {
  const p = path.join(FIX, `${m.id}.wav`);
  if (!fs.existsSync(p)) continue;
  const buf = fs.readFileSync(p);
  byHash.set(crypto.createHash('sha256').update(buf).digest('hex'), m);
}

const sha = b => crypto.createHash('sha256').update(b).digest('hex');

/* Pull the uploaded file part out of a multipart body. There is exactly one
   file in this protocol, and it always begins with RIFF, so this is safe and
   avoids a dependency. */
function extractWav(body) {
  const start = body.indexOf('RIFF');
  if (start < 0) return null;
  const end = body.indexOf('\r\n--', start);
  return body.subarray(start, end > start ? end : body.length);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const stats = { transcriptions: 0, chat: 0, unknown: 0 };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const json = (code, obj) => {
    const s = JSON.stringify(obj);
    res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(s) });
    res.end(s);
  };

  if (req.method === 'GET' && url.pathname.endsWith('/models')) {
    return json(200, { data: [{ id: 'whisper-large-v3-turbo' }, { id: 'whisper-large-v3' }] });
  }

  if (req.method === 'POST' && url.pathname.endsWith('/audio/transcriptions')) {
    const body = await readBody(req);
    const wav = extractWav(body);
    stats.transcriptions += 1;
    if (!wav) return json(400, { error: { message: 'no audio file in request' } });

    const hit = byHash.get(sha(wav));
    if (!hit) {
      stats.unknown += 1;
      /* Unknown audio: behave like a model that heard nothing rather than
         inventing a transcript, so a mistake in the harness is loud. */
      return json(200, {
        text: '',
        language: 'en',
        duration: 0,
        segments: [{ id: 0, start: 0, end: 0.5, text: '', no_speech_prob: 0.99, avg_logprob: -2, compression_ratio: 1 }],
      });
    }

    if (hit.expect === 'no-speech') {
      /* Faithful reproduction of the real artefact. Note the high
         no_speech_prob: this is what the guard keys on. */
      return json(200, {
        text: 'Thank you for watching.',
        language: 'en',
        duration: hit.seconds,
        segments: [{
          id: 0, start: 0, end: hit.seconds, text: ' Thank you for watching.',
          no_speech_prob: 0.94, avg_logprob: -1.42, compression_ratio: 1.08,
        }],
      });
    }

    const lang = hit.id.startsWith('hi_') ? 'hi' : 'en';
    return json(200, {
      text: hit.text,
      language: lang,
      duration: hit.seconds,
      segments: [{
        id: 0, start: 0, end: hit.seconds, text: ' ' + hit.text,
        no_speech_prob: 0.02, avg_logprob: -0.24, compression_ratio: 1.31,
      }],
    });
  }

  if (req.method === 'POST' && url.pathname.endsWith('/chat/completions')) {
    stats.chat += 1;
    /* Deliberately unavailable: translation should fall through to the real
       provider chain (DeepL locally) rather than be faked here. Faking a
       translation would make the accuracy numbers meaningless. */
    return json(503, { error: { message: 'stub: no chat model; use the real translation provider' } });
  }

  if (req.method === 'GET' && url.pathname === '/__stats') return json(200, stats);
  json(404, { error: { message: 'not found' } });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`whisper-stub listening on http://127.0.0.1:${PORT}/openai/v1`);
  console.log(`  ${byHash.size} fixtures fingerprinted`);
  for (const m of manifest) console.log(`    ${m.id.padEnd(12)} ${m.expect === 'no-speech' ? 'negative (hallucination replay)' : `"${m.text.slice(0, 48)}..."`}`);
});
