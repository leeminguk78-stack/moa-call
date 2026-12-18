// Проверка страницы целиком: два окна Chrome с поддельными камерой и микрофоном входят в одну комнату через
// замену сервера (mock_server.mjs) и соединяются; затем — кнопки, итог, выход и повторный вход.
// Запуск: node test/e2e.mjs   (нужен Chrome; путь — CHROME=..., по умолчанию google-chrome)
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startMock } from './mock_server.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (ok, name, info = '') => { results.push({ ok, name }); console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${info ? ' — ' + info : ''}`); };

const mock = await startMock();
const profile = mkdtempSync(path.join(tmpdir(), 'moa-chrome-'));
const port = 9333;
const chrome = spawn(process.env.CHROME || 'google-chrome', [
  '--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--no-sandbox',
  '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required',
  '--disable-features=WebRtcHideLocalIpsWithMdns', '--no-first-run', 'about:blank',
], { stdio: 'ignore' });

async function cdpUrl() {
  for (let i = 0; i < 50; i++) {
    try { return (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()).webSocketDebuggerUrl; }
    catch { await sleep(200); }
  }
  throw new Error('Chrome не запустился');
}

const ws = new WebSocket(await cdpUrl());
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
let seq = 0;
const pending = new Map();
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    const { res, rej } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) rej(new Error(msg.error.message)); else res(msg.result);
  }
};
const cmd = (method, params = {}, sessionId) => {
  const id = ++seq;
  ws.send(JSON.stringify({ id, method, params, sessionId }));
  return new Promise((res, rej) => pending.set(id, { res, rej }));
};

async function openPage(url) {
  const { targetId } = await cmd('Target.createTarget', { url });
  const { sessionId } = await cmd('Target.attachToTarget', { targetId, flatten: true });
  await cmd('Runtime.enable', {}, sessionId);
  const page = {
    sessionId,
    async eval(expression) {
      const r = await cmd('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    },
    async waitFor(expression, ms = 30000) {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        try { if (await page.eval(expression)) return true; } catch { /* страница ещё грузится */ }
        await sleep(300);
      }
      return false;
    },
    reload: () => cmd('Page.reload', {}, sessionId),
  };
  await page.waitFor(`document.readyState === 'complete' && !!document.getElementById('join')`, 15000);
  return page;
}

const state = `JSON.stringify({ c: __moa.connected, remote: __moa.remote, ms: __moa.msToConnect, stats: __moa.stats,
  status: document.getElementById('status').textContent, vw: document.getElementById('remote').videoWidth })`;
const get = async (p) => JSON.parse(await p.eval(state));

try {
  const a = await openPage(mock.pageUrl);
  const b = await openPage(mock.pageUrl);
  await a.eval(`document.getElementById('room').value = '424242'; document.getElementById('join').click(); true`);
  await sleep(1500);
  await b.eval(`document.getElementById('room').value = '424242'; document.getElementById('join').click(); true`);

  const both = (await a.waitFor('__moa.connected', 40000)) && (await b.waitFor('__moa.connected', 40000));
  const sa = await get(a), sb = await get(b);
  check(both, 'два окна соединились', `A за ${sa.ms} мс, B за ${sb.ms} мс`);
  check(sa.remote && sb.remote && sa.remote !== sb.remote, 'каждое видит другое устройство');

  const video = (await a.waitFor(`document.getElementById('remote').videoWidth > 0`, 15000))
    && (await b.waitFor(`document.getElementById('remote').videoWidth > 0`, 15000));
  check(video, 'видео собеседника показывается в обоих окнах');

  const stats = await a.waitFor(`!!__moa.stats.local_type && __moa.stats.rtt_ms != null && __moa.stats.kbps_in != null`, 15000);
  const st = (await get(a)).stats;
  check(stats && st.local_type === 'host' && st.remote_type === 'host', 'статистика: путь и задержка',
    await a.eval(`document.getElementById('stats').textContent`));
  check((await get(a)).status === 'Идёт звонок', 'надпись «Идёт звонок»');

  await a.eval(`document.getElementById('mic').click(); true`);
  check(await a.eval(`__moa.stream.getAudioTracks()[0].enabled === false && document.getElementById('mic').classList.contains('off')`),
    'кнопка «Микрофон» выключает звук');
  await a.eval(`document.getElementById('mic').click(); true`);

  await a.eval(`document.getElementById('flip').click(); true`);
  await sleep(3000);
  const flipped = await get(a);
  check(flipped.c && !/Не удалось/.test(flipped.status), 'кнопка «Повернуть» не рвёт звонок', flipped.status);

  await a.eval(`document.getElementById('report').click(); document.getElementById('fNote').value = 'автопроверка';
    document.getElementById('reportForm').requestSubmit(); true`);
  await a.waitFor(`document.getElementById('reportMsg').textContent.startsWith('Итог отправлен')`, 10000);
  const rep = mock.reports.at(-1)?.report;
  check(rep && rep.ever_connected === true && rep.local_type === 'host' && rep.note === 'автопроверка' && rep.ms_to_connect > 0,
    'итог записан на сервер', rep ? `соединение ${rep.ms_to_connect} мс, задержка ${rep.rtt_avg_ms} мс` : 'итога нет');

  await a.eval(`document.getElementById('hangup').click(); true`);
  const left = await b.waitFor(`/Собеседник вышел/.test(document.getElementById('status').textContent) && __moa.remote === null`, 10000);
  check(left, 'после «Завершить» второе окно видит, что собеседник вышел');

  await a.reload();
  await a.waitFor(`document.readyState === 'complete' && !!document.getElementById('join')`, 15000);
  check(await a.eval(`document.getElementById('room').value === '424242'`), 'код комнаты берётся из ссылки');
  await a.eval(`document.getElementById('join').click(); true`);
  const again = (await a.waitFor('__moa.connected', 40000)) && (await b.waitFor('__moa.connected', 40000));
  check(again, 'повторный вход в ту же комнату снова соединяет');

  const bad = await openPage(mock.pageUrl);
  await bad.eval(`document.getElementById('room').value = '12'; document.getElementById('join').click(); true`);
  check(await bad.eval(`document.getElementById('startMsg').textContent === 'Введите код из 6 цифр.' && !document.getElementById('start').hidden`),
    'неверный код не пускает в комнату');
} catch (e) {
  check(false, 'проверка прервалась', e.message);
} finally {
  try { await cmd('Browser.close'); } catch { /* уже закрыт */ }
  chrome.kill();
  mock.close();
  ws.close();
  rmSync(profile, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok).length;
console.log(failed ? `НЕ ПРОШЛО: ${failed} из ${results.length}` : `ВСЁ ПРОШЛО: ${results.length} из ${results.length}`);
process.exit(failed ? 1 : 0);
