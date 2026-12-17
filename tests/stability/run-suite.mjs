#!/usr/bin/env node
// Runner da suíte de estabilidade (Sprint 00 — ETAPA 01a.2). Sem dependências:
// Node ≥ 22 (WebSocket nativo) + Google Chrome/Edge instalado.
//
//   node tests/stability/run-suite.mjs                 # todos os testes, cada um em página nova
//   node tests/stability/run-suite.mjs --only T04,N113-01
//   node tests/stability/run-suite.mjs --root <pasta>  # serve outra cópia do app (ex.: ETAPA 01a)
//   node tests/stability/run-suite.mjs --out <pasta>   # onde gravar resultados
//   node tests/stability/run-suite.mjs --shared        # todos na mesma página (modo da ETAPA 01a)
//   node tests/stability/run-suite.mjs --screens       # também salva capturas das 4 áreas
//
// Código de saída: 0 = TODOS os casos solicitados executados e aprovados;
// 1 = algum caso falhou, não executou ou ficou sem resultado; 2 = autoteste de
// isolamento de rede reprovado (nenhum caso roda); 3 = erro do runner ou
// inventário inválido do harness (stabilityTestIds() vazio/não-lista: nenhum
// caso roda; log "inventário inválido" e results.json com inventory.valid=false);
// 4 = seleção --only inválida (vazia ou com ID desconhecido; nenhum caso roda).
//
// ISOLAMENTO DE REDE (STB-124) — negação por padrão em 3 camadas do NAVEGADOR,
// além do guard.js da página:
//  1. Interceptação CDP (Fetch.enable, padrão "*"): toda requisição HTTP(S) —
//     fetch, XHR, script, CSS, imagem, fonte, beacon, cada salto de
//     redirecionamento — é pausada; só a origem local do runner continua; o
//     resto recebe failRequest(BlockedByClient) e é registrado.
//  2. --host-resolver-rules "MAP * ~NOTFOUND": nenhum nome resolve (só o IP
//     local 127.0.0.1 é usado). Cobre WebSocket, que o Fetch não intercepta.
//  3. --proxy-server para uma porta local morta (bypass só 127.0.0.1): o que
//     escapar das camadas anteriores (ex.: WebSocket para IP literal) não sai.
// Service workers são contornados (Network.setBypassServiceWorker) e o
// guard.js recusa o registro. Antes da suíte, net-selftest.html prova as
// camadas com destinos FICTÍCIOS (.invalid / 192.0.2.0/24). Se qualquer
// tentativa externa obtiver resposta, a suíte NÃO roda (código de saída 2).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf('--' + name); return i === -1 ? def : (args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : true); };
const ROOT = path.resolve(opt('root', path.resolve(HERE, '..', '..')));
const ONLY = opt('only', null) ? String(opt('only')).split(',').map(s => s.trim()).filter(Boolean) : null;
const SHARED = !!opt('shared', false);
const SCREENS = !!opt('screens', false);
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const OUT = path.resolve(opt('out', path.join(HERE, 'results', 'run-' + stamp)));
const PER_TEST_TIMEOUT = Number(opt('timeout', 240000));
fs.mkdirSync(OUT, { recursive: true });
const log = (...a) => { const line = a.join(' '); console.log(line); fs.appendFileSync(path.join(OUT, 'runner.log'), line + '\n'); };

// ---------------------------------------------------------------- vendor
function verifyVendor() {
    const manifestPath = path.join(ROOT, 'tests', 'stability', 'vendor', 'MANIFEST.json');
    if (!fs.existsSync(manifestPath)) throw new Error('vendor/MANIFEST.json ausente em ' + ROOT);
    const man = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    for (const f of man.files) {
        const p = path.join(ROOT, 'tests', 'stability', 'vendor', f.path);
        const h = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
        if (h !== f.sha256) throw new Error(`vendor alterado: ${f.path} (${h} ≠ ${f.sha256})`);
    }
    return man.files.length;
}

