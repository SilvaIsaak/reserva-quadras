#!/usr/bin/env node
// Regressões da auditoria independente de 01/12/2026 (ETAPA 01a.2) — achados A, B e C.
// Exercitam as funções REAIS de js/supabase/persistence.js e js/bookings/crud.js
// com o Supabase simulado (tests/stability/mock-supabase.js), em Node (vm).
//
//   node tests/stability/node/persistence-01a2-fixes.test.mjs [--only NA-01,NB-01] [--root <pasta>] [--out <arquivo.json>]
//
// Código de saída: 0 = todos passaram; 1 = algum falhou; 4 = seleção inválida.
import fs from 'node:fs';
import path from 'node:path';
import { loadApp, runCases, assert, sleep, DEFAULT_ROOT } from './vm-app.mjs';

const args = process.argv.slice(2);
const opt = (n) => { const i = args.indexOf('--' + n); return i === -1 ? null : args[i + 1]; };
const ROOT = path.resolve(opt('root') || DEFAULT_ROOT);
const OUT = opt('out');
const ONLY = opt('only') !== null ? String(opt('only')).split(',').map(s => s.trim()).filter(Boolean) : null;

const T0 = '2026-12-01T12:00:00.000000+00:00';
const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const J = JSON.stringify;
// Esta suíte cobre o caminho da 01a.2, que continua sendo o caminho de reserva
// da 01b (RPC ausente ou chave desligada). O caminho por RPC é coberto em tests/db.
const app = () => { const a = loadApp({ root: ROOT }); a.stubSync(); a.run('RPC01B_ENABLED = false;'); return a; };

// ---------------------------------------------------------------- utilidades
function seedWait(a, id, { players = ['Ana Souza', 'Bia Lima'], titles = ['101', '202'], extra = {} } = {}) {
    a.mock.db.sessions.push({ id, status: 'waitlist', court_id: null, type: null, activity: 'Simples', start_time: null, end_time: null,
        registration_time: '12:30', registration_date: '2026-12-01', observation: null, repeat: false, promoted_from: null,
        queue_position: 0, updated_at: T0, ...extra });
    players.forEach((p, i) => a.mock.db.session_players.push({ id: U(900 + i), session_id: id, name_snapshot: p, title_snapshot: titles[i], member_id: null, position: i }));
    a.run(`state.waitlist.push({ id: ${J(id)}, players: ${J(players)}, titles: ${J(titles)}, activity: 'Simples', registrationTime: '12:30', registrationDate: '01/12/2026', queuePosition: 0, updatedAt: ${J(T0)} });`);
}
const row = (a, id) => a.mock.db.sessions.find(s => s.id === id);
const isPlayersRead = (op) => op.table === 'session_players' && op.action === 'select';
const isFence = (op) => op.write && op.action === 'update' && op.payload && Object.keys(op.payload).length === 1 && 'updated_at' in op.payload;
const isSessUpdate = (pred) => (op) => op.write && op.table === 'sessions' && op.action === 'update' && !isFence(op) && (!pred || pred(op));
const isRowRead = (op) => op.table === 'sessions' && op.action === 'select' && (op.filterSpec || []).includes('eq:id');
const writesSince = (a, i) => a.mock.log.slice(i).filter(o => o.write);
const describeOps = (ops) => ops.map(o => `${o.table}.${o.action}${o.payload && !Array.isArray(o.payload) ? ' ' + Object.keys(o.payload).join('+') : ''}`);

// Inscrição cuja resposta se perde DEPOIS do commit da sessão: sessão existe,
// jogadores ainda não (a 2ª transação nem foi enviada). Devolve o resultado.
async function unknownInsert(a, { id = U(1), players = ['Ana Souza', 'Bia Lima'], titles = ['101', '202'] } = {}) {
    a.ctx.__local = { id, players, titles, activity: 'Simples', registrationTime: '12:30', registrationDate: '01/12/2026', queuePosition: 0, court: null };
    a.mock.addFault({ match: (op) => op.table === 'sessions' && op.action === 'insert', type: 'unknown-after-commit' });
    const r = await a.G(`dbInsertSessionR(__local, 'waitlist')`);
    assert(r.unknown && typeof r.resolve === 'function', 'pré-condição: inscrição deveria ficar sem confirmação');
    return r;
}
const setPlayers = (a, id, list) => {
    a.mock.db.session_players = a.mock.db.session_players.filter(p => p.session_id !== id);
    list.forEach(([name, title, pos], i) => a.mock.db.session_players.push({ id: U(800 + i), session_id: id, name_snapshot: name, title_snapshot: title, member_id: null, position: pos }));
};

// Promoção fila → Quadra 2 como em crud.js (_moveWaitlistEntryToCourt).
const promoteExpr = (id, { startTime = '13:00', endTime } = {}) => {
    const patch = { status: 'court', court: 'Quadra 2', registrationTime: '12:30', startTime };
    const p = endTime === undefined ? `Object.assign(${J(patch)}, { endTime: undefined })` : J({ ...patch, endTime });
    return `dbUpdateSessionR(${J(id)}, ${p}, null, { expect: { status: 'waitlist' }, critical: true })`;
};

const cases = [];
const test = (id, stb, name, fn) => cases.push({ id, stb, name, fn });

