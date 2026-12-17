#!/usr/bin/env node
// ETAPA 01b — testes de integração das RPCs transacionais contra um
// PostgreSQL REAL e ISOLADO (nunca o Supabase de produção).
//
//   RQ_PG_URL=postgres://postgres@localhost:54329/postgres node tests/db/rpc-01b.test.mjs [--only DB-05,DB-06] [--out res.json]
//
// Requisitos: PostgreSQL ≥ 14 local e o pacote `pg` (instale FORA do projeto:
// `npm i --prefix <pasta> pg@8` e rode com NODE_PATH=<pasta>/node_modules).
//
// O runner RECUSA rodar se RQ_PG_URL apontar para um host que não seja
// localhost/127.0.0.1/socket local, ou se o host contiver "supabase".
// Cria um banco descartável `rq01b_<pid>`, aplica tests/db/supabase-shim.sql,
// supabase/schema.sql (o da master), carrega fixtures sintéticas, aplica as
// migrações da 01b e então executa os casos. Cada "computador" é uma conexão
// independente com papel `authenticated` e claim `sub` próprio (como o
// PostgREST faz). Não cobre PostgREST/GoTrue/Realtime (ver HIPÓTESES no relatório).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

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
    const u = new URL(BASE_URL);
    const host = decodeURIComponent(u.hostname || '');
    const local = host === '' || host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.startsWith('/');
    if (!local || /supabase/i.test(BASE_URL)) {
        console.error(`[db-tests] RECUSADO: destino não é um PostgreSQL local isolado (${host}).`);
        process.exit(5);
    }
}
const DB = `rq01b_${process.pid}`;
const dbUrl = (() => { const u = new URL(BASE_URL); u.pathname = '/' + DB; return u.toString(); })();
const sql = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const USERS = { e1: U(1), e2: U(2), e3: U(3), dir: U(9) };
const COURT = { q1: U(101), q2: U(102), q3: U(103), q4: U(104) };
const MEMBER = { m1: U(201), m2: U(202), m3: U(203) };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

class AssertError extends Error {}
function assert(c, msg) { if (!c) throw new AssertError(msg); }
function eq(a, b, msg) { if (JSON.stringify(a) !== JSON.stringify(b)) throw new AssertError(`${msg}: esperado ${JSON.stringify(b)}, obtido ${JSON.stringify(a)}`); }

// ------------------------------------------------------------ conexões
async function connect(url = dbUrl) { const c = new pg.Client({ connectionString: url }); await c.connect(); return c; }
async function as(user) {
    const c = await connect();
    if (user === 'anon') await c.query(`set role anon`);
    else if (user === 'postgres') { /* superusuário: só para preparar/conferir */ }
    else {
        await c.query(`set role authenticated`);
        await c.query(`select set_config('request.jwt.claims', $1, false)`, [JSON.stringify({ sub: USERS[user], role: 'authenticated' })]);
    }
    c.who = user;
    c.backendPid = await pid(c); // capturado antes: uma consulta pendente bloqueia a fila da conexão
    return c;
}
async function rpc(c, fn, ...params) {
    // jsonb vai como texto JSON; uuid[] (só reorder_waitlist) vai como array do driver.
    params = params.map(p => (p !== null && typeof p === 'object' && !(fn === 'reorder_waitlist' && Array.isArray(p))) ? JSON.stringify(p) : p);
    const ph = params.map((_, i) => `$${i + 1}`).join(', ');
    const r = await c.query(`select public.${fn}(${ph}) as r`, params);
    return r.rows[0].r;
}
async function pid(c) { return (await c.query('select pg_backend_pid() as p')).rows[0].p; }
// Espera a conexão `c` ficar bloqueada numa trava (prova que a corrida aconteceu).
async function waitLocked(admin, p, ms = 5000) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
        const r = await admin.query(`select wait_event_type from pg_stat_activity where pid = $1`, [p]);
        if (r.rows[0] && r.rows[0].wait_event_type === 'Lock') return true;
        await sleep(20);
    }
    return false;
}
async function errOf(promise) { try { await promise; return null; } catch (e) { return e; } }