// ---------------------------------------------------------------- servidor local
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.ico': 'image/x-icon' };
function startServer() {
    return new Promise((resolve) => {
        const srv = http.createServer((req, res) => {
            const u = new URL(req.url, 'http://127.0.0.1');
            if (u.pathname === '/__stb124/ping') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('local-ok'); return; }
            if (u.pathname === '/__stb124/redirect') { res.writeHead(302, { location: u.searchParams.get('to') || 'http://x.invalid/' }); res.end(); return; }
            let p = decodeURIComponent(u.pathname);
            if (p.endsWith('/')) p += 'index.html';
            const full = path.normalize(path.join(ROOT, p));
            if (!full.startsWith(ROOT) || /[\\/]\.(git|env)/.test(full)) { res.writeHead(403); res.end(); return; }
            fs.readFile(full, (err, buf) => {
                if (err) { res.writeHead(404); res.end('404'); return; }
                res.writeHead(200, { 'content-type': MIME[path.extname(full)] || 'application/octet-stream', 'cache-control': 'no-store' });
                res.end(buf);
            });
        });
        srv.listen(0, '127.0.0.1', () => resolve(srv));
    });
}

// ---------------------------------------------------------------- Chrome + CDP
function findChrome() {
    const c = [process.env.CHROME_PATH,
        'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
        'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
        '/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter(Boolean);
    for (const p of c) if (fs.existsSync(p)) return p;
    throw new Error('Chrome/Edge não encontrado (defina CHROME_PATH)');
}
async function launchChrome() {
    const exe = findChrome();
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'stb-chrome-'));
    const flags = [
        '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
        '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-sync',
        '--disable-background-networking', '--disable-component-update', '--disable-default-apps',
        '--disable-domain-reliability', '--metrics-recording-only', '--no-pings', '--disable-features=OptimizationHints,MediaRouter,Translate,AutofillServerCommunication',
        '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1',
        '--proxy-server=http://127.0.0.1:9', '--proxy-bypass-list=127.0.0.1',
        '--enable-precise-memory-info', '--js-flags=--expose-gc',
        '--disable-renderer-backgrounding', '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows',
        '--window-size=1400,1000', 'about:blank'
    ];
    let stderr = '', startError = null;
    const proc = spawn(exe, flags, { stdio: ['ignore', 'ignore', 'pipe'] });
    proc.once('error', error => { startError = error; });
    proc.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-3000); });
    const portFile = path.join(profile, 'DevToolsActivePort');
    for (let i = 0; i < 400 && !fs.existsSync(portFile); i++) {
        if (startError || proc.exitCode !== null || proc.signalCode !== null) break;
        await new Promise(r => setTimeout(r, 50));
    }
    if (!fs.existsSync(portFile)) {
        if (proc.exitCode === null && proc.signalCode === null) proc.kill();
        try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
        throw new Error('Chrome não abriu DevTools (código ' + proc.exitCode + ', sinal ' + proc.signalCode + '): ' + (startError?.message || stderr.trim() || 'sem diagnóstico'));
    }
    const [port, wsPath] = fs.readFileSync(portFile, 'utf8').trim().split('\n');
    const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    return { proc, profile, port, ws: `ws://127.0.0.1:${port}${wsPath}`, version, exe, flags };
}
class CDP {
    constructor(url) { this.url = url; this.id = 0; this.pending = new Map(); this.handlers = []; }
    open() { return new Promise((res, rej) => { this.ws = new WebSocket(this.url); this.ws.onopen = res; this.ws.onerror = rej; this.ws.onmessage = (e) => this._msg(JSON.parse(e.data)); }); }
    _msg(m) {
        if (m.id && this.pending.has(m.id)) { const { res, rej } = this.pending.get(m.id); this.pending.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result); return; }
        this.handlers.forEach(h => h(m));
    }
    send(method, params = {}, sessionId) { const id = ++this.id; this.ws.send(JSON.stringify({ id, method, params, sessionId })); return new Promise((res, rej) => this.pending.set(id, { res, rej })); }
    on(fn) { this.handlers.push(fn); }
}

