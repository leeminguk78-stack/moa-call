// Замена сервера сигналов для проверки страницы на своём компьютере (без сети).
// Повторяет функции тестового проекта (spike_signal_send / spike_signal_poll / spike_report) и ответы PostgREST:
// число или JSON при успехе, 400 {code, message} при ошибке, CORS как у Supabase. Страница — на одном порту,
// сервер — на другом, чтобы запросы шли с другого адреса, как с GitHub Pages на supabase.co.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEY = 'sb_publishable_MSXD9vn8UUesb42bM6Tenw_KsK0Okqm';

export function startMock({ pagePort = 8787, apiPort = 8788 } = {}) {
  const signals = [];
  const reports = [];
  let nextId = 1;

  const fail = (message) => { const e = new Error(message); e.pg = true; throw e; };
  const fns = {
    spike_signal_send({ p_room, p_peer, p_kind, p_payload = {} }) {
      if (!/^[0-9]{6}$/.test(p_room || '')) fail('Код комнаты — 6 цифр');
      if (!/^[0-9a-f]{16}$/.test(p_peer || '')) fail('Некорректный номер устройства');
      if (!['hello', 'offer', 'answer', 'ice', 'bye'].includes(p_kind)) fail('Неизвестный сигнал');
      if (Buffer.byteLength(JSON.stringify(p_payload ?? {})) > 16384) fail('Сигнал больше 16 КБ');
      if (signals.filter((s) => s.room === p_room && s.peer === p_peer).length >= 400) {
        fail('Слишком много сигналов от этого устройства');
      }
      const id = nextId++;
      signals.push({ id, room: p_room, peer: p_peer, kind: p_kind, payload: p_payload ?? {} });
      return id;
    },
    spike_signal_poll({ p_room, p_peer, p_after = 0 }) {
      if (!signals.some((s) => s.room === p_room && s.peer === p_peer)) return [];
      return signals.filter((s) => s.room === p_room && s.peer !== p_peer && s.id > (p_after ?? 0))
        .slice(0, 100).map(({ id, peer, kind, payload }) => ({ id, peer, kind, payload }));
    },
    spike_report({ p_room, p_peer, p_report }) {
      if (!/^[0-9]{6}$/.test(p_room || '') || !/^[0-9a-f]{16}$/.test(p_peer || '')) fail('Некорректная комната или устройство');
      if (!p_report || typeof p_report !== 'object' || Array.isArray(p_report) || Buffer.byteLength(JSON.stringify(p_report)) > 8192) {
        fail('Итог — объект до 8 КБ');
      }
      reports.push({ room: p_room, peer: p_peer, report: p_report });
      return { ok: true };
    },
  };

  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'apikey, content-type, authorization, x-client-info',
  };
  const api = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }
    const reply = (code, body) => { res.writeHead(code, { ...cors, 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method === 'GET' && req.url === '/__reports') return reply(200, reports);
    if (req.method === 'GET' && req.url === '/__signals') return reply(200, signals);
    const m = /^\/rest\/v1\/rpc\/([a-z_]+)$/.exec(req.url || '');
    if (req.method !== 'POST' || !m || !fns[m[1]]) return reply(404, { message: 'нет такой функции' });
    if (req.headers.apikey !== KEY) return reply(401, { message: 'No API key found in request' });
    let raw = '';
    for await (const chunk of req) raw += chunk;
    try {
      reply(200, fns[m[1]](JSON.parse(raw || '{}')));
    } catch (e) {
      reply(e.pg ? 400 : 500, { code: e.pg ? 'P0001' : 'XX000', message: e.message, details: null, hint: null });
    }
  });

  const page = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(await readFile(path.join(ROOT, 'index.html')));
    } else {
      res.writeHead(404); res.end();
    }
  });

  return new Promise((resolve) => {
    api.listen(apiPort, '127.0.0.1', () => page.listen(pagePort, '127.0.0.1', () => resolve({
      signals, reports,
      pageUrl: `http://127.0.0.1:${pagePort}/index.html?api=${encodeURIComponent(`http://127.0.0.1:${apiPort}`)}&nostun`,
      close: () => { api.close(); page.close(); },
    })));
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const s = await startMock();
  console.log('страница:', s.pageUrl);
}
