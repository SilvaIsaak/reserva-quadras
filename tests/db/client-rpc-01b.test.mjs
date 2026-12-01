#!/usr/bin/env node
// ETAPA 01b — o CLIENTE REAL (js/supabase/persistence.js + js/bookings/crud.js,
// carregados em vm como em tests/stability/node) falando com as RPCs REAIS num
// PostgreSQL local isolado, via tests/db/pg-rpc-adapter.mjs.
// Cada "computador" é um app (contexto vm) com a SUA conexão (claim sub próprio).
//
//   RQ_PG_URL=postgres://postgres@localhost:54329/postgres NODE_PATH=<pasta>/node_modules \
//     node tests/db/client-rpc-01b.test.mjs [--only CR-01] [--out res.json]
//
// Também cobre (com o Supabase SIMULADO, sem RPCs) a volta automática ao
// caminho da 01a.2 quando a função não existe (casos CF-*).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { loadApp } from '../stability/node/vm-app.mjs';
import { makePgRpcClient } from './pg-rpc-adapter.mjs';

const require = createRequire(import.meta.url);
const pg = require('pg');
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const args = process.argv.slice(2);
const opt = (n) => { const i = args.indexOf('--' + n); return i === -1 ? null : args[i + 1]; };
const ONLY = opt('only') ? opt('only').split(',').map(s => s.trim()) : null;
const OUT = opt('out');
const BASE_URL = process.env.RQ_PG_URL || 'postgres://postgres@localhost:54329/postgres';
{
    const host = decodeURIComponent(new URL(BASE_URL).hostname || '');
    if (!(host === '' || host === 'localhost' || host === '127.0.0.1' || host === '::1') || /supabase/i.test(BASE_URL)) {
        console.error('[client-db] RECUSADO: destino não é um PostgreSQL local isolado.'); process.exit(5);
    }
}
const DB = `rq01bc_${process.pid}`;
const dbUrl = (() => { const u = new URL(BASE_URL); u.pathname = '/' + DB; return u.toString(); })();
const sql = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const USERS = { e1: U(1), e2: U(2), e3: U(3), dir: U(9) };
const COURTS = { 'Quadra 1': U(101), 'Quadra 2': U(102), 'Quadra 3': U(103) };
const J = JSON.stringify;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
function assert(c, m) { if (!c) throw new Error(m); }
function eq(a, b, m) { if (J(a) !== J(b)) throw new Error(`${m}: esperado ${J(b)}, obtido ${J(a)}`); }

let admin;
const conns = [];
async function connect(url = dbUrl) { const c = new pg.Client({ connectionString: url }); await c.connect(); return c; }
async function pgAs(user) {
    const c = await connect();
    await c.query('set role authenticated');
    await c.query(`select set_config('request.jwt.claims', $1, false)`, [J({ sub: USERS[user], role: 'authenticated' })]);
    conns.push(c);
    return c;
}
// Um "computador": app real em vm + conexão própria.
async function computer(user = 'e1', { timeoutMs = 2000 } = {}) {
    const a = loadApp({ root: ROOT });
    a.stubSync();
    const c = await pgAs(user);
    const client = makePgRpcClient(c);
    a.ctx.__pgClient = client;
    a.run(`RPC01B_ENABLED = true; supabaseClient = __pgClient; WRITE_TIMEOUT_MS = ${timeoutMs};
        courtIdByName = ${J(COURTS)}; state.courts = ${J(Object.keys(COURTS))};
        var confirm = function () { return true; }; function closeUndoModal() {} function closeAdminModal() {}`);
    a.pg = c; a.client = client;
    return a;
}
async function resetData() {
    await admin.query(`truncate session_players, sessions, member_names, members restart identity cascade`);
}
let seq = 5000;
async function seed({ id = U(++seq), status = 'waitlist', court = null, qp = null, players = ['Ana Fictícia'], titles = ['101'] } = {}) {
    await admin.query(`insert into sessions (id, status, court_id, activity, queue_position, registration_time) values ($1,$2,$3,'Simples',$4,'12:00')`,
        [id, status, court ? COURTS[court] : null, qp]);
    for (let i = 0; i < players.length; i++) await admin.query(`insert into session_players (session_id, name_snapshot, title_snapshot, position) values ($1,$2,$3,$4)`, [id, players[i], titles[i] || null, i]);
    return id;
}
// Coloca na tela do app o que está no banco (como faria a carga do servidor).
async function loadInto(a) {
    const rows = (await admin.query(`select *, to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"+00:00"') as created_at,
        to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"+00:00"') as updated_at,
        to_char(history_date, 'YYYY-MM-DD') as history_date, to_char(registration_date, 'YYYY-MM-DD') as registration_date from sessions`)).rows;
    const players = (await admin.query(`select * from session_players`)).rows;
    a.ctx.__load = { full: true, rows, players };
    a.run(`applySessions(__load)`);
}
const row = async (id) => (await admin.query(`select * from sessions where id=$1`, [id])).rows[0] || null;
const count = async (q, p = []) => (await admin.query(q, p)).rows[0].n;