// =====================================================================
// A — STB-109/121: inscrição sem confirmação, verificação dos participantes
// =====================================================================
test('NA-01', 'STB-109/121', 'Erro retornado na leitura dos jogadores (2 esperados) → pendente, não "applied"', async (m) => {
    const a = app(); const r = await unknownInsert(a);
    setPlayers(a, U(1), [['Ana Souza', '101', 0], ['Bia Lima', '202', 1]]);
    a.mock.addFault({ match: isPlayersRead, type: 'reject', code: '42501', message: 'permission denied' });
    const v = await r.resolve(); m.state = v.state;
    assert(v.state === 'unresolved', `esperado unresolved, obtido ${v.state}`);
});
test('NA-02', 'STB-109/121', 'Exceção na leitura dos jogadores → pendente', async (m) => {
    const a = app(); const r = await unknownInsert(a);
    setPlayers(a, U(1), [['Ana Souza', '101', 0], ['Bia Lima', '202', 1]]);
    a.run(`(() => { const o = supabaseClient.from.bind(supabaseClient); supabaseClient.from = (t) => { if (t === 'session_players') throw new Error('falha simulada'); return o(t); }; })()`);
    const v = await r.resolve(); m.state = v.state;
    assert(v.state === 'unresolved', `esperado unresolved, obtido ${v.state}`);
});
test('NA-03', 'STB-109/121', 'Resposta inválida (2xx sem lista) na leitura dos jogadores → pendente', async (m) => {
    const a = app(); const r = await unknownInsert(a);
    setPlayers(a, U(1), [['Ana Souza', '101', 0], ['Bia Lima', '202', 1]]);
    a.mock.addFault({ match: isPlayersRead, type: 'ambiguous' });
    const v = await r.resolve(); m.state = v.state;
    assert(v.state === 'unresolved', `esperado unresolved, obtido ${v.state}`);
});
test('NA-04', 'STB-109/121', 'Lista vazia para 2 esperados → gravação parcial', async (m) => {
    const a = app(); const r = await unknownInsert(a);
    const v = await r.resolve(); m.state = v.state;
    assert(v.state === 'partial', `esperado partial, obtido ${v.state}`);
});
test('NA-05', 'STB-109/121', 'Lista incompleta (1 de 2) → gravação parcial', async (m) => {
    const a = app(); const r = await unknownInsert(a);
    setPlayers(a, U(1), [['Ana Souza', '101', 0]]);
    const v = await r.resolve(); m.state = v.state;
    assert(v.state === 'partial', `esperado partial, obtido ${v.state}`);
});
test('NA-06', 'STB-109/121', 'Grupo completo e idêntico ao enviado → applied', async (m) => {
    const a = app(); const r = await unknownInsert(a);
    setPlayers(a, U(1), [['Ana Souza', '101', 0], ['Bia Lima', '202', 1]]);
    const v = await r.resolve(); m.state = v.state;
    assert(v.state === 'applied', `esperado applied, obtido ${v.state}`);
});
test('NA-07', 'STB-109/121', 'Mesmo tamanho, composição diferente → não confirma', async (m) => {
    const a = app(); const r = await unknownInsert(a);
    setPlayers(a, U(1), [['Ana Souza', '101', 0], ['Carla Dias', '303', 1]]);
    const v = await r.resolve(); m.state = v.state;
    assert(v.state === 'partial', `esperado partial (divergente), obtido ${v.state}`);
});
test('NA-08', 'STB-109/121', 'Mesmos jogadores em ordem trocada (position faz parte do contrato) → não confirma', async (m) => {
    const a = app(); const r = await unknownInsert(a);
    setPlayers(a, U(1), [['Bia Lima', '202', 0], ['Ana Souza', '101', 1]]);
    const v = await r.resolve(); m.state = v.state;
    assert(v.state === 'partial', `esperado partial (ordem divergente), obtido ${v.state}`);
});
test('NA-09', 'STB-109/121', 'Mesmos nomes com título diferente → não confirma', async (m) => {
    const a = app(); const r = await unknownInsert(a);
    setPlayers(a, U(1), [['Ana Souza', '101', 0], ['Bia Lima', '999', 1]]);
    const v = await r.resolve(); m.state = v.state;
    assert(v.state === 'partial', `esperado partial (título divergente), obtido ${v.state}`);
});
test('NA-10', 'STB-109/121', 'Zero jogadores esperados (aula automática): leitura válida vazia → applied; leitura com erro → pendente', async (m) => {
    const a = app(); const r = await unknownInsert(a, { players: [], titles: [] });
    m.validEmpty = (await r.resolve()).state;
    a.mock.addFault({ match: isPlayersRead, type: 'reject', code: '42501' });
    m.readError = (await r.resolve()).state;
    assert(m.validEmpty === 'applied', `vazio válido: esperado applied, obtido ${m.validEmpty}`);
    assert(m.readError === 'unresolved', `erro de leitura: esperado unresolved, obtido ${m.readError}`);
});
test('NA-11', 'STB-109/121', 'Tela (_settleInsert): falha ao ler jogadores não mostra sucesso; fica pendente e a verificação em 2º plano confirma depois', async (m) => {
    const a = app(); const r = await unknownInsert(a);
    setPlayers(a, U(1), [['Ana Souza', '101', 0], ['Bia Lima', '202', 1]]);
    const f = a.mock.addFault({ match: isPlayersRead, type: 'reject', code: '42501', once: false });
    a.clearToasts();
    a.ctx.__r = r;
    m.outcome = await a.G(`_settleInsert(__r, __local, { sig: 'sig-na11', okMsg: 'Adicionado à fila de espera!', rejectedMsg: 'recusada' })`);
    m.toastsBefore = a.toasts();
    m.marker = a.ctx.sessionStorage.getItem('rq_pending_ops');
    a.mock.faults = a.mock.faults.filter(x => x !== f); // a leitura volta a funcionar
    await sleep(2400);
    m.toastsAfter = a.toasts().slice(m.toastsBefore.length);
    m.markerAfter = a.ctx.sessionStorage.getItem('rq_pending_ops');
    assert(m.outcome === 'unresolved', `esperado unresolved, obtido ${m.outcome}`);
    assert(!m.toastsBefore.some(x => /confirmada|Adicionado/.test(x)), 'mensagem de sucesso sem verificar os jogadores: ' + m.toastsBefore.join(' | '));
    assert(!m.toastsBefore.some(x => /ainda não aparece no servidor/.test(x)), 'disse que a inscrição não aparece no servidor, mas a sessão foi encontrada');
    assert(!!m.marker, 'sem marcador da pendência');
    assert(m.toastsAfter.some(x => /chegou ao servidor/.test(x)), 'a verificação em 2º plano não confirmou depois que a leitura voltou: ' + m.toastsAfter.join(' | '));
    assert(!m.markerAfter, 'marcador não removido após a evidência');
});
test('NA-12', 'STB-109/121', 'settleWrite (caminho das aulas automáticas): leitura válida incompleta → "partial" imediato, não pendência genérica', async (m) => {
    const a = app(); const r = await unknownInsert(a);
    a.clearToasts(); a.ctx.__r = r;
    m.outcome = await a.G(`settleWrite(__r, { partialMsg: 'PARCIAL' })`);
    m.toasts = a.toasts();
    assert(m.outcome === 'partial', `esperado partial, obtido ${m.outcome}`);
    assert(m.toasts.includes('PARCIAL'), 'mensagem de gravação parcial ausente: ' + m.toasts.join(' | '));
});

