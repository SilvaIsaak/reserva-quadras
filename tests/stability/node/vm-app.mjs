// Carrega os scripts REAIS do app (utils.js, persistence.js, bookings/crud.js)
// num contexto `vm` do Node, com o Supabase SIMULADO de tests/stability/mock-supabase.js.
// Sem navegador, sem rede, sem 127.0.0.1: os testes desta pasta rodam mesmo
// onde o runner do Chrome não consegue abrir conexões locais (ver parecer de
// 01/12/2026, EACCES). Não carrega js/config.js (chaves reais).
//
// Limitações: DOM é um stub mínimo (getElementById → null); render(),
// confetti() e afins são no-ops; Realtime não é exercitado. Os testes daqui
// cobrem a camada de persistência e as mensagens ao operador.
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { webcrypto } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROOT = path.resolve(HERE, '..', '..', '..');

function mkStorage() {
    const m = new Map();
    return {
        getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); },
        removeItem: (k) => { m.delete(k); }, clear: () => m.clear(), key: (i) => [...m.keys()][i] ?? null,
        get length() { return m.size; }
    };
}
function el() {
    return { classList: { add() {}, remove() {}, contains() { return false; }, toggle() {} }, style: {}, dataset: {},
        addEventListener() {}, removeEventListener() {}, querySelectorAll() { return []; }, querySelector() { return null; },
        appendChild() {}, remove() {}, setAttribute() {}, getAttribute() { return null; }, textContent: '', innerHTML: '' };
}

export function loadApp({ root = DEFAULT_ROOT } = {}) {
    const document = {
        getElementById: () => null, querySelectorAll: () => [], querySelector: () => null, createElement: () => el(),
        addEventListener() {}, removeEventListener() {}, body: el(), documentElement: el(), visibilityState: 'visible', hidden: false
    };
    const ctx = {
        console: { log() {}, info() {}, warn() {}, error() {}, debug() {} }, // o app loga muito; erros reais viram exceções
        setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask, structuredClone,
        AbortController, AbortSignal, DOMException, URL, URLSearchParams, TextEncoder, TextDecoder,
        crypto: webcrypto, document, localStorage: mkStorage(), sessionStorage: mkStorage(),
        navigator: { onLine: true, userAgent: 'node-vm' }, location: { search: '', href: 'http://node-vm/', origin: 'http://node-vm' },
        addEventListener() {}, removeEventListener() {}
    };
    ctx.window = ctx; ctx.self = ctx; ctx.globalThis = ctx; ctx.parent = ctx;
    vm.createContext(ctx);
    const run = (code, filename) => vm.runInContext(code, ctx, { filename });
    const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

    // Globais que no app vêm de config.js / render.js / dnd.js / login.js.
    run(`
        var SUPABASE_URL = 'http://mock.invalid'; var SUPABASE_ANON_KEY = 'mock';
        var currentUser = 'esportes';
        var storage = { get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } }, set(k, v) { localStorage.setItem(k, JSON.stringify(v)); }, remove(k) { localStorage.removeItem(k); } };
        var state = { bookings: [], waitlist: [], withdrawals: [], history: [], courts: ['Quadra 1', 'Quadra 2', 'Quadra 3'], members: {}, currentView: 'admin', settings: {} };
        var __toasts = [];
        function showToast(msg, type) { __toasts.push({ msg: String(msg), type: type || null }); }
        function render() {} function saveLocal() {} function confetti() {} function closeMoveModal() {} function closeBookingModal() {}
        function clearStaffData() {} function logout() {} function teardownAllSortables() {} function setTabProfile() {}
        var gsap = { fromTo() {}, to() {}, set() {} };
        // Estado do gesto de arraste (em js/bookings/dnd.js, que não é carregado aqui).
        var dndState = { itemId: null, startCourtOccupants: null, cancelled: false };
    `, 'stubs-pre.js');
    run(read('tests/stability/mock-supabase.js'), 'mock-supabase.js');
    run(read('js/utils.js'), 'js/utils.js');
    // utils.js declara showToast (DOM); aqui ela só registra a mensagem.
    run(`showToast = function (msg, type) { __toasts.push({ msg: String(msg), type: type || null }); };`, 'stub-toast.js');
    run(read('js/supabase/persistence.js'), 'js/supabase/persistence.js');
    run(read('js/bookings/crud.js'), 'js/bookings/crud.js');

    run(`initSupabase(); courtIdByName = { 'Quadra 1': 'c1', 'Quadra 2': 'c2', 'Quadra 3': 'c3' }; _sessionGen = 1;`, 'boot.js');
    const app = {
        ctx, run,
        mock: ctx.__mockSupabase,
        G: (expr) => run(expr, 'eval.js'),
        toasts: () => run('__toasts', 'eval.js').map(t => t.msg),
        toastsFull: () => run('__toasts', 'eval.js').map(t => ({ msg: t.msg, type: t.type })),
        clearToasts: () => run('__toasts.length = 0', 'eval.js'),
        // logout como em js/auth/login.js (a parte que toca a persistência):
        // 1º a geração, depois a limpeza do estado da sessão.
        simulateLogout() { run(`bumpSessionGen(); resetWaitlistOrderQueue(); clearSessionScopedState(); currentUser = null; state.bookings = []; state.waitlist = []; state.withdrawals = []; state.history = [];`, 'logout.js'); },
        simulateLogin(role = 'esportes') { run(`bumpSessionGen(); currentUser = ${JSON.stringify(role)};`, 'login.js'); },
        // requestSync real dispara leituras completas; nestes testes ela só é contada.
        stubSync() { run(`var __syncCalls = 0; requestSync = async function () { __syncCalls++; return true; };`, 'stub-sync.js'); }
    };
    return app;
}

// Mini-runner: cada caso num contexto NOVO (estado isolado).
export async function runCases(cases, { only = null } = {}) {
    const results = [];
    for (const c of cases) {
        if (only && !only.includes(c.id)) continue;
        const t0 = Date.now();
        const m = {};
        let status = 'PASSOU', error = null;
        try { await c.fn(m); } catch (e) { status = 'FALHOU'; error = e && e.message ? e.message : String(e); }
        results.push({ id: c.id, stb: c.stb, name: c.name, status, error, ms: Date.now() - t0, m });
        console.log(`${status === 'PASSOU' ? 'PASSOU' : 'FALHOU'}  ${c.id}  ${c.name}${error ? '  → ' + error : ''}`);
    }
    return results;
}
export function assert(cond, msg) { if (!cond) throw new Error(msg); }
export const sleep = (ms) => new Promise(r => setTimeout(r, ms));