const CASES = [];
const test = (id, title, fn) => CASES.push({ id, title, fn });

test('CR-01', 'Promoção (moveToCourt do app) pela RPC: uma chamada, grava horários calculados no cliente, repetição devolve "already"', async () => {
    await resetData();
    const w = await seed({ qp: 0 });
    const a = await computer('e1');
    await loadInto(a);
    a.run(`state.selectedWaitlistIdx = 0;`);
    const r = await a.run(`dbPromoteToCourtR(${J(w)}, { court: 'Quadra 1', registrationTime: '13:00', startTime: '13:00', endTime: '14:00' })`);
    assert(r.ok && r.rpc === 'promote_to_court', 'confirmado pela RPC: ' + J(r));
    const db = await row(w);
    eq([db.status, db.court_id, db.start_time, db.end_time, db.registration_time], ['court', COURTS['Quadra 1'], '13:00', '14:00', '13:00'], 'banco');
    eq(a.G(`getServerQueuePos(${J(w)})`), undefined, 'saiu da fila confirmada');
    const again = await a.run(`dbPromoteToCourtR(${J(w)}, { court: 'Quadra 1', startTime: '13:05' })`);
    assert(again.ok && again.already, 'repetição = already');
    eq((await row(w)).start_time, '13:00', 'repetição não regravou');
    eq(a.client.__calls.map(c => c.fn), ['promote_to_court', 'promote_to_court'], 'só RPC (nenhum UPDATE solto)');
});

test('CR-02', 'Dois computadores promovem grupos diferentes para a mesma quadra: um confirma, o outro recebe conflito, mensagem correta e nada gravado', async () => {
    await resetData();
    const w1 = await seed({ qp: 0 }), w2 = await seed({ qp: 1 });
    const a = await computer('e1'), b = await computer('e2');
    await loadInto(a); await loadInto(b);
    const [ra, rb] = await Promise.all([
        a.run(`dbPromoteToCourtR(${J(w1)}, { court: 'Quadra 2', startTime: '10:00', endTime: null })`),
        b.run(`dbPromoteToCourtR(${J(w2)}, { court: 'Quadra 2', startTime: '10:00', endTime: null })`)
    ]);
    const [win, lose, loser] = ra.ok ? [ra, rb, b] : [rb, ra, a];
    assert(win.ok && !lose.ok && lose.conflict && lose.reason === 'court_occupied', 'um vence, outro conflito: ' + J([ra.ok, rb.ok, lose.reason]));
    loser.clearToasts();
    const outcome = await loser.run(`settleWrite(__r, _moveMsgs('Quadra 2', { players: ['X'] }, null))`.replace('__r', J(lose)));
    eq(outcome, 'conflict', 'settleWrite');
    assert(loser.toasts().some(t => /mudou em outro computador/.test(t)), 'mensagem de conflito: ' + J(loser.toasts()));
    assert(!loser.toasts().some(t => /movido para|confirmado pelo/i.test(t)), 'nenhuma mensagem de sucesso: ' + J(loser.toasts()));
    eq(await count(`select count(*)::int n from sessions where status='court' and court_id=$1`, [COURTS['Quadra 2']]), 1, 'uma sessão na quadra');
});