// ------------------------------------------------------------ dados
let admin;
async function resetData() {
    await admin.query(`truncate session_players, sessions, member_names, members, courts restart identity cascade`);
    await admin.query(`insert into courts (id, name, sort_order) values ($1,'Quadra 1',1),($2,'Quadra 2',2),($3,'Quadra 3',3),($4,'Quadra 4',4)`,
        [COURT.q1, COURT.q2, COURT.q3, COURT.q4]);
    await admin.query(`insert into members (id, membership_number) values ($1,'101'),($2,'202'),($3,'303')`, [MEMBER.m1, MEMBER.m2, MEMBER.m3]);
    await admin.query(`insert into member_names (member_id, name) values ($1,'Ana Fictícia'),($2,'Bia Fictícia'),($3,'Caio Fictício')`, [MEMBER.m1, MEMBER.m2, MEMBER.m3]);
}
let seq = 1000;
async function seedSession({ id = U(++seq), status = 'waitlist', court = null, qp = null, created = null, players = [['Ana Fictícia', '101', MEMBER.m1]], type = null } = {}) {
    await admin.query(`insert into sessions (id, status, court_id, activity, type, queue_position, registration_time, created_at)
                       values ($1,$2,$3,'Simples',$4,$5,'12:00', coalesce($6::timestamptz, now()))`, [id, status, court, type, qp, created]);
    for (let i = 0; i < players.length; i++) {
        await admin.query(`insert into session_players (session_id, name_snapshot, title_snapshot, member_id, position) values ($1,$2,$3,$4,$5)`,
            [id, players[i][0], players[i][1], players[i][2] || null, i]);
    }
    return id;
}
async function row(id) { return (await admin.query(`select * from sessions where id = $1`, [id])).rows[0] || null; }
async function waitOrder() { return (await admin.query(`select id, queue_position from sessions where status='waitlist' order by queue_position nulls last, created_at, id`)).rows; }
async function invariants(label) {
    const dup = await admin.query(`select court_id, count(*) from sessions where status='court' and court_id is not null group by 1 having count(*) > 1`);
    assert(dup.rows.length === 0, `${label}: duas sessões ativas na mesma quadra`);
    const orphan = await admin.query(`select s.id from sessions s where s.status in ('court','waitlist') and s.type is null and not exists (select 1 from session_players p where p.session_id = s.id)`);
    assert(orphan.rows.length === 0, `${label}: sessão ativa sem jogadores ${JSON.stringify(orphan.rows)}`);
}

// ------------------------------------------------------------ casos
const CASES = [];
const test = (id, title, fn) => CASES.push({ id, title, fn });

test('DB-01', 'Migrações aplicadas sobre o schema da master com fixtures: dados preservados, reaplicação idempotente', async (ctx) => {
    eq(ctx.fixtureCountsAfter, ctx.fixtureCountsBefore, 'contagens antes/depois da migração');
    const fk = await admin.query(`select confdeltype from pg_constraint where conname = 'session_players_member_id_fkey'`);
    eq(fk.rows[0].confdeltype, 'n', 'FK member_id com ON DELETE SET NULL');
    await admin.query(sql('supabase/migrations/2026-11-19-session-players-on-delete.sql'));
    await admin.query(sql('supabase/migrations/2026-12-01-etapa01b-rpcs-transacionais.sql'));
    const fns = await admin.query(`select proname from pg_proc where pronamespace='public'::regnamespace and proname in
        ('reorder_waitlist','promote_to_court','create_session','swap_courts','set_manual_status','revert_session') order by 1`);
    eq(fns.rows.length, 6, 'seis RPCs presentes após reaplicar');
});

test('DB-02', 'Excluir título com jogos registrados: member_id vira null; partidas, name_snapshot e title_snapshot intactos', async () => {
    await resetData();
    const h1 = await seedSession({ status: 'history', players: [['Ana Fictícia', '101', MEMBER.m1], ['Bia Fictícia', '202', MEMBER.m2]] });
    const h2 = await seedSession({ status: 'history', players: [['Ana Fictícia', '101', MEMBER.m1]] });
    const before = (await admin.query(`select count(*)::int n from sessions`)).rows[0].n;
    const e1 = await as('e1');
    try {
        const del = await e1.query(`delete from members where membership_number = '101' returning id`);
        eq(del.rowCount, 1, 'título excluído pelo perfil esportes');
    } finally { await e1.end(); }
    eq((await admin.query(`select count(*)::int n from sessions`)).rows[0].n, before, 'nenhuma partida apagada');
    const sp = (await admin.query(`select session_id, name_snapshot, title_snapshot, member_id from session_players where session_id in ($1,$2) order by session_id, position`, [h1, h2])).rows;
    eq(sp.length, 3, 'três linhas de jogadores preservadas');
    const ana = sp.filter(r => r.title_snapshot === '101');
    assert(ana.length === 2 && ana.every(r => r.member_id === null && r.name_snapshot === 'Ana Fictícia'), 'Ana: vínculo solto, nome/título preservados');
    assert(sp.some(r => r.title_snapshot === '202' && r.member_id === MEMBER.m2), 'Bia: vínculo preservado');
    eq((await admin.query(`select count(*)::int n from member_names where member_id = $1`, [MEMBER.m1])).rows[0].n, 0, 'nomes do título excluídos em cascata');
});

test('DB-03', 'STB-112: empates de queue_position resolvidos por created_at e id; TV (view) e reorder_waitlist usam a mesma ordem', async () => {
    await resetData();
    const a = await seedSession({ qp: 0, created: '2026-12-01T10:00:00Z' });
    const b = await seedSession({ qp: 0, created: '2026-12-01T09:00:00Z' }); // mesmo qp, chegou antes
    const c = await seedSession({ qp: null, created: '2026-12-01T08:00:00Z' }); // sem posição: fim
    const d = await seedSession({ qp: 1, created: '2026-12-01T11:00:00Z' });
    const view = (await admin.query(`select session_id from v_public_waitlist`)).rows.map(r => r.session_id);
    eq(view, [b, a, d, c], 'ordem da TV');
    const e1 = await as('e1');
    try {
        const r = await rpc(e1, 'reorder_waitlist', []); // normaliza sem pedido explícito
        eq(r.status, 'applied', 'status');
        eq(r.rows.map(x => x.id), [b, a, d, c], 'ordem do Admin (rows devolvidas)');
        eq(r.rows.map(x => x.queue_position), [0, 1, 2, 3], 'posições distintas e contíguas');
    } finally { await e1.end(); }
    eq((await admin.query(`select session_id from v_public_waitlist`)).rows.map(r => r.session_id), [b, a, d, c], 'TV após normalizar');
});

