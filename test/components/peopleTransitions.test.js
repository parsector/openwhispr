/* global window, document, HTMLMediaElement */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const createTempDir = require('../lib/tempDir');

async function fixture(t) {
  const cacheDir = createTempDir('people-browser-vite-');
  const mocks = {
    'react-i18next': 'const t = (key, opts) => key + (opts?.notes ? `:${opts.notes}` : ""); export const useTranslation = () => ({t, i18n: {language:"en"}});',
    'useToast': 'export const useToast = () => ({toast() {}});',
    '__round2_entry.tsx': `import React from 'react'; import {createRoot} from 'react-dom/client';
      import PeoplePage from '/components/settings/PeoplePage.tsx'; import '/index.css';
      createRoot(document.getElementById('root')).render(React.createElement(PeoplePage));`,
  };
  const server = http.createServer();
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const vite = await (await import('vite')).createServer({
    root: path.resolve(__dirname, '../../src'), configFile: false, cacheDir, appType: 'custom', logLevel: 'silent',
    resolve: { alias: { '@': path.resolve(__dirname, '../../src') } },
    optimizeDeps: { include: ['react', 'react-dom/client', 'react/jsx-runtime'], entries: [path.resolve(__dirname, '../../src/components/settings/PeoplePage.tsx')] },
    plugins: [(await import('@tailwindcss/vite')).default(), { name: 'people-browser-fixture', enforce: 'pre',
      resolveId(source) { const key = Object.keys(mocks).find(k => source.endsWith(k)); return key ? '\0mock:'+key : null; },
      load(id) { return id.startsWith('\0mock:') ? mocks[id.slice(6)] : null; },
    }], server: { middlewareMode: true, hmr: { server, clientPort: server.address().port } },
  });
  t.after(async () => { await vite.close(); fs.rmSync(cacheDir, {recursive:true,force:true}); });
  server.on('request', (req, res) => {
    if (req.url === '/') { res.setHeader('content-type', 'text/html'); res.end('<div id="root"></div><script type="module" src="/__round2_entry.tsx"></script>'); }
    else vite.middlewares(req, res, () => { res.statusCode = 404; res.end(); });
  });
  t.after(() => new Promise(r => { server.closeAllConnections(); server.close(r); }));
  const browser = await require('playwright').chromium.launch({ headless: true, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('response', response => { if (response.status() >= 400) console.error('response:', response.status(), response.url()); });
  page.on('console', msg => { if (msg.type() === 'error') console.error('browser:', msg.text()); });
  page.on('pageerror', e => { errors.push(e.message); console.error('pageerror:', e.message); });
  await page.addInitScript(() => {
    window.__playStates = [];
    const nativePlay = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function() {
      window.__playStates.push({ muted: this.muted, volume: this.volume });
      return nativePlay.call(this);
    };
    const person = { id: 1, displayName: 'Alice', email: '', noteCount: 1, meetingCount: 1, segmentCount: 1,
      duplicates: [], hasVoice: true, exemplars: [{ id: 'sample', durationSeconds: 8, createdAt: '2026-11-01', audio: { state: 'available' } }],
      voiceProgress: { usable: true, cleanSpans: 3, meetings: 2 } };
    window.__peopleChanged = () => {};
    window.electronAPI = {
      listPeople: async () => { if (window.__failRefresh) throw Error('refresh failed'); return [person]; },
      listPeopleActions: async () => [],
      onPeopleChanged: cb => { window.__peopleChanged = cb; return () => {}; },
      previewPersonAction: () => new Promise(r => { window.__resolvePreview = r; }),
      playVoiceEnrollmentCandidate: async () => {
        const bytes = new Uint8Array(44 + 24000 * 2 * 8), view = new DataView(bytes.buffer);
        const text = (at,s) => [...s].forEach((c,i) => bytes[at+i] = c.charCodeAt(0));
        text(0,'RIFF'); view.setUint32(4,bytes.length-8,true); text(8,'WAVEfmt '); view.setUint32(16,16,true);
        view.setUint16(20,1,true); view.setUint16(22,1,true); view.setUint32(24,24000,true); view.setUint32(28,48000,true);
        view.setUint16(32,2,true); view.setUint16(34,16,true); text(36,'data'); view.setUint32(40,bytes.length-44,true);
        for (let i = 0; i < 24000 * 8; i++) view.setInt16(44 + i * 2, Math.round(10000 * Math.sin(i / 24)), true);
        let raw=''; for(const byte of bytes) raw += String.fromCharCode(byte);
        return { wav: btoa(raw) };
      },
    };
  });
  await vite.transformRequest('/__round2_entry.tsx');
  await vite.waitForRequestsIdle();
  await vite.environments.client.depsOptimizer?.scanProcessing;
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.locator('[data-person-row="1"]').waitFor({ timeout: 15000 }).catch(e => { throw Error(`${e.message}; browser errors: ${errors.join('; ')}`); });
  const voice = () => page.getByRole('tab', { name: 'people.voiceSettings', exact: true }).click();
  const people = () => page.getByRole('tab', { name: 'people.tabs.people', exact: true }).click();
  return { page, errors, voice, people };
}

test('R8 paused, seeked and finished approved audio survives real tab transitions', async t => {
  const f = await fixture(t);
  await f.page.getByRole('button', { name: 'people.listen', exact: true }).click();
  await f.page.waitForFunction(() => document.querySelector('audio')?.readyState >= 1);
  await f.page.locator('audio').evaluate(audio => { audio.pause(); audio.currentTime = 3; audio.volume = 0.25; });
  await f.voice();
  assert.equal(await f.page.locator('[data-person-row]').count(), 0);
  await f.people();
  await f.page.waitForFunction(() => document.querySelector('audio')?.readyState >= 1);
  const state = await f.page.locator('audio').evaluate(a => ({ paused: a.paused, time: a.currentTime, volume: a.volume }));
  assert.equal(state.paused, true, 'returning must not restart paused playback');
  assert.ok(Math.abs(state.time - 3) < 0.1, `restored seek position: ${state.time}`);
  assert.equal(state.volume, 0.25);
  await f.page.locator('audio').evaluate(async a => { a.currentTime = 2; a.muted = true; await a.play(); });
  await f.voice(); await f.people();
  await f.page.waitForFunction(() => document.querySelector('audio')?.readyState >= 1);
  const playing = await f.page.locator('audio').evaluate(a => ({ paused: a.paused, time: a.currentTime, volume: a.volume, muted: a.muted }));
  assert.equal(playing.paused, false, 'actively playing audio resumes');
  assert.ok(playing.time >= 2 && playing.time < 4);
  assert.equal(playing.volume, 0.25);
  assert.equal(playing.muted, true, 'N4 native mute survives resumed playback');
  assert.deepEqual(await f.page.evaluate(() => window.__playStates.at(-1)), { muted: true, volume: 0.25 },
    'N4 mute is restored before play is called');
  await f.page.locator('audio').evaluate(a => { a.currentTime = a.duration; a.pause(); });
  await f.voice(); await f.people();
  await f.page.waitForFunction(() => document.querySelector('audio')?.readyState >= 1);
  assert.equal(await f.page.locator('audio').evaluate(a => a.paused && Math.abs(a.currentTime - a.duration) < 0.1), true);
  assert.deepEqual(f.errors, []);
});

test('D7 real tab transitions retain rename draft, selected person and pending request result', async t => {
  const f = await fixture(t);
  await f.page.locator('[data-rename-trigger="1"]').click();
  await f.page.getByRole('textbox', { name: 'people.newName' }).fill('Alice draft');
  await f.voice(); await f.people();
  assert.equal(await f.page.getByRole('textbox', { name: 'people.newName' }).inputValue(), 'Alice draft');
  await f.page.getByRole('button', { name: 'people.cancel', exact: true }).click();
  await f.page.locator('[data-person-menu="1"]').click();
  await f.page.getByRole('menuitem', { name: 'people.actions.reset', exact: true }).click();
  await f.page.waitForFunction(() => !!window.__resolvePreview);
  await f.voice();
  await f.page.evaluate(() => window.__resolvePreview({ success: true, voiceSamples: 3, noteCount: 7, segmentCount: 8 }));
  await f.people();
  assert.equal(await f.page.getByRole('alertdialog').count(), 1, 'selected person survives');
  assert.ok((await f.page.getByRole('alertdialog').textContent()).includes('people.resetPreview:7'), 'request result settles while rows are unmounted');
  assert.deepEqual(f.errors, []);
});