// ---------------------------------------------------------------- página com política de rede
const netLog = { blocked: [], allowed: 0, servedLocally: [], websockets: [], wsHandshakes: [] };
// Dependências externas do APP que não passam pelo loader (o @import de
// Google Fonts em css/styles.css): servidas a partir de cópias locais na
// camada do navegador. Qualquer outra URL externa continua bloqueada.
const LOCAL_FULFILL = {
    'https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@300;400;500;600;700;800&display=swap': 'fonts/plus-jakarta-sans.css',
    'https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@500;600;700&display=swap': 'fonts/ibm-plex-mono.css'
};
async function newPage(cdp, origin) {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const s = (m, p) => cdp.send(m, p, sessionId);
    await s('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
    await s('Network.enable');
    await s('Network.setBypassServiceWorker', { bypass: true });
    await s('Page.enable'); await s('Runtime.enable');
    await s('Page.addScriptToEvaluateOnNewDocument', { source: `window.__runnerNet = { layers: ['cdp-fetch-deny-default', 'dns-off', 'dead-proxy'], origin: ${JSON.stringify(origin)} };` });
    await s('Emulation.setDeviceMetricsOverride', { width: 1400, height: 1000, deviceScaleFactor: 1, mobile: false });
    return { targetId, sessionId, s };
}
function installPolicy(cdp, origin) {
    cdp.on((m) => {
        if (m.method === 'Fetch.requestPaused') {
            const { requestId, request, resourceType } = m.params;
            if (request.url.startsWith(origin + '/') || request.url === origin) { netLog.allowed++; cdp.send('Fetch.continueRequest', { requestId }, m.sessionId).catch(() => {}); }
            else if (LOCAL_FULFILL[request.url]) {
                const css = fs.readFileSync(path.join(ROOT, 'tests', 'stability', 'vendor', LOCAL_FULFILL[request.url]), 'utf8').split('__LOCAL_FONTS__').join(origin + '/tests/stability/vendor/fonts');
                netLog.servedLocally.push(request.url);
                cdp.send('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'text/css; charset=utf-8' }, { name: 'Access-Control-Allow-Origin', value: '*' }], body: Buffer.from(css).toString('base64') }, m.sessionId).catch(() => {});
            }
            else { netLog.blocked.push({ url: request.url, type: resourceType, at: new Date().toISOString() }); cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, m.sessionId).catch(() => {}); }
        } else if (m.method === 'Network.webSocketCreated') netLog.websockets.push({ url: m.params.url, at: new Date().toISOString() });
        else if (m.method === 'Network.webSocketHandshakeResponseReceived') netLog.wsHandshakes.push({ requestId: m.params.requestId, status: m.params.response && m.params.response.status });
    });
}
async function evaluate(page, expr, timeout = 30000) {
    const r = await Promise.race([
        page.s('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout de avaliação')), timeout))
    ]);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception ? r.exceptionDetails.exception.description : r.exceptionDetails.text);
    return r.result.value;
}
async function navigate(page, url) { await page.s('Page.navigate', { url }); }
async function waitFor(page, expr, timeout = 30000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) { try { if (await evaluate(page, expr, 5000)) return true; } catch (e) {} await new Promise(r => setTimeout(r, 100)); }
    return false;
}

// ---------------------------------------------------------------- autoteste de rede
async function selftest(cdp, origin) {
    const out = {};
    for (const guard of [false, true]) {
        const page = await newPage(cdp, origin);
        const before = netLog.blocked.length, wsBefore = netLog.websockets.length, hsBefore = netLog.wsHandshakes.length;
        await navigate(page, `${origin}/tests/stability/net-selftest.html${guard ? '?guard=1' : ''}`);
        const ok = await waitFor(page, 'window.__selftest && window.__selftest.done', 30000);
        const r = ok ? await evaluate(page, 'window.__selftest') : null;
        await cdp.send('Target.closeTarget', { targetId: page.targetId });
        const blocked = netLog.blocked.slice(before);
        const external = Object.entries((r && r.results) || {}).filter(([k]) => k !== 'local-autorizado');
        const leaks = external.filter(([k, v]) => {
            if (v && v.blocked) return false;
            if (k === 'beacon') return !blocked.some(b => /beacon-ficticio/.test(b.url)) && !guard; // enfileirado: a prova é o bloqueio na camada CDP
            return true;
        }).map(([k, v]) => ({ k, v }));
        out[guard ? 'comGuard' : 'semGuard'] = {
            completed: ok, results: r && r.results, guardActive: r && r.guard,
            cdpBlocked: blocked.map(b => `${b.type} ${b.url}`), websocketsCreated: netLog.websockets.slice(wsBefore).map(w => w.url),
            websocketHandshakes: netLog.wsHandshakes.slice(hsBefore).length,
            localAllowed: !!(r && r.results && r.results['local-autorizado'] && r.results['local-autorizado'].ok),
            leaks
        };
    }
    const pass = ['semGuard', 'comGuard'].every(k => out[k].completed && out[k].leaks.length === 0 && out[k].websocketHandshakes === 0 && out[k].localAllowed);
    return { pass, ...out };
}