test('DB-04', 'reorder_waitlist: só reposiciona quem está na fila; ids que saíram são ignorados; inscrições de outro computador vão para o fim', async () => {
    await resetData();
    const a = await seedSession({ qp: 0 }), b = await seedSession({ qp: 1 }), c = await seedSession({ qp: 2 });
    const gone = await seedSession({ status: 'court', court: COURT.q1 });
    const hist = await seedSession({ status: 'history' });
    const other = await seedSession({ qp: 3 }); // inscrito em outro computador (não está no pedido)
    const e1 = await as('e1');
    try {
        const r = await rpc(e1, 'reorder_waitlist', [c, gone, a, hist, b, c]);
        eq(r.rows.map(x => x.id), [c, a, b, other], 'ordem final');
        eq(r.left, [gone, hist], 'left');
        eq(r.arrived, [other], 'arrived');
    } finally { await e1.end(); }
    eq((await row(gone)).status, 'court', 'promovido não voltou para a fila');
    eq((await row(hist)).status, 'history', 'histórico não ressuscitou');
});

test('DB-05', 'Corrida: reordenação × promoção, × encerramento das 22h (UPDATE condicional atual) e × inscrição — 3 conexões', async () => {
    await resetData();
    const a = await seedSession({ qp: 0 }), b = await seedSession({ qp: 1 }), c = await seedSession({ qp: 2 });
    const e1 = await as('e1'), e2 = await as('e2'), e3 = await as('e3');
    try {
        // (1) E2 promove B e segura a transação; E1 reordena (bloqueia); E2 confirma.
        await e2.query('begin');
        eq((await rpc(e2, 'promote_to_court', b, COURT.q1, { start_time: '14:00' }, 'waitlist')).status, 'applied', 'promoção');
        const p1 = rpc(e1, 'reorder_waitlist', [c, b, a]);
        assert(await waitLocked(admin, e1.backendPid), 'reordenação esperou a promoção (corrida real)');
        await e2.query('commit');
        const r1 = await p1;
        eq(r1.rows.map(x => x.id), [c, a], 'B não voltou para a fila');
        eq(r1.left, [b], 'B em left');
        eq((await row(b)).status, 'court', 'B segue em quadra');

        // (2) E1 reordena e segura; E2 tenta promover A (bloqueia); E1 confirma; E2 promove sobre o estado novo.
        await e1.query('begin');
        await rpc(e1, 'reorder_waitlist', [a, c]);
        const p2 = rpc(e2, 'promote_to_court', a, COURT.q2, { start_time: '14:05' }, 'waitlist');
        assert(await waitLocked(admin, e2.backendPid), 'promoção esperou a reordenação');
        await e1.query('commit');
        eq((await p2).status, 'applied', 'promoção após reordenação');

        // (3) 22h: E3 encerra a fila com o UPDATE condicional da 01a.2 e segura; E1 reordena; E3 confirma.
        const d = await seedSession({ qp: 5 });
        await e3.query('begin');
        const closed = await e3.query(`update sessions set status='withdrawn', withdrawn_at='22:00', withdrawn_date='2026-12-01' where status='waitlist' and id = any($1) returning id`, [[c, d]]);
        eq(closed.rowCount, 2, '22h encerrou 2');
        const p3 = rpc(e1, 'reorder_waitlist', [d, c]);
        assert(await waitLocked(admin, e1.backendPid), 'reordenação esperou o encerramento');
        await e3.query('commit');
        const r3 = await p3;
        eq(r3.rows.length, 0, 'fila vazia: nada ressuscitou');
        eq(r3.left, [d, c], 'encerrados em left');
        eq([(await row(c)).status, (await row(d)).status], ['withdrawn', 'withdrawn'], 'encerrados continuam encerrados');

        // (4) Inscrição concorrente com reordenação: a nova vai para o fim, sem empate.
        const x = await seedSession({ qp: 0 }), y = await seedSession({ qp: 1 });
        await e1.query('begin');
        await rpc(e1, 'reorder_waitlist', [y, x]);
        const nid = U(7001);
        const p4 = rpc(e2, 'create_session', nid, { status: 'waitlist', activity: 'Simples', registration_time: '21:00', queue_position: 0 },
            [{ name_snapshot: 'Caio Fictício', title_snapshot: '303', member_id: MEMBER.m3, position: 0 }]);
        assert(await waitLocked(admin, e2.backendPid), 'inscrição esperou a reordenação');
        await e1.query('commit');
        eq((await p4).status, 'applied', 'inscrição');
        eq((await waitOrder()).map(r => [r.id, r.queue_position]), [[y, 0], [x, 1], [nid, 2]], 'inscrição no fim, sem empate');
        await invariants('DB-05');
    } finally { await Promise.all([e1.end(), e2.end(), e3.end()]); }
});