// =====================================================================
// B — STB-121: confirmação deve comparar os efeitos pedidos (não só status/quadra)
// =====================================================================
test('NB-01', 'STB-121', 'Promoção para Quadra 2 às 13:00; releitura mostra Quadra 2 às 14:00 → não confirma', async (m) => {
    const a = app(); seedWait(a, U(2));
    a.mock.addFault({ match: isSessUpdate(), type: 'unknown' });
    const r = await a.G(promoteExpr(U(2)));
    await a.mock.externalWrite(db => { const s = db.sessions.find(x => x.id === U(2)); Object.assign(s, { status: 'court', court_id: 'c2', start_time: '14:00:00', queue_position: null }); return ['sessions']; });
    const v = await r.resolve(); m.state = v.state; m.target = r.target;
    assert(v.state !== 'applied', 'confirmou uma promoção com horário diferente do pedido');
    assert(v.state === 'superseded', `esperado superseded, obtido ${v.state}`);
});
test('NB-02', 'STB-121', 'Equivalência de formato: pedido 13:00, banco devolve 13:00:00 → applied', async (m) => {
    const a = app(); seedWait(a, U(3));
    a.mock.addFault({ match: isSessUpdate(), type: 'unknown-after-commit' });
    const r = await a.G(promoteExpr(U(3)));
    Object.assign(row(a, U(3)), { start_time: '13:00:00', registration_time: '12:30:00' }); // representação do Postgres `time`
    const v = await r.resolve(); m.state = v.state;
    assert(v.state === 'applied', `esperado applied, obtido ${v.state}`);
});
test('NB-03', 'STB-121', 'Campo omitido no patch não é comparado (end_time de outro valor) → applied', async (m) => {
    const a = app(); seedWait(a, U(4), { extra: { end_time: '15:00:00' } });
    a.mock.addFault({ match: isSessUpdate(), type: 'unknown-after-commit' });
    const r = await a.G(`dbUpdateSessionR(${J(U(4))}, { status: 'court', court: 'Quadra 2', startTime: '13:00' }, null, { expect: { status: 'waitlist' }, critical: true })`);
    const v = await r.resolve(); m.state = v.state; m.target = r.target;
    assert(v.state === 'applied', `esperado applied, obtido ${v.state}`);
});
test('NB-04', 'STB-121', 'Limpeza explícita (endTime: null) e banco com end_time preenchido por outro → não confirma', async (m) => {
    const a = app(); seedWait(a, U(5));
    a.mock.addFault({ match: isSessUpdate(), type: 'unknown-after-commit' });
    const r = await a.G(promoteExpr(U(5), { endTime: null }));
    await a.mock.externalWrite(db => { db.sessions.find(x => x.id === U(5)).end_time = '15:00:00'; return ['sessions']; });
    const v = await r.resolve(); m.state = v.state;
    assert(v.state !== 'applied', 'confirmou apesar de end_time divergente da limpeza pedida');
});
test('NB-05', 'STB-121', 'Duas promoções concorrentes do mesmo grupo para a Quadra 2 (13:00 aqui, 14:00 no outro computador)', async (m) => {
    const a = app(); seedWait(a, U(6));
    a.run('WRITE_TIMEOUT_MS = 150');
    const g = a.mock.addGate(isSessUpdate(op => op.payload.status === 'court'));
    const p = a.G(promoteExpr(U(6)));
    await sleep(20);
    await a.mock.externalWrite(db => { Object.assign(db.sessions.find(x => x.id === U(6)), { status: 'court', court_id: 'c2', start_time: '14:00:00', queue_position: null }); return ['sessions']; });
    const r = await p;
    const v = await r.resolve();
    g.release(); await sleep(50);
    m.state = v.state; m.dbStart = row(a, U(6)).start_time; m.lateRows = a.mock.log.filter(isSessUpdate()).length;
    assert(r.unknown, 'pré-condição: resultado desconhecido');
    assert(v.state === 'superseded', `esperado superseded, obtido ${v.state}`);
    assert(m.dbStart === '14:00:00', 'a gravação atrasada sobrescreveu a do outro computador (filtro de versão)');
});
test('NB-06', 'STB-121', 'LIMITE DOCUMENTADO: outro operador pede exatamente o mesmo estado → applied (sem autoria)', async (m) => {
    const a = app(); seedWait(a, U(7));
    a.mock.addFault({ match: isSessUpdate(), type: 'unknown' });
    const r = await a.G(promoteExpr(U(7)));
    await a.mock.externalWrite(db => { Object.assign(db.sessions.find(x => x.id === U(7)), { status: 'court', court_id: 'c2', start_time: '13:00:00', registration_time: '12:30:00', end_time: null, queue_position: null }); return ['sessions']; });
    const v = await r.resolve(); m.state = v.state;
    m.note = 'Os efeitos pedidos estão no banco; o cliente não distingue quem gravou. Autoria exige id de operação persistido (ETAPA 01b).';
    assert(v.state === 'applied', `esperado applied (limite documentado), obtido ${v.state}`);
});
test('NB-07', 'STB-121', 'Marcador LEGADO (só status/court_id) após recarga → não confirma; mantém bloqueio', async (m) => {
    const a = app();
    a.ctx.sessionStorage.setItem('rq_pending_ops', J([{ opId: 'legado', kind: 'update', id: U(8), keys: [U(8)], target: { status: 'court', court_id: 'c2' }, at: Date.now() }]));
    a.run(`state.bookings.push({ id: ${J(U(8))}, court: 'Quadra 2', startTime: '14:00:00', registrationTime: '12:30:00', players: ['Ana Souza'], titles: ['101'] });`);
    a.clearToasts();
    a.G('recoverPendingOps()');
    m.toasts = a.toasts();
    m.locked = a.G(`(() => { const k = beginOp([${J(U(8))}]); if (k) { endOp(k); return false; } return true; })()`);
    assert(!m.toasts.some(x => /confirmada/.test(x)), 'marcador legado sem dados suficientes foi dado como confirmado');
    assert(m.toasts.some(x => /não aparece|confira/.test(x)), 'sem aviso de operação não confirmada');
    assert(m.locked, 'operação legada pendente não ficou bloqueada na janela');
});
test('NB-08', 'STB-121', 'Marcador novo após recarga: 13:00:00 no estado → confirma; 14:00 → não confirma', async (m) => {
    // 1º carregamento: promoção sem evidência → marcador gravado pelo caminho real (settleWrite → _watchUnresolved)
    const a = app(); seedWait(a, U(9));
    a.mock.addFault({ match: isSessUpdate(), type: 'unknown' });
    a.mock.addFault({ match: isRowRead, type: 'unknown', once: false });
    a.ctx.__r = await a.G(promoteExpr(U(9)));
    await a.G(`settleWrite(__r, { op: [${J(U(9))}] })`);
    const marker = a.ctx.sessionStorage.getItem('rq_pending_ops');
    m.marker = JSON.parse(marker || '[]');
    const reload = (start) => {
        const b = app(); b.ctx.sessionStorage.setItem('rq_pending_ops', marker);
        b.run(`state.bookings.push({ id: ${J(U(9))}, court: 'Quadra 2', startTime: ${J(start)}, registrationTime: '12:30:00', endTime: null, players: ['Ana Souza'], titles: ['101'] });`);
        b.G('recoverPendingOps()'); return b.toasts();
    };
    m.same = reload('13:00:00'); m.other = reload('14:00');
    assert(!!marker, 'marcador não gravado');
    assert(m.same.some(x => /confirmada/.test(x)), 'estado equivalente (13:00:00) não confirmado: ' + m.same.join(' | '));
    assert(!m.other.some(x => /confirmada/.test(x)), 'horário divergente (14:00) confirmado após recarga');
});
test('NB-09', 'STB-121', 'Filtro de versão e cerca preservados: sem gravação e sem mudança → "not-applied" com cerca', async (m) => {
    const a = app(); seedWait(a, U(10));
    a.mock.addFault({ match: isSessUpdate(), type: 'unknown' });
    const r = await a.G(promoteExpr(U(10)));
    const v = await r.resolve();
    m.state = v.state; m.fences = a.mock.log.filter(isFence).length;
    m.versionFilter = a.mock.log.filter(isSessUpdate()).every(o => o.filterSpec.includes('eq:updated_at'));
    assert(v.state === 'not-applied' && m.fences === 1, `esperado not-applied com 1 cerca, obtido ${v.state}/${m.fences}`);
    assert(m.versionFilter, 'gravação crítica sem filtro de versão');
});

