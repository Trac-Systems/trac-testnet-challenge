#!/usr/bin/env node
// Trac Testnet Challenge submission relay (the service behind https://openmayhem.ai/agenthub/v1/challenge/*; the path is kept
// for the Challenge releases that already use it).
// POST /challenge/whitelist and /challenge/finding accept wallet-signed requests and file them on GitHub.
// GET /challenge/winners returns the finding ledger and requires a bearer token from CHALLENGE_ADMIN_TOKEN_FILE.
// GitHub access: GITHUB_APP_ID + GITHUB_APP_INSTALLATION_ID + GITHUB_APP_KEY_FILE (a GitHub App, preferred), or
// GITHUB_TOKEN_FILE (a file holding a token). Either needs issues and repository security advisories write access.
// No IP addresses are stored or logged. Abuse limits use a salted hash of the client address, kept in memory for a day.
//   PORT=47391 DB=/var/lib/trac-challenge-relay/relay.db node relay/server.mjs
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { createChallengeStore } from './challenge.mjs';

const DAY = 86_400_000;

export function createRelay({ file, now = Date.now, requestsPerSourcePerHour = 60 }) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL;');
  let salt = randomBytes(16), saltDay = Math.floor(now() / DAY);
  const sources = new Map(); // hashed source -> { hour, requests }

  function allowRequest(address) {
    const day = Math.floor(now() / DAY);
    if (day !== saltDay) { salt = randomBytes(16); saltDay = day; sources.clear(); }
    const key = createHash('sha256').update(salt).update(String(address)).digest('base64url').slice(0, 22);
    let entry = sources.get(key);
    if (!entry) sources.set(key, entry = { hour: now(), requests: 0 });
    if (now() - entry.hour >= 3_600_000) { entry.hour = now(); entry.requests = 0; }
    return ++entry.requests <= requestsPerSourcePerHour;
  }

  return { allowRequest, createChallengeHandler: createChallengeStore(db, now), close: () => db.close() };
}

export function createRelayServer(relay, { base = '/agenthub/v1', ...challengeOptions } = {}) {
  const challenge = relay.createChallengeHandler(challengeOptions);
  return createServer((req, res) => {
    const send = (status, body) => {
      const plain = typeof body === 'string';
      res.writeHead(status, { 'content-type': plain ? 'text/plain; charset=utf-8' : 'application/json',
        'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      res.end(plain ? body : JSON.stringify(body));
    };
    const path = (req.url ?? '').split('?')[0];
    // Caddy sets X-Forwarded-For; only the first hop identifies the client. Used for limits, never stored.
    const address = String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() || req.socket.remoteAddress;
    const challengeBase = base + '/challenge/';
    if (path.startsWith(challengeBase)) {
      const kind = path.slice(challengeBase.length);
      if ((req.method === 'POST' && (kind === 'whitelist' || kind === 'finding')) ||
          (req.method === 'GET' && kind === 'winners')) {
        void challenge(req, send, kind, () => relay.allowRequest(address)).catch(() => {
          if (!res.headersSent) send(500, { error: 'Could not process the submission.' });
        });
        return;
      }
    }
    send(404, { error: 'Not found.' });
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const relay = createRelay({ file: process.env.DB || 'relay.db' });
  const server = createRelayServer(relay);
  server.listen(Number(process.env.PORT || 47391), '127.0.0.1');
  const stop = () => server.close(() => { relay.close(); process.exit(0); });
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