test('DB-06', 'Promoção simultânea: dois grupos para a mesma quadra e o mesmo grupo para duas quadras — um vence, o outro recebe conflito', async () => {
    await resetData();
    const a = await seedSession({ qp: 0 }), b = await seedSession({ qp: 1 });
    const e1 = await as('e1'), e2 = await as('e2'), e3 = await as('e3');
    try {
        await e1.query('begin');
        eq((await rpc(e1, 'promote_to_court', a, COURT.q1, { start_time: '15:00' }, 'waitlist')).status, 'applied', 'A');
        const p = rpc(e2, 'promote_to_court', b, COURT.q1, { start_time: '15:00' }, 'waitlist');
        assert(await waitLocked(admin, e2.backendPid), 'E2 esperou a trava da quadra');
        await e1.query('commit');
        const rb = await p;
        eq([rb.status, rb.reason], ['conflict', 'court_occupied'], 'B recusado');
        eq((await row(b)).status, 'waitlist', 'B continua na fila');

        await e2.query('begin');
        eq((await rpc(e2, 'promote_to_court', b, COURT.q2, {}, 'waitlist')).status, 'applied', 'B → Q2');
        const p3 = rpc(e3, 'promote_to_court', b, COURT.q3, {}, 'waitlist');
        assert(await waitLocked(admin, e3.backendPid), 'E3 esperou');
        await e2.query('commit');
        const r3 = await p3;
        eq([r3.status, r3.reason], ['conflict', 'status'], 'mesmo grupo para outra quadra recusado');
        eq((await row(b)).court_id, COURT.q2, 'B ficou na Q2');
        // Sem as RPCs (escritor antigo) a proteção final continua sendo o índice único.
        const legacy = await errOf(e3.query(`update sessions set status='court', court_id=$1 where id=$2`, [COURT.q2, await seedSession({ qp: 9 })]));
        eq(legacy && legacy.code, '23505', 'índice sessions_court_active_unique ativo');
        await invariants('DB-06');
    } finally { await Promise.all([e1.end(), e2.end(), e3.end()]); }
});

test('DB-07', 'promote_to_court: repetição segura, horários preservados, patch só nas chaves enviadas, estado esperado conferido', async () => {
    await resetData();
    const a = await seedSession({ qp: 0 });
    await admin.query(`update sessions set promoted_from='Fila', registration_time='11:11' where id=$1`, [a]);
    const e1 = await as('e1');
    try {
        const r = await rpc(e1, 'promote_to_court', a, COURT.q1, { start_time: '16:00', end_time: '17:00' }, 'waitlist');
        eq(r.status, 'applied', '1ª');
        eq([r.row.start_time, r.row.end_time, r.row.registration_time, r.row.promoted_from], ['16:00', '17:00', '11:11', 'Fila'], 'colunas');
        const again = await rpc(e1, 'promote_to_court', a, COURT.q1, { start_time: '16:30' }, 'waitlist');
        eq(again.status, 'already', 'repetição');
        eq((await row(a)).start_time, '16:00', 'repetição não regrava horário');
        await admin.query(`update sessions set status='history' where id=$1`, [a]);
        eq((await rpc(e1, 'promote_to_court', a, COURT.q1, {}, 'waitlist')).status, 'conflict', 'repetição depois de encerrado não promove');
        const miss = await rpc(e1, 'promote_to_court', U(9999), COURT.q1, {}, 'waitlist');
        eq([miss.status, miss.reason], ['conflict', 'missing'], 'inexistente');
    } finally { await e1.end(); }
});

test('DB-08', 'create_session: duplo envio simultâneo com o mesmo UUID não duplica; composição divergente devolve mismatch; filas sem empate', async () => {
    await resetData();
    const id = U(8001);
    const players = [{ name_snapshot: 'Ana Fictícia', title_snapshot: '101', member_id: MEMBER.m1, position: 0 },
                     { name_snapshot: 'Bia Fictícia', title_snapshot: '202', member_id: MEMBER.m2, position: 1 }];
    const row0 = { status: 'waitlist', activity: 'Dupla', registration_time: '18:00', registration_date: '2026-12-01', queue_position: 0 };
    const e1 = await as('e1'), e2 = await as('e2'), e3 = await as('e3');
    try {
        await e1.query('begin');
        eq((await rpc(e1, 'create_session', id, row0, players)).status, 'applied', '1º envio');
        const p = rpc(e2, 'create_session', id, row0, players);
        assert(await waitLocked(admin, e2.backendPid), '2º envio esperou');
        await e1.query('commit');
        eq((await p).status, 'already', '2º envio = já existe');
        eq((await admin.query(`select count(*)::int n from sessions where id=$1`, [id])).rows[0].n, 1, 'uma sessão');
        eq((await admin.query(`select count(*)::int n from session_players where session_id=$1`, [id])).rows[0].n, 2, 'dois jogadores');
        const div = await rpc(e3, 'create_session', id, row0, [players[1], players[0]].map((p, i) => ({ ...p, position: i })));
        eq([div.status, div.reason], ['mismatch', 'players'], 'ordem diferente não é equivalente');
        const div2 = await rpc(e3, 'create_session', id, row0, [{ ...players[0], title_snapshot: '999' }, players[1]]);
        eq(div2.status, 'mismatch', 'título diferente não é equivalente');
        eq((await admin.query(`select string_agg(name_snapshot||'/'||title_snapshot, ',' order by position) s from session_players where session_id=$1`, [id])).rows[0].s,
            'Ana Fictícia/101,Bia Fictícia/202', 'jogadores intactos');
        // Inscrições simultâneas em computadores diferentes com o MESMO queue_position local.
        const ids = [U(8002), U(8003), U(8004)];
        await Promise.all([e1, e2, e3].map((c, i) => rpc(c, 'create_session', ids[i], row0, [{ name_snapshot: `Jog ${i}`, title_snapshot: '', position: 0 }])));
        const qp = (await waitOrder()).map(r => r.queue_position);
        eq(qp, [0, 1, 2, 3], 'posições distintas (sem empate)');
        // member_id de título excluído não aborta a inscrição.
        const r = await rpc(e1, 'create_session', U(8005), row0, [{ name_snapshot: 'Ex-sócio', title_snapshot: '777', member_id: U(4040), position: 0 }]);
        eq(r.status, 'applied', 'member_id inexistente aceito como null');
        // Quadra pedida e ocupada → fila: a quadra preferida fica registrada (como no caminho anterior).
        const pref = await rpc(e2, 'create_session', U(8006), { ...row0, court_id: COURT.q4 }, [{ name_snapshot: 'Pref', position: 0 }]);
        eq([pref.status, pref.row.court_id, pref.row.status], ['applied', COURT.q4, 'waitlist'], 'quadra preferida preservada na fila');
        eq((await admin.query(`select member_id, title_snapshot from session_players where session_id=$1`, [U(8005)])).rows[0], { member_id: null, title_snapshot: '777' }, 'snapshot');
    } finally { await Promise.all([e1.end(), e2.end(), e3.end()]); }
});

