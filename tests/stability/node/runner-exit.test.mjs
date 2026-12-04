#!/usr/bin/env node
// Achado D (parecer de 01/12/2026): o código de saída de run-suite.mjs tem de
// refletir TODOS os casos solicitados. Este teste executa o runner REAL como
// processo filho (Chrome headless, guard de rede e autoteste ativos) contra
// CÓPIAS TEMPORÁRIAS do app em que só o harness ou o autoteste é alterado para
// provocar cada cenário. O repositório não é modificado.
//
//   node tests/stability/node/runner-exit.test.mjs [--runner <run-suite.mjs>] [--evidence <pasta>] [--only S1,S2]
//
// Cenários:
//  S1  todos os IDs solicitados executados e aprovados     → código 0, contagens coerentes
//  S2  uma página não inicializa, os demais passam          → código ≠ 0, caso "NÃO EXECUTADO"
//  S3  um caso falha                                        → código ≠ 0, falha identificada
//  S4a seleção explícita com ID desconhecido                → código ≠ 0, seleção inválida identificada
//  S4b seleção explícita vazia (--only ,)                   → código ≠ 0, seleção inválida identificada
//  S5  autoteste de isolamento falha                        → código 2, nenhum caso executado
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const args = process.argv.slice(2);
const opt = (n) => { const i = args.indexOf('--' + n); return i === -1 ? null : args[i + 1]; };
const RUNNER = path.resolve(opt('runner') || path.join(REPO, 'tests', 'stability', 'run-suite.mjs'));
const EVIDENCE = opt('evidence') ? path.resolve(opt('evidence')) : null;
const ONLY = opt('only') ? opt('only').split(',') : null;
// Dois casos rápidos e sem iframe (o contador de páginas do S2 conta cada harness carregado).
const IDS = ['N118-01', 'N123-01'];

const SKIP = new Set(['node_modules', '.git', 'results']);
function copyApp(dst) {
    fs.cpSync(REPO, dst, { recursive: true, filter: (src) => !SKIP.has(path.basename(src)) });
}
function patchHarness(root, headScript) {
    const p = path.join(root, 'tests', 'stability', 'harness.html');
    const html = fs.readFileSync(p, 'utf8');
    fs.writeFileSync(p, html.replace('<head>', `<head>\n    <script>${headScript}</script>`));
}
function runRunner(root, extra) {
    const out = path.join(root, '__out');
    fs.rmSync(out, { recursive: true, force: true });
    const r = spawnSync(process.execPath, [RUNNER, '--root', root, '--out', out, ...extra], { encoding: 'utf8', timeout: 600000 });
    const resultsPath = path.join(out, 'results.json');
    const json = fs.existsSync(resultsPath) ? JSON.parse(fs.readFileSync(resultsPath, 'utf8')) : null;
    const logPath = path.join(out, 'runner.log');
    return { code: r.status, signal: r.signal, stdout: r.stdout, stderr: r.stderr, json, log: fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '', out };
}

// Página nº 2 do perfil (1ª página de caso) nunca fica pronta.
const INIT_FAILURE = `(function(){ if (location.search.indexOf('child') !== -1) return;
  var m = document.cookie.match(/(?:^|; )stbinit=(\\d+)/); var n = (m ? +m[1] : 0) + 1; document.cookie = 'stbinit=' + n + '; path=/';
  if (n === 2) { window.__stbInjectedInitFailure = true; Object.defineProperty(window, '__harnessReady', { get: function(){ return false; }, set: function(){}, configurable: false }); } })();`;
// O caso N123-01 devolve FALHOU (sem tocar no código do app nem nos testes).
const CASE_FAILURE = `(function(){ var v; Object.defineProperty(window, '__harnessReady', { configurable: true, get: function(){ return v; }, set: function(x){
  if (x && window.runStabilitySuite && !window.__stbWrapped) { var o = window.runStabilitySuite; window.__stbWrapped = true;
    window.runStabilitySuite = function(opts){ if (opts && opts.only && opts.only[0] === 'N123-01') return Promise.resolve([{ id: 'N123-01', status: 'FALHOU', error: 'falha injetada pelo teste do runner' }]); return o(opts); }; }
  v = x; } }); })();`;
// O harness inicializa normalmente (o app carrega), mas expõe inventário VAZIO.
const EMPTY_INVENTORY = `(function(){ var v; Object.defineProperty(window, '__harnessReady', { configurable: true, get: function(){ return v; }, set: function(x){
  if (x && !window.__stbEmptyInv) { window.__stbEmptyInv = true; window.stabilityTestIds = function(){ return []; }; }
  v = x; } }); })();`;
const SELFTEST_LEAK = `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><script>
window.__selftest = { done: true, guard: false, results: { 'local-autorizado': { ok: true }, 'fetch-externo-ficticio': { ok: true, blocked: false, status: 200 } } };
</script></body></html>`;

