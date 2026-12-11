import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { createApi } from './api.js';
import { Hub } from './signaling.js';
import { makeSealer } from './crypto.js';
import { setDefaultPlan } from './plans.js';

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "font-src 'self'",
  "connect-src 'self' ws: wss:",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');

// The checkout page is the only page that loads third-party code: Paddle.js
// and its checkout frame. Everything else keeps the strict policy above.
const CHECKOUT_CSP = [
  "default-src 'self'",
  "script-src 'self' https://cdn.paddle.com",
  "style-src 'self' 'unsafe-inline' https://cdn.paddle.com",
  "img-src 'self' data: https://*.paddle.com",
  "font-src 'self' https://cdn.paddle.com",
  "connect-src 'self' https://*.paddle.com",
  "frame-src https://*.paddle.com",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');

export function createServer(cfg = loadConfig()) {
  setDefaultPlan(cfg.defaultPlan);
  const db = openDb(cfg.dbPath);
  const hub = new Hub({ cfg, db });
  const app = express();
  app.disable('x-powered-by');
  if (cfg.trustProxy) app.set('trust proxy', 1);

  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), clipboard-read=(self), clipboard-write=(self)',
      'Content-Security-Policy': /^\/checkout(\.html)?$/.test(req.path) ? CHECKOUT_CSP : CSP,
    });
    if (req.secure) res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    next();
  });

  // CORS only for the API, only for known app origins (desktop app scheme).
  app.use('/api', (req, res, next) => {
    const origin = req.get('origin');
    if (origin && cfg.corsOrigins.includes(origin)) {
      res.set({
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
        'Access-Control-Max-Age': '600',
        Vary: 'Origin',
      });
    }
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  app.get('/healthz', (_req, res) => res.json({ ok: true }));
  // /download?for=windows|macos|android|ios redirects to the store or installer.
  app.get('/download', (req, res) => {
    const ua = req.get('user-agent') || '';
    const guess = /Android/.test(ua) ? 'android' : /iPhone|iPad/.test(ua) ? 'ios' : /Mac OS X/.test(ua) ? 'macos' : /Linux|X11/.test(ua) ? 'linux' : 'windows';
    const url = cfg.downloads[req.query.for] || cfg.downloads[guess];
    if (url) return res.redirect(302, url);
    res.status(404).type('text').send('Downloads are not published yet. Ask the person who runs this Wheelhouse server for the installer.');
  });
  // Installers served by this server (the repo is private, so its GitHub
  // releases can't be downloaded publicly). Put files in DOWNLOADS_DIR.
  if (cfg.downloadsDir && fs.existsSync(cfg.downloadsDir)) {
    app.use('/downloads', express.static(cfg.downloadsDir, {
      index: false, dotfiles: 'ignore', maxAge: '1h',
      setHeaders: (res) => res.setHeader('Content-Disposition', 'attachment'),
    }));
  }
  const api = createApi({ cfg, db, hub, sealer: makeSealer(cfg.dataKey) });
  app.use('/api', api);

  if (fs.existsSync(cfg.webDir)) {
    app.use(express.static(cfg.webDir, { extensions: ['html'], maxAge: '1h', index: 'index.html' }));
  }

  const server = http.createServer(app);
  hub.attach(server);

  return {
    app, server, hub, db, cfg,
    listen: (port = cfg.port, host = cfg.host) => new Promise((resolve) => server.listen(port, host, () => resolve(server.address()))),
    close: () => new Promise((resolve) => { hub.close(); api.close(); server.close(() => { db.close(); resolve(); }); }),
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const srv = createServer();
  srv.listen().then((addr) => console.log(`[wheelhouse] listening on ${addr.address}:${addr.port}`));
  const stop = () => srv.close().then(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