test('DB-09', 'create_session é atômico: jogador inválido aborta tudo; quadra ocupada devolve conflito sem gravar', async () => {
    await resetData();
    await seedSession({ status: 'court', court: COURT.q1 });
    const e1 = await as('e1');
    try {
        const bad = await errOf(rpc(e1, 'create_session', U(9001), { status: 'court', court_id: COURT.q2, activity: 'Simples' },
            [{ name_snapshot: 'Ok', position: 0 }, { name_snapshot: '  ', position: 1 }]));
        eq(bad && bad.code, '22023', 'entrada inválida');
        eq(await row(U(9001)), null, 'sessão não ficou gravada sem jogadores');
        const occ = await rpc(e1, 'create_session', U(9002), { status: 'court', court_id: COURT.q1, activity: 'Simples', start_time: '10:00' },
            [{ name_snapshot: 'Ana', position: 0 }]);
        eq([occ.status, occ.reason], ['conflict', 'court_occupied'], 'quadra ocupada');
        eq(await row(U(9002)), null, 'nada gravado');
        const st = await errOf(rpc(e1, 'create_session', U(9003), { status: 'history' }, []));
        eq(st && st.code, '22023', 'status não permitido');
    } finally { await e1.end(); }
});

test('DB-10', 'Timeout: transação abortada não grava e a repetição aplica; confirmação tardia faz a repetição devolver "already"', async () => {
    await resetData();
    const a = await seedSession({ qp: 0 }), b = await seedSession({ qp: 1 });
    const e1 = await as('e1'), e2 = await as('e2');
    try {
        // (a) statement_timeout real: a chamada espera a trava da quadra e é cancelada.
        await e2.query('begin');
        await e2.query(`select 1 from courts where id=$1 for update`, [COURT.q1]);
        await e1.query(`set statement_timeout = 300`);
        const to = await errOf(rpc(e1, 'promote_to_court', a, COURT.q1, { start_time: '19:00' }, 'waitlist'));
        eq(to && to.code, '57014', 'cancelada por timeout');
        await e2.query('rollback');
        await e1.query(`set statement_timeout = 0`);
        eq((await row(a)).status, 'waitlist', 'nada gravado pela tentativa cancelada');
        eq((await rpc(e1, 'promote_to_court', a, COURT.q1, { start_time: '19:00' }, 'waitlist')).status, 'applied', 'repetição aplica');
        // (b) resposta perdida: a 1ª chamada confirma DEPOIS que o cliente desistiu; a repetição é segura.
        await e2.query('begin');
        eq((await rpc(e2, 'promote_to_court', b, COURT.q2, { start_time: '19:05' }, 'waitlist')).status, 'applied', 'original em voo');
        const retry = rpc(e1, 'promote_to_court', b, COURT.q2, { start_time: '19:06' }, 'waitlist');
        assert(await waitLocked(admin, e1.backendPid), 'repetição esperou a original');
        await e2.query('commit');
        eq((await retry).status, 'already', 'repetição vê a confirmação tardia');
        eq((await row(b)).start_time, '19:05', 'valores da original preservados');
        // (c) create_session com resposta perdida: repetição devolve already.
        const sid = U(9101); const pl = [{ name_snapshot: 'Ana', title_snapshot: '101', position: 0 }];
        await e2.query('begin');
        await rpc(e2, 'create_session', sid, { status: 'waitlist', activity: 'Simples' }, pl);
        const rc = rpc(e1, 'create_session', sid, { status: 'waitlist', activity: 'Simples' }, pl);
        assert(await waitLocked(admin, e1.backendPid), 'repetição esperou');
        await e2.query('commit');
        eq((await rc).status, 'already', 'sem duplicata');
    } finally { await Promise.all([e1.end(), e2.end()]); }
});