test('CR-03', 'Timeout com confirmação tardia: o cliente desiste, a resolução repete a RPC e confirma ("already"), sem duplicar nem falsa recusa', async () => {
    await resetData();
    const w = await seed({ qp: 0 });
    const a = await computer('e1', { timeoutMs: 150 });
    await loadInto(a);
    let release; const hold = new Promise(r => { release = r; });
    a.client.__faults.push({ type: 'hold', release: hold });
    const r = await a.run(`dbPromoteToCourtR(${J(w)}, { court: 'Quadra 3', startTime: '11:00' })`);
    assert(r.unknown && !r.ok && typeof r.resolve === 'function', 'resultado desconhecido com resolve: ' + J(r));
    setTimeout(release, 50); // a original chega ao banco DEPOIS do timeout
    await a.client.__calls[0].server;
    a.clearToasts();
    a.ctx.__lastR = r;
    const out = await a.run(`settleWrite(__lastR, _moveMsgs('Quadra 3', { players: ['Ana'] }, null))`);
    eq(out, 'confirmed', 'confirmado pela repetição');
    eq(a.client.__calls.map(c => c.settled), ['ok:applied', 'ok:already'], 'original aplicou; repetição viu already');
    eq(await count(`select count(*)::int n from sessions where status='court'`), 1, 'uma sessão em quadra');
    assert(a.toasts().some(t => /confirmado pelo servidor/.test(t)), 'mensagem de confirmação: ' + J(a.toasts()));
    assert(!a.toasts().some(t => /não foi gravad/.test(t)), 'sem falsa recusa');
});

test('CR-04', 'Inscrição pelo app (dbInsertSessionR): sessão + jogadores numa transação; fila recebe posição do servidor; dois computadores sem empate', async () => {
    await resetData();
    await seed({ qp: 0 });
    const a = await computer('e1'), b = await computer('e2');
    await loadInto(a); await loadInto(b);
    const mk = (n) => `({ id: newSessionId(), activity: 'Dupla', registrationTime: '15:00', registrationDate: '01/12/2026', players: ['Jog ${n}A', 'Jog ${n}B'], titles: ['1${n}', '2${n}'], queuePosition: 1 })`;
    const [ra, rb] = await Promise.all([a.run(`dbInsertSessionR(${mk(1)}, 'waitlist')`), b.run(`dbInsertSessionR(${mk(2)}, 'waitlist')`)]);
    assert(ra.ok && rb.ok && ra.rpc === 'create_session', 'ambos confirmados pela RPC');
    const qp = (await admin.query(`select queue_position from sessions where status='waitlist' order by queue_position`)).rows.map(r => r.queue_position);
    eq(qp, [0, 1, 2], 'posições distintas mesmo com queue_position local igual (1)');
    eq(await count(`select count(*)::int n from session_players where session_id in ($1,$2)`, [ra.id, rb.id]), 4, 'jogadores gravados juntos');
    eq(a.client.__calls.map(c => c.fn), ['create_session'], 'uma chamada (antes: insert + sync_session_players)');
});

