const test = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { createRendererServer, installBrowserGlobals } = require('../lib/rendererTestHarness');

test('D7 Voice parent updates do not construct hidden People rows', async t => {
  installBrowserGlobals(t);
  globalThis.__peopleRenderReact = React;
  globalThis.__peopleRenderJsx = require('react/jsx-runtime');
  globalThis.__peopleRenderJsxDev = require('react/jsx-dev-runtime');
  globalThis.__peopleRenderPeople = Array.from({length:500}, (_, i) => ({
    id: i+1, displayName: `Person ${i}`, email: '', noteCount: 1, meetingCount: 1,
    segmentCount: 1, duplicates: [], hasVoice: false, exemplars: [],
    voiceProgress: { usable: false, cleanSpans: 0, meetings: 0 },
  }));
  t.after(() => {
    delete globalThis.__peopleRenderReact;
    delete globalThis.__peopleRenderJsx;
    delete globalThis.__peopleRenderJsxDev;
    delete globalThis.__peopleRenderPeople;
    delete globalThis.__peopleRenderArray;
    delete globalThis.__peopleRenderView;
  });
  const exports = Object.keys(React).filter(key => key !== 'useState' && key !== 'default')
    .map(key => `export const ${key} = R.${key};`).join('\n');
  const vite = await createRendererServer(t, { cachePrefix: 'people-hidden-', noExternal: ['react'], resolveAlias: { '@': require('node:path').resolve(__dirname, '../../src') }, mockModules: {
    react: `const R = globalThis.__peopleRenderReact; export default R; ${exports}
      export const useState = initial => R.useState(Array.isArray(initial) && globalThis.__peopleRenderArray++ === 0
        ? globalThis.__peopleRenderPeople : initial === true ? false : initial);`,
    'react/jsx-runtime': 'export const {jsx,jsxs,Fragment} = globalThis.__peopleRenderJsx;',
    'react/jsx-dev-runtime': 'export const {jsxDEV,Fragment} = globalThis.__peopleRenderJsxDev;',
    'react-i18next': 'export const useTranslation = () => ({t: key => key});',
    'useUiLocale': 'export const useUiLocale = () => "en";',
    'useSubTab': 'export const useSubTab = () => [globalThis.__peopleRenderView, () => {}];',
    'useToast': 'export const useToast = () => ({toast() {}});',
  }});
  const { default: PeoplePage } = await vite.ssrLoadModule('/components/settings/PeoplePage.tsx');
  globalThis.__peopleRenderView = 'people';
  globalThis.__peopleRenderArray = 0;
  const control = renderToStaticMarkup(React.createElement(PeoplePage));
  assert.equal((control.match(/data-person-row=/g) || []).length, 500, 'fixture must render all 500 people on People tab');
  globalThis.__peopleRenderView = 'voice';
  const times = [];
  let hiddenRows = 0;
  for(let i=0;i<3;i++) {
    globalThis.__peopleRenderArray = 0;
    const start = performance.now();
    const html = renderToStaticMarkup(React.createElement(PeoplePage));
    times.push(performance.now()-start);
    hiddenRows = (html.match(/data-person-row=/g) || []).length;
  }
  times.sort((a,b)=>a-b);
  console.log(JSON.stringify({people:500, hiddenRows, medianMs:times[1]}));
  assert.equal(hiddenRows, 0, 'Voice renders must not build the hidden People list');
});