test('DB-11', 'swap_courts: troca atômica, repetição segura, conflito se uma reserva mudou; concorre com promoção sem deadlock', async () => {
    await resetData();
    const a = await seedSession({ status: 'court', court: COURT.q1 }), b = await seedSession({ status: 'court', court: COURT.q2 });
    const w = await seedSession({ qp: 0 });
    const e1 = await as('e1'), e2 = await as('e2');
    try {
        const r = await rpc(e1, 'swap_courts', a, COURT.q1, b, COURT.q2);
        eq(r.status, 'applied', 'troca');
        eq([(await row(a)).court_id, (await row(b)).court_id], [COURT.q2, COURT.q1], 'quadras trocadas');
        eq((await rpc(e1, 'swap_courts', a, COURT.q1, b, COURT.q2)).status, 'already', 'repetição');
        eq((await rpc(e1, 'swap_courts', a, COURT.q2, b, COURT.q3)).status, 'conflict', 'B não está onde a tela viu');
        // corrida: E2 libera a Q1 (B → histórico) e segura; E1 tenta trocar de volta (bloqueia) → conflito.
        await e2.query('begin');
        await e2.query(`update sessions set status='history' where id=$1 and status='court'`, [b]);
        const p = rpc(e1, 'swap_courts', a, COURT.q2, b, COURT.q1);
        assert(await waitLocked(admin, e1.backendPid), 'troca esperou');
        await e2.query('commit');
        eq((await p).status, 'conflict', 'troca recusada depois da liberação');
        eq((await row(a)).court_id, COURT.q2, 'A intacto (nada pela metade)');
        // troca × promoção para uma das quadras, em paralelo, várias vezes: sem deadlock (40P01)
        await admin.query(`update sessions set status='court', court_id=$1 where id=$2`, [COURT.q3, b]);
        for (let i = 0; i < 10; i++) {
            const res = await Promise.allSettled([
                rpc(e1, 'swap_courts', a, i % 2 ? COURT.q3 : COURT.q2, b, i % 2 ? COURT.q2 : COURT.q3),
                rpc(e2, 'promote_to_court', w, COURT.q4, {}, 'waitlist')
            ]);
            res.forEach(x => assert(x.status === 'fulfilled', 'sem erro/deadlock: ' + (x.reason && x.reason.message)));
        }
        await invariants('DB-11');
    } finally { await Promise.all([e1.end(), e2.end()]); }
});

test('DB-12', 'set_manual_status: arquiva a atividade e cria o status numa transação; conflito se a quadra mudou; rollback total em erro', async () => {
    await resetData();
    const g = await seedSession({ status: 'court', court: COURT.q1 });
    const e1 = await as('e1');
    const arch = { history_date: '2026-12-01', weekday: 'Terça-feira', end_time: '13:00', play_duration_min: 40, wait_duration_min: 0, encerrado_por: 'encerrado_por_rain' };
    const nr = { type: 'rain', activity: 'RAIN', observation: 'chuva', start_time: '13:00' };
    const pl = [{ name_snapshot: 'RAIN', position: 0 }];
    try {
        const wrong = await rpc(e1, 'set_manual_status', COURT.q1, null, arch, U(9201), nr, pl);
        eq([wrong.status, wrong.reason], ['conflict', 'court_changed'], 'tela via a quadra livre');
        eq((await row(g)).status, 'court', 'nada arquivado');
        const bad = await errOf(rpc(e1, 'set_manual_status', COURT.q1, g, arch, U(9201), nr, [{ name_snapshot: '' }]));
        eq(bad && bad.code, '22023', 'erro de entrada');
        eq((await row(g)).status, 'court', 'rollback: atividade não foi arquivada');
        eq(await row(U(9201)), null, 'rollback: status não criado');
        const ok = await rpc(e1, 'set_manual_status', COURT.q1, g, arch, U(9201), nr, pl);
        eq(ok.status, 'applied', 'aplicado');
        const h = await row(g);
        eq([h.status, h.encerrado_por, h.play_duration_min, h.history_date.toISOString().slice(0, 10)], ['history', 'encerrado_por_rain', 40, '2026-12-01'], 'arquivado com métricas');
        eq([(await row(U(9201))).status, (await row(U(9201))).type], ['court', 'rain'], 'status criado');
        eq((await rpc(e1, 'set_manual_status', COURT.q1, g, arch, U(9201), nr, pl)).status, 'already', 'repetição');
        await invariants('DB-12');
    } finally { await e1.end(); }
});

test('DB-13', 'revert_session: volta para a quadra livre ou para a frente da fila (renumerada); idempotente; recusa quadra ocupada', async () => {
    await resetData();
    const h1 = await seedSession({ status: 'history', court: COURT.q1 }), h2 = await seedSession({ status: 'history', court: COURT.q2 });
    const w1 = await seedSession({ qp: 0 }), w2 = await seedSession({ qp: 1 });
    await seedSession({ status: 'court', court: COURT.q2 });
    const e1 = await as('e1');
    try {
        eq((await rpc(e1, 'revert_session', h1, 'court', COURT.q1, {})).status, 'applied', 'volta para Q1');
        eq((await rpc(e1, 'revert_session', h1, 'court', COURT.q1, {})).status, 'already', 'repetição');
        const occ = await rpc(e1, 'revert_session', h2, 'court', COURT.q2, {});
        eq([occ.status, occ.reason], ['conflict', 'court_occupied'], 'Q2 ocupada');
        const r = await rpc(e1, 'revert_session', h2, 'waitlist', null, { registration_time: '20:00' });
        eq(r.status, 'applied', 'volta para a fila');
        eq(r.rows.map(x => [x.id, x.queue_position]), [[h2, 0], [w1, 1], [w2, 2]], 'frente da fila e renumeração');
        eq([r.row.start_time, r.row.registration_time], [null, '20:00'], 'campos');
        eq((await rpc(e1, 'revert_session', h2, 'waitlist', null, {})).status, 'already', 'repetição');
        eq((await rpc(e1, 'revert_session', w1, 'court', COURT.q3, {})).status, 'conflict', 'só reverte histórico');
        await invariants('DB-13');
    } finally { await e1.end(); }
});