test('CR-05', 'Duplo envio e resposta perdida: mesmo UUID não duplica; composição divergente com o mesmo UUID não é dada como equivalente', async () => {
    await resetData();
    const a = await computer('e1', { timeoutMs: 300 }), b = await computer('e2');
    const id = U(7777);
    const entry = { id, activity: 'Dupla', registrationTime: '16:00', registrationDate: '01/12/2026', players: ['Ana', 'Bia'], titles: ['101', '202'] };
    a.client.__faults.push('drop-response');
    a.ctx.__e = entry;
    const r = await a.run(`dbInsertSessionR(__e, 'waitlist')`);
    assert(r.unknown && r.resolve, 'resposta perdida = desconhecido');
    a.clearToasts();
    a.ctx.__r0 = r;
    const st = await a.run(`_settleInsert(__r0, __e, { rejectedMsg: 'recusado' })`);
    eq(st, 'confirmed', 'repetição confirma a inscrição que chegou');
    // Outro computador reenviando o MESMO id ao mesmo tempo (duplo clique propagado)
    b.ctx.__e = JSON.parse(J(entry));
    const rb = await b.run(`dbInsertSessionR(__e, 'waitlist')`);
    assert(rb.ok && rb.already, 'reenvio = already');
    eq(await count(`select count(*)::int n from sessions where id=$1`, [id]), 1, 'uma sessão');
    // Mesmo id, jogadores em outra ordem → mismatch, nada gravado
    b.ctx.__e2 = { ...entry, players: ['Bia', 'Ana'], titles: ['202', '101'] };
    const rm = await b.run(`dbInsertSessionR(__e2, 'waitlist')`);
    assert(!rm.ok && rm.mismatch, 'mismatch: ' + J(rm));
    b.clearToasts();
    b.ctx.__rm = rm;
    eq(await b.run(`_settleInsert(__rm, __e2, { rejectedMsg: 'recusado' })`), 'mismatch', '_settleInsert');
    assert(b.toasts().some(t => /jogadores diferentes/.test(t)) && !b.toasts().some(t => /confirmad/i.test(t)), 'aviso correto: ' + J(b.toasts()));
    eq((await admin.query(`select string_agg(name_snapshot, ',' order by position) s from session_players where session_id=$1`, [id])).rows[0].s, 'Ana,Bia', 'jogadores originais intactos');
});

test('CR-06', 'Reordenação pelo app (persistWaitlistOrder) concorrendo com promoção e com o encerramento das 22h de outros computadores', async () => {
    await resetData();
    const w = [await seed({ qp: 0 }), await seed({ qp: 1 }), await seed({ qp: 2 }), await seed({ qp: 3 })];
    const a = await computer('e1'), b = await computer('e2'), c = await computer('e3');
    await loadInto(a); await loadInto(b); await loadInto(c);
    // B promove w[1] e C encerra (22h, UPDATE condicional da 01a.2 por RPC-less) w[3], enquanto A reordena com a visão antiga.
    const close = c.pg.query(`update sessions set status='withdrawn', withdrawn_at='22:00', withdrawn_date='2026-12-01' where id=$1 and status='waitlist'`, [w[3]]);
    const promote = b.run(`dbPromoteToCourtR(${J(w[1])}, { court: 'Quadra 1', startTime: '21:59' })`);
    a.run(`var __order = [${[3, 2, 1, 0].map(i => `state.waitlist.find(x => x.id === ${J(w[i])})`).join(',')}]; state.waitlist = __order; persistWaitlistOrder(__order)`);
    await Promise.all([close, promote]);
    await a.run(`_reorderQ.promise`);
    await sleep(50);
    const st = (await admin.query(`select id, status, queue_position from sessions order by id`)).rows;
    eq(st.find(x => x.id === w[1]).status, 'court', 'promovido continua em quadra');
    eq(st.find(x => x.id === w[3]).status, 'withdrawn', 'encerrado continua encerrado');
    const fila = (await admin.query(`select id from sessions where status='waitlist' order by queue_position`)).rows.map(r => r.id);
    eq(fila, [w[2], w[0]], 'fila final na ordem pedida, só com quem ficou');
    const s = a.G('_reorderQ.stats');
    assert(s.rpcBatches >= 1 && s.rowWrites === 0, 'reordenação pela RPC (sem UPDATE por linha): ' + J(s));
});

test('CR-07', 'Troca entre quadras pelo arraste do app (handleDropOnCourt) usa swap_courts: uma transação, sem estado intermediário', async () => {
    await resetData();
    const g1 = await seed({ status: 'court', court: 'Quadra 1' }), g2 = await seed({ status: 'court', court: 'Quadra 2' });
    const a = await computer('e1');
    await loadInto(a);
    a.run(`dndState.itemId = ${J(g1)}; dndState.startCourtOccupants = new Map([['Quadra 1', ${J(g1)}], ['Quadra 2', ${J(g2)}], ['Quadra 3', null]]);`);
    await a.run(`handleDropOnCourt('Quadra 2', { item: { getAttribute: () => null }, from: { id: 'court-zone', getAttribute: () => 'Quadra 1' } })`);
    eq([(await row(g1)).court_id, (await row(g2)).court_id], [COURTS['Quadra 2'], COURTS['Quadra 1']], 'trocadas no banco');
    eq(a.client.__calls.map(c => c.fn), ['swap_courts'], 'uma chamada');
    assert(a.toasts().some(t => /Jogos trocados/.test(t)), 'aviso de sucesso só após confirmação');
});

