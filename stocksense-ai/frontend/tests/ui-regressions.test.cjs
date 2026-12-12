'use strict';

// Run with node --test and PLAYWRIGHT_MODULE + PLAYWRIGHT_CHROMIUM_EXECUTABLE
// pointing to existing cached installations. No installs, backend, or shared
// dev server. Every run owns a private copy, a fresh browser and port 8899.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { createWriteStream } = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { EventEmitter, once } = require('node:events');

assert.ok(process.env.PLAYWRIGHT_MODULE, 'Set PLAYWRIGHT_MODULE to the cached Playwright module');
assert.ok(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE, 'Set PLAYWRIGHT_CHROMIUM_EXECUTABLE to cached Chromium');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE);
const FRONTEND = path.resolve(__dirname, '..');
const ORIGIN = 'http://127.0.0.1:8899';
const API = 'http://127.0.0.1:18991'; // Intercepted, never a listening backend.
const STAMP = '2026-11-20T15:30:00Z';
let browser, server, scratch, logStream;

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

before(async () => {
  // A bind probe (not an HTTP request): refuse an occupied port, never reuse it.
  const probe = net.createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(8899, '127.0.0.1', resolve);
  });
  await new Promise((resolve) => probe.close(resolve));
  scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'stocksense-ui-regressions-'));
  await fs.chmod(scratch, 0o700);
  const copy = path.join(scratch, 'frontend');
  await fs.cp(FRONTEND, copy, {
    recursive: true,
    filter: (file) => {
      const name = path.basename(file);
      return !name.startsWith('.env') && !['node_modules', '.next', '.git'].includes(name);
    },
  });
  await fs.symlink(path.join(FRONTEND, 'node_modules'), path.join(copy, 'node_modules'), 'dir');
  const offline = path.join(copy, 'tests', 'ui-regressions-offline.cjs');
  logStream = createWriteStream(path.join(scratch, 'next.log'));
  const ready = deferred();
  let output = '';
  server = spawn(process.execPath, [
    path.join(FRONTEND, 'node_modules', 'next', 'dist', 'bin', 'next'),
    'dev', copy, '--webpack', '--hostname', '127.0.0.1', '--port', '8899',
  ], {
    cwd: copy,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    // Deliberate environment allowlist: do not inherit API keys or .env values.
    env: {
      PATH: process.env.PATH,
      HOME: scratch,
      TMPDIR: scratch,
      NODE_ENV: 'development',
      NEXT_TELEMETRY_DISABLED: '1',
      NEXT_PUBLIC_API_URL: API,
      NEXT_FONT_GOOGLE_MOCKED_RESPONSES: offline,
      STOCKSENSE_UI_OFFLINE: '1',
      NODE_OPTIONS: `--require=${offline}`,
    },
  });
  for (const stream of [server.stdout, server.stderr]) {
    stream.on('data', (chunk) => {
      logStream.write(chunk);
      output = (output + chunk.toString()).slice(-20000);
      if (/Ready in/.test(output)) ready.resolve();
    });
  }
  const timer = setTimeout(() => ready.resolve(new Error(`Isolated Next did not start: ${output}`)), 60000);
  server.once('error', (error) => ready.resolve(error));
  server.once('exit', (code) => ready.resolve(new Error(`Isolated Next exited ${code}: ${output}`)));
  const error = await ready.promise;
  clearTimeout(timer);
  if (error) throw error;
  console.log(`ISOLATED_FRONTEND=${copy} NEXT_PID=${server.pid} LOG=${path.join(scratch, 'next.log')}`);
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    args: ['--disable-background-networking', '--disable-component-update', '--no-proxy-server',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
  });
}, { timeout: 90000 });

after(async () => {
  await browser?.close();
  if (server && server.exitCode === null && server.signalCode === null) {
    const exited = once(server, 'exit');
    // This process group was created by this test; never signal a shared server.
    process.kill(-server.pid, 'SIGTERM');
    const timer = setTimeout(() => {
      try { process.kill(-server.pid, 'SIGKILL'); } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }, 5000);
    await exited;
    clearTimeout(timer);
  }
  logStream?.end();
  if (scratch) console.log(`ISOLATED_SERVER_STOPPED; retained offline snapshot: ${scratch}`);
});

// Fixtures follow src/types/stock.ts and backend routes sentiment.py,
// anomalies.py, websocket.py and portfolio.py. Only the explicitly tested
// nullable fields depart from the frontend's currently too-narrow TS types.
function prediction(ticker, current = ticker === 'AAPL' ? 217.31 : 328.42) {
  return {
    ticker, name: `${ticker} fixture company`, sector: 'Technology',
    current_price: current, forecast_price: current + 10, signal: 'BUY', confidence: 0.8,
    sentiment_score: 0.4, trend: 'BULLISH', price_target_7d: current + 10,
    price_target_14d: current + 15, price_target_30d: current + 20, price_change_pct: 2.5,
    timing: { timing_score: 7, action: 'BUY_NOW', buy_zone_low: current - 3,
      buy_zone_high: current + 1, stop_loss: current - 10, risk_level: 'LOW',
      days_to_opportunity: 0, rationale: ['Offline fixture rationale'] },
    rsi: 55, macd: 1.2, macd_signal: 1, bollinger_upper: current + 20,
    bollinger_lower: current - 20, sma_20: current - 2, sma_50: current - 5,
    chart_data: [
      { time: '2026-11-18', price: current - 2 },
      { time: '2026-11-19', price: current - 1 },
      { time: '2026-11-20', price: current },
    ],
    forecast_data: [{ date: '2026-11-23', price: current + 10, lower: current + 5, upper: current + 15 }],
  };
}

function sentiment(ticker) {
  return {
    ticker, finbert_score: ticker === 'AAPL' ? 0.73 : -0.41, reddit_score: null,
    news_count: 1, scored_at: STAMP, source: 'database',
    top_headlines: [{ title: `${ticker} verified fixture headline`, source: 'Offline fixture', url: '', score: 0.4 }],
  };
}

function anomalies(ticker) {
  return { ticker, days: 30, source: 'database', records: [{
    ticker, trading_date: '2026-11-20', anomaly_score: -0.25, is_anomaly: true,
    price_close: ticker === 'AAPL' ? 333.21 : 654.32, volume: 1000000,
    daily_return: 0.02, bb_width: 0.05, volume_zscore: 3,
  }] };
}