test('DB-14', 'Permissões por perfil: diretora só lê; anon só vê as views; RPCs recusam quem não é esportes', async () => {
    await resetData();
    const w = await seedSession({ qp: 0 }), h = await seedSession({ status: 'history' });
    const d = await as('dir'), an = await as('anon'), e1 = await as('e1');
    try {
        eq((await d.query(`select count(*)::int n from sessions`)).rows[0].n, 2, 'diretora lê sessões');
        const calls = [
            ['reorder_waitlist', [[w]]], ['promote_to_court', [w, COURT.q1, {}, 'waitlist']],
            ['create_session', [U(9301), { status: 'waitlist' }, []]], ['swap_courts', [w, COURT.q1, h, COURT.q2]],
            ['set_manual_status', [COURT.q1, null, {}, U(9302), { type: 'blocked' }, []]], ['revert_session', [h, 'court', COURT.q1, {}]]
        ];
        for (const [fn, p] of calls) {
            const ed = await errOf(rpc(d, fn, ...p));
            eq(ed && ed.code, '42501', `diretora em ${fn}`);
            const ea = await errOf(rpc(an, fn, ...p));
            eq(ea && ea.code, '42501', `anon em ${fn}`);
        }
        const du = await d.query(`update sessions set status='court' where id=$1 returning id`, [w]);
        eq(du.rowCount, 0, 'diretora não altera sessões diretamente (RLS)');
        const as1 = await errOf(an.query(`select * from sessions`));
        eq(as1 && as1.code, '42501', 'anon não lê a tabela');
        eq((await an.query(`select count(*)::int n from v_public_waitlist`)).rows[0].n, 1, 'anon lê a view da TV');
        eq((await an.query(`select * from v_public_waitlist limit 0`)).fields.map(f => f.name), ['session_id', 'registration_time', 'activity', 'player_count'], 'view sem colunas novas');
        // Troca de login durante operação pendente: a conexão passa a ser a diretora — a próxima RPC é recusada.
        await e1.query(`select set_config('request.jwt.claims', $1, false)`, [JSON.stringify({ sub: USERS.dir, role: 'authenticated' })]);
        eq((await errOf(rpc(e1, 'promote_to_court', w, COURT.q1, {}, 'waitlist'))).code, '42501', 'após troca de login');
        eq((await row(w)).status, 'waitlist', 'nada mudou');
        const fns = await admin.query(`select p.proname, has_function_privilege('anon', p.oid, 'execute') anon_x, p.prosecdef from pg_proc p
            where p.pronamespace='public'::regnamespace and (p.proname like '\\_rq\\_%' or p.proname in ('reorder_waitlist','promote_to_court','create_session','swap_courts','set_manual_status','revert_session'))`);
        assert(fns.rows.every(r => !r.anon_x && !r.prosecdef), 'nenhuma função executável por anon; nenhuma SECURITY DEFINER');
    } finally { await Promise.all([d.end(), an.end(), e1.end()]); }
});

test('DB-15', 'Estresse com 3 conexões: operações aleatórias concorrentes mantêm as invariantes e não geram deadlock', async () => {
    await resetData();
    const courts = Object.values(COURT);
    for (let i = 0; i < 8; i++) await seedSession({ qp: i });
    const conns = [await as('e1'), await as('e2'), await as('e3')];
    let rnd = 42; const R = (n) => { rnd = (rnd * 1103515245 + 12345) % 2147483648; return rnd % n; };
    const stats = {};
    try {
        for (let round = 0; round < 60; round++) {
            const ops = conns.map(async (c) => {
                const k = R(5);
                const wl = (await admin.query(`select id from sessions where status='waitlist'`)).rows.map(r => r.id);
                const ct = (await admin.query(`select id, court_id from sessions where status='court'`)).rows;
                let r;
                if (k === 0 && wl.length) r = await rpc(c, 'reorder_waitlist', wl.sort(() => R(3) - 1));
                else if (k === 1 && wl.length) r = await rpc(c, 'promote_to_court', wl[R(wl.length)], courts[R(4)], { start_time: '10:00' }, 'waitlist');
                else if (k === 2 && ct.length) await c.query(`update sessions set status='history' where id=$1 and status='court'`, [ct[R(ct.length)].id]);
                else if (k === 3 && ct.length >= 2) r = await rpc(c, 'swap_courts', ct[0].id, ct[0].court_id, ct[1].id, ct[1].court_id);
                else r = await rpc(c, 'create_session', U(20000 + round * 3 + conns.indexOf(c)), { status: 'waitlist', activity: 'Simples' }, [{ name_snapshot: 'Est ' + round, position: 0 }]);
                const key = r ? r.status : 'direct'; stats[key] = (stats[key] || 0) + 1;
            });
            const res = await Promise.allSettled(ops);
            res.forEach(x => assert(x.status === 'fulfilled', 'erro inesperado: ' + (x.reason && (x.reason.code + ' ' + x.reason.message))));
            await invariants('DB-15 rodada ' + round);
            const qp = (await waitOrder()).map(r => r.queue_position);
            assert(new Set(qp).size === qp.length, 'posições repetidas na fila: ' + JSON.stringify(qp));
        }
        return { stats };
    } finally { await Promise.all(conns.map(c => c.end())); }
});