test('CR-08', 'Status manual (_setCourtStatusRpc): arquiva e cria numa transação; quadra mudada em outro computador → conflito sem gravar', async () => {
    await resetData();
    const g = await seed({ status: 'court', court: 'Quadra 1' });
    const a = await computer('e1'), b = await computer('e2');
    await loadInto(a); await loadInto(b);
    // B libera a Q1 antes; A ainda vê o jogo g → conflito, nada gravado.
    await b.pg.query(`update sessions set status='history' where id=$1`, [g]);
    a.clearToasts();
    const handled = await a.run(`_setCourtStatusRpc('Quadra 1', state.bookings.find(x => x.court === 'Quadra 1'), 'rain', 'chuva')`);
    assert(handled === true, 'tratado pela RPC');
    eq(await count(`select count(*)::int n from sessions where type='rain'`), 0, 'nada criado');
    assert(a.toasts().some(t => /mudou em outro computador/.test(t)), 'aviso de conflito: ' + J(a.toasts()));
    // Agora com a visão correta (quadra livre)
    await loadInto(a);
    a.clearToasts();
    await a.run(`_setCourtStatusRpc('Quadra 1', null, 'blocked', 'manutenção')`);
    eq(await count(`select count(*)::int n from sessions where type='blocked' and status='court'`), 1, 'bloqueio criado');
    assert(a.toasts().includes('Status da quadra atualizado!'), 'sucesso após confirmação');
});

test('CR-09', 'Reversão do histórico (revertHistoryEntry) para a quadra e para a frente da fila, pela RPC', async () => {
    await resetData();
    const h1 = await seed({ status: 'history', court: 'Quadra 3' });
    const h2 = await seed({ status: 'history', court: 'Quadra 1' });
    await seed({ status: 'court', court: 'Quadra 1' });
    const w = await seed({ qp: 0 });
    const a = await computer('e1');
    await loadInto(a);
    a.run(`state.history.forEach(h => { h.date = getTodayDate(); });`);
    await a.run(`revertHistoryEntry(${J(h1)})`);
    eq([(await row(h1)).status, (await row(h1)).court_id], ['court', COURTS['Quadra 3']], 'voltou para a Q3');
    await a.run(`revertHistoryEntry(${J(h2)})`); // Q1 ocupada → fila (confirm stub = true)
    const fila = (await admin.query(`select id, queue_position from sessions where status='waitlist' order by queue_position`)).rows.map(r => [r.id, r.queue_position]);
    eq(fila, [[h2, 0], [w, 1]], 'frente da fila + renumeração na mesma transação');
    eq(a.client.__calls.map(c => c.fn), ['revert_session', 'revert_session'], 'sem persistWaitlistOrder extra');
});

test('CR-10', 'Troca de login durante operação pendente: a resposta antiga é ignorada e nenhuma repetição/gravação dependente sai depois do logout', async () => {
    await resetData();
    const w = await seed({ qp: 0 });
    const a = await computer('e1', { timeoutMs: 200 });
    await loadInto(a);
    let release; const hold = new Promise(r => { release = r; });
    a.client.__faults.push({ type: 'hold', release: hold });
    const p = a.run(`dbPromoteToCourtR(${J(w)}, { court: 'Quadra 1', startTime: '09:00' })`);
    await sleep(20);
    a.simulateLogout(); a.simulateLogin('diretora');
    const r = await p;
    a.clearToasts();
    a.ctx.__r = r;
    const out = await a.run(`settleWrite(__r, {})`);
    eq(out, 'stale-session', 'operação da sessão anterior');
    release(); await a.client.__calls[0].server;
    eq(a.client.__calls.length, 1, 'nenhuma repetição enviada após o logout');
    eq(a.toasts(), [], 'nenhum aviso da operação antiga na sessão nova');
    const rs = await a.run(`(__r.resolve ? __r.resolve() : null)`);
    eq(rs && rs.state, 'stale-session', 'resolve recusa enviar na sessão nova');
    eq(a.client.__calls.length, 1, 'ainda uma chamada');
});