function briefing(ticker) {
  const section = { headline: `${ticker} fixture context`, bullets: ['Offline fixture analysis'] };
  return { ticker, company: `${ticker} fixture company`, sector: 'Technology', generated_at: STAMP,
    overall_summary: `${ticker} owned briefing summary`, sector_context: section,
    risk_flags: section, peer_comparison: section, analyst_framing: section };
}

function portfolio(nullable = false) {
  const result = {
    demo: false, generated_at: STAMP, account: { verified: true, source: 'fixture',
      trd_env: 'SIMULATE', account_id: 'offline-paper', currency: 'USD' },
    summary: { equity: 100123.45, cash: 80123.45, market_value: 20000, day_pnl: 123.45,
      day_pnl_pct: 0.12, baseline_equity: 100000, total_pnl: 123.45, total_return_pct: 0.12,
      gross_exposure_pct: 19.98, position_count: 1, kill_switch_active: false,
      snapshot_storage: 'memory', captured_at: STAMP },
    positions: [{ ticker: 'AAPL', quantity: 100, market_value: 20000, allocation_pct: 19.98 }],
    kill_switch: { enabled: false, reason: '', actor: '', updated_at: null },
    ledger: { total_events: 0, decisions: 0, approved: 0, rejected: 0, executions: 0,
      filled: 0, dry_run: 0, failed: 0, duplicate_blocked: 0 },
  };
  if (nullable) {
    // Exact no-snapshot shape of portfolio._stale_summary in read-only mode.
    result.stale = true;
    result.stale_reason = { code: 'READ_ONLY_MODE', message: 'Showing the last locally recorded paper snapshot' };
    result.account = { verified: false, source: 'unavailable', trd_env: 'SIMULATE', account_id: 'unknown', currency: 'USD' };
    for (const key of Object.keys(result.summary)) result.summary[key] = null;
    result.summary.snapshot_storage = 'none';
    result.positions = null;
    result.kill_switch = { enabled: null, reason: 'Current risk state unavailable', actor: '', updated_at: null };
  }
  return result;
}

const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const unavailable = () => json({ detail: 'Fixture endpoint unavailable' }, 503);
function defaultReply(url) {
  const p = url.pathname;
  const ticker = decodeURIComponent(p.split('/').at(-1));
  if (p === '/api/predict/coverage') return json({ schema_version: 1, availability_check: 'files-only', pipelines: {
    forecast: { supported_tickers: ['NVDA', 'AAPL', 'MSFT', 'AMD', 'GOOGL', 'META', 'AMZN', 'TSLA'], available_tickers: ['NVDA', 'AAPL', 'MSFT', 'AMD', 'GOOGL', 'META', 'AMZN', 'TSLA'] },
    direction: { supported_tickers: ['NVDA'], available_tickers: ['NVDA'] },
  } });
  if (p.startsWith('/api/predict/')) return json(prediction(ticker));
  if (p.startsWith('/api/sentiment/')) return json(sentiment(ticker));
  if (p.startsWith('/api/anomalies/')) return json(anomalies(ticker));
  if (p.startsWith('/api/briefing/')) return json(briefing(ticker));
  if (p === '/api/watchlist') return json({ watchlist: [] });
  if (p === '/api/agents/runs') return json({ runs: [], count: 0 });
  if (p === '/api/agents/reconciliation') return json({ ok: true, matched: 0, ledger_executions: 0, broker_orders: 0, breaks: [], checked_at: STAMP });
  if (p === '/api/agents/journal/verify') return json({ hash_chain_ok: true, breaks: [] });
  if (p === '/api/portfolio/summary') return json(portfolio());
  if (p === '/api/portfolio/equity-curve') return json({ count: 0, points: [] });
  if (p === '/api/portfolio/rejected') return json({ count: 0, rejections: [] });
  return undefined;
}

// Gate resolves only at a test-controlled event, not after a time delay. Retain
// requests so we can await consumption OR AbortController cancellation.
function controlled(t) {
  const opened = deferred();
  const entered = deferred();
  const requests = [];
  const gate = {
    entered: entered.promise, requests, open: opened.resolve,
    async reply(request, response) {
      requests.push(request);
      entered.resolve();
      await opened.promise;
      return response;
    },
  };
  t.after(gate.open);
  return gate;
}