// =====================================================================
// C — STB-119/122: nada da geração encerrada é ENVIADO depois do logout
// =====================================================================
test('NC-01', 'STB-119/122', '2 gravações na mesma linha; logout com a 1ª presa → 0 envios novos; a 1ª (já enviada) é distinguida', async (m) => {
    const a = app(); seedWait(a, U(11));
    const g = a.mock.addGate(isSessUpdate(op => op.payload.observation === 'primeira'));
    const p1 = a.G(`dbUpdateSessionR(${J(U(11))}, { observation: 'primeira' })`);
    await sleep(10);
    const p2 = a.G(`dbUpdateSessionR(${J(U(11))}, { observation: 'segunda' })`);
    await sleep(10);
    m.sentBeforeLogout = describeOps(a.mock.log.filter(o => o.write));
    const i = a.mock.log.length;
    a.simulateLogout();
    g.release();
    const [r1, r2] = await Promise.all([p1, p2]);
    m.sentAfterLogout = describeOps(writesSince(a, i));
    m.r2 = { ok: r2.ok, stale: !!r2.stale, notSent: !!r2.notSent };
    m.dbObservation = row(a, U(11)).observation;
    assert(m.sentBeforeLogout.length === 1, 'a 1ª gravação deveria ter sido enviada antes do logout');
    assert(m.sentAfterLogout.length === 0, `${m.sentAfterLogout.length} envio(s) da geração encerrada: ${m.sentAfterLogout.join(', ')}`);
    assert(!r2.ok && r2.stale, 'a 2ª gravação deveria voltar como "sessão encerrada / não enviada"');
});
test('NC-02', 'STB-119/122', 'Gravação dependente (jogadores) após espera: logout entre a sessão e os jogadores → RPC não enviada', async (m) => {
    const a = app(); seedWait(a, U(12));
    const g = a.mock.addGate(isSessUpdate(op => op.payload.observation === 'editada'));
    const p = a.G(`dbUpdateSessionR(${J(U(12))}, { observation: 'editada' }, { players: ['Ana Souza', 'Nova'], titles: ['101', '303'] })`);
    await sleep(10);
    const i = a.mock.log.length;
    a.simulateLogout(); g.release();
    await p;
    m.sentAfterLogout = describeOps(writesSince(a, i));
    assert(!m.sentAfterLogout.some(x => /sync_session_players/.test(x)), 'RPC de jogadores enviada depois do logout');
});
test('NC-03', 'STB-119/122', 'Troca de sessão entre a RESPOSTA da 1ª escrita e o ENVIO da 2ª → 2ª não sai', async (m) => {
    const a = app(); seedWait(a, U(13));
    a.ctx.__hook = () => a.simulateLogout();
    a.run(`(() => { const o = _classifyRowsResponse; let n = 0; _classifyRowsResponse = function (res) { if (++n === 1) __hook(); return o(res); }; })()`);
    const i0 = a.mock.log.length;
    const p1 = a.G(`dbUpdateSessionR(${J(U(13))}, { observation: 'um' })`);
    const p2 = a.G(`dbUpdateSessionR(${J(U(13))}, { observation: 'dois' })`);
    await Promise.all([p1, p2]);
    m.writes = describeOps(writesSince(a, i0));
    assert(m.writes.length === 1, `esperado 1 envio (o anterior à troca), obtido ${m.writes.length}: ${m.writes.join(', ')}`);
});
test('NC-04', 'STB-119/122', 'Após logout+login: sem aviso de sucesso, sem trava residual, próxima ação válida funciona', async (m) => {
    const a = app(); seedWait(a, U(14));
    const g = a.mock.addGate(isSessUpdate(op => op.payload.observation === 'antiga'));
    a.ctx.__p = a.G(`dbUpdateSessionR(${J(U(14))}, { observation: 'antiga' }).then(r => r.ok ? okToast(r, 'SUCESSO ANTIGO') : settleWrite(r, {}))`);
    const p2 = a.G(`dbUpdateSessionR(${J(U(14))}, { observation: 'antiga-2' }).then(r => r.ok ? okToast(r, 'SUCESSO ANTIGO 2') : settleWrite(r, {}))`);
    await sleep(10);
    a.simulateLogout(); a.simulateLogin('esportes');
    a.run(`state.waitlist.push({ id: ${J(U(14))}, players: ['Ana Souza'], titles: ['101'], updatedAt: null });`);
    a.clearToasts();
    g.release(); await a.ctx.__p; m.second = await p2;
    m.toastsNewProfile = a.toasts();
    m.lockFree = a.G(`(() => { const k = beginOp([${J(U(14))}]); if (!k) return false; endOp(k); return true; })()`);
    const r = await a.G(`dbUpdateSessionR(${J(U(14))}, { observation: 'nova sessão' })`);
    m.nextOk = r.ok; m.db = row(a, U(14)).observation;
    assert(m.toastsNewProfile.length === 0, 'mensagens da sessão encerrada no novo perfil: ' + m.toastsNewProfile.join(' | '));
    assert(m.second === 'stale-session', `resultado da 2ª: ${m.second}`);
    assert(m.lockFree, 'trava residual');
    assert(m.nextOk && m.db === 'nova sessão', 'a próxima ação válida não funcionou');
});
test('NC-05', 'STB-119/122', 'Inscrição: logout entre a sessão e os jogadores → RPC de jogadores não enviada', async (m) => {
    const a = app();
    a.ctx.__local = { id: U(15), players: ['Ana Souza', 'Bia Lima'], titles: ['101', '202'], activity: 'Simples', registrationTime: '12:30', registrationDate: '01/12/2026', queuePosition: 0, court: null };
    const g = a.mock.addGate((op) => op.table === 'sessions' && op.action === 'insert');
    const p = a.G(`dbInsertSessionR(__local, 'waitlist')`);
    await sleep(10);
    const i = a.mock.log.length;
    a.simulateLogout(); g.release();
    const r = await p;
    m.sentAfterLogout = describeOps(writesSince(a, i)); m.result = { ok: r.ok, stale: !!r.stale };
    assert(m.sentAfterLogout.length === 0, 'envio depois do logout: ' + m.sentAfterLogout.join(', '));
});
test('NC-06', 'STB-119/122/113', 'Reordenação enfileirada atrás de gravação presa: logout → 0 UPDATE de posição', async (m) => {
    const a = app(); seedWait(a, U(16));
    const g = a.mock.addGate(isSessUpdate(op => op.payload.observation === 'presa'));
    const p1 = a.G(`dbUpdateSessionR(${J(U(16))}, { observation: 'presa' })`);
    await sleep(10);
    const p2 = a.G(`dbReorderWaitlist([{ id: ${J(U(16))}, pos: 3 }])`);
    await sleep(10);
    const i = a.mock.log.length;
    a.simulateLogout(); g.release();
    await Promise.all([p1, p2]);
    m.sentAfterLogout = describeOps(writesSince(a, i));
    assert(m.sentAfterLogout.length === 0, 'envio depois do logout: ' + m.sentAfterLogout.join(', '));
});
test('NC-07', 'STB-119/122/121', 'Cerca de versão não é enviada se o logout ocorrer durante a leitura de verificação', async (m) => {
    const a = app(); seedWait(a, U(17));
    a.mock.addFault({ match: isSessUpdate(), type: 'unknown' });
    const r = await a.G(promoteExpr(U(17)));
    const g = a.mock.addGate(isRowRead);
    const pv = r.resolve();
    await sleep(10);
    const i = a.mock.log.length;
    a.simulateLogout(); g.release();
    m.state = (await pv).state;
    m.sentAfterLogout = describeOps(writesSince(a, i));
    assert(m.sentAfterLogout.length === 0, 'cerca enviada depois do logout: ' + m.sentAfterLogout.join(', '));
});
test('NC-08', 'STB-119/122', 'endOp da sessão encerrada não libera a trava da sessão nova (achado novo)', async (m) => {
    const a = app();
    a.run(`var __old = beginOp(['form:inscricao']);`);
    a.simulateLogout(); a.simulateLogin('esportes');
    a.run(`var __new = beginOp(['form:inscricao']); endOp(__old);`);
    m.stillLocked = a.G(`(() => { const k = beginOp(['form:inscricao']); if (k) { endOp(k); return false; } return true; })()`);
    assert(a.G('!!__new'), 'a sessão nova não conseguiu abrir a operação');
    assert(m.stillLocked, 'o fim da operação antiga liberou a trava da operação nova');
});