// ------------------------------------------------------------ execução
async function fixtureCounts() {
    const r = await admin.query(`select (select count(*) from sessions)::int s, (select count(*) from session_players)::int p,
        (select count(*) from members)::int m, (select count(*) from member_names)::int n, (select count(*) from courts)::int c,
        (select string_agg(status||':'||coalesce(queue_position::text,'-'), ',' order by id) from sessions) st`);
    return r.rows[0];
}
process.on("unhandledRejection", (e) => { console.log("        (promessa pendente rejeitada: " + (e && (e.code + " " + e.message)) + ")"); });
async function main() {
    const root = await connect(BASE_URL);
    await root.query(`drop database if exists ${DB}`);
    await root.query(`create database ${DB}`);
    admin = await connect();
    const results = [];
    const ctx = {};
    try {
        await admin.query(`set client_min_messages = error`);
        await admin.query(sql('tests/db/supabase-shim.sql'));
        await admin.query(sql('supabase/schema.sql'));
        // Simula o banco de produção ANTES das migrações: a FK sem ON DELETE
        // (o schema.sql pode já trazer o estado novo).
        await admin.query(sql('supabase/migrations/rollback/2026-11-19-session-players-on-delete.down.sql'));
        for (const u of Object.values(USERS)) await admin.query(`insert into auth.users (id, email) values ($1, $2)`, [u, u + '@teste.invalid']);
        await admin.query(`insert into profiles (id, role) values ($1,'esportes'),($2,'esportes'),($3,'esportes'),($4,'diretora')`, [USERS.e1, USERS.e2, USERS.e3, USERS.dir]);
        // fixtures ANTES da migração (simula um banco de produção existente)
        await resetData();
        await seedSession({ qp: 0 }); await seedSession({ qp: 0 }); await seedSession({ qp: null });
        await seedSession({ status: 'court', court: COURT.q1, players: [['Ana Fictícia', '101', MEMBER.m1], ['Bia Fictícia', '202', MEMBER.m2]] });
        await seedSession({ status: 'court', court: COURT.q2, type: 'lesson', players: [] });
        await seedSession({ status: 'history', players: [['Caio Fictício', '303', MEMBER.m3]] });
        await seedSession({ status: 'withdrawn' });
        const pre = await errOf(admin.query(`delete from members where id = $1`, [MEMBER.m3]));
        ctx.preMigrationDeleteCode = pre && pre.code; // 23503 antes da migração
        ctx.fixtureCountsBefore = await fixtureCounts();
        await admin.query(sql('supabase/migrations/2026-11-19-session-players-on-delete.sql'));
        await admin.query(sql('supabase/migrations/2026-12-01-etapa01b-rpcs-transacionais.sql'));
        ctx.fixtureCountsAfter = await fixtureCounts();
        if (ctx.preMigrationDeleteCode !== '23503') throw new Error('pré-condição: excluir título com jogos deveria falhar antes da migração (obtido ' + ctx.preMigrationDeleteCode + ')');
        for (const c of CASES) {
            if (ONLY && !ONLY.includes(c.id)) continue;
            const t0 = Date.now();
            try {
                const extra = await c.fn(ctx);
                results.push({ id: c.id, title: c.title, status: 'passed', ms: Date.now() - t0, ...(extra || {}) });
                console.log(`PASSOU  ${c.id}  ${c.title}  (${Date.now() - t0} ms)${extra ? ' ' + JSON.stringify(extra) : ''}`);
            } catch (e) {
                results.push({ id: c.id, title: c.title, status: 'failed', ms: Date.now() - t0, error: String(e && (e.code ? e.code + ' ' : '') + (e && e.message)) });
                console.log(`FALHOU  ${c.id}  ${c.title}\n        ${e && (e.code ? e.code + ' ' : '')}${e && e.message}`);
            }
        }
    } finally {
        await admin.end();
        await root.query(`drop database if exists ${DB}`);
        await root.end();
    }
    const pg_version = await (async () => { const c = await connect(BASE_URL); const v = (await c.query('show server_version')).rows[0].server_version; await c.end(); return v; })();
    const summary = { total: results.length, passed: results.filter(r => r.status === 'passed').length, failed: results.filter(r => r.status !== 'passed').length, postgres: pg_version, preMigrationDeleteCode: ctx.preMigrationDeleteCode };
    console.log('[db-tests] resumo ' + JSON.stringify(summary));
    if (OUT) fs.writeFileSync(OUT, JSON.stringify({ summary, results }, null, 2));
    process.exit(summary.failed || !summary.total ? 1 : 0);
}
main().catch(e => { console.error('[db-tests] erro do runner:', e); process.exit(3); });