test('CR-11', 'Rollback: inscrição com jogador inválido é recusada (22023) e NADA fica gravado; perfil diretora é recusado (42501)', async () => {
    await resetData();
    const a = await computer('e1');
    a.ctx.__e = { id: U(8888), activity: 'Simples', registrationTime: '10:00', players: ['Ok', '   '], titles: ['1', '2'] };
    const r = await a.run(`dbInsertSessionR(__e, 'waitlist')`);
    assert(!r.ok && r.rejected && r.error.code === '22023', 'recusa: ' + J(r));
    eq(await row(U(8888)), null, 'sem sessão órfã');
    const d = await computer('dir');
    const w = await seed({ qp: 0 });
    const rd = await d.run(`dbPromoteToCourtR(${J(w)}, { court: 'Quadra 1' })`);
    assert(!rd.ok && rd.rejected && rd.error.code === '42501', 'diretora recusada: ' + J(rd));
    eq((await row(w)).status, 'waitlist', 'nada mudou');
});

// ---------------------------------------------------------------- volta ao caminho anterior (mock, sem RPCs)
test('CF-01', 'Chave ligada e banco SEM as funções (produção antes do SQL): 1 tentativa → PGRST202/42883 → caminho da 01a.2, sem nova tentativa', async () => {
    const a = loadApp({ root: ROOT }); a.stubSync();
    a.run(`RPC01B_ENABLED = true;`);
    const id = U(6001);
    a.mock.db.sessions.push({ id, status: 'waitlist', court_id: null, activity: 'Simples', queue_position: 0, updated_at: '2026-12-01T12:00:00.000000+00:00', registration_time: '12:00' });
    a.run(`state.waitlist.push({ id: ${J(id)}, players: ['Ana'], titles: ['101'], activity: 'Simples', queuePosition: 0, updatedAt: '2026-12-01T12:00:00.000000+00:00' });`);
    const r = await a.run(`dbPromoteToCourtR(${J(id)}, { court: 'Quadra 1', startTime: '10:00', endTime: null })`);
    assert(r.ok && !r.rpc, 'gravado pelo caminho anterior');
    eq(a.mock.db.sessions.find(s => s.id === id).status, 'court', 'banco simulado');
    const r2 = await a.run(`dbInsertSessionR({ id: newSessionId(), activity: 'Simples', players: ['Bia'], titles: ['202'] }, 'waitlist')`);
    assert(r2.ok, 'inscrição pelo caminho anterior');
    const rpcCalls = a.mock.log.filter(o => o.table.startsWith('rpc:') && o.table !== 'rpc:sync_session_players').map(o => o.table);
    eq(rpcCalls, ['rpc:promote_to_court'], 'uma única sondagem; depois, só o caminho anterior');
    eq(a.G('_rpc01b'), 'off', 'marcado como indisponível');
});

test('CF-02', 'Chave desligada (padrão desta entrega): nenhuma chamada às RPCs da 01b', async () => {
    const a = loadApp({ root: ROOT }); a.stubSync();
    eq(a.G('RPC01B_ENABLED'), false, 'desligada por padrão');
    const id = U(6002);
    a.mock.db.sessions.push({ id, status: 'waitlist', court_id: null, activity: 'Simples', queue_position: 0, updated_at: '2026-12-01T12:00:00.000000+00:00' });
    a.run(`state.waitlist.push({ id: ${J(id)}, players: ['Ana'], titles: ['101'], queuePosition: 0, updatedAt: '2026-12-01T12:00:00.000000+00:00' });`);
    await a.run(`dbPromoteToCourtR(${J(id)}, { court: 'Quadra 1', startTime: '10:00' })`);
    await a.run(`dbInsertSessionR({ id: newSessionId(), activity: 'Simples', players: ['Bia'], titles: ['202'] }, 'waitlist')`);
    await a.run(`persistWaitlistOrder(state.waitlist)`);
    eq(a.mock.log.filter(o => /^rpc:(promote_to_court|create_session|reorder_waitlist|swap_courts|set_manual_status|revert_session)$/.test(o.table)).length, 0, 'zero RPCs 01b');
});