// ---------------------------------------------------------------- execução
async function main() {
    const vendorFiles = verifyVendor();
    const srv = await startServer();
    const origin = `http://127.0.0.1:${srv.address().port}`;
    const chrome = await launchChrome();
    const cdp = new CDP(chrome.ws); await cdp.open();
    installPolicy(cdp, origin);
    const env = { node: process.version, os: `${os.type()} ${os.release()} ${os.arch()}`, cpus: os.cpus().length + 'x ' + (os.cpus()[0] || {}).model, memGB: +(os.totalmem() / 2 ** 30).toFixed(1), browser: chrome.version.Browser, chromeExe: chrome.exe, flags: chrome.flags, root: ROOT, origin, mode: SHARED ? 'shared-page' : 'page-per-test', vendorFiles };
    log('[runner] ambiente', JSON.stringify(env));
    try {
        const st = await selftest(cdp, origin);
        fs.writeFileSync(path.join(OUT, 'net-selftest.json'), JSON.stringify(st, null, 2));
        log('[runner] autoteste de isolamento de rede:', st.pass ? 'APROVADO' : 'REPROVADO');
        if (!st.pass) { log('[runner] ABORTADO: a proteção de rede necessária não foi comprovada.', JSON.stringify({ semGuard: st.semGuard.leaks, comGuard: st.comGuard.leaks })); process.exitCode = 2; return; }

        // lista de testes
        let page = await newPage(cdp, origin);
        await navigate(page, `${origin}/tests/stability/harness.html`);
        if (!await waitFor(page, 'window.__harnessReady || window.__harnessError', 60000)) throw new Error('harness não carregou');
        const herr = await evaluate(page, 'window.__harnessError || null');
        if (herr) throw new Error('harness: ' + herr);
        let all = await evaluate(page, 'stabilityTestIds()');
        // Reauditoria D: inventário vazio (ou que não é lista) é falha do HARNESS,
        // não "nada a executar". Nenhum caso roda; código 3.
        if (!Array.isArray(all) || !all.length) {
            const inventory = { valid: false, reason: !Array.isArray(all) ? 'stabilityTestIds() não devolveu uma lista' : 'stabilityTestIds() devolveu inventário vazio', received: Array.isArray(all) ? all.length : typeof all };
            log(`[runner] inventário inválido do harness: ${inventory.reason} — nenhum caso executado.`);
            fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify({ env, inventory, selection: ONLY ? { requested: ONLY } : null, summary: { expected: 0, total: 0, passed: 0, failed: 0, notRun: 0, complete: false, invalidInventory: true }, results: [] }, null, 2));
            process.exitCode = 3;
            return;
        }
        // Achado D (parecer de 01/12/2026): seleção explícita vazia ou com ID
        // desconhecido é INVÁLIDA — nada roda e o código de saída é 4.
        const selection = ONLY ? { requested: ONLY, unknown: ONLY.filter(id => !all.includes(id)) } : null;
        if (selection && (!ONLY.length || selection.unknown.length)) {
            selection.invalid = !ONLY.length ? 'vazia' : 'IDs desconhecidos';
            log(`[runner] seleção inválida (${selection.invalid})${selection.unknown.length ? ': ' + selection.unknown.join(', ') : ''} — nenhum caso executado.`);
            fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify({ env, selection, summary: { expected: ONLY.length, total: 0, passed: 0, failed: 0, notRun: ONLY.length, invalidSelection: true }, results: [] }, null, 2));
            process.exitCode = 4;
            return;
        }
        const ids = ONLY ? all.filter(id => ONLY.includes(id)) : all;
        log(`[runner] ${ids.length} teste(s): ${ids.join(' ')}`);
        const results = [];
        for (const id of ids) {
            if (!SHARED) {
                await cdp.send('Target.closeTarget', { targetId: page.targetId });
                page = await newPage(cdp, origin);
                await navigate(page, `${origin}/tests/stability/harness.html`);
                if (!await waitFor(page, 'window.__harnessReady || window.__harnessError', 60000)) {
                    results.push({ id, status: 'NÃO EXECUTADO', error: 'harness não carregou' });
                    log(`NÃO EXECUTADO  ${id}  → harness não carregou`);
                    fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify({ env, results }, null, 2));
                    continue;
                }
            }
            const b0 = netLog.blocked.length;
            const t0 = Date.now();
            let r;
            try {
                const arr = await evaluate(page, `runStabilitySuite({ only: [${JSON.stringify(id)}] })`, PER_TEST_TIMEOUT);
                r = arr && arr[0] ? arr[0] : { id, status: 'NÃO EXECUTADO', error: 'sem resultado' };
            } catch (e) { r = { id, status: 'FALHOU', error: 'runner: ' + e.message }; }
            const pageNet = await evaluate(page, '({ blocked: (window.__netLog || { blocked: [] }).blocked.length, kinds: [...new Set(((window.__netLog || { blocked: [] }).blocked).map(b => b.kind))] })').catch(() => null);
            r.wallMs = Date.now() - t0;
            r.networkBlockedByBrowser = netLog.blocked.slice(b0).map(b => `${b.type} ${b.url}`);
            r.networkBlockedByPageGuard = pageNet;
            results.push(r);
            log(`${r.status === 'PASSOU' ? 'PASSOU' : r.status}  ${id}  ${r.name || ''}  (${r.wallMs} ms)${r.error ? '  → ' + r.error : ''}`);
            fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify({ env, results }, null, 2));
        }
        if (SCREENS) await screenshots(cdp, origin);
        // Status final derivado dos RESULTADOS de todos os casos solicitados
        // (achado D): falha, não executado, status desconhecido ou caso sem
        // resultado → código 1. Antes, o caminho "harness não carregou" fazia
        // `continue` sem contar a falha e a execução incompleta saía com 0.
        const passed = results.filter(r => r.status === 'PASSOU').length;
        const missing = ids.filter(id => !results.some(r => r.id === id));
        const summary = { expected: ids.length, total: results.length, passed, failed: results.filter(r => r.status === 'FALHOU').length, notRun: results.filter(r => r.status === 'NÃO EXECUTADO').length + missing.length, otherStatus: results.filter(r => !['PASSOU', 'FALHOU', 'NÃO EXECUTADO'].includes(r.status)).length, missing, externalBlockedByBrowserDuringSuite: results.reduce((a, r) => a + (r.networkBlockedByBrowser || []).length, 0), wsHandshakes: netLog.wsHandshakes.length, servedLocallyByBrowser: netLog.servedLocally.length };
        summary.complete = ids.length > 0 && passed === ids.length && results.length === ids.length && !missing.length;
        fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify({ env, selection, summary, results }, null, 2));
        log('[runner] resumo', JSON.stringify(summary));
        log('[runner] resultados em', OUT);
        process.exitCode = summary.complete ? 0 : 1;
    } finally {
        // Browser.close pode nunca responder (o navegador fecha antes): prazo curto.
        try { await Promise.race([cdp.send('Browser.close'), new Promise(r => setTimeout(r, 3000))]); } catch (e) {}
        try { cdp.ws.close(); } catch (e) {}
        try { chrome.proc.kill(); } catch (e) {}
        srv.close();
        setTimeout(() => { try { fs.rmSync(chrome.profile, { recursive: true, force: true }); } catch (e) {} }, 500);
    }
}

