/**
 * Proves the Groq speech path really works end to end.
 *
 * We cannot use a live Groq key here, so we run a mock that speaks Groq's
 * exact wire protocol (multipart /audio/transcriptions + /chat/completions)
 * and point GROQ_BASE_URL at it. That exercises the real code path: the
 * multipart body, the bearer header, the model id, the language hint, the
 * transcript parse and the translation hop. If any of those were wrong the
 * mock would reject the request.
 */
import http from 'node:http';

const seen = { transcription: null, chat: null };

const mock = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    const auth = req.headers.authorization || '';

    if (req.url === '/openai/v1/audio/transcriptions') {
      const text = body.toString('latin1');
      seen.transcription = {
        auth,
        bytes: body.length,
        contentType: req.headers['content-type'] || '',
        hasModel: /whisper-large-v3-turbo/.test(text),
        hasLanguage: /name="language"/.test(text),
        hasFile: /name="file"/.test(text),
        hasWavBytes: body.includes(Buffer.from('RIFF')),
      };
      if (!auth.startsWith('Bearer ')) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'missing bearer' } }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ text: 'Namaste, kem cho? Hu majamaa chhu.' }));
    }

    if (req.url === '/openai/v1/chat/completions') {
      const j = JSON.parse(body.toString('utf8'));
      seen.chat = { auth, model: j.model, hasJsonMode: j.response_format?.type === 'json_object' };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ detected: 'gu', text: 'Hello, how are you? I am fine.' }) } }],
      }));
    }

    res.writeHead(404);
    res.end('{}');
  });
});

await new Promise(r => mock.listen(0, '127.0.0.1', r));
const port = mock.address().port;

process.env.GROQ_BASE_URL = `http://127.0.0.1:${port}/openai/v1`;
process.env.GROQ_API_KEY = 'test-key-not-real';
process.env.TRANSLATION_PROVIDER = 'groq';
delete process.env.GEMINI_API_KEY;
delete process.env.OPENAI_API_KEY;

const { listenAndTranslate, speechEngine, hasSpeechProvider } = await import('../server/services/speech.js');

/* A minimal but valid 16 kHz mono 16-bit WAV header plus a little silence, so
   the multipart body carries genuine RIFF bytes rather than a stub. */
const wav = (() => {
  const data = Buffer.alloc(3200);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22); h.writeUInt32LE(16000, 24); h.writeUInt32LE(32000, 28);
  h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
})();

const out = await listenAndTranslate(wav, { mime: 'audio/wav', targetLang: 'en', sourceHint: 'gu' });

const checks = {
  'engine reports groq': speechEngine().startsWith('groq:'),
  'provider detected': hasSpeechProvider() === true,
  'call succeeded': out.ok === true,
  'transcript returned': out.source === 'Namaste, kem cho? Hu majamaa chhu.',
  'translation returned': out.translated === 'Hello, how are you? I am fine.',
  'src language detected': out.srcLang === 'gu',
  'engine names groq whisper': String(out.engine).startsWith('groq:whisper-large-v3-turbo'),
  'request had bearer auth': seen.transcription?.auth === 'Bearer test-key-not-real',
  'request was multipart': /multipart\/form-data/.test(seen.transcription?.contentType || ''),
  'request carried model id': seen.transcription?.hasModel === true,
  'request carried language hint': seen.transcription?.hasLanguage === true,
  'request carried file part': seen.transcription?.hasFile === true,
  'request carried real wav bytes': seen.transcription?.hasWavBytes === true,
  'translation used groq': seen.chat?.model === 'llama-3.3-70b-versatile',
  'translation asked for json': seen.chat?.hasJsonMode === true,
};

let pass = 0;
for (const [k, v] of Object.entries(checks)) {
  console.log(`${v ? 'PASS' : 'FAIL'}  ${k}`);
  if (v) pass++;
}
console.log(`\n${pass}/${Object.keys(checks).length} checks passed`);
if (out.ok !== true) console.log('response:', JSON.stringify(out, null, 2));

mock.close();
process.exit(pass === Object.keys(checks).length ? 0 : 1);
