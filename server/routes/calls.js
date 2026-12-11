import { Router } from 'express';
import multer from 'multer';
import { requireAuth } from '../auth.js';
import { err } from '../util.js';
import { listenAndTranslate, translateTranscript, speechEngine, hasSpeechProvider, speechCapabilities } from '../services/speech.js';
import { providerStatus } from '../services/translate.js';

const r = Router();

/* Audio slices are tiny (a few seconds of 16 kHz mono WAV). Keeping them in
   memory means nothing hits the disk on the call path. */
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } });

r.get('/live/status', requireAuth, (req, res) => {
  res.json({
    speechEngine: speechEngine(),
    canTranscribe: hasSpeechProvider(),
    translationProviders: providerStatus(),
    /* `minGapMs` is what the client paces itself against. Without it the client
       had no way to know that the deployment could only afford three requests a
       minute, so it asked for twenty and got a wall of 429s. */
    ...speechCapabilities(),
  });
});

/* Transcribe a slice of call audio and translate it for the listener. */
r.post('/live/listen', requireAuth, upload.single('audio'), async (req, res) => {
  if (!req.file?.buffer?.length) return err(res, 400, 'No audio received');
  const targetLang = String(req.body?.targetLang || req.user.language || 'en').slice(0, 8);
  const sourceHint = String(req.body?.sourceLang || '').slice(0, 8) || undefined;
  /* The client sends the last couple of lines it already showed. They go to
     Whisper as a continuity prompt (so names stop drifting between slices) and
     to the translator as context (so pronouns stay consistent). Bounded here as
     well as on the client: this is user-supplied input. */
  let context = [];
  try {
    const raw = req.body?.context;
    if (raw) {
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (Array.isArray(parsed)) {
        context = parsed
          .map(s => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 240))
          .filter(Boolean)
          .slice(-3);
      }
    }
  } catch { context = []; }

  const out = await listenAndTranslate(req.file.buffer, {
    mime: req.file.mimetype || 'audio/wav',
    targetLang,
    sourceHint,
    context,
  });
  /* A throttled slice is not a failure: 200 with `retryAfterMs` lets the client
     slow down instead of tearing the engine down and giving up on captions. */
  if (!out.ok) return res.status(200).json(out);
  res.json(out);
});

/* Translate a transcript the device already recognised (Web Speech API path). */
r.post('/live/translate', requireAuth, async (req, res) => {
  const { text, from, to } = req.body || {};
  if (!text || !String(text).trim()) return err(res, 400, 'text required');
  const out = await translateTranscript(String(text), from, String(to || req.user.language || 'en').slice(0, 8));
  res.json(out);
});

export default r;