// Capturas das quatro áreas com os mesmos dados sintéticos do T21.
async function screenshots(cdp, origin) {
    const dir = path.join(OUT, 'screens'); fs.mkdirSync(dir, { recursive: true });
    const page = await newPage(cdp, origin);
    await navigate(page, `${origin}/tests/stability/harness.html`);
    await waitFor(page, 'window.__harnessReady', 60000);
    await evaluate(page, `(async () => { H.seed({ waitlist: 5, bookings: 4, members: 20 }); await H.login('admin'); document.querySelectorAll('#toast-container > div').forEach(n => n.remove()); })()`, 60000);
    for (const v of ['admin', 'home', 'public', 'settings']) {
        await evaluate(page, `(async () => { switchView('${v}'); await H.wait(900); H.flushRender(); document.querySelectorAll('#toast-container > div').forEach(n => n.remove()); })()`, 30000);
        const shot = await page.s('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
        fs.writeFileSync(path.join(dir, `${v}.png`), Buffer.from(shot.data, 'base64'));
    }
    await evaluate(page, `(async () => { logout(); await H.wait(100); H.freezeTime(); loginAs('publico'); await H.wait(900); H.flushRender(); })()`, 30000);
    const shot = await page.s('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    fs.writeFileSync(path.join(dir, `perfil-publico.png`), Buffer.from(shot.data, 'base64'));
    await cdp.send('Target.closeTarget', { targetId: page.targetId });
}

main().catch(e => { log('[runner] ERRO', e.stack || e); process.exitCode = 3; }).finally(() => setTimeout(() => process.exit(), 1500));