// =====================================================================
// REAUDITORIA (01/12/2026) — A após recarga e C na troca entre quadras
// =====================================================================
const until = async (fn, ms = 3000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (fn()) return true; await sleep(5); } return false; };
const isSuccessToast = (t) => t.type === 'success' || /foi\(ram\) confirmada\(s\) pelo servidor/.test(t.msg);

// 1º carregamento: inscrição real (dbInsertSessionR → _settleInsert) com a
// resposta perdida após o commit da sessão e erro ao ler os jogadores.
async function pendingInsertMarker({ id, players, titles }) {
    const a = app();
    const r = await unknownInsert(a, { id, players, titles });
    a.mock.addFault({ match: isPlayersRead, type: 'reject', code: '42501', once: false });
    a.ctx.__r = r;
    const outcome = await a.G(`_settleInsert(__r, __local, { sig: 'sig-reload', okMsg: 'Adicionado à fila de espera!', rejectedMsg: 'recusada' })`);
    return { outcome, marker: a.ctx.sessionStorage.getItem('rq_pending_ops') };
}
// Recarga: contexto NOVO, mesmo sessionStorage da aba (o marcador), estado
// carregado do banco simulado pelo mapeamento real (_bucketSessionRows).
async function reloadWith(marker, { id, players, titles }) {
    const b = app();
    b.ctx.sessionStorage.setItem('rq_pending_ops', marker);
    b.mock.db.sessions.push({ id, status: 'waitlist', court_id: null, activity: 'Simples', registration_time: '12:30:00', registration_date: '2026-12-01', queue_position: 0, repeat: false, updated_at: T0 });
    players.forEach((p, i) => b.mock.db.session_players.push({ id: U(700 + i), session_id: id, name_snapshot: p, title_snapshot: titles[i], member_id: null, position: i }));
    b.run(`(() => { const bk = _bucketSessionRows(__mockSupabase.db.sessions, __mockSupabase.db.session_players); state.waitlist = bk.waitlist; state.bookings = bk.court; })()`);
    b.clearToasts();
    b.G('recoverPendingOps()');
    return { b, toasts: b.toastsFull() };
}
test('NA-13', 'STB-109/121', 'Recarga: inscrição Ana(101)+Bia(202) pendente; servidor tem Ana(101)+Carla(303) → sem sucesso, pede conferência dos jogadores', async (m) => {
    const id = U(30);
    const p1 = await pendingInsertMarker({ id, players: ['Ana Souza', 'Bia Lima'], titles: ['101', '202'] });
    m.outcome = p1.outcome; m.marker = JSON.parse(p1.marker || '[]');
    m.markerHasNames = /Ana|Bia|"101"|"202"|name_snapshot|title/.test(p1.marker || '');
    const { toasts } = await reloadWith(p1.marker, { id, players: ['Ana Souza', 'Carla Dias'], titles: ['101', '303'] });
    m.toasts = toasts;
    assert(m.outcome === 'unresolved' && !!p1.marker, `pré-condição: marcador real de pendência (outcome ${m.outcome})`);
    assert(!m.markerHasNames, 'marcador com dados pessoais');
    assert(!toasts.some(isSuccessToast), 'sucesso após recarga com composição divergente: ' + toasts.map(t => t.msg).join(' | '));
    assert(toasts.some(t => /confira os jogadores/i.test(t.msg)), 'sem pedido de conferência dos jogadores: ' + toasts.map(t => t.msg).join(' | '));
});
test('NA-14', 'STB-109/121', 'Recarga: mesma composição e mesma quantidade → ainda sem sucesso (contagem não é evidência)', async (m) => {
    const id = U(31);
    const p1 = await pendingInsertMarker({ id, players: ['Ana Souza', 'Bia Lima'], titles: ['101', '202'] });
    const { toasts } = await reloadWith(p1.marker, { id, players: ['Ana Souza', 'Bia Lima'], titles: ['101', '202'] });
    m.toasts = toasts;
    assert(!toasts.some(isSuccessToast), 'sucesso baseado só na presença/contagem: ' + toasts.map(t => t.msg).join(' | '));
    assert(toasts.some(t => /confira os jogadores/i.test(t.msg)), 'sem pedido de conferência');
});
test('NA-15', 'STB-109/121', 'Recarga: inscrição com ZERO jogadores (marcador só com contagem) → sem sucesso', async (m) => {
    const id = U(32);
    const p1 = await pendingInsertMarker({ id, players: [], titles: [] });
    const { toasts } = await reloadWith(p1.marker, { id, players: [], titles: [] });
    m.outcome = p1.outcome; m.toasts = toasts;
    assert(m.outcome === 'unresolved' && !!p1.marker, `pré-condição (outcome ${m.outcome})`);
    assert(!toasts.some(isSuccessToast), 'sucesso com zero jogadores só pela contagem: ' + toasts.map(t => t.msg).join(' | '));
});