test('CF-03', 'STB-112 no Admin: empates de queue_position ordenados por created_at (com microssegundos) e id, igual ao banco', async () => {
    const a = loadApp({ root: ROOT }); a.stubSync();
    const rows = [
        { id: U(3), status: 'waitlist', queue_position: 0, created_at: '2026-12-01T10:00:00.000002+00:00' },
        { id: U(2), status: 'waitlist', queue_position: 0, created_at: '2026-12-01T10:00:00.000001+00:00' },
        { id: U(9), status: 'waitlist', queue_position: null, created_at: '2026-12-01T09:00:00+00:00' },
        { id: U(5), status: 'waitlist', queue_position: 0, created_at: '2026-12-01T10:00:00.000002+00:00' },
        { id: U(1), status: 'waitlist', queue_position: 1, created_at: '2026-12-01T08:00:00+00:00' }
    ];
    a.ctx.__rows = rows;
    eq(a.run(`_bucketSessionRows(__rows, []).waitlist.map(w => w.id)`), [U(2), U(3), U(5), U(1), U(9)], 'ordem determinística');
    a.ctx.__rows = rows.slice().reverse();
    eq(a.run(`_bucketSessionRows(__rows, []).waitlist.map(w => w.id)`), [U(2), U(3), U(5), U(1), U(9)], 'independe da ordem de chegada das linhas');
});

// ---------------------------------------------------------------- execução
async function main() {
    const root = await connect(BASE_URL);
    await root.query(`drop database if exists ${DB}`);
    await root.query(`create database ${DB}`);
    admin = await connect();
    const results = [];
    try {
        await admin.query(`set client_min_messages = error`);
        await admin.query(sql('tests/db/supabase-shim.sql'));
        await admin.query(sql('supabase/schema.sql'));
        await admin.query(sql('supabase/migrations/2026-11-19-session-players-on-delete.sql'));
        await admin.query(sql('supabase/migrations/2026-12-01-etapa01b-rpcs-transacionais.sql'));
        for (const u of Object.values(USERS)) await admin.query(`insert into auth.users (id) values ($1)`, [u]);
        await admin.query(`insert into profiles (id, role) values ($1,'esportes'),($2,'esportes'),($3,'esportes'),($4,'diretora')`, [USERS.e1, USERS.e2, USERS.e3, USERS.dir]);
        for (const [n, id] of Object.entries(COURTS)) await admin.query(`insert into courts (id, name, sort_order) values ($1,$2,$3)`, [id, n, Number(n.slice(-1))]);
        for (const c of CASES) {
            if (ONLY && !ONLY.includes(c.id)) continue;
            const t0 = Date.now();
            try {
                await c.fn();
                results.push({ id: c.id, title: c.title, status: 'passed', ms: Date.now() - t0 });
                console.log(`PASSOU  ${c.id}  ${c.title}  (${Date.now() - t0} ms)`);
            } catch (e) {
                results.push({ id: c.id, title: c.title, status: 'failed', ms: Date.now() - t0, error: String(e && e.message) });
                console.log(`FALHOU  ${c.id}  ${c.title}\n        ${e && e.stack}`);
            } finally {
                while (conns.length) await conns.pop().end().catch(() => {});
            }
        }
    } finally {
        await admin.end();
        await root.query(`drop database if exists ${DB}`);
        await root.end();
    }
    const summary = { total: results.length, passed: results.filter(r => r.status === 'passed').length, failed: results.filter(r => r.status !== 'passed').length };
    console.log('[client-db] resumo ' + J(summary));
    if (OUT) fs.writeFileSync(OUT, J({ summary, results }, null, 2));
    process.exit(summary.failed || !summary.total ? 1 : 0);
}
main().catch(e => { console.error('[client-db] erro do runner:', e); process.exit(3); });
