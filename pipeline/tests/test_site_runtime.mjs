#!/usr/bin/env node
/** Dependency-free runtime regressions. The DOM stub checks generated content,
 * state and handlers; browser layout/accessibility require separate visual QA.
 * Synthetic weeks exist only in memory, never under generated data/weeks/.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = file => readFileSync(path.join(root, file), 'utf8');
const html = read('index.html');
const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
  .filter(match => !/\bsrc\s*=/.test(match[1])).map(match => match[2]);
assert.equal(scripts.length, 2, 'Expected before-paint theme script and app script');
const exportCode = `window.TEST = {state, overview, members, leaderboards, stages, dataView,
  trends, render, eventBar, boardKey, rosterRows, badgesFor, visibleBoard, openProfile,
  closeProfile, sync, theme, statusStage, date, t, n, loadWeek,
  setLang:value=>lang=value, getLang:()=>lang, setData:value=>data=value,
  getData:()=>data, getRenderToken:()=>renderToken};`;
assert.match(scripts[1], /\nrender\(\);\n/, 'App startup instrumentation anchor changed');
const app = scripts[1].replace(/\nrender\(\);\n/, '\n' + exportCode + '\n');

function harness({ query = '', storage = {}, twoWeeks = true, preloadOriginal = true, preloadPrior = true } = {}) {
  const nodes = new Map(), errors = [], events = new Map(), requestedScripts = [];
  const location = { search: query, href: 'file://' + root + '/index.html' + query };
  const store = new Map(Object.entries(storage));
  let document;
  function node(selector) {
    if (!nodes.has(selector)) nodes.set(selector, {
      innerHTML: '', value: '', textContent: '', content: '', hidden: false,
      open: false, isConnected: true, dataset: {}, attributes: {}, events: new Map(),
      setAttribute(name, value) { this.attributes[name] = String(value); },
      addEventListener(name, callback) { this.events.set(name, callback); },
      querySelectorAll() { return []; },
      focus() { document.activeElement = this; },
      showModal() { this.open = true; }, close() { this.open = false; },
      select() {}, remove() {},
    });
    return nodes.get(selector);
  }
  document = {
    querySelector: node, querySelectorAll: () => [],
    documentElement: { dataset: { theme: 'dark' } }, activeElement: node('body'),
    addEventListener(name, callback) { events.set(name, callback); },
    createElement(tag) {
      assert.equal(tag, 'script', 'Lazy loading must inject a script');
      return { src: '', removed: false, remove() { this.removed = true; } };
    },
    head: { append(script) { requestedScripts.push(script); } },
  };
  const context = vm.createContext({
    window: { addEventListener(name, callback) { events.set('window:' + name, callback); } },
    document, location, URLSearchParams, URL, Intl, Blob,
    localStorage: { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) },
    history: { replaceState(_state, _title, url) {
      location.href = String(url); location.search = new URL(url).search;
    } },
    console: { error: (...args) => errors.push(args.map(String).join(' ')) },
    setTimeout, navigator: {},
  });
  const run = (code, filename) => new vm.Script(code, { filename }).runInContext(context);
  for (const file of ['data/i18n.js', 'data/manifest.js', 'data/stages.js']) run(read(file), file);
  if (preloadPrior && existsSync(path.join(root, 'data/prior_history.js'))) run(read('data/prior_history.js'), 'data/prior_history.js');
  const manifest = context.window.VS_MANIFEST;
  assert.ok(manifest.length, 'Need at least one generated week');
  const first = manifest[0];
  run(read(`data/weeks/${first.id}/week_data.js`), first.id);
  const original = context.window.VS_WEEKS[first.id];
  original.summary.status = 'final';
  original.summary.stages.forEach(stage => { stage.status = 'final'; stage.winner = 'home'; });
  // Fixture: the real week is treated as a finished home win, whichever alliance's data this is
  Object.assign(original.summary, { score: { home: 13, opp: 0 }, decided: 'home', wins_remaining: 0, leading_live: {} });
  // Use a fixed synthetic date later than the captured fixture. Loading all real
  // weeks is the separate contract check's responsibility.
  const synthetic = JSON.parse(JSON.stringify(original));
  synthetic.summary.id = '2099-10-03';
  Object.assign(synthetic.summary, {
    status: 'in_progress', live_tabs: ['sat', 'week'], captured_at_server: '2099-10-03T15:30:00-02:00',
    score: { home: 2, opp: 7 }, wins_remaining: 4, decided: 'opp', leading_live: { sat: 'home' },
  });
  synthetic.summary.stages.forEach(stage => {
    stage.status = stage.day === 'sat' ? 'live' : 'final';
    stage.winner = stage.day === 'tue' || stage.day === 'sat' ? 'home' : 'opp';
  });
  // A roster turnover regression: one historical player is absent this week.
  const absent = original.members.find(player => !player.not_on_weekly);
  synthetic.members = synthetic.members.filter(player => player.key !== absent.key);
  synthetic.opponents = synthetic.opponents.filter(player => player.key !== absent.key);
  synthetic.others = (synthetic.others || []).filter(player => player.key !== absent.key);
  for (const [board, rows] of Object.entries(synthetic.boards)) {
    const rank = board === 'week' ? absent.weekly_rank : absent.days?.[board]?.rank;
    synthetic.boards[board] = rows.filter(row => row.rank !== rank);
  }
  context.window.VS_MANIFEST = [first];
  if (twoWeeks) {
    context.window.VS_MANIFEST.push({ ...first, id: synthetic.summary.id, status: 'in_progress' });
    context.window.VS_WEEKS[synthetic.summary.id] = synthetic;
  }
  if (!preloadOriginal) delete context.window.VS_WEEKS[first.id];
  run(scripts[0], 'theme prepaint'); run(app, 'dashboard instrumented');
  function completeRealWeek(script) {
    const url = new URL(script.src, location.href);
    const relative = url.pathname.slice(root.length + 1);
    assert.equal(relative, `data/weeks/${first.id}/week_data.js`, 'Only load the real fixture source');
    run(read(relative), relative);
    script.onload();
  }
  return { context, T: context.window.TEST, node, errors, original, synthetic, absent, store, location, document,
    requestedScripts, completeRealWeek, first };
}

const h = harness(), { T, original, synthetic, node } = h;
let combinations = 0;
for (const lang of Object.keys(h.context.window.I18N)) {
  T.setLang(lang);
  for (const view of ['overview', 'record', 'members', 'leaderboards', 'opponent', 'trends', 'stages', 'data']) {
    T.state.view = view; T.state.player = ''; T.state.week = original.summary.id;
    await T.render();
    assert.ok(node('#view').innerHTML.length > 100, `${lang}.${view} did not render`);
    assert.equal(node('#view').attributes['aria-busy'], 'false');
    assert.doesNotMatch(node('#view').innerHTML, /class="view-h"|<h1\b/, 'Panel must not repeat the tab heading');
    assert.equal(node('#view').attributes['aria-labelledby'], `tab-${view}`);
    combinations++;
  }
}
assert.deepEqual(h.errors, [], 'Runtime exceptions or untranslated dynamic keys');

T.setLang('en'); T.setData(original); T.state.week = original.summary.id;
// Daily OCR spelling variations must use the canonical roster identity that the
// pipeline already established by overall rank, including the previous day.
const roster = [...original.members, ...original.opponents, ...(original.others || [])];
let variants = 0;
for (const [board, rows] of Object.entries(original.boards)) for (const row of rows) {
  const player = roster.find(p => board === 'week' ? p.weekly_rank === row.rank : p.days?.[board]?.rank === row.rank);
  if (!player) continue;
  assert.equal(T.boardKey(row, board), player.key, `${board} #${row.rank} canonical key`);
  if (row.player !== player.player) variants++;
}
if (original.summary.snapshots?.week?.source === 'screenshots') {
  assert.ok(variants > 0, 'Real data fixture must cover an OCR spelling variant');
}
Object.assign(T.state, { query: '', tier: 'all', quota: 'all', active: false, sort: 'weekly_points', direction: -1 });
let rows = T.rosterRows(false);
assert.ok(rows.every((row, index) => !index || rows[index - 1].weekly_points >= row.weekly_points));
Object.assign(T.state, { tier: 'titan', quota: 'met', active: true });
assert.ok(T.rosterRows(false).every(player => player.tier === 'titan' && player.quota_met && player.active_days > 0));
Object.assign(T.state, { tier: 'all', quota: 'all', active: false, query: original.members[0].player });
assert.ok(T.rosterRows(false).some(player => player.key === original.members[0].key));
// Achievements follow their definitions on the real fixture.
const earned = T.badgesFor(original), quota = original.summary.quota;
assert.equal(earned.byBadge.mvp?.length, 1, 'Exactly one week MVP');
assert.equal(original.members.find(p => p.key === earned.byBadge.mvp[0].key).alliance_rank, 1);
for (const h of earned.byBadge.six_for_six || []) assert.equal(original.members.find(p => p.key === h.key).active_days, 6);
for (const h of earned.byBadge.photo_finish || []) { const p = original.members.find(x => x.key === h.key); assert.ok(p.weekly_points >= quota && p.weekly_points < quota * 1.05); }
for (const h of earned.byBadge.server_top10 || []) assert.ok(original.members.find(p => p.key === h.key).weekly_rank <= 10);
assert.ok(!earned.byBadge.comeback && !earned.byBadge.personal_best, 'First tracked week has no week-over-week badges');
const awardsOverview = T.overview();
const presentedIds = [...awardsOverview.matchAll(/data-award="([a-z0-9_]+)"/g)].map(m=>m[1]);
assert.deepEqual(presentedIds.sort(), Object.keys(earned.byBadge).sort(), 'Highlights and catalog together must contain every earned award exactly once');
const highlights=awardsOverview.split('<details class="award-catalog">')[0];
assert.equal(highlights.match(/data-award="/g).length, 3);
assert.doesNotMatch(highlights, /data-award="unstoppable"/);
if(earned.byBadge.ten_times) assert.match(highlights, /data-award="ten_times"/);
const attendance = awardsOverview.match(/data-award="six_for_six"[\s\S]*?<\/details>/)?.[0];
assert.ok(earned.byBadge.six_for_six.length > 20, 'Fixture should exercise an originally hidden award list');
assert.match(attendance, /<details class="b-more">/);
assert.equal([...attendance.matchAll(/data-player="/g)].length, earned.byBadge.six_for_six.length, 'Every recipient must be available, including for large awards');
Object.assign(T.state, { tab: 'week', side: 'home', query: '' });
assert.ok(T.visibleBoard().every(row => row.alliance_tag === original.summary.home.tag));

// A Saturday lead must not add its four wins to the finalized score.
T.setData(synthetic); T.state.week = synthetic.summary.id; T.state.view = 'overview';
const overview = T.overview();
T.eventBar();
const eventBar = node('#eventBar').innerHTML;
assert.match(eventBar, /class="score num">2 : 7<\/span>/);
assert.doesNotMatch(overview, /class="(?:score num|team-name)/, 'Do not repeat the matchup below the header');
assert.ok(eventBar.includes(T.t('in_progress')) && overview.includes(T.t('leading')));
assert.match(overview, /data-view="leaderboards" data-board="sat"/);
assert.ok(overview.includes(T.t('provisional_short')));
assert.ok(!eventBar.includes('class="score num">6 : 7'));
assert.ok(eventBar.includes('>Snapshot: ~16:00 (UTC-2)</span>'), 'Show the rounded capture hour with a visible label');
const savedTime=synthetic.summary.captured_at_server;
synthetic.summary.captured_at_server='2099-10-03T01:55:00Z'; T.eventBar();
assert.ok(node('#eventBar').innerHTML.includes('>Snapshot: ~00:00 (UTC-2)</span>'), 'Rounded midnight uses 00:00, not 24:00');
synthetic.summary.captured_at_server=savedTime; T.eventBar();
assert.ok(!eventBar.includes('server time') && !eventBar.includes('to clinch'));
T.state.view = 'leaderboards'; T.state.tab = 'week';
const boards = T.leaderboards();
assert.match(boards, />Snapshot: ~\d{2}:00 \(UTC-2\)<\/span>/, 'Board badge shows its own 24-hour capture hour');
const partial = JSON.parse(JSON.stringify(synthetic));
partial.boards.sat = [];
partial.summary.stages.find(s=>s.day==='sat').status='pending';
partial.boards.week.forEach(row => { row.raw = 'synthesized_from_days'; });
delete partial.summary.snapshots.week;
delete partial.summary.snapshots.sat;
T.setData(partial);
const unplayed=T.overview().match(/class="day-cell not-started"[\s\S]*?<\/span><\/div><\/div>/)?.[0];
assert.ok(unplayed && unplayed.includes(T.t('pending')));
assert.doesNotMatch(unplayed, /class="(?:dc-vals|meter thin|dc-mvp ellipsis)"/, 'Pending stages must not show a false points split or MVP');
assert.ok(T.leaderboards().includes(T.t('derived_board')), 'Calculated weekly board must be labeled');
const capturePage = T.dataView();
assert.ok(capturePage.includes(T.t('derived_checksum')), 'Calculated totals must not be presented as independently verified');
assert.match(capturePage, /data-download="mon"[\s\S]*data-download="week"/);
assert.doesNotMatch(capturePage, /data-download="sat"/, 'Unavailable boards must not offer empty downloads');
T.state.tab = 'sat';
assert.ok(T.leaderboards().includes(T.t('not_captured_short')));
assert.doesNotMatch(T.leaderboards(), /data-download=/);
T.setData(synthetic); T.state.tab = 'week';
const tied = { ...synthetic.summary.stages.at(-1), home_points: 10, opp_points: 10 };
synthetic.summary.leading_live.sat = 'tie';
assert.ok(T.statusStage(tied).includes(T.t('undecided')));
assert.ok(T.statusStage({ ...tied, status: 'final', winner: 'tie' }).includes(T.t('undecided')));
synthetic.summary.leading_live.sat = 'home';
T.state.view = 'trends'; T.state.player = ''; await T.render();
assert.match(node('#view').innerHTML, /<strong>1 – 0<\/strong>/, 'Clinched but live match must not count as a completed loss');
assert.match(node('#view').innerHTML, /<tr><td>Sat<\/td><td>1<\/td><td>1<\/td><td>100%<\/td><\/tr>/, 'Live Saturday must not enter stage win rate');
synthetic.summary.status = 'final'; synthetic.summary.decided = 'opp';
synthetic.summary.stages.at(-1).status = 'final'; synthetic.summary.stages.at(-1).winner = 'opp';
await T.render();
assert.match(node('#view').innerHTML, /<strong>1 – 1<\/strong>/, 'Completed loss must enter the record');
assert.match(node('#view').innerHTML, /<tr><td>Sat<\/td><td>1<\/td><td>2<\/td><td>50%<\/td><\/tr>/, 'Final Saturday must enter stage win rate');

// Regression: weekly score counts daily "wins" values (1+2+2+2+2+4=13), with final Saturday valid
// for the day (e.g. winning Mon-Fri = 9 wins and losing final Saturday = 4 wins gives 9:4 home win).
const nineFour = JSON.parse(JSON.stringify(original));
nineFour.summary.score = { home: 9, opp: 4 };
nineFour.summary.decided = 'home';
nineFour.summary.stages.forEach(s => { s.status = 'final'; s.winner = s.day === 'sat' ? 'opp' : 'home'; });
T.setData(nineFour); T.state.week = nineFour.summary.id; T.state.view = 'overview';
T.eventBar();
assert.match(node('#eventBar').innerHTML, /class="score num">9 : 4<\/span>/, 'Header must show the 9:4 daily-wins total');
assert.ok(node('#eventBar').innerHTML.includes(T.t('won_by', { name: `[${nineFour.summary.home.tag}]` })));
T.setData(synthetic); T.state.week = synthetic.summary.id;

// Missing-current-player profiles must label their source week and preserve history.
T.state.player = ''; T.state.week = synthetic.summary.id; T.setData(synthetic);
await T.openProfile(h.absent.key);
assert.equal(node('#profile').open, true);
assert.ok(node('#profileBody').innerHTML.includes(T.date(original.summary.id)), 'Historical stats must identify their source week');
assert.ok(node('#profileBody').innerHTML.includes(T.t('profile_absent', { date: T.date(original.summary.id) })), 'Historical profile must explain the source of its statistics');
assert.ok(node('#profileHistory').innerHTML.includes(T.date(original.summary.id)));
T.closeProfile();
assert.equal(T.state.player, ''); assert.equal(node('#profile').open, false);

const deep = harness({ query: `?week=${original.summary.id}&view=leaderboards&tab=thu&player=${encodeURIComponent(h.absent.key)}&lang=fr&theme=light`, storage: { 'bigg.lang': 'de', 'bigg.theme': 'dark' } });
assert.equal(deep.T.state.week, original.summary.id);
assert.equal(deep.T.state.view, 'leaderboards'); assert.equal(deep.T.state.tab, 'thu');
assert.equal(deep.T.state.player, h.absent.key); assert.equal(deep.T.getLang(), 'fr');
assert.equal(deep.document.documentElement.dataset.theme, 'light');
await deep.T.render(); deep.T.sync();
assert.ok(deep.node('#view').innerHTML.includes('Instantané') && deep.node('#view').innerHTML.includes('(UTC-2)'), 'French board snapshot stays labeled and compact');
for (const [key, value] of Object.entries({ week: original.summary.id, view: 'leaderboards', tab: 'thu', player: h.absent.key, lang: 'fr', theme: 'light' })) {
  assert.equal(new URL(deep.location.href).searchParams.get(key), value, `Deep link ${key}`);
}
deep.T.state.view = 'overview';
await deep.T.render();
assert.ok(deep.node('#eventBar').innerHTML.includes('Instantané') && deep.node('#eventBar').innerHTML.includes('(UTC-2)'), 'French week snapshot stays labeled and compact');
deep.node('#themeToggle').events.get('click')();
assert.equal(deep.store.get('bigg.theme'), 'dark');
assert.equal(new URL(deep.location.href).searchParams.get('theme'), 'dark');
const stored = harness({ storage: { 'bigg.lang': 'ko', 'bigg.theme': 'light' } });
assert.equal(stored.T.getLang(), 'ko'); assert.equal(stored.document.documentElement.dataset.theme, 'light');
assert.equal(stored.T.state.week, synthetic.summary.id, 'Newest week is default');
const one = harness({ twoWeeks: false });
one.T.state.view = 'trends'; await one.T.render();
assert.ok(one.node('#view').innerHTML.includes(one.T.t('need_two')), 'Single-week empty state');

// Loading is selection-driven, versioned, shared between concurrent callers,
// and recoverable after a failed script request. Execute the real week source
// through the fake script element instead of substituting a synthetic file.
const lazy = harness({ preloadOriginal: false });
assert.equal(lazy.requestedScripts.length, 0, 'Initialization must not request all weeks');
const load = lazy.T.loadWeek(lazy.first.id), concurrent = lazy.T.loadWeek(lazy.first.id);
assert.equal(concurrent, load, 'Concurrent callers must share the pending load');
assert.equal(lazy.requestedScripts.length, 1, 'Only one script for concurrent calls');
assert.equal(lazy.requestedScripts[0].src,
  `data/weeks/${lazy.first.id}/week_data.js?v=${encodeURIComponent(lazy.first.data_version)}`,
  'Week script must use its manifest data_version');
lazy.completeRealWeek(lazy.requestedScripts[0]);
assert.equal((await load).summary.id, lazy.first.id);
await lazy.T.loadWeek(lazy.first.id);
assert.equal(lazy.requestedScripts.length, 1, 'Loaded weeks must not request another script');

const retry = harness({ preloadOriginal: false });
const failed = retry.T.loadWeek(retry.first.id);
const rejection = assert.rejects(failed, /Script load failed/);
retry.requestedScripts[0].onerror();
await rejection;
assert.equal(retry.requestedScripts[0].removed, true, 'Failed script must be removed');
const retried = retry.T.loadWeek(retry.first.id);
assert.notEqual(retried, failed, 'Retry must create a fresh promise');
assert.equal(retry.requestedScripts.length, 2, 'Retry must create a fresh script');
retry.completeRealWeek(retry.requestedScripts[1]);
assert.equal((await retried).summary.id, retry.first.id);

// BIGG newcomers collapse, unaltered 2026-12-05 totals, and carried-forward P2MP records.
T.setLang('en'); T.setData(original); T.state.week = original.summary.id; T.state.view = 'overview';
assert.equal(original.summary.score.home, 13);
assert.equal(original.summary.score.opp, 0);
assert.equal(original.summary.weekly_points.home, 2630001227);
const biggOverview = T.overview();
assert.match(biggOverview, /<details class="newcomers-fold">/, 'Many newcomers must collapse by default');
assert.doesNotMatch(biggOverview, /<details class="newcomers-fold" open>/, 'Collapsed newcomers must not have open attribute');

// Record view with carried-forward P2MP columns ON vs OFF.
const recH = harness({ twoWeeks: false });
recH.T.state.view = 'record';
await recH.T.render();
const recHtml = recH.node('#view').innerHTML;
assert.ok(recHtml.includes('prior-col') && recHtml.includes('[P2MP]'), 'Record view must include prior P2MP columns by default');
assert.ok(recHtml.includes('+7 prior [P2MP] weeks'), 'Weeks tracked subtext must report carried-forward P2MP weeks');
assert.match(recHtml, /<strong>1<\/strong>/, 'Weeks tracked KPI must keep Bigg actual week count');
assert.match(recHtml, /<span class="tile-label">Below quota · Dec 5<\/span><strong>6<\/strong>/, 'Below quota KPI must exclude 40 exempt newcomers');
for (const mkey of ['jsp', 'llnk', 'jobol']) {
  const rowMatch = recHtml.match(new RegExp(`data-player="${mkey}"[\\s\\S]*?<\\/tr>`))?.[0];
  assert.ok(rowMatch, `Missing ${mkey} row in Record table`);
  const selCell = rowMatch.match(/<td class="sel">([\s\S]*?)<\/td>/)?.[1] || '';
  assert.ok(selCell.includes('class="wk joined"') && !selCell.includes('class="wk below"'), `${mkey} Bigg Dec 5 cell must show joined (+), not red X (below)`);
}
recH.T.state.includePrior = false;
await recH.T.render();
assert.doesNotMatch(recH.node('#view').innerHTML, /class="prior-col"/, 'Turning off prior history must hide P2MP columns');

// Merged player profiles (JSP, LlNK, JoboL) preserve Bigg Dec 5 values and surface P2MP history.
await recH.T.openProfile('jsp');
assert.equal(recH.node('#profile').open, true);
assert.ok(recH.node('#profileBody').innerHTML.includes('From [P2MP]'));
assert.ok(recH.node('#profileBody').innerHTML.includes('class="st joined"'), 'JSP header must show joined status instead of red X');
assert.doesNotMatch(recH.node('#profileBody').innerHTML.split('id="profileHistory"')[0], /class="st below"/, 'JSP header must not show red X below');
assert.ok(recH.node('#profileInsights').innerHTML.includes('Carried forward from [P2MP]: met quota in 7 of 7 weeks'));
assert.ok(recH.node('#profileHistory').innerHTML.includes('[P2MP]') && recH.node('#profileHistory').innerHTML.includes('[Bigg]'));
assert.ok(recH.node('#profileHistory').innerHTML.includes('72,566,092'), 'JSP P2MP history must include prior weeks');
assert.ok(recH.node('#profileHistory').innerHTML.includes('class="st joined"') && !recH.node('#profileHistory').innerHTML.includes('class="st below"'), 'JSP Bigg Dec 5 profile row must show joined instead of red X');
recH.T.closeProfile();

await recH.T.openProfile('llnk');
assert.ok(recH.node('#profileHistory').innerHTML.includes('34,791,618'), 'LlNK OCR-bridged Oct 3 P2MP week must be carried forward');
assert.ok(recH.node('#profileHistory').innerHTML.includes('19,420,238'), 'LlNK Dec 5 P2MP score must be preserved without left LINK noise');
recH.T.closeProfile();

await recH.T.openProfile('jobol');
assert.ok(recH.node('#profileInsights').innerHTML.includes('24.1M') || recH.node('#profileInsights').innerHTML.includes('24,129,618'));
assert.ok(recH.node('#profileHistory').innerHTML.includes('900,844'), 'JoboL Bigg Dec 5 actual score must remain unchanged');
assert.ok(recH.node('#profileHistory').innerHTML.includes('class="st joined"') && !recH.node('#profileHistory').innerHTML.includes('class="st below"'), 'JoboL Bigg Dec 5 profile row must show joined instead of red X');
recH.T.closeProfile();

// Members view renders joined status without red X or deficit for JSP.
recH.T.state.view = 'members'; recH.T.state.query = 'JSP';
await recH.T.render();
const jspMem = recH.node('#view').innerHTML.match(/data-player="jsp"[\s\S]*?<\/tr>/)?.[0] || '';
assert.ok(jspMem.includes('class="st joined"') && !jspMem.includes('class="st below"') && !jspMem.includes('−11.4M'), 'Members table must show joined without red X or deficit for merged newcomers');
recH.T.state.query = '';

// Standalone live logs page (/logs/index.html)
const logsHtml = read('logs/index.html');
const logsScripts = [...logsHtml.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
  .filter(match => !/\bsrc\s*=/.test(match[1])).map(match => match[2]);
assert.equal(logsScripts.length, 2, 'Expected before-paint theme script and standalone logs app script');
assert.match(logsScripts[1], /\nrender\(\);\n/, 'Logs startup instrumentation anchor changed');
const logsExport = `window.TEST_LOGS = {state, render, filteredLogsRows, setLang:v=>lang=v, getLang:()=>lang};`;
const logsApp = logsScripts[1].replace(/\nrender\(\);\n/, '\n' + logsExport + '\n');
function logsHarness({ query = '' } = {}) {
  const nodes = new Map(), errors = [], events = new Map(), requestedScripts = [];
  const location = { search: query, href: 'file://' + root + '/logs/index.html' + query };
  const store = new Map();
  let document;
  function node(selector) {
    if (!nodes.has(selector)) nodes.set(selector, {
      innerHTML: '', value: '', textContent: '', content: '', hidden: false,
      open: false, isConnected: true, dataset: {}, attributes: {}, events: new Map(),
      setAttribute(name, value) { this.attributes[name] = String(value); },
      addEventListener(name, callback) { this.events.set(name, callback); },
      querySelectorAll() { return []; }, focus() {}, showModal() {}, close() {}, select() {}, remove() {},
    });
    return nodes.get(selector);
  }
  document = {
    querySelector: node, querySelectorAll: () => [],
    documentElement: { dataset: { theme: 'dark' } }, activeElement: node('body'),
    addEventListener(name, callback) { events.set(name, callback); },
    createElement(tag) { assert.equal(tag, 'script'); return { src: '', removed: false, remove() { this.removed = true; } }; },
    head: { append(script) { requestedScripts.push(script); } },
  };
  const context = vm.createContext({
    window: { addEventListener(name, callback) { events.set('window:' + name, callback); } },
    document, location, URLSearchParams, URL, Intl, Blob,
    localStorage: { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) },
    history: { replaceState(_s, _t, url) { location.href = String(url); location.search = new URL(url).search; } },
    console: { error: (...args) => errors.push(args.map(String).join(' ')) },
    setTimeout, navigator: {},
  });
  const run = (code, filename) => new vm.Script(code, { filename }).runInContext(context);
  for (const file of ['data/site.js', 'data/i18n.js']) run(read(file), file);
  run(logsScripts[0], 'logs theme prepaint'); run(logsApp, 'logs standalone instrumented');
  return { context, T: context.window.TEST_LOGS, node, errors, requestedScripts, location };
}

const logsH = logsHarness();
const logsRender = logsH.T.render();
await Promise.resolve();
await Promise.resolve();
assert.equal(logsH.requestedScripts.length, 1, 'Opening standalone logs must lazy-load ../data/logs/index.js');
assert.equal(logsH.requestedScripts[0].src, '../data/logs/index.js');
const mId = '2026-12';
logsH.context.window.VS_LOGS_INDEX = { schema_version: 1, server_id: '117', alliance_id: '31818', alliance_tag: h.first.home?.tag || 'Bigg', updated_at_utc: '2026-12-06T12:00:00Z', months: [{ month: mId, data_version: 'abc1234567', oplogs: 2, combats: 1, war: 1, members: 1, tech: 0, job: 0, city: 0, building: 0 }] };
logsH.requestedScripts[0].onload();
await Promise.resolve();
assert.equal(logsH.requestedScripts.length, 2, 'Standalone logs must lazy-load month bundle with version');
assert.equal(logsH.requestedScripts[1].src, '../data/logs/2026-12.js?v=abc1234567');
logsH.context.window.VS_LOGS_MONTHS = {
  [mId]: {
    schema_version: 1, month: mId, updated_at_utc: '2026-12-06T12:00:00Z',
    oplogs: [
      { id: 'op1', cat: 'war', type: 'member_attack', ts: 1796510000000, member: h.original.members[0]?.player || 'Jeff', enemy: 'Foe1', enemy_tag: 'DOOM', won: true, def_sid: 119, def_x: 612, def_y: 718, combat_id: 'm:999' },
      { id: 'op2', cat: 'members', type: 'join', ts: 1796510300000, player: 'Rook' },
    ],
    combats: [
      { id: 'm:999', mail_id: '999', ts: 1796510035000, role: 'attack', won: true, is_pvp: true, reporter_name: h.original.members[0]?.player || 'Jeff', enemy_killed: 18420, own_lost: 1200, attacker: { name: 'Jeff', tag: 'Bigg', power: 54000000, troops: 120000, lost: 1200, dead: 310 }, defender: { name: 'Foe1', tag: 'DOOM', sid: 119, x: 612, y: 718, power: 41000000, troops: 110000, lost: 18420, dead: 4200, drill_dead: 14220 } },
    ],
  },
};
logsH.requestedScripts[1].onload();
await logsRender;
assert.ok(logsH.node('#view').innerHTML.includes('Foe1'));
assert.ok(logsH.node('#view').innerHTML.includes('18,420'));
assert.ok(logsH.node('#view').innerHTML.includes('Rook'));
logsH.T.state.cat = 'combats';
await logsH.T.render();
assert.ok(logsH.node('#view').innerHTML.includes('18,420'));
assert.ok(logsH.node('#view').innerHTML.includes('class="toggle"'));
for (const l of Object.keys(logsH.context.window.I18N)) {
  logsH.T.setLang(l);
  await logsH.T.render();
  assert.ok(logsH.node('#view').innerHTML.includes('Foe1'));
}

assert.deepEqual([...h.errors, ...deep.errors, ...stored.errors, ...one.errors, ...lazy.errors, ...retry.errors, ...recH.errors, ...logsH.errors], []);
console.log(`Site runtime checks passed: ${combinations} view/language combinations, canonical OCR identities, filters, achievements, live scores, records, profiles, deep links, themes and lazy-load recovery.`);