// Troca entre duas quadras ocupadas pelo handleDropOnCourt REAL.
function seedSwap(a) {
    const A = U(40), B = U(41);
    for (const [id, court, name, title] of [[A, 'c1', 'Ana Souza', '101'], [B, 'c2', 'Bia Lima', '202']]) {
        a.mock.db.sessions.push({ id, status: 'court', court_id: court, activity: 'Simples', start_time: '12:00', registration_time: '11:50', registration_date: '2026-12-01', repeat: false, queue_position: null, updated_at: T0 });
        a.mock.db.session_players.push({ id: U(600 + Number(id.slice(-2))), session_id: id, name_snapshot: name, title_snapshot: title, member_id: null, position: 0 });
    }
    a.run(`state.bookings.push({ id: ${J(A)}, court: 'Quadra 1', players: ['Ana Souza'], titles: ['101'], activity: 'Simples', updatedAt: ${J(T0)} }, { id: ${J(B)}, court: 'Quadra 2', players: ['Bia Lima'], titles: ['202'], activity: 'Simples', updatedAt: ${J(T0)} });
        dndState.itemId = ${J(A)}; dndState.cancelled = false; dndState.startCourtOccupants = new Map([['Quadra 1', ${J(A)}], ['Quadra 2', ${J(B)}]]);`);
    return { A, B };
}
const DROP = `handleDropOnCourt('Quadra 2', { item: { getAttribute: () => null }, from: { id: 'court-zone-1', getAttribute: (k) => (k === 'data-court' ? 'Quadra 1' : null) } })`;
const updOf = (id, courtId) => isSessUpdate(op => op.eq.id === id && op.payload.court_id === courtId);
// Logout + novo login Esportes; a sessão nova abre uma trava na mesma quadra.
function relogWithLock(a) {
    a.simulateLogout(); a.simulateLogin('esportes');
    a.run(`var __newOp = beginOp(['court:Quadra 1', 'court:Quadra 2']);`);
    a.clearToasts();
}
const newLockHeld = (a) => a.G(`(() => { const t = __toasts.length; const k = beginOp(['court:Quadra 1']); __toasts.length = t; if (k) { endOp(k); return false; } return true; })()`);