async function harness(t, options = {}) {
  const context = await browser.newContext({ serviceWorkers: 'block',
    viewport: options.viewport || { width: 1440, height: 1000 },
    reducedMotion: options.reducedMotion || 'no-preference' });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  const errors = [], consoleErrors = [], unexpected = [], sockets = [];
  const requests = new Map();
  const events = new EventEmitter();
  let closing = false;
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  for (const event of ['requestfinished', 'requestfailed']) {
    context.on(event, (request) => requests.get(request)?.done.resolve());
  }
  await context.routeWebSocket('**/*', (ws) => {
    const url = new URL(ws.url());
    // Next 16 carries React hydration/debug chunks over its own HMR socket.
    // Intercept it too, but forward ONLY this owned frontend transport. All
    // application/API sockets below remain entirely fake, with no backend.
    if (url.host === '127.0.0.1:8899' && url.pathname === '/_next/webpack-hmr') {
      ws.connectToServer();
    } else if (url.pathname.includes('/ws/ticker/')) {
      const socket = { ws, url, closed: false };
      sockets.push(socket);
      ws.onClose(() => { socket.closed = true; events.emit('socket'); });
      events.emit('socket');
    } else if (!(url.host === '127.0.0.1:8899' && url.pathname.includes('webpack-hmr'))) {
      unexpected.push(`Unmocked WS ${url}`);
    }
  });
  await context.route('**/*', async (route, request) => {
    const url = new URL(request.url());
    if (url.origin === ORIGIN && !url.pathname.startsWith('/api/')) {
      // The only actual network allowed: our isolated, owned frontend.
      return route.continue();
    }
    const mockedWatchWrite = options.allowWatchlistWrites && /^\/api\/watchlist\/[A-Z]+$/.test(url.pathname)
      && ['POST', 'DELETE'].includes(request.method());
    if (url.origin !== API || !url.pathname.startsWith('/api/') || (request.method() !== 'GET' && !mockedWatchWrite)) {
      unexpected.push(`${request.method()} ${url}`);
      return route.abort('blockedbyclient');
    }
    const record = { url, done: deferred() };
    requests.set(request, record);
    events.emit('request');
    const response = await options.api?.(url, request) ?? defaultReply(url);
    if (!response) {
      unexpected.push(`Missing fixture ${url.pathname}`);
      await route.abort('blockedbyclient');
      return;
    }
    try { await route.fulfill(response); } catch (error) {
      // Cancellation is an allowed race fix. Do not turn aborted old data into
      // a harness failure, but fail on other interception errors.
      if (!closing && !request.failure()) throw error;
    }
  });
  t.after(async () => {
    closing = true;
    await context.close();
    assert.deepEqual(unexpected, [], 'All API/WS/external attempts must be explicitly mocked');
  });
  const flush = () => page.evaluate(async () => {
    // Flush React commits across actual paint opportunities, without sleeping.
    for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame);
  });
  return {
    page, context, errors, consoleErrors, sockets, flush,
    async goto(url) {
      const response = await page.goto(`${ORIGIN}${url}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      assert.equal(response.status(), 200, 'Real Next route must compile and return HTTP 200');
    },
    async apiDone(pathname) {
      while (![...requests.values()].some((r) => r.url.pathname === pathname)) await once(events, 'request');
      await Promise.all([...requests.values()].filter((r) => r.url.pathname === pathname).map((r) => r.done.promise));
      await flush();
    },
    async release(gate) {
      gate.open();
      await Promise.all(gate.requests.map((r) => requests.get(r).done.promise));
      await flush();
    },
    async socket(ticker) {
      while (!sockets.some((s) => s.url.pathname.endsWith(`/${ticker}`))) await once(events, 'socket');
      return sockets.find((s) => s.url.pathname.endsWith(`/${ticker}`));
    },
    noErrors() { assert.deepEqual(errors, [], `Real React rendering must not crash: ${errors.join('; ')}`); },
  };
}

const priceCard = (page) => page.locator('.metric-card').first();
const agentPanel = (page) => page.locator('.card').filter({ has: page.getByRole('heading', { name: 'Agent operations' }) });
const selectStock = (page, ticker) => page.getByRole('button', { name: new RegExp(`^${ticker}\\b`) }).click();
const ui = (name, fn) => test(name, { timeout: 30000 }, fn);

ui('golden: dashboard renders real prediction, chart, briefing and verified agent health', async (t) => {
  const h = await harness(t);
  await h.goto('/dashboard');
  await h.page.getByText('AAPL owned briefing summary', { exact: true }).waitFor();
  assert.match(await priceCard(h.page).innerText(), /\$217\.31/);
  assert.ok(await h.page.locator('.recharts-surface').count() > 0);
  assert.match(await agentPanel(h.page).innerText(), /Reconciliation OK/i);
  assert.match(await agentPanel(h.page).innerText(), /Journal chain OK/i);
  await h.flush();
  assert.deepEqual(h.consoleErrors, [], 'The successful dashboard should not emit console errors');
  h.noErrors();
});

ui('golden: dated sentiment and complete headlines render', async (t) => {
  const h = await harness(t);
  await h.goto('/dashboard/sentiment');
  await h.page.getByText('NVDA verified fixture headline', { exact: true }).waitFor();
  assert.equal(await h.page.getByText('2026-11-20T15:30', { exact: true }).count(), 1);
  assert.equal(await h.page.getByText('-0.41', { exact: true }).count(), 1);
  h.noErrors();
});

ui('golden: anomaly records render in the real table', async (t) => {
  const h = await harness(t);
  await h.goto('/dashboard/anomalies');
  await h.page.getByRole('cell', { name: '$654.32', exact: true }).waitFor();
  assert.match(await h.page.locator('tbody').innerText(), /ANOMALY/);
  h.noErrors();
});

ui('golden: verified portfolio and explicit zero P&L are not unavailable', async (t) => {
  const body = portfolio();
  body.summary.day_pnl = 0;
  body.summary.day_pnl_pct = 0;
  const h = await harness(t, { api: (url) => url.pathname === '/api/portfolio/summary' ? json(body) : undefined });
  await h.goto('/dashboard/ops');
  await h.page.getByText('$100,123.45', { exact: true }).waitFor();
  assert.match(await h.page.locator('.metric-card').filter({ hasText: 'DAY P&L' }).innerText(), /\$0\.00 \(\+0\.00%\)/);
  assert.match(await h.page.locator('nav').innerText(), /KILL SWITCH CLEAR/);
  assert.match(await h.page.locator('tbody').first().innerText(), /AAPL/);
  h.noErrors();
});

ui('regression: null sentiment headlines remain an empty state, not a render crash', async (t) => {
  const gate = controlled(t);
  const h = await harness(t, { api: (url, request) => url.pathname === '/api/sentiment/NVDA'
    ? gate.reply(request, json({ ...sentiment('NVDA'), top_headlines: null, news_count: 0 })) : undefined });
  await h.goto('/dashboard/sentiment');
  await gate.entered;
  await h.release(gate);
  h.noErrors();
  assert.equal(await h.page.getByRole('heading', { name: 'Sentiment analysis' }).count(), 1);
  assert.match(await h.page.locator('body').innerText(), /no headlines|headlines unavailable/i);
});

ui('regression: missing sentiment scored_at is unknown, never labelled live', async (t) => {
  const h = await harness(t, { api: (url) => url.pathname === '/api/sentiment/NVDA'
    ? json({ ...sentiment('NVDA'), scored_at: null, source: 'computed' }) : undefined });
  await h.goto('/dashboard/sentiment');
  await h.page.getByText('NVDA verified fixture headline', { exact: true }).waitFor();
  const row = await h.page.getByText('SCORED AT', { exact: true }).locator('..').innerText();
  assert.doesNotMatch(row, /\blive\b/i, `Missing timestamp is not live evidence: ${row}`);
  assert.match(row, /unknown|unavailable|not available|N\/A|—/i);
  h.noErrors();
});

ui('regression: late old prediction cannot overwrite the latest selected ticker or price', async (t) => {
  const old = controlled(t);
  const h = await harness(t, { api: (url, request) => {
    if (url.pathname === '/api/predict/AMD') return old.reply(request, json(prediction('AMD', 123.45)));
    if (url.pathname === '/api/predict/MSFT') return json(prediction('MSFT', 876.54));
  } });
  await h.goto('/dashboard');
  await h.page.getByText('AAPL owned briefing summary', { exact: true }).waitFor();
  await selectStock(h.page, 'AMD');
  await old.entered;
  await selectStock(h.page, 'MSFT');
  await priceCard(h.page).getByText('$876.54', { exact: true }).waitFor();
  await h.release(old);
  h.noErrors();
  const rendered = await priceCard(h.page).innerText();
  assert.match(rendered, /\$876\.54/, `MSFT selected; delayed AMD $123.45 must not replace it: ${rendered}`);
  assert.equal(await h.page.getByText('MSFT fixture company', { exact: true }).count(), 1);
});

ui('regression: dashboard WebSocket uses the real /api/ws/ticker route', async (t) => {
  const h = await harness(t);
  await h.goto('/dashboard');
  const socket = await h.socket('AAPL');
  assert.equal(socket.url.origin, 'ws://127.0.0.1:18991');
  assert.equal(socket.url.pathname, '/api/ws/ticker/AAPL', 'Backend api_router includes the WebSocket under /api');
});

ui('regression: ticker switch disconnects the old WebSocket before a slow prediction finishes', async (t) => {
  const oldPrediction = controlled(t);
  const h = await harness(t, { api: (url, request) => url.pathname === '/api/predict/AMD'
    ? oldPrediction.reply(request, json(prediction('AMD'))) : undefined });
  await h.goto('/dashboard');
  const socket = await h.socket('AAPL');
  socket.ws.send(JSON.stringify({ ticker: 'AAPL', price: 218.76, ts: new Date().toISOString(), source: 'yfinance', frequency: 'daily', status: 'delayed' }));
  await priceCard(h.page).getByText('$218.76', { exact: true }).waitFor();
  await selectStock(h.page, 'AMD');
  await oldPrediction.entered;
  await h.flush();
  // Observe the client close handshake, not internal React state.
  assert.equal(socket.closed, true, 'AAPL WS remains open while AMD prediction is pending');
});

ui('regression: historical prediction price has no live label without a live quote', async (t) => {
  const h = await harness(t);
  await h.goto('/dashboard');
  await priceCard(h.page).getByText('$217.31', { exact: true }).waitFor();
  const rendered = await priceCard(h.page).innerText();
  assert.doesNotMatch(rendered, /\blive\b/i, `No WS quote was sent: ${rendered}`);
  h.noErrors();
});

ui('regression: unavailable prediction never fabricates a zero-dollar stock card', async (t) => {
  const h = await harness(t, { api: (url) => url.pathname.startsWith('/api/predict/') ? unavailable() : undefined });
  await h.goto('/dashboard');
  await h.page.getByText(/Fixture endpoint unavailable/).first().waitFor();
  await h.apiDone('/api/predict/AAPL');
  const card = await h.page.getByRole('button', { name: /^AAPL\b/ }).innerText();
  assert.doesNotMatch(card, /\$0(?:\.00)?\b/, `Unknown is not zero: ${card}`);
  assert.match(card, /—|unavailable|N\/A/i);
  h.noErrors();
});

for (const kind of ['sentiment', 'anomalies']) {
  ui(`regression: ${kind} hook ignores a delayed previous ticker response`, async (t) => {
    const old = controlled(t);
    const fixture = kind === 'sentiment' ? sentiment : anomalies;
    const h = await harness(t, { api: (url, request) => url.pathname === `/api/${kind}/NVDA`
      ? old.reply(request, json(fixture('NVDA'))) : undefined });
    await h.goto(`/dashboard/${kind}`);
    await old.entered;
    await h.page.getByRole('button', { name: 'AAPL', exact: true }).click();
    const current = kind === 'sentiment' ? 'AAPL verified fixture headline' : '$333.21';
    await h.page.getByText(current, { exact: true }).waitFor();
    await h.release(old);
    h.noErrors();
    const rendered = kind === 'sentiment' ? await h.page.locator('body').innerText() : await h.page.locator('tbody').innerText();
    assert.ok(rendered.includes(current), `AAPL selected but old NVDA payload replaced ${kind}: ${rendered.slice(-1100)}`);
    assert.ok(!rendered.includes(kind === 'sentiment' ? 'NVDA verified fixture headline' : '$654.32'));
  });
}

ui('regression: late old briefing cannot replace the newly selected stock briefing', async (t) => {
  const old = controlled(t);
  const h = await harness(t, { api: (url, request) => url.pathname === '/api/briefing/AMD'
    ? old.reply(request, json(briefing('AMD'))) : undefined });
  await h.goto('/dashboard');
  await h.page.getByText('AAPL owned briefing summary', { exact: true }).waitFor();
  await selectStock(h.page, 'AMD');
  await old.entered;
  await selectStock(h.page, 'MSFT');
  await h.page.getByText('MSFT owned briefing summary', { exact: true }).waitFor();
  await h.release(old);
  h.noErrors();
  const panel = h.page.locator('.card').filter({ hasText: 'AI stock briefing' });
  assert.match(await panel.innerText(), /MSFT owned briefing summary/, 'AMD response must not overwrite the MSFT briefing');
});

ui('regression: fully nullable read-only portfolio renders unavailable, not zero or CLEAR', async (t) => {
  const gate = controlled(t);
  const h = await harness(t, { api: (url, request) => url.pathname === '/api/portfolio/summary'
    ? gate.reply(request, json(portfolio(true))) : undefined });
  await h.goto('/dashboard/ops');
  await gate.entered;
  await h.release(gate);
  h.noErrors();
  const body = await h.page.locator('body').innerText();
  assert.equal(await h.page.getByRole('heading', { name: 'Execution control' }).count(), 1);
  assert.doesNotMatch(body, /\$0(?:\.00)?\b|KILL SWITCH CLEAR|NaN|\bnull\b|\bundefined\b/);
  for (const label of ['EQUITY', 'CASH', 'DAY P&L', 'TOTAL P&L', 'EXPOSURE']) {
    assert.match(await h.page.locator('.metric-card').filter({ hasText: label }).innerText(), /unavailable|unknown|N\/A|—/i, label);
  }
  assert.match(body, /positions unavailable|positions[^\n]*(?:unknown|not available)/i);
  assert.match(await h.page.locator('nav').innerText(), /kill switch[^\n]*(?:unknown|unavailable|checking|—)/i);
});

ui('regression: unknown kill switch does not claim CLEAR while the summary is pending', async (t) => {
  const gate = controlled(t);
  const h = await harness(t, { api: (url, request) => url.pathname === '/api/portfolio/summary'
    ? gate.reply(request, json(portfolio())) : undefined });
  await h.goto('/dashboard/ops');
  await gate.entered;
  const nav = await h.page.locator('nav').innerText();
  assert.doesNotMatch(nav, /KILL SWITCH CLEAR/, `No summary has arrived: ${nav}`);
  assert.match(nav, /checking|unknown|unavailable|—/i);
});

ui('regression: Ops navigation fits the 390px viewport without clipped controls', async (t) => {
  const h = await harness(t, { viewport: { width: 390, height: 844 } });
  await h.goto('/dashboard/ops');
  await h.page.getByText('$100,123.45', { exact: true }).waitFor();
  h.noErrors();
  const layout = await h.page.locator('nav').evaluate((nav) => ({
    viewport: innerWidth, documentWidth: document.documentElement.scrollWidth,
    overflow: [...nav.querySelectorAll('a, button')].map((el) => {
      const r = el.getBoundingClientRect();
      return { label: el.textContent.trim(), left: Math.round(r.left), right: Math.round(r.right), visible: r.width > 0 && r.height > 0 };
    }).filter((r) => r.visible && (r.left < -1 || r.right > innerWidth + 1)),
  }));
  assert.deepEqual(layout.overflow, [], `390px nav controls escape the viewport: ${JSON.stringify(layout)}`);
  assert.ok(layout.documentWidth <= layout.viewport + 1, `Page has horizontal overflow: ${JSON.stringify(layout)}`);
});

ui('regression: AgentOps pending health is checking, not a false integrity break', async (t) => {
  const gate = controlled(t);
  const h = await harness(t, { api: (url, request) => url.pathname.startsWith('/api/agents/')
    ? gate.reply(request, defaultReply(url)) : undefined });
  await h.goto('/dashboard');
  await gate.entered;
  const state = await agentPanel(h.page).innerText();
  assert.doesNotMatch(state, /Reconciliation break|Journal chain broken/i, `Nothing has been checked yet: ${state}`);
  assert.match(state, /checking|loading/i);
});

ui('regression: AgentOps endpoint failure is unavailable, not a reconciliation break', async (t) => {
  const h = await harness(t, { api: (url) => url.pathname.startsWith('/api/agents/') ? unavailable() : undefined });
  await h.goto('/dashboard');
  await h.apiDone('/api/agents/journal/verify');
  const state = await agentPanel(h.page).innerText();
  assert.doesNotMatch(state, /Reconciliation break|Journal chain broken|Reconciliation OK|Journal chain OK/i, `Unavailable endpoints are not verified health: ${state}`);
  assert.match(state, /unavailable/i);
  h.noErrors();
});

ui('regression: AgentOps invalidates previously healthy badges after poll failure', async (t) => {
  let fail = false;
  const failedPoll = controlled(t);
  const h = await harness(t, { api: (url, request) => fail && url.pathname.startsWith('/api/agents/')
    ? failedPoll.reply(request, unavailable()) : undefined });
  await h.page.clock.install();
  await h.goto('/dashboard');
  await agentPanel(h.page).getByText('Journal chain OK', { exact: true }).waitFor();
  await agentPanel(h.page).getByText('Reconciliation OK', { exact: true }).waitFor();
  fail = true;
  // Advance the real app's 30-second poll boundary, not a wall-clock delay.
  await h.page.clock.fastForward(30001);
  await failedPoll.entered;
  await h.release(failedPoll);
  const state = await agentPanel(h.page).innerText();
  assert.doesNotMatch(state, /Reconciliation OK|Journal chain OK/i, `Old green health survives the failed poll: ${state}`);
  assert.match(state, /unavailable/i);
  h.noErrors();
});

ui('regression: stalled curve cannot hide an active kill switch', async (t) => {
  const stalled = controlled(t);
  const active = portfolio();
  active.kill_switch.enabled = true;
  const h = await harness(t, { api: (url, request) => {
    if (url.pathname === '/api/portfolio/equity-curve') return stalled.reply(request, json({ points: [] }));
    if (url.pathname === '/api/portfolio/summary') return json(active);
  } });
  await h.goto('/dashboard/ops');
  await stalled.entered;
  await h.apiDone('/api/portfolio/summary');
  assert.match(await h.page.locator('nav').innerText(), /KILL SWITCH ACTIVE/);
  h.noErrors();
});

ui('regression: stalled sessions cannot hide a broken journal chain', async (t) => {
  const stalled = controlled(t);
  const h = await harness(t, { api: (url, request) => {
    if (url.pathname === '/api/agents/runs') return stalled.reply(request, json({ runs: [] }));
    if (url.pathname === '/api/agents/journal/verify') return json({ hash_chain_ok: false, breaks: ['Fixture broken chain'] });
  } });
  await h.goto('/dashboard');
  await stalled.entered;
  await h.apiDone('/api/agents/journal/verify');
  assert.match(await agentPanel(h.page).innerText(), /Journal chain broken/);
  h.noErrors();
});

ui('regression: Ops deadline releases refresh and rejects a late old summary', async (t) => {
  const stalled = controlled(t);
  let summaryCalls = 0;
  const active = portfolio();
  active.kill_switch.enabled = true;
  const h = await harness(t, { api: (url, request) => {
    if (url.pathname === '/api/portfolio/summary' && ++summaryCalls === 1) return stalled.reply(request, json(active));
  } });
  await h.page.clock.install();
  await h.goto('/dashboard/ops');
  await stalled.entered;
  await h.page.clock.fastForward(15000);
  const refresh = h.page.getByRole('button', { name: 'Refresh' });
  assert.equal(await refresh.isDisabled(), false, 'A stalled endpoint must not lock refresh indefinitely');
  assert.match(await h.page.locator('nav').innerText(), /KILL SWITCH UNAVAILABLE/);
  await refresh.click();
  await h.page.getByText('KILL SWITCH CLEAR', { exact: true }).waitFor();
  await h.release(stalled);
  assert.match(await h.page.locator('nav').innerText(), /KILL SWITCH CLEAR/);
  h.noErrors();
});

ui('regression: AgentOps deadline lets a later poll replace unavailable sessions', async (t) => {
  const stalled = controlled(t);
  let runCalls = 0;
  const h = await harness(t, { api: (url, request) => {
    if (url.pathname === '/api/agents/runs' && ++runCalls === 1) return stalled.reply(request, json({ runs: [] }));
  } });
  await h.page.clock.install();
  await h.goto('/dashboard');
  await stalled.entered;
  await h.page.clock.fastForward(15000);
  assert.match(await agentPanel(h.page).innerText(), /Agent sessions unavailable/);
  await h.page.clock.fastForward(15001);
  await agentPanel(h.page).getByText('No agent sessions recorded.', { exact: true }).waitFor();
  assert.ok(runCalls >= 2, 'A timeout must release the poll owner');
  await h.release(stalled);
  assert.doesNotMatch(await agentPanel(h.page).innerText(), /checking|unavailable/i);
  h.noErrors();
});

ui('regression: unsupported forecast is explicit without requesting an untrained ticker', async (t) => {
  let unsupportedRequests = 0;
  const h = await harness(t, { api: (url) => {
    if (url.pathname === '/api/predict/NFLX') unsupportedRequests++;
  } });
  await h.goto('/dashboard');
  await h.page.getByText('AAPL owned briefing summary', { exact: true }).waitFor();
  await selectStock(h.page, 'NFLX');
  await h.flush();
  assert.match(await h.page.locator('body').innerText(), /forecast.*not supported.*NFLX|NFLX.*forecast.*not supported/i);
  assert.equal(unsupportedRequests, 0);
  assert.equal(await h.page.getByText('AAPL fixture company', { exact: true }).count(), 0);
  h.noErrors();
});

ui('regression: watchlist initialization blocks mutations until membership is known', async (t) => {
  const stalled = controlled(t);
  const h = await harness(t, { api: (url, request) => url.pathname === '/api/watchlist'
    ? stalled.reply(request, json({ watchlist: ['AAPL'] })) : undefined });
  await h.goto('/dashboard');
  await h.page.getByText('AAPL owned briefing summary', { exact: true }).waitFor();
  assert.equal(await h.page.getByRole('button', { name: /Watch/i }).isDisabled(), true);
  await h.release(stalled);
  const watch = h.page.getByRole('button', { name: /Watching/i });
  await watch.waitFor();
  assert.equal(await watch.getAttribute('aria-pressed'), 'true');
  h.noErrors();
});

ui('regression: failed watchlist initialization can retry without guessing membership', async (t) => {
  let calls = 0;
  const h = await harness(t, { api: (url) => url.pathname === '/api/watchlist'
    ? ++calls === 1 ? unavailable() : json({ watchlist: ['AAPL'] }) : undefined });
  await h.goto('/dashboard');
  await h.apiDone('/api/watchlist');
  await h.page.getByText('AAPL owned briefing summary', { exact: true }).waitFor();
  const retry = h.page.getByRole('button', { name: 'Retry watchlist', exact: true });
  assert.equal(await retry.count(), 1, 'Unknown watchlist requires a read retry, not an add/remove action');
  await retry.click();
  await h.page.getByRole('button', { name: /Watching/i }).waitFor();
  assert.equal(calls, 2);
  h.noErrors();
});

ui('regression: watchlist mutation uses the authoritative returned membership', async (t) => {
  let writes = 0;
  const h = await harness(t, { allowWatchlistWrites: true, api: (url, request) => {
    if (url.pathname === '/api/watchlist/AAPL' && request.method() === 'POST') {
      writes++;
      return json({ watchlist: ['AAPL', 'MSFT'] });
    }
  } });
  await h.goto('/dashboard');
  await h.page.getByText('AAPL owned briefing summary', { exact: true }).waitFor();
  await h.apiDone('/api/watchlist');
  await h.page.getByRole('button', { name: /Watch/i }).click();
  await h.page.getByRole('button', { name: /Watching/i }).waitFor();
  await selectStock(h.page, 'MSFT');
  await h.page.getByText('MSFT owned briefing summary', { exact: true }).waitFor();
  assert.equal(await h.page.getByRole('button', { name: /Watch/i }).getAttribute('aria-pressed'), 'true');
  assert.equal(writes, 1);
  h.noErrors();
});

ui('regression: Refresh rechecks restored model bundle coverage', async (t) => {
  let restored = false, coverageCalls = 0, predictions = 0;
  const h = await harness(t, { api: (url) => {
    if (url.pathname === '/api/predict/coverage') {
      coverageCalls++;
      const body = JSON.parse(defaultReply(url).body);
      if (!restored) body.pipelines.forecast.available_tickers = [];
      return json(body);
    }
    if (url.pathname === '/api/predict/AAPL') predictions++;
  } });
  await h.goto('/dashboard');
  await h.page.getByText(/trained forecast bundle for AAPL is unavailable/i).waitFor();
  assert.equal(predictions, 0);
  restored = true;
  await h.page.locator('nav').getByRole('button', { name: /Refresh/i }).click();
  await h.apiDone('/api/predict/coverage');
  assert.ok(coverageCalls >= 2, 'Refresh must recheck files-only availability');
  await h.page.getByText('AAPL owned briefing summary', { exact: true }).waitFor();
  assert.equal(predictions, 1);
  h.noErrors();
});

for (const failure of ['unavailable', 'malformed']) {
  ui(`regression: ${failure} watchlist mutation requires a read before another write`, async (t) => {
    let reads = 0, writes = 0;
    const h = await harness(t, { allowWatchlistWrites: true, api: (url, request) => {
      if (url.pathname === '/api/watchlist') return json({ watchlist: ++reads === 1 ? [] : ['AAPL'] });
      if (url.pathname === '/api/watchlist/AAPL') {
        writes++;
        assert.equal(request.method(), 'POST');
        return failure === 'unavailable' ? unavailable() : json({ watchlist: 'AAPL' });
      }
    } });
    await h.goto('/dashboard');
    await h.page.getByText('AAPL owned briefing summary', { exact: true }).waitFor();
    await h.apiDone('/api/watchlist');
    await h.page.getByRole('button', { name: /Watch/i }).click();
    const retry = h.page.getByRole('button', { name: 'Retry watchlist', exact: true });
    await retry.waitFor();
    assert.equal(await h.page.getByRole('button', { name: 'Watchlist unavailable', exact: true }).isDisabled(), true);
    assert.equal(writes, 1);
    assert.equal(reads, 1, 'An uncertain mutation must not retry automatically');
    await retry.click();
    await h.page.getByRole('button', { name: /Watching/i }).waitFor();
    assert.equal(writes, 1);
    assert.equal(reads, 2);
    h.noErrors();
  });
}

ui('regression: refreshed coverage owns prediction across a ticker change', async (t) => {
  const gate = controlled(t);
  let coverageCalls = 0;
  const predictions = [];
  const h = await harness(t, { api: (url, request) => {
    if (url.pathname === '/api/predict/coverage' && ++coverageCalls > 1) return gate.reply(request, defaultReply(url));
    if (/^\/api\/predict\/(AAPL|MSFT)$/.test(url.pathname)) predictions.push(url.pathname);
  } });
  await h.goto('/dashboard');
  await h.page.getByText('AAPL owned briefing summary', { exact: true }).waitFor();
  const socket = await h.socket('AAPL');
  await h.page.locator('nav').getByRole('button', { name: /Refresh/i }).click();
  await gate.entered;
  await selectStock(h.page, 'MSFT');
  await h.flush();
  assert.equal(socket.closed, true);
  assert.equal(await h.page.getByText('AAPL owned briefing summary', { exact: true }).count(), 0);
  assert.deepEqual(predictions, ['/api/predict/AAPL'], 'No prediction may use old coverage during refresh');
  await h.release(gate);
  await h.page.getByText('MSFT owned briefing summary', { exact: true }).waitFor();
  assert.deepEqual(predictions, ['/api/predict/AAPL', '/api/predict/MSFT']);
  h.noErrors();
});

ui('regression: mobile stock cards retain readable width', async (t) => {
  const h = await harness(t, { viewport: { width: 390, height: 844 } });
  await h.goto('/dashboard');
  await h.page.getByText('AAPL owned briefing summary', { exact: true }).waitFor();
  const card = h.page.getByRole('button', { name: /^AAPL\b/ });
  assert.ok((await card.boundingBox()).width >= 170, 'Global control minimum must not override stock card width');
  h.noErrors();
});

ui('regression: mobile forecast date labels do not overlap', async (t) => {
  const h = await harness(t, { viewport: { width: 390, height: 844 } });
  await h.goto('/dashboard');
  await h.page.getByText('AAPL owned briefing summary', { exact: true }).waitFor();
  await h.flush();
  const tickLabels = h.page.locator('.recharts-xAxis-tick-labels .recharts-cartesian-axis-tick-value');
  await tickLabels.first().waitFor();
  const ticks = await tickLabels.evaluateAll((nodes) => nodes.map((node) => {
    const r = node.getBoundingClientRect();
    return { left: r.left, right: r.right, text: node.textContent };
  }).sort((a, b) => a.left - b.left));
  assert.ok(ticks.length >= 2, 'Keep useful dates visible');
  for (let i = 1; i < ticks.length; i++) assert.ok(ticks[i].left >= ticks[i - 1].right, JSON.stringify(ticks));
  h.noErrors();
});

ui('regression: structured prediction errors remain readable', async (t) => {
  const h = await harness(t, { api: (url) => url.pathname === '/api/predict/AAPL'
    ? json({ detail: { code: 'MODEL_INPUT_UNAVAILABLE', message: 'Usable forecast data is unavailable.' } }, 503) : undefined });
  await h.goto('/dashboard');
  await h.apiDone('/api/predict/AAPL');
  const body = await h.page.locator('body').innerText();
  assert.match(body, /Usable forecast data is unavailable/);
  assert.doesNotMatch(body, /\[object Object\]/);
  h.noErrors();
});

ui('regression: foreign or unverified quote messages cannot change the selected price', async (t) => {
  const h = await harness(t);
  await h.goto('/dashboard');
  const socket = await h.socket('AAPL');
  socket.ws.send(JSON.stringify({ ticker: 'MSFT', price: 999.99, ts: new Date().toISOString(), source: 'yfinance', frequency: 'daily', status: 'delayed' }));
  await h.flush();
  assert.match(await priceCard(h.page).innerText(), /\$217\.31/);
  socket.ws.send(JSON.stringify({ ticker: 'AAPL', price: 999.99 }));
  await h.flush();
  assert.match(await priceCard(h.page).innerText(), /\$217\.31/);
  h.noErrors();
});

for (const route of ['/dashboard', '/dashboard/sentiment', '/dashboard/anomalies', '/dashboard/ops']) {
  ui(`regression: ${route} keeps readable controls inside a 390px viewport`, async (t) => {
    const h = await harness(t, { viewport: { width: 390, height: 844 } });
    await h.goto(route);
    await h.page.getByRole('heading', { level: 1 }).waitFor();
    if (route === '/dashboard') await h.page.getByText('AAPL owned briefing summary', { exact: true }).waitFor();
    await h.flush();
    const layout = await h.page.evaluate(() => ({
      width: innerWidth, documentWidth: document.documentElement.scrollWidth,
      controls: [...document.querySelectorAll('nav a, nav button')].filter((el) => el.getBoundingClientRect().width > 0).map((el) => {
        const r = el.getBoundingClientRect();
        return { label: el.textContent.trim(), left: r.left, right: r.right, height: r.height, font: parseFloat(getComputedStyle(el).fontSize) };
      }),
    }));
    assert.ok(layout.documentWidth <= layout.width + 1, JSON.stringify(layout));
    for (const control of layout.controls) {
      assert.ok(control.left >= -1 && control.right <= layout.width + 1, JSON.stringify(control));
      assert.ok(control.height >= 44 && control.font >= 12, JSON.stringify(control));
    }
    h.noErrors();
  });
}

ui('regression: loading dashboard fits a 320px viewport', async (t) => {
  const gate = controlled(t);
  const h = await harness(t, { viewport: { width: 320, height: 780 }, api: (url, request) =>
    url.pathname === '/api/predict/AAPL' ? gate.reply(request, json(prediction('AAPL'))) : undefined });
  await h.goto('/dashboard');
  await gate.entered;
  const width = await h.page.evaluate(() => ({ viewport: innerWidth, page: document.documentElement.scrollWidth }));
  assert.ok(width.page <= width.viewport + 1, JSON.stringify(width));
  h.noErrors();
});

ui('regression: a failed refresh removes the old prediction and briefing', async (t) => {
  let fail = false;
  const h = await harness(t, { api: (url) => fail && url.pathname === '/api/predict/AAPL' ? unavailable() : undefined });
  await h.goto('/dashboard');
  await h.page.getByText('AAPL owned briefing summary', { exact: true }).waitFor();
  fail = true;
  await h.page.locator('nav').getByRole('button', { name: 'Refresh', exact: true }).click();
  await h.page.getByText(/Fixture endpoint unavailable/).waitFor();
  assert.equal(await h.page.getByText('AAPL owned briefing summary', { exact: true }).count(), 0);
  assert.equal(await priceCard(h.page).count(), 0);
  h.noErrors();
});

ui('regression: delayed quotes expire into a labelled historical close', async (t) => {
  const h = await harness(t);
  await h.page.clock.install();
  await h.goto('/dashboard');
  const socket = await h.socket('AAPL');
  const stamp = await h.page.evaluate(() => new Date().toISOString());
  socket.ws.send(JSON.stringify({ ticker: 'AAPL', price: 218.76, ts: stamp, source: 'yfinance', frequency: 'daily', status: 'delayed' }));
  await priceCard(h.page).getByText('$218.76', { exact: true }).waitFor();
  await h.page.clock.fastForward(420001);
  await priceCard(h.page).getByText('$217.31', { exact: true }).waitFor();
  assert.match(await priceCard(h.page).innerText(), /historical close[\s\S]*quote stale/i);
  h.noErrors();
});

ui('regression: missing trained bundle never calls prediction or shows a signal', async (t) => {
  let predictions = 0;
  const h = await harness(t, { api: (url) => {
    if (url.pathname === '/api/predict/coverage') return json({ pipelines: {
      forecast: { supported_tickers: ['AAPL'], available_tickers: [] },
    } });
    if (url.pathname === '/api/predict/AAPL') predictions++;
  } });
  await h.goto('/dashboard');
  await h.page.getByText('The trained forecast bundle for AAPL is unavailable.', { exact: true }).waitFor();
  assert.equal(predictions, 0);
  assert.equal(await priceCard(h.page).count(), 0);
  assert.doesNotMatch(await h.page.getByRole('button', { name: /^AAPL\b/ }).innerText(), /\bBUY\b/);
  h.noErrors();
});

ui('regression: neural visualization pauses offscreen and resumes onscreen', async (t) => {
  const h = await harness(t);
  await h.goto('/');
  const svg = h.page.getByRole('img', { name: 'Illustrative neural network, not a live market signal', exact: true });
  await svg.waitFor();
  await h.flush();
  const initialX = await svg.locator('circle').first().getAttribute('cx');
  await h.page.waitForFunction((x) => document.querySelector('svg[role="img"] circle')?.getAttribute('cx') !== x, initialX, { polling: 'raf' });
  const changes = () => svg.evaluate(async (element) => {
    const geometry = () => [...element.querySelectorAll('circle')].map((node) => `${node.getAttribute('cx')}|${node.getAttribute('cy')}`).join(';');
    const before = geometry();
    for (let i = 0; i < 8; i++) await new Promise(requestAnimationFrame);
    return geometry() !== before;
  });
  assert.equal(await changes(), true, 'Visible illustration should animate with no reduced-motion preference');
  await h.page.evaluate(() => scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' }));
  await h.flush();
  assert.ok((await svg.boundingBox()).y < 0);
  assert.equal(await changes(), false, 'Offscreen illustration must stop updating geometry');
  await h.page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }));
  await h.flush();
  assert.equal(await changes(), true, 'Visible illustration should resume after scrolling back');
  h.noErrors();
});

for (const width of [390, 1440]) {
  ui(`visual: research pages fit ${width}px and retain readable typography`, async (t) => {
    const h = await harness(t, { viewport: { width, height: 1000 }, reducedMotion: 'reduce' });
    for (const route of ['/', '/dashboard', '/dashboard/sentiment', '/dashboard/anomalies', '/dashboard/ops']) {
      await h.goto(route);
      await h.page.getByRole('heading', { level: 1 }).waitFor();
      if (route === '/dashboard') await h.page.getByText('AAPL owned briefing summary', { exact: true }).waitFor();
      if (route === '/dashboard/sentiment') await h.page.getByText('NVDA verified fixture headline', { exact: true }).waitFor();
      if (route === '/dashboard/anomalies') await h.page.getByRole('table').waitFor();
      if (route === '/dashboard/ops') await h.page.getByText('KILL SWITCH CLEAR', { exact: true }).waitFor();
      await h.flush();
      const layout = await h.page.evaluate(() => ({
        width: innerWidth, scroll: document.documentElement.scrollWidth,
        bodyFont: parseFloat(getComputedStyle(document.body).fontSize),
      }));
      assert.ok(layout.scroll <= layout.width + 1, `${route}: ${JSON.stringify(layout)}`);
      assert.ok(layout.bodyFont >= 16, JSON.stringify(layout));
      const name = route === '/' ? 'landing' : route.replaceAll('/', '-').slice(1);
      await h.page.screenshot({ path: path.join(scratch, `${name}-${width}.png`), fullPage: true, animations: 'disabled' });
    }
    h.noErrors();
  });
}

ui('regression: reduced-motion keeps the real neural visualization geometry stable', async (t) => {
  const h = await harness(t, { reducedMotion: 'reduce' });
  await h.goto('/');
  const svg = h.page.getByRole('img', { name: 'Illustrative neural network, not a live market signal', exact: true });
  await svg.waitFor();
  await h.flush();
  const sample = await svg.evaluate(async (element) => {
    const geometry = () => [...element.querySelectorAll('circle, line')].map((node) =>
      ['cx', 'cy', 'r', 'x1', 'x2', 'y1', 'y2'].map((name) => node.getAttribute(name)).join('|'));
    const before = geometry();
    for (let i = 0; i < 8; i++) await new Promise(requestAnimationFrame);
    const after = geometry();
    return { reduced: matchMedia('(prefers-reduced-motion: reduce)').matches,
      nodes: before.length, changed: after.filter((value, i) => value !== before[i]).length };
  });
  assert.equal(sample.reduced, true);
  assert.ok(sample.nodes > 10, 'The real neural visualization must remain rendered');
  assert.equal(sample.changed, 0, `Reduced-motion still animates neural geometry: ${JSON.stringify(sample)}`);
  h.noErrors();
});

ui('regression: reduced motion hydrates panels without rewriting server markup', async (t) => {
  const h = await harness(t, { reducedMotion: 'reduce' });
  for (const route of ['/', '/dashboard', '/dashboard/sentiment', '/dashboard/anomalies']) {
    await h.goto(route);
    await h.page.getByRole('heading', { level: 1 }).waitFor();
    if (route === '/dashboard') await h.page.getByText('AAPL owned briefing summary', { exact: true }).waitFor();
    if (route === '/dashboard/sentiment') await h.page.getByText('NVDA verified fixture headline', { exact: true }).waitFor();
    if (route === '/dashboard/anomalies') await h.page.getByRole('table').waitFor();
    await h.flush();
    const hidden = await h.page.evaluate(() => [...document.querySelectorAll('div, section, article')]
      .filter((node) => node.innerText.trim() && Number(getComputedStyle(node).opacity) < 0.99)
      .map((node) => `${node.className || node.tagName}:${getComputedStyle(node).opacity}`).slice(0, 5));
    assert.deepEqual(hidden, [], `${route}: reduced motion left content faded out`);
  }
  assert.deepEqual(h.consoleErrors, [],
    `A reduced-motion preference must not disagree with the rendered markup: ${h.consoleErrors.join(' | ')}`);
  h.noErrors();
});