const scenarios = [
    { id: 'S1', name: 'todos executados e aprovados', prepare() {}, extra: ['--only', IDS.join(',')],
      check: (r) => [r.code === 0, `código ${r.code}`, r.json && r.json.summary && r.json.summary.passed === IDS.length && r.json.summary.failed === 0 && r.json.summary.notRun === 0, 'contagens'] },
    { id: 'S2', name: 'uma página não inicializa', prepare: (root) => patchHarness(root, INIT_FAILURE), extra: ['--only', IDS.join(',')],
      check: (r) => [r.code !== 0 && r.code !== null, `código ${r.code}`, !!(r.json && r.json.results.some(x => x.id === IDS[0] && x.status === 'NÃO EXECUTADO') && r.json.summary && r.json.summary.notRun === 1), 'caso identificado como não executado'] },
    { id: 'S3', name: 'um caso falha', prepare: (root) => patchHarness(root, CASE_FAILURE), extra: ['--only', IDS.join(',')],
      check: (r) => [r.code !== 0 && r.code !== null, `código ${r.code}`, !!(r.json && r.json.results.some(x => x.id === 'N123-01' && x.status === 'FALHOU') && r.json.summary.failed === 1), 'falha identificada'] },
    { id: 'S4a', name: 'seleção com ID desconhecido', prepare() {}, extra: ['--only', 'N118-01,NAO-EXISTE-99'],
      check: (r) => [r.code !== 0 && r.code !== null, `código ${r.code}`, /NAO-EXISTE-99/.test(r.log) && /sele[cç][aã]o inv[aá]lida/i.test(r.log), 'seleção inválida identificada no log'] },
    { id: 'S4b', name: 'seleção explícita vazia', prepare() {}, extra: ['--only', ','],
      check: (r) => [r.code !== 0 && r.code !== null, `código ${r.code}`, /sele[cç][aã]o inv[aá]lida/i.test(r.log), 'seleção inválida identificada no log'] },
    { id: 'S5', name: 'autoteste de isolamento falha', prepare: (root) => fs.writeFileSync(path.join(root, 'tests', 'stability', 'net-selftest.html'), SELFTEST_LEAK), extra: ['--only', IDS.join(',')],
      check: (r) => [r.code === 2, `código ${r.code}`, /ABORTADO/.test(r.log) && !/\d+ teste\(s\):/.test(r.log) && !(r.json && r.json.results && r.json.results.length), 'interrompido antes dos casos'] },
    // Reauditoria: inventário vazio SEM --only. Exige o código EXATO 3 e a prova
    // de que a validação de inventário foi atingida (autoteste aprovado + log +
    // JSON). Uma falha de inicialização do Chrome também sai com 3, mas não tem
    // essa evidência — e reprova aqui.
    { id: 'S6', name: 'inventário vazio sem --only', prepare: (root) => patchHarness(root, EMPTY_INVENTORY), extra: [],
      check: (r) => [r.code === 3, `código ${r.code}`,
          /autoteste de isolamento de rede: APROVADO/.test(r.log) && /invent[aá]rio inv[aá]lido/i.test(r.log) && !/\d+ teste\(s\):/.test(r.log)
          && !!(r.json && r.json.inventory && r.json.inventory.valid === false && Array.isArray(r.json.results) && r.json.results.length === 0 && r.json.summary && r.json.summary.complete === false),
          'validação de inventário atingida (autoteste aprovado, log, JSON com complete:false e 0 casos)'] }
];

const results = [];
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'stb-runner-exit-'));
try {
    for (const s of scenarios) {
        if (ONLY && !ONLY.includes(s.id)) continue;
        const root = path.join(base, s.id);
        copyApp(root);
        s.prepare(root);
        const t0 = Date.now();
        const r = runRunner(root, s.extra);
        const [okCode, codeMsg, okDetail, detailMsg] = s.check(r);
        const status = okCode && okDetail ? 'PASSOU' : 'FALHOU';
        const rec = { id: s.id, name: s.name, status, exitCode: r.code, signal: r.signal, codeCheck: okCode ? 'ok' : 'falhou: ' + codeMsg, detailCheck: okDetail ? 'ok' : 'falhou: ' + detailMsg,
            summary: r.json && r.json.summary || null, selection: r.json && r.json.selection || null,
            cases: r.json && r.json.results ? r.json.results.map(x => `${x.id}:${x.status}`) : [], wallMs: Date.now() - t0, logTail: r.log.split('\n').slice(-6).join('\n') };
        results.push(rec);
        console.log(`${status}  ${s.id}  ${s.name}  (saída ${r.code}; ${rec.codeCheck}; ${rec.detailCheck})`);
        if (status === 'FALHOU') {
            const diagnosis = r.log || r.stderr || r.stdout || 'sem log do subprocesso';
            console.log('[runner-exit] diagnóstico ' + s.id + '\n' + diagnosis.slice(-3800));
        }
        if (EVIDENCE) {
            const d = path.join(EVIDENCE, s.id); fs.mkdirSync(d, { recursive: true });
            for (const f of ['runner.log', 'results.json', 'net-selftest.json']) { const p = path.join(r.out, f); if (fs.existsSync(p)) fs.copyFileSync(p, path.join(d, f)); }
            fs.writeFileSync(path.join(d, 'exit-code.txt'), String(r.code));
        }
    }
} finally { try { fs.rmSync(base, { recursive: true, force: true }); } catch (e) {} }
const summary = { total: results.length, passed: results.filter(r => r.status === 'PASSOU').length, failed: results.filter(r => r.status !== 'PASSOU').length };
console.log('[runner-exit] resumo', JSON.stringify(summary));
if (EVIDENCE) fs.writeFileSync(path.join(EVIDENCE, 'runner-exit.json'), JSON.stringify({ runner: RUNNER, node: process.version, at: new Date().toISOString(), summary, results }, null, 2));
process.exit(summary.failed ? 1 : 0);