test('NC-09', 'STB-119/122', 'Troca entre quadras: logout+login com o 1º UPDATE retido → 0 UPDATEs e 0 avisos da operação antiga; trava nova preservada', async (m) => {
    const a = app(); const { A, B } = seedSwap(a);
    const g = a.mock.addGate(updOf(A, null));
    const p = a.G(DROP);
    m.firstReached = await until(() => g.hit);
    const i = a.mock.log.length;
    relogWithLock(a);
    m.newOpOpened = a.G('!!__newOp');
    g.release(); await p; await sleep(20);
    m.sentAfterRelog = describeOps(writesSince(a, i));
    m.toastsNewSession = a.toasts();
    m.newLockHeld = newLockHeld(a);
    m.db = { A: row(a, A).court_id, B: row(a, B).court_id };
    assert(m.firstReached, 'pré-condição: 1º UPDATE não chegou ao mock');
    assert(m.sentAfterRelog.length === 0, `${m.sentAfterRelog.length} UPDATE(s) da operação antiga após a troca de sessão: ${m.sentAfterRelog.join(', ')}`);
    assert(m.toastsNewSession.length === 0, 'avisos da operação antiga na sessão nova: ' + m.toastsNewSession.join(' | '));
    assert(m.newOpOpened && m.newLockHeld, 'a trava aberta pela sessão nova foi perdida');
});
test('NC-10', 'STB-119/122', 'Troca entre quadras: logout+login durante a COMPENSAÇÃO (3º passo recusado) → 2ª compensação não sai', async (m) => {
    const a = app(); const { A, B } = seedSwap(a);
    a.mock.addFault({ match: updOf(A, 'c2'), type: 'reject', code: '23505', message: 'duplicate key value violates unique constraint "sessions_court_active_unique"' });
    const g = a.mock.addGate(updOf(B, 'c2')); // 1ª compensação: B volta à Quadra 2
    const p = a.G(DROP);
    m.compReached = await until(() => g.hit);
    const i = a.mock.log.length;
    relogWithLock(a);
    g.release(); await p; await sleep(20);
    m.sentAfterRelog = describeOps(writesSince(a, i));
    m.toastsNewSession = a.toasts();
    m.newLockHeld = newLockHeld(a);
    assert(m.compReached, 'pré-condição: a compensação não começou');
    assert(m.sentAfterRelog.length === 0, `${m.sentAfterRelog.length} UPDATE(s) de compensação da operação antiga: ${m.sentAfterRelog.join(', ')}`);
    assert(m.toastsNewSession.length === 0, 'avisos da operação antiga: ' + m.toastsNewSession.join(' | '));
    assert(m.newLockHeld, 'trava da sessão nova perdida');
});
test('NC-11', 'STB-119/122', 'CONTROLE POSITIVO: troca entre duas quadras ocupadas sem troca de sessão', async (m) => {
    const a = app(); const { A, B } = seedSwap(a);
    const i = a.mock.log.length;
    await a.G(DROP);
    m.writes = describeOps(writesSince(a, i));
    m.db = { A: row(a, A).court_id, B: row(a, B).court_id };
    m.toasts = a.toasts();
    m.lockFree = a.G(`(() => { const k = beginOp(['court:Quadra 1', 'court:Quadra 2']); if (!k) return false; endOp(k); return true; })()`);
    assert(m.writes.length === 3, `esperados 3 UPDATEs, obtidos ${m.writes.length}`);
    assert(m.db.A === 'c2' && m.db.B === 'c1', 'troca não aplicada: ' + J(m.db));
    assert(m.toasts.some(x => /Jogos trocados entre Quadra 1 e Quadra 2/.test(x)), 'sem aviso de troca');
    assert(m.lockFree, 'trava não liberada após a troca');
});
test('NC-12', 'STB-119/122', 'CONTROLE POSITIVO: 3º passo recusado sem troca de sessão → as duas compensações saem e o banco volta à origem', async (m) => {
    const a = app(); const { A, B } = seedSwap(a);
    a.mock.addFault({ match: updOf(A, 'c2'), type: 'reject', code: '23505', message: 'duplicate key value violates unique constraint "sessions_court_active_unique"' });
    const i = a.mock.log.length;
    await a.G(DROP);
    m.writes = describeOps(writesSince(a, i));
    m.db = { A: row(a, A).court_id, B: row(a, B).court_id };
    assert(m.writes.length === 5, `esperados 5 UPDATEs (3 passos + 2 compensações), obtidos ${m.writes.length}`);
    assert(m.db.A === 'c1' && m.db.B === 'c2', 'compensação não devolveu os jogos: ' + J(m.db));
});

// ---------------------------------------------------------------- execução
const known = cases.map(c => c.id);
if (ONLY) {
    const unknown = ONLY.filter(id => !known.includes(id));
    if (!ONLY.length || unknown.length) {
        console.error(`[node-tests] seleção inválida: ${!ONLY.length ? 'vazia' : 'IDs desconhecidos ' + unknown.join(', ')}`);
        process.exit(4);
    }
}
const results = await runCases(cases, { only: ONLY });
const summary = { expected: ONLY ? ONLY.length : known.length, total: results.length, passed: results.filter(r => r.status === 'PASSOU').length, failed: results.filter(r => r.status === 'FALHOU').length };
summary.notRun = summary.expected - summary.total;
console.log('[node-tests] resumo', JSON.stringify(summary));
if (OUT) { fs.mkdirSync(path.dirname(path.resolve(OUT)), { recursive: true }); fs.writeFileSync(OUT, JSON.stringify({ root: ROOT, node: process.version, at: new Date().toISOString(), summary, results }, null, 2)); }
process.exit(summary.failed || summary.notRun ? 1 : 0);
