// Suíte complementar da ETAPA 01a.2 (Sprint 00) — STB-113, STB-118 a STB-126.
// Roda no mesmo harness (Supabase SIMULADO; nada sai do navegador) e usa o
// mesmo runner de tests.js: runStabilitySuite({ only: ['N118-01'] }).
// O runner do Node (run-suite.mjs) executa cada teste numa PÁGINA NOVA
// (contadores, canais, listeners e estado isolados entre cenários).
//
// Cada teste declara: achado (stb), objetivo, preparação, cenário, esperado e
// limitações. O observado e a evidência são as métricas gravadas em `m`.
//
// Os testes verificam comportamento observável (estado, DOM, banco simulado,
// storage, canais, mensagens). Por isso também rodam no código da ETAPA 01a
// (para mostrar quais defeitos eles reproduzem); onde dependem de uma API nova
// isso está indicado em `limitacoes`.
(function () {
    const test = window.stabilityTest, assert = window.stabilityAssert, H = window.H, mock = window.__mockSupabase;
    const { seed, login, flushRender, settle, wait, until, live, freezeTime, fid, ids, dupes } = H;
    // Bindings globais `let`/`const` do app não ficam em `window`: eval indireto lê o escopo global.
    const G = (name) => { try { return (0, eval)(name); } catch (e) { return undefined; } };
    const setG = (name, value) => { try { (0, eval)(`${name} = ${JSON.stringify(value)}`); return true; } catch (e) { return false; } };

    const spy = () => {
        const list = []; const orig = window.showToast;
        window.showToast = function (msg) { list.push(String(msg)); return orig.apply(this, arguments); };
        list.restore = () => { window.showToast = orig; };
        return list;
    };
    const fs = (op) => op.filterSpec || [];
    const isSessionsSelect = (op) => op.table === 'sessions' && op.action === 'select';
    const isFullRead = (op) => isSessionsSelect(op) && !fs(op).length;            // fetchSessionsFull
    const isActiveRead = (op) => isSessionsSelect(op) && fs(op).includes('neq:status'); // fetchActiveSessions
    const isRowRead = (op) => isSessionsSelect(op) && fs(op).includes('eq:id');    // leitura de verificação
    const isFence = (op) => op.write && op.action === 'update' && op.payload && Object.keys(op.payload).length === 1 && 'updated_at' in op.payload;
    const isUpdateOf = (id, pred) => (op) => op.write && op.table === 'sessions' && op.action === 'update' && op.eq && op.eq.id === id && !isFence(op) && (!pred || pred(op));
    const isQueuePosWrite = (op) => op.write && op.table === 'sessions' && (op.action === 'update' || op.action === 'upsert')
        && (op.action === 'upsert' || (op.payload && 'queue_position' in op.payload && !('status' in op.payload)));
    const dbRow = (id) => mock.db.sessions.find(s => s.id === id);
    const where = (id) => ({ court: state.bookings.filter(b => String(b.id) === String(id)).length, wait: state.waitlist.filter(w => String(w.id) === String(id)).length, courtName: (state.bookings.find(b => String(b.id) === String(id)) || {}).court || null });
    const confirmedCopy = () => { const c = G('_confirmedSessions'); return c ? JSON.parse(JSON.stringify(c)) : null; };
    const STAFF_KEYS = ['rq_pro_bookings', 'rq_pro_waitlist', 'rq_pro_withdrawals', 'rq_pro_history', 'rq_pro_members'];
    const staffKeys = () => STAFF_KEYS.filter(k => localStorage.getItem(k) !== null);
    const fastTimeout = (ms = 400) => setG('WRITE_TIMEOUT_MS', ms);
    // Heap após coleta EXPLÍCITA (o runner abre o Chrome com --expose-gc). Sem gc() a
    // medição dependia do momento da coleta automática e variava dezenas de MB.
    async function preciseHeapMB() { if (window.gc) { window.gc(); await wait(200); window.gc(); await wait(200); } else await H.gcPressure(); return H.heapMB(); }
    const writesSince = (i) => mock.log.slice(i).filter(o => o.write);
    const readsSince = (i) => mock.log.slice(i).filter(o => !o.write);
    const dbOrder = () => H.dbQueueIds();
    const lockFree = (key) => { const op = beginOp([key]); if (op) { endOp(op); return true; } return false; };
    const quietBeginOp = (key) => { const t = spy(); const free = lockFree(key); t.restore(); return { free, toasts: t.slice() }; };

    const ext = {
        promote: (id, courtIdx) => mock.externalWrite(db => { const s = db.sessions.find(x => x.id === id); s.status = 'court'; s.court_id = fid('c', courtIdx); s.queue_position = null; s.start_time = '15:05'; return ['sessions']; }),
        remove: (id) => mock.externalWrite(db => { db.sessions = db.sessions.filter(x => x.id !== id); db.session_players = db.session_players.filter(p => p.session_id !== id); return ['sessions', 'session_players']; }),
        withdraw: (id) => mock.externalWrite(db => { const s = db.sessions.find(x => x.id === id); s.status = 'withdrawn'; s.queue_position = null; return ['sessions']; }),
        toHistory: (id) => mock.externalWrite(db => { const s = db.sessions.find(x => x.id === id); s.status = 'history'; s.history_date = getTodayDate().split('/').reverse().join('-'); return ['sessions']; }),
        addWait: (n, pos = 99) => { const id = fid('7', n); mock.externalWrite(db => { db.sessions.push({ id, status: 'waitlist', activity: 'Simples', registration_time: '15:0' + (n % 10), registration_date: getTodayDate().split('/').reverse().join('-'), queue_position: pos, repeat: false }); db.session_players.push({ id: fid('8', n * 2), session_id: id, name_snapshot: 'Novo ' + n + 'A', title_snapshot: '1', member_id: null, position: 0 }, { id: fid('8', n * 2 + 1), session_id: id, name_snapshot: 'Novo ' + n + 'B', title_snapshot: '2', member_id: null, position: 1 }); return ['sessions', 'session_players']; }); return id; },
        newBooking: (n, courtIdx) => { const id = fid('6', n); mock.externalWrite(db => { db.sessions.push({ id, status: 'court', court_id: fid('c', courtIdx), activity: 'Simples', start_time: '15:06', registration_time: '15:00', registration_date: getTodayDate().split('/').reverse().join('-'), repeat: false }); db.session_players.push({ id: fid('8', 900 + n), session_id: id, name_snapshot: 'Externo ' + n, title_snapshot: '9', member_id: null, position: 0 }, { id: fid('8', 950 + n), session_id: id, name_snapshot: 'Externo ' + n + 'b', title_snapshot: '9', member_id: null, position: 1 }); return ['sessions', 'session_players']; }); return id; }
    };

    async function loginRole(role, view) {
        if (currentUser) { logout(); await wait(60); }
        freezeTime();
        if (role === 'publico') { loginAs('publico'); await wait(400); return; }
        mock.session = { user: { id: 'mock-user-' + role } };
        if (!mock.db.profiles.find(p => p.id === 'mock-user-' + role)) mock.db.profiles.push({ id: 'mock-user-' + role, role });
        loginAs(role);
        const ok = await until(() => hasLoadedOnce && state.courts.length === H.COURTS.length && document.getElementById('sync-gate').classList.contains('hidden'), 6000);
        if (!ok) throw new Error('login ' + role + ' não completou');
        await wait(200);
        if (view && state.currentView !== view) { switchView(view); await wait(600); }
        flushRender();
    }

    // Segundo cliente (outro "computador"): iframe do harness com o MESMO banco
    // simulado e o mesmo Realtime. Compartilha o storage da origem (como duas
    // abas) — limitação documentada.
    async function spawnClient(name = 'B', opts = {}) {
        if (opts.session) mock.nextChildSession = opts.session;
        const f = document.createElement('iframe');
        f.style.cssText = 'position:fixed;left:-3000px;top:0;width:1300px;height:950px;border:0';
        f.src = './harness.html?child=1&client=' + encodeURIComponent(name);
        document.body.appendChild(f);
        const ok = await until(() => f.contentWindow && (f.contentWindow.__harnessReady || f.contentWindow.__harnessError), 20000, 50);
        if (!ok || f.contentWindow.__harnessError) throw new Error('cliente ' + name + ' não carregou: ' + (f.contentWindow && f.contentWindow.__harnessError));
        const w = f.contentWindow;
        const c = {
            name, win: w, frame: f,
            G: (n) => { try { return w.eval(n); } catch (e) { return undefined; } },
            run: (code) => w.eval(code),
            state: () => w.eval('state'),
            spy() { const list = []; const orig = w.showToast; w.showToast = function (msg) { list.push(String(msg)); return orig.apply(this, arguments); }; list.restore = () => { w.showToast = orig; }; return list; }
        };
        w.eval('_timeOffset = ' + _timeOffset);
        return c;
    }
    async function loginClient(c, role = 'esportes') {
        const rec = mock.clients.filter(x => x.name === c.name).pop();
        rec.setSession({ user: { id: 'mock-user-' + role } });
        if (!mock.db.profiles.find(p => p.id === 'mock-user-' + role)) mock.db.profiles.push({ id: 'mock-user-' + role, role });
        c.win.loginAs(role);
        const ok = await until(() => c.G('hasLoadedOnce') && c.state().courts.length === H.COURTS.length, 8000);
        if (!ok) throw new Error('login do cliente ' + c.name + ' não completou');
        await wait(200);
    }
    const clientWhere = (c, id) => { const s = c.state(); return { court: s.bookings.filter(b => String(b.id) === String(id)).length, wait: s.waitlist.filter(w => String(w.id) === String(id)).length, courtName: (s.bookings.find(b => String(b.id) === String(id)) || {}).court || null }; };

    // Preenche e envia o formulário de inscrição na fila (fluxo real da tela).
    function submitQueueForm(title = '2001', name = 'Sócio 1') {
        openBookingModal('queue');
        const ri = document.querySelectorAll('#player-rows input');
        ri[0].value = title; searchMember(0, title); document.getElementById('p-name-0').value = name;
        updateActivityOptions(); document.getElementById('field-activity').value = 'Individual';
        document.getElementById('booking-form').dispatchEvent(new Event('submit', { cancelable: true }));
    }
    const zone = (court) => document.querySelector(`#admin-grid .court-drop-zone[data-court="${court}"]`);
    const inst = (el) => window.__SortableOriginal.get(el);

    // =====================================================================
    // STB-118 — respostas obsoletas de carga completa
    // =====================================================================
    test('N118-01', 'Carga completa atrasada + gravação local: resposta velha não substitui estado nem retrato confirmado', async (m) => {
        seed({ waitlist: 4, bookings: 3 }); await login('admin');
        const tid = state.waitlist[0].id;
        const g1 = mock.addGate(isFullRead);
        const pLoad = loadStateFromSupabase();
        assert(await until(() => g1.hit, 3000), 'carga completa não começou');
        activeMoveId = tid; await moveToCourt('Quadra 7');          // gravação local concluída
        m.dbAfterWrite = dbRow(tid).status;
        const g2 = mock.addGate(isFullRead);                        // segura a NOVA leitura para observar o intervalo
        g1.release();                                               // resposta velha (grupo ainda na fila) chega agora
        const refetched = await until(() => g2.hit, 3000);
        await wait(60); flushRender();
        m.refetchScheduled = refetched;
        m.afterStaleResponse = where(tid);
        const c = confirmedCopy();
        m.confirmedSnapshotHasStaleQueue = !!(c && c.waitlist.some(w => w.id === tid));
        m.staleDiscarded = (G('_syncScheduler') || {}).stats ? G('_syncScheduler').stats.staleDiscarded : null;
        g2.release(); await pLoad; await settle(300);
        m.final = where(tid); m.finalDb = dbRow(tid).status;
        assert(m.dbAfterWrite === 'court', 'gravação não aconteceu');
        assert(m.afterStaleResponse.court === 1 && m.afterStaleResponse.wait === 0, 'a resposta velha desfez a gravação local (grupo voltou para a fila)');
        assert(!m.confirmedSnapshotHasStaleQueue, 'a resposta velha entrou no retrato confirmado');
        assert(m.refetchScheduled, 'nova leitura não foi agendada');
        assert(m.final.court === 1 && m.final.wait === 0 && m.finalDb === 'court', 'estado final divergente');
    }, { stb: 'STB-118', objetivo: 'Resposta de carga completa iniciada antes de uma gravação não pode sobrescrever o estado nem o snapshot confirmado.', preparacao: 'seed 4 fila/3 quadras; login Esportes; portão segurando a leitura completa de sessions.', cenario: 'carga completa suspensa → movimentação fila→Quadra 7 confirmada → resposta antiga liberada → nova leitura segurada para inspeção.', esperado: 'grupo continua na quadra; snapshot confirmado sem o grupo na fila; nova leitura agendada; estado final = banco.', limitacoes: 'Supabase simulado.' });

    test('N118-02', 'Duas cargas completas com respostas que se inverteriam: nunca concorrentes; vence o dado mais recente', async (m) => {
        seed({ waitlist: 3 }); await login('admin');
        let n = 0;
        mock.latencyFn = (op) => (isFullRead(op) ? (++n === 1 ? 400 : 20) : 0);
        const i0 = mock.log.length;
        const p1 = loadStateFromSupabase();
        await wait(60);
        mock.db.sessions.find(s => s.status === 'waitlist').observation = 'mais-recente'; // sem evento
        const p2 = loadStateFromSupabase();
        await Promise.all([p1, p2]); mock.latencyFn = null; await settle(300);
        const fulls = mock.log.slice(i0).filter(isFullRead);
        m.fullReads = fulls.length;
        m.secondStartedAfterFirstEnded = fulls.length >= 2 ? (fulls[1].at - fulls[0].at) >= 390 : null;
        m.finalObservation = state.waitlist[0].observation;
        assert(m.fullReads >= 2, 'a segunda carga não foi executada');
        assert(m.secondStartedAfterFirstEnded === true, 'duas cargas completas em voo ao mesmo tempo (respostas podem se inverter)');
        assert(m.finalObservation === 'mais-recente', 'dado mais recente perdido');
    }, { stb: 'STB-118', objetivo: 'Duas cargas completas não podem rodar em paralelo nem a mais antiga vencer.', preparacao: '1ª leitura completa com 400 ms, 2ª com 20 ms.', cenario: 'pedir carga completa, alterar o banco, pedir outra.', esperado: '2ª leitura só começa após a 1ª; estado final com o dado mais recente.', limitacoes: 'Ordem medida pelo instante de início das leituras no mock.' });

    test('N118-03', 'Carga completa pedida durante leitura incremental: sem concorrência; estado final = banco', async (m) => {
        seed({ waitlist: 3, bookings: 2 }); await login('admin');
        const g = mock.addGate(isActiveRead);
        await mock.externalWrite(db => { db.sessions.find(s => s.status === 'waitlist').observation = 'inc'; return ['sessions']; });
        assert(await until(() => g.hit, 3000), 'incremental não começou');
        const i0 = mock.log.length;
        const pFull = loadStateFromSupabase();
        mock.db.sessions.find(s => s.status === 'court').observation = 'so-a-completa-ve';
        await wait(150);
        m.fullStartedWhileIncrementalInFlight = mock.log.slice(i0).some(isFullRead);
        g.release(); await pFull; await settle(300);
        m.waitObs = state.waitlist[0].observation;
        m.courtObs = (state.bookings.find(b => b.observation === 'so-a-completa-ve') || {}).observation || null;
        assert(!m.fullStartedWhileIncrementalInFlight, 'carga completa começou com a incremental em voo');
        assert(m.waitObs === 'inc' && m.courtObs === 'so-a-completa-ve', 'estado final divergente do banco');
    }, { stb: 'STB-118', objetivo: 'Carga completa e incremental não concorrem.', preparacao: 'portão na leitura incremental.', cenario: 'evento externo → incremental suspensa → pedido de carga completa → liberar.', esperado: 'carga completa só depois; estado final com as duas mudanças.', limitacoes: '' });

    test('N118-04', 'Resposta obsoleta seguida de reconciliação bem-sucedida', async (m) => {
        seed({ waitlist: 4, bookings: 3 }); await login('admin');
        const tid = state.waitlist[1].id;
        const g = mock.addGate(isFullRead);
        const pLoad = loadStateFromSupabase();
        assert(await until(() => g.hit, 3000), 'carga não começou');
        activeMoveId = tid; await moveToCourt('Quadra 6');
        g.release(); const ok = await pLoad; await settle(300);
        m.loadResolved = ok;
        m.final = where(tid); m.dbStatus = dbRow(tid).status;
        m.stateEqDb = JSON.stringify(ids(state.waitlist)) === JSON.stringify(dbOrder());
        assert(m.final.court === 1 && m.final.wait === 0 && m.dbStatus === 'court', 'reconciliação não convergiu para o banco');
        assert(m.stateEqDb, 'fila divergente do banco');
        assert(m.loadResolved === true, 'carga completa não terminou com sucesso após a nova leitura');
    }, { stb: 'STB-118', objetivo: 'Após descartar a resposta velha, a nova leitura converge.', preparacao: 'portão na leitura completa.', cenario: 'carga suspensa → gravação → liberar → nova leitura normal.', esperado: 'estado = banco; promessa da carga resolve true.', limitacoes: '' });

    test('N118-05', 'Resposta obsoleta seguida de reconciliação recusada: estado antigo não volta', async (m) => {
        seed({ waitlist: 4, bookings: 3 }); await login('admin');
        const tid = state.waitlist[0].id;
        const g = mock.addGate(isFullRead);
        const pLoad = loadStateFromSupabase();
        assert(await until(() => g.hit, 3000), 'carga não começou');
        activeMoveId = tid; await moveToCourt('Quadra 7');
        const f = mock.addFault({ match: (op) => isSessionsSelect(op) && !isRowRead(op), type: 'reject', code: '57014', message: 'mock: leitura recusada', once: false });
        g.release(); const ok = await pLoad;
        await wait(400); flushRender();
        m.loadResult = ok;
        m.afterRefusedReconcile = where(tid);
        const c = confirmedCopy();
        m.confirmedHasStaleQueue = !!(c && c.waitlist.some(w => w.id === tid));
        mock.faults = mock.faults.filter(x => x !== f);
        await requestSync('sessions', { delay: 0 }); await settle(300);
        m.finalAfterRecovery = where(tid);
        assert(m.afterRefusedReconcile.court === 1 && m.afterRefusedReconcile.wait === 0, 'com a reconciliação recusada, a tela voltou para o estado antigo');
        assert(!m.confirmedHasStaleQueue, 'snapshot confirmado recebeu a resposta velha');
        assert(m.finalAfterRecovery.court === 1, 'não convergiu depois que a leitura voltou');
    }, { stb: 'STB-118', objetivo: 'Se a leitura posterior falhar, a fila anterior não é restaurada.', preparacao: 'portão na leitura completa; falha em toda leitura de sessions após a gravação.', cenario: 'carga suspensa → gravação → liberar resposta velha → nova leitura recusada → depois liberada.', esperado: 'grupo segue na quadra; snapshot sem dado velho; converge quando a leitura volta.', limitacoes: '' });

    test('N118-06', 'Troca de perfil durante uma carga: resposta de staff não chega ao perfil Público', async (m) => {
        seed({ waitlist: 4, bookings: 3 }); await login('admin');
        const g = mock.addGate(isFullRead);
        const pLoad = loadStateFromSupabase();
        assert(await until(() => g.hit, 3000), 'carga não começou');
        logout(); await wait(60);
        freezeTime(); loginAs('publico'); await wait(500);
        g.release(); await pLoad; await wait(500); flushRender();
        const pubWait = document.getElementById('public-waitlist').textContent;
        m.currentUser = currentUser;
        m.waitlistLooksPublic = state.waitlist.every(w => /jogador/.test((w.players || [])[0] || ''));
        m.staffNamesInPublicDom = /F0|F1|F2/.test(pubWait);
        m.staffKeys = staffKeys();
        m.channels = mock.activeChannels().length;
        assert(m.currentUser === 'publico', 'perfil mudou');
        assert(m.waitlistLooksPublic && !m.staffNamesInPublicDom, 'dados de staff da carga antiga apareceram no perfil Público');
        assert(m.staffKeys.length === 0, 'cache de staff recriado no aparelho: ' + m.staffKeys.join(','));
        assert(m.channels === 0, 'canal autenticado ativo no perfil Público');
    }, { stb: 'STB-118/STB-122', objetivo: 'Mudança de perfil invalida a carga em voo.', preparacao: 'portão na leitura completa.', cenario: 'carga suspensa → logout → Público → liberar resposta.', esperado: 'Público só com dados redigidos; sem cache de staff; sem canal.', limitacoes: '' });

    test('N118-07', 'Consultas continuam funcionando após reconexão (depois de resposta descartada)', async (m) => {
        seed({ waitlist: 3 }); await login('admin');
        const g = mock.addGate(isFullRead);
        const pLoad = loadStateFromSupabase();
        await until(() => g.hit, 3000);
        activeMoveId = state.waitlist[0].id; await moveToCourt('Quadra 7');
        g.release(); await pLoad; await settle(200);
        mock.emitStatus('CHANNEL_ERROR', new Error('mock'));
        await wait(3600);
        await mock.externalWrite(db => { db.sessions.find(s => s.status === 'waitlist').observation = 'apos-reconexao'; return ['sessions']; });
        await settle(400);
        m.channels = mock.activeChannels().length;
        m.seen = state.waitlist.some(w => w.observation === 'apos-reconexao');
        assert(m.channels === 1, `${m.channels} canais após reconexão`);
        assert(m.seen, 'mudança após reconexão não apareceu');
    }, { stb: 'STB-118', objetivo: 'Agendador não fica travado após descarte e reconexão.', preparacao: '', cenario: 'descarte de resposta → queda do canal → reconexão → evento.', esperado: '1 canal; evento aplicado.', limitacoes: 'Realtime simulado.' });

    // =====================================================================
    // STB-121 — timeout e resultado desconhecido
    // =====================================================================
    test('N121-01', 'Timeout sem gravação: só diz "não foi gravada" depois da prova (cerca de versão) e libera a nova tentativa', async (m) => {
        seed({ waitlist: 4, bookings: 5 }); await login('admin');
        fastTimeout(400);
        const t = state.waitlist[0];
        const toasts = spy();
        mock.addGate(isUpdateOf(t.id, op => op.payload.status === 'court')); // a requisição nunca chega a gravar
        activeMoveId = t.id; await moveToCourt('Quadra Rápida'); await settle(300);
        toasts.restore();
        m.toasts = toasts.slice();
        m.dbStatus = dbRow(t.id).status;
        m.fenceWrites = mock.log.filter(isFence).length;
        m.where = where(t.id);
        m.lockFreeAfter = quietBeginOp(t.id).free;
        assert(m.dbStatus === 'waitlist', 'mock gravou');
        assert(m.toasts.some(x => /Sem confirmação/.test(x)), 'não avisou o resultado desconhecido');
        assert(m.toasts.some(x => /não foi gravada/.test(x)), 'não informou o resultado definitivo');
        assert(!m.toasts.some(x => /está na Quadra Rápida|movido para/.test(x)), 'confirmação falsa');
        assert(m.where.wait === 1 && m.where.court === 0, 'estado final divergente');
        assert(m.lockFreeAfter, 'a nova tentativa continuou bloqueada mesmo com a prova de não aplicação');
    }, { stb: 'STB-121', objetivo: 'Timeout não é recusa: o cliente busca evidência antes de concluir.', preparacao: 'WRITE_TIMEOUT_MS = 400; portão que nunca libera a gravação.', cenario: 'mover fila→quadra; a requisição expira.', esperado: 'aviso de "sem confirmação"; cerca de versão; "não foi gravada"; trava liberada.', limitacoes: 'A cerca depende de updated_at + trigger (supabase/schema.sql); sem eles o resultado fica "não confirmado".' });

    test('N121-02', 'Timeout com gravação tardia no servidor DEPOIS da cerca: a gravação atrasada não é aplicada', async (m) => {
        seed({ waitlist: 4, bookings: 5 }); await login('admin');
        fastTimeout(400);
        const t = state.waitlist[0];
        const g = mock.addGate(isUpdateOf(t.id, op => op.payload.status === 'court'));
        const toasts = spy();
        activeMoveId = t.id; await moveToCourt('Quadra Rápida'); await settle(200);
        m.fenceWrites = mock.log.filter(isFence).length;
        g.release(); // o servidor finalmente executa a gravação original
        await wait(150); await settle(200);
        toasts.restore();
        m.toasts = toasts.slice();
        m.dbStatus = dbRow(t.id).status;
        m.where = where(t.id);
        assert(m.fenceWrites >= 1, 'sem cerca');
        assert(m.dbStatus === 'waitlist', 'a gravação atrasada foi aplicada depois de o usuário ser informado de que não foi gravada');
        assert(m.where.wait === 1 && m.where.court === 0, 'estado divergente');
    }, { stb: 'STB-121', objetivo: 'Abortar o HTTP não cancela a transação; a cerca garante que ela não pegue mais.', preparacao: 'portão na gravação original, liberado após a cerca.', cenario: 'timeout → cerca → servidor executa a gravação original.', esperado: 'a gravação original não altera nenhuma linha (precondição de versão).', limitacoes: 'Postgres real: exige o trigger set_updated_at ativo.' });

    test('N121-03', 'Timeout seguido de falha na reconciliação: fica pendente e bloqueado até haver evidência', async (m) => {
        seed({ waitlist: 4, bookings: 5 }); await login('admin');
        fastTimeout(400);
        const t = state.waitlist[0];
        mock.addGate(isUpdateOf(t.id, op => op.payload.status === 'court'));
        const f = mock.addFault({ match: isRowRead, type: 'unknown', once: false });
        const toasts = spy();
        activeMoveId = t.id; await moveToCourt('Quadra Rápida'); await settle(200);
        m.pendingMarker = sessionStorage.getItem('rq_pending_ops');
        const w0 = mock.log.length;
        activeMoveId = t.id; await moveToCourt('Quadra 7');                    // nova tentativa durante o pendente
        m.retryWrites = writesSince(w0).filter(o => !isFence(o)).length;
        m.toastsWhilePending = toasts.slice();
        mock.faults = mock.faults.filter(x => x !== f);                       // a leitura volta
        await wait(2600); await settle(300);
        toasts.restore();
        m.toasts = toasts.slice();
        m.lockFreeAfter = quietBeginOp(t.id).free;
        m.markerAfter = sessionStorage.getItem('rq_pending_ops');
        assert(!m.toastsWhilePending.some(x => /não foi gravada/.test(x)), 'afirmou "não foi gravada" sem evidência');
        assert(m.toastsWhilePending.some(x => /ainda não foi confirmada|Ainda sem confirmação/.test(x)), 'não informou que segue pendente/bloqueado');
        assert(m.retryWrites === 0, 'a nova tentativa foi enviada durante o resultado desconhecido');
        assert(!!m.pendingMarker, 'sem marcador de operação pendente');
        assert(m.toasts.some(x => /não foi gravada/.test(x)), 'a verificação em 2º plano não concluiu');
        assert(m.lockFreeAfter && !m.markerAfter, 'trava/marcador não liberados após a evidência');
    }, { stb: 'STB-121', objetivo: 'Falha da reconciliação não vira confirmação nem recusa.', preparacao: 'gravação presa; leituras de verificação falhando.', cenario: 'timeout → verificação falha → nova tentativa → leitura volta.', esperado: 'pendente + bloqueado; nova tentativa não sai; depois "não foi gravada" e liberação.', limitacoes: 'Janela de verificação: 2 s, 4 s, 8 s...' });

    test('N121-04', 'Timeout com sucesso tardio no servidor ANTES da verificação: confirmado, sem mensagem de falha', async (m) => {
        seed({ waitlist: 4, bookings: 5 }); await login('admin');
        fastTimeout(400);
        const t = state.waitlist[0];
        mock.addFault({ match: isUpdateOf(t.id, op => op.payload.status === 'court'), type: 'late-commit', commitDelay: 250 });
        const toasts = spy();
        activeMoveId = t.id; await moveToCourt('Quadra Rápida'); await settle(300);
        toasts.restore();
        m.toasts = toasts.slice();
        m.dbStatus = dbRow(t.id).status; m.where = where(t.id);
        assert(m.dbStatus === 'court', 'mock não aplicou');
        assert(m.where.court === 1 && m.where.wait === 0, 'estado não reflete o servidor');
        assert(m.toasts.some(x => /confirmado pelo servidor/.test(x)), 'sem confirmação após a evidência');
        assert(!m.toasts.some(x => /não foi gravada|ocupada por outro/.test(x)), 'mensagem falsa de falha');
    }, { stb: 'STB-121', objetivo: 'Resposta de sucesso perdida → confirmada pela leitura.', preparacao: "falha 'late-commit' (commit aos 250 ms, resposta nunca chega).", cenario: 'mover; timeout aos 400 ms.', esperado: 'leitura mostra o alvo → "confirmado pelo servidor".', limitacoes: '' });

    test('N121-05', 'Resposta de sucesso que chega depois do timeout: estado coerente e sem dupla aplicação', async (m) => {
        seed({ waitlist: 4, bookings: 5 }); await login('admin');
        fastTimeout(400);
        const t = state.waitlist[0];
        mock.latencyFn = (op) => (isUpdateOf(t.id, o => o.payload.status === 'court')(op) ? 700 : 0); // o servidor responde 200 aos 700 ms
        const toasts = spy();
        activeMoveId = t.id; await moveToCourt('Quadra Rápida');
        await wait(600); mock.latencyFn = null; await settle(400);
        toasts.restore();
        m.toasts = toasts.slice();
        m.dbStatus = dbRow(t.id).status; m.where = where(t.id);
        m.consistent = (m.dbStatus === 'court') === (m.where.court === 1);
        m.saidNotRecorded = m.toasts.some(x => /não foi gravada/.test(x));
        assert(m.consistent && m.where.court + m.where.wait === 1, 'tela e banco divergentes');
        assert(!(m.saidNotRecorded && m.dbStatus === 'court'), 'disse "não foi gravada" e o banco tem a gravação');
    }, { stb: 'STB-121', objetivo: 'Resposta 2xx tardia (após abort) não deixa tela e banco divergentes.', preparacao: 'latência de 700 ms na gravação; timeout de 400 ms.', cenario: 'mover; o cliente aborta aos 400; o servidor ainda processa.', esperado: 'mensagem coerente com o banco; uma cópia do grupo.', limitacoes: 'Com a cerca, a gravação original normalmente não pega (0 linhas); o teste aceita os dois desfechos desde que coerentes.' });

    test('N121-06', 'Duplo envio e reenvio durante pendência: uma única gravação de negócio', async (m) => {
        seed({ waitlist: 4, bookings: 5 }); await login('admin');
        const t = state.waitlist[0];
        mock.latencyFn = (op) => (op.write && op.table === 'sessions' ? 300 : 0);
        const toasts = spy();
        const w0 = mock.log.length;
        activeMoveId = t.id; const p1 = moveToCourt('Quadra Rápida');
        await wait(30);
        activeMoveId = t.id; const p2 = moveToCourt('Quadra 7');
        await wait(30);
        // reenvio pelo arraste (outro caminho da tela)
        const r3 = handleDropOnCourt('Quadra 6', { item: { getAttribute: () => String(t.id) }, from: { id: 'admin-waitlist', getAttribute: () => null } });
        await Promise.all([p1, p2, r3]); mock.latencyFn = null; await settle(300);
        toasts.restore();
        m.businessWrites = writesSince(w0).filter(o => o.table === 'sessions' && o.action === 'update' && o.payload && o.payload.status === 'court').length;
        // Reenvio bloqueado: pela trava ('Aguarde') ou, no arraste, porque o grupo já saiu da fila na tela (otimismo da 1ª operação)
        m.toasts = toasts.slice();
        m.warned = toasts.filter(x => /Aguarde|não está mais na fila/.test(x)).length;
        m.where = where(t.id);
        assert(m.businessWrites === 1, `${m.businessWrites} gravações para o mesmo grupo`);
        assert(m.warned >= 2, 'os reenvios não foram avisados');
        assert(m.where.court === 1 && m.where.courtName === 'Quadra Rápida', 'grupo fora da quadra da 1ª operação');
    }, { stb: 'STB-121/STB-110', objetivo: 'Bloquear repetição insegura.', preparacao: 'gravações com 300 ms.', cenario: 'mover pelo modal 2× e pelo arraste durante a 1ª.', esperado: '1 gravação; 2 avisos.', limitacoes: '' });

    test('N121-07', 'Recarga da página durante operação pendente: marcador mínimo, aviso e bloqueio no novo carregamento', async (m) => {
        seed({ waitlist: 4, bookings: 5 }); await login('admin');
        fastTimeout(400);
        const t = state.waitlist[0];
        mock.addGate(isUpdateOf(t.id, op => op.payload.status === 'court'));
        mock.addFault({ match: isRowRead, type: 'unknown', once: false });
        activeMoveId = t.id; await moveToCourt('Quadra Rápida'); await settle(200);
        const raw = sessionStorage.getItem('rq_pending_ops') || '';
        m.markerSample = raw.slice(0, 300);
        // Nomes de jogadores/títulos do grupo (sensível a maiúsculas: os UUIDs fictícios contêm 'f0')
        m.markerHasPersonalData = (t.players || []).some(p => raw.includes(p)) || (t.titles || []).some(x => x && raw.includes('"' + x + '"')) || /players|titles|name_snapshot/.test(raw);
        // "Recarga": nova instância do app na mesma aba (mesmo sessionStorage), com sessão válida
        const c = await spawnClient('R', { session: { user: { id: 'mock-user-esportes' } } });
        const ok = await until(() => c.G('hasLoadedOnce') && c.G('currentUser') === 'esportes', 8000);
        await wait(400);
        const ct = c.spy();
        c.win.activeMoveId = t.id;
        const w0 = mock.log.length;
        await c.win.moveToCourt('Quadra 7'); await wait(300);
        ct.restore();
        m.reloadedRestored = ok;
        m.childToastsOnRetry = ct.slice();
        m.childRetryWrites = writesSince(w0).filter(o => isUpdateOf(t.id)(o)).length;
        m.childToastsHistory = c.win.document.getElementById('toast-container') ? c.win.document.getElementById('toast-container').textContent.slice(0, 400) : '';
        assert(!!raw && !m.markerHasPersonalData, 'marcador ausente ou com dados pessoais');
        assert(m.reloadedRestored, 'o novo carregamento não restaurou a sessão');
        assert(/não aparece|confirmada/.test(m.childToastsHistory), 'o novo carregamento não avisou sobre a operação pendente');
        assert(m.childRetryWrites === 0, 'o novo carregamento permitiu repetir a operação ainda sem confirmação');
    }, { stb: 'STB-121', objetivo: 'Recuperação mínima após recarga, sem prometer confirmação.', preparacao: 'operação sem evidência (gravação presa, leituras de verificação falhando).', cenario: 'abrir uma 2ª instância do app na mesma aba (simula F5) com sessão válida.', esperado: 'marcador só com UUIDs/status; aviso; nova tentativa bloqueada na janela.', limitacoes: 'F5 simulado por iframe que compartilha o sessionStorage; não prova confirmação após recarga (o contrato atual do banco não permite).' });

    test('N121-08', 'Logout durante gravação: nada da sessão encerrada volta para a tela', async (m) => {
        seed({ waitlist: 4, bookings: 5 }); await login('admin');
        const t = state.waitlist[0];
        mock.latencyFn = (op) => (op.write && op.table === 'sessions' ? 400 : 0);
        activeMoveId = t.id; const p = moveToCourt('Quadra Rápida');
        await wait(100);
        logout();
        const toasts = spy(); const i0 = mock.log.length;
        await p; await wait(600); mock.latencyFn = null;
        toasts.restore();
        m.toastsAfterLogout = toasts.slice();
        m.readsAfterLogout = readsSince(i0).length;
        m.state = { w: state.waitlist.length, b: state.bookings.length };
        m.staffKeys = staffKeys(); m.channels = mock.activeChannels().length;
        m.serverApplied = dbRow(t.id).status === 'court';
        assert(m.state.w === 0 && m.state.b === 0, 'dados operacionais voltaram após o logout');
        assert(m.staffKeys.length === 0 && m.channels === 0, 'cache/canal da sessão encerrada');
        assert(m.toastsAfterLogout.length === 0, 'mensagens da sessão encerrada: ' + m.toastsAfterLogout.join(' | '));
        assert(m.readsAfterLogout === 0, `${m.readsAfterLogout} consultas disparadas por callbacks da sessão encerrada`);
    }, { stb: 'STB-121/STB-122', objetivo: 'Logout invalida continuações de escrita.', preparacao: 'gravação com 400 ms.', cenario: 'mover → logout aos 100 ms.', esperado: 'sem estado/cache/canal/mensagens/consultas da sessão antiga.', limitacoes: 'O servidor aplica a gravação mesmo assim (registrado em serverApplied) — logout não cancela gravações enviadas.' });

    test('N121-09', 'Dois clientes movem o MESMO grupo ao mesmo tempo: um vence, o outro é avisado; ninguém duplica', async (m) => {
        seed({ waitlist: 4, bookings: 3 }); await login('admin');
        const B = await spawnClient('B'); await loginClient(B);
        const t = state.waitlist[0];
        mock.latencyFn = (op) => (op.write && op.table === 'sessions' ? 120 : 0);
        const tb = B.spy(); const ta = spy();
        activeMoveId = t.id; B.win.activeMoveId = t.id;
        await Promise.all([moveToCourt('Quadra 6'), B.win.moveToCourt('Quadra 7')]);
        mock.latencyFn = null; await settle(500); await wait(300);
        ta.restore(); tb.restore();
        const row = dbRow(t.id);
        m.db = { status: row.status, court: row.court_id };
        m.a = where(t.id); m.b = clientWhere(B, t.id);
        m.loserWarned = [...ta, ...tb].some(x => /mudou em outro computador|ocupada|alterado/.test(x));
        m.dbCopies = mock.db.sessions.filter(s => s.id === t.id).length;
        // 2º cenário: grupos diferentes na mesma quadra livre (Quadra Rápida)
        const u = state.waitlist[0], v = B.state().waitlist.find(w => String(w.id) !== String(u.id));
        mock.latencyFn = (op) => (op.write && op.table === 'sessions' ? 120 : 0);
        activeMoveId = u.id; B.win.activeMoveId = v.id;
        await Promise.all([moveToCourt('Quadra Rápida'), B.win.moveToCourt('Quadra Rápida')]);
        mock.latencyFn = null; await settle(500); await wait(300);
        m.onRapida = mock.db.sessions.filter(s => s.status === 'court' && s.court_id === fid('c', 8)).length;
        assert(m.db.status === 'court' && m.dbCopies === 1, 'banco inconsistente');
        assert(m.a.court === 1 && m.b.court === 1 && m.a.courtName === m.b.courtName, 'clientes não convergiram');
        assert(m.loserWarned, 'o cliente perdedor não foi avisado');
        assert(m.onRapida === 1, `${m.onRapida} sessões ativas na mesma quadra`);
    }, { stb: 'STB-121/STB-120', objetivo: 'Concorrência entre dois clientes.', preparacao: 'cliente B em iframe compartilhando o banco simulado.', cenario: 'A e B movem o mesmo grupo para quadras diferentes; depois grupos diferentes para a mesma quadra.', esperado: 'uma vitória; aviso ao perdedor; uma sessão por quadra; convergência.', limitacoes: 'Dois clientes no mesmo navegador (storage compartilhado, como duas abas).' });

    test('N121-10', 'Inscrição sem confirmação + reenvio do mesmo grupo: reaproveita o id e não duplica (STB-110)', async (m) => {
        seed({ waitlist: 2, bookings: 2, members: 30 }); await login('admin');
        fastTimeout(400);
        mock.addFault({ match: (op) => op.table === 'sessions' && op.action === 'insert', type: 'late-commit', commitDelay: 650 });
        const toasts = spy();
        submitQueueForm('2001', 'Sócio 1');
        await wait(550); await settle(100);
        m.toastsAfterFirst = toasts.slice();
        const firstIds = mock.db.sessions.filter(s => s.status === 'waitlist').map(s => s.id);
        await wait(300); // o servidor aplica a 1ª tentativa (650 ms)
        submitQueueForm('2001', 'Sócio 1');
        await settle(500);
        toasts.restore();
        const mine = mock.db.sessions.filter(s => s.status === 'waitlist' && mock.playersOf(s.id).some(p => p.name_snapshot === 'Sócio 1'));
        const allNew = mock.db.sessions.filter(s => s.status === 'waitlist' && !firstIds.includes(s.id) || (s.status === 'waitlist' && mock.playersOf(s.id).some(p => p.name_snapshot === 'Sócio 1')));
        m.rowsForGroup = mine.length; m.newRows = allNew.length;
        m.toasts = toasts.slice();
        assert(!m.toastsAfterFirst.some(x => /não foi gravada/.test(x)), 'disse "não foi gravada" sem evidência');
        assert(m.toastsAfterFirst.some(x => /ainda não aparece/.test(x)), 'não informou o resultado desconhecido da inscrição');
        assert(m.rowsForGroup === 1, `${m.rowsForGroup} linhas para o mesmo grupo (duplicou)`);
    }, { stb: 'STB-121/STB-110', objetivo: 'Mesmo identificador lógico na nova tentativa.', preparacao: "INSERT com 'late-commit' (aplicado aos 650 ms, resposta perdida).", cenario: 'inscrever → timeout → reenviar o mesmo grupo após o commit tardio.', esperado: '1 linha; reenvio reconhece a inscrição anterior (PK).', limitacoes: 'Grupo diferente (outro jogador) gera outro id — idempotência definitiva só no servidor (ETAPA 01b).' });

    // =====================================================================
    // STB-113 — reordenação não restaura grupos que saíram da fila
    // =====================================================================
    async function reorderRace(m, externalFn, opts = {}) {
        seed({ waitlist: 6, bookings: 2 }); await login('admin');
        const victim = state.waitlist[1].id;
        mock.latencyFn = (op) => (isQueuePosWrite(op) ? 300 : 0);
        const i0 = mock.log.length;
        H.reorderViaCallbacks(0, 3); // a posição do grupo [1] muda → a linha dele entra no lote
        await wait(80);
        const extra = await externalFn(victim);
        await wait(500); mock.latencyFn = null; await settle(400);
        const qw = mock.log.slice(i0).filter(isQueuePosWrite);
        m.reorderWrites = qw.length;
        m.reorderPayloadKeys = [...new Set(qw.flatMap(o => (Array.isArray(o.payload) ? o.payload : [o.payload]).flatMap(r => Object.keys(r || {}))))];
        m.usedUpsert = qw.some(o => o.action === 'upsert');
        m.victimDb = dbRow(victim) ? dbRow(victim).status : '(excluída)';
        m.victimInQueueState = state.waitlist.some(w => w.id === victim);
        m.stateEqDb = JSON.stringify(ids(state.waitlist)) === JSON.stringify(dbOrder());
        m.dupes = dupes([...state.waitlist, ...state.bookings]).length;
        return { victim, extra };
    }
    test('N113-01', 'Promoção externa durante reordenação: o grupo promovido não volta para a fila', async (m) => {
        await reorderRace(m, (id) => ext.promote(id, 7));
        assert(!m.usedUpsert && !m.reorderPayloadKeys.includes('status'), 'a reordenação ainda envia status/upsert: ' + m.reorderPayloadKeys.join(','));
        assert(m.victimDb === 'court', 'grupo promovido voltou para a fila no banco (status ' + m.victimDb + ')');
        assert(!m.victimInQueueState && m.stateEqDb && m.dupes === 0, 'estado divergente');
    }, { stb: 'STB-113', objetivo: 'Nenhuma ordenação restaura sessão que saiu da fila.', preparacao: 'gravações de posição com 300 ms.', cenario: 'reordenar; outro computador promove um grupo do lote antes do commit.', esperado: 'grupo continua em quadra; payload só com queue_position.', limitacoes: '' });

    test('N113-02', 'Exclusão externa durante reordenação: a sessão excluída não é recriada', async (m) => {
        const before = () => mock.db.sessions.length;
        let n0 = 0;
        await reorderRace(m, async (id) => { n0 = before(); await ext.remove(id); });
        m.rowsAfter = mock.db.sessions.length; m.rowsBeforeRemoval = n0;
        assert(m.victimDb === '(excluída)', 'sessão excluída foi recriada');
        assert(m.rowsAfter === n0 - 1, 'contagem de linhas mudou além da exclusão');
        assert(m.stateEqDb && m.dupes === 0, 'estado divergente');
    }, { stb: 'STB-113', objetivo: 'Upsert recriava linha excluída.', preparacao: '', cenario: 'reordenar; exclusão externa no meio.', esperado: 'linha continua excluída.', limitacoes: '' });

    test('N113-03', 'Encerramento externo (desistência/histórico) durante reordenação: status preservado', async (m) => {
        await reorderRace(m, (id) => ext.withdraw(id));
        assert(m.victimDb === 'withdrawn', 'status sobrescrito para ' + m.victimDb);
        assert(!m.victimInQueueState && m.stateEqDb, 'estado divergente');
    }, { stb: 'STB-113', objetivo: '', preparacao: '', cenario: 'reordenar; outro computador remove o grupo da fila.', esperado: 'continua withdrawn.', limitacoes: '' });

    test('N113-04', 'Nova inscrição durante reordenação: grupo novo preservado (no fim, na ordem do servidor)', async (m) => {
        let newId = null;
        await reorderRace(m, async () => { newId = ext.addWait(1); });
        m.newInDb = dbOrder().includes(newId); m.newInState = state.waitlist.some(w => w.id === newId);
        m.newIsLast = ids(state.waitlist).slice(-1)[0] === newId;
        assert(m.newInDb && m.newInState, 'grupo novo sumiu');
        assert(m.stateEqDb && m.dupes === 0, 'estado divergente do banco');
    }, { stb: 'STB-113', objetivo: '', preparacao: '', cenario: 'reordenar; inscrição externa no meio.', esperado: 'grupo novo presente e coerente.', limitacoes: '' });

    test('N113-05', 'Dois clientes reordenando simultaneamente: sem perda, duplicação ou mudança de status; convergência', async (m) => {
        seed({ waitlist: 8, bookings: 2 }); await login('admin');
        const B = await spawnClient('B'); await loginClient(B);
        const original = new Set(dbOrder());
        mock.latencyFn = (op) => (isQueuePosWrite(op) ? 80 : 0);
        H.reorderViaCallbacks(0, 5);
        B.run(`(() => { const w = state.waitlist.slice(); const x = w.splice(6, 1)[0]; w.splice(1, 0, x); w.forEach((g, i) => g.queuePosition = i); state.waitlist = w; persistWaitlistOrder(w); })()`);
        await wait(600); mock.latencyFn = null; await settle(600); await wait(400);
        const db = dbOrder();
        m.sameSet = db.length === original.size && db.every(id => original.has(id));
        m.allWaitlist = mock.sessionsByStatus('waitlist').length === original.size;
        m.distinctPositions = new Set(mock.sessionsByStatus('waitlist').map(s => s.queue_position)).size;
        m.aEqDb = JSON.stringify(ids(state.waitlist)) === JSON.stringify(db);
        m.bEqDb = JSON.stringify(B.state().waitlist.map(w => String(w.id))) === JSON.stringify(db);
        assert(m.sameSet && m.allWaitlist, 'grupos perdidos/criados ou status alterado');
        assert(m.aEqDb && m.bEqDb, 'clientes não convergiram para a ordem do banco');
    }, { stb: 'STB-113/STB-112', objetivo: '', preparacao: 'cliente B (iframe).', cenario: 'A e B reordenam ao mesmo tempo.', esperado: 'mesmo conjunto; tudo waitlist; ambos = banco.', limitacoes: 'Posições podem intercalar/empatar (sem perda); ordem serializada é da ETAPA 01b (reorder_waitlist). distinctPositions registrado.' });

    test('N113-06', 'Falha parcial na gravação da ordem: reconcilia com o servidor, sem mudar status', async (m) => {
        seed({ waitlist: 6 }); await login('admin');
        let k = 0;
        mock.addFault({ match: (op) => isQueuePosWrite(op) && ++k === 2, type: 'reject', code: '42501', message: 'permission denied' });
        const toasts = spy();
        H.reorderViaCallbacks(0, 4);
        await settle(700);
        toasts.restore();
        m.toasts = toasts.slice();
        m.stateEqDb = JSON.stringify(ids(state.waitlist)) === JSON.stringify(dbOrder());
        m.allWaitlist = mock.sessionsByStatus('waitlist').length === 6;
        assert(m.toasts.some(x => /recusada/.test(x)), 'sem aviso da falha');
        assert(m.stateEqDb && m.allWaitlist, 'estado divergente após falha parcial');
    }, { stb: 'STB-113', objetivo: '', preparacao: '2ª linha do lote recusada (42501).', cenario: 'reordenar.', esperado: 'aviso; tela = servidor.', limitacoes: '' });

    test('N113-07', 'Reordenação repetida (50×): gravações coalescidas, estado = DOM = banco', async (m) => {
        seed({ waitlist: 10 }); await login('admin');
        const i0 = mock.log.length;
        for (let i = 0; i < 50; i++) H.reorderViaCallbacks((i * 3) % 10, (i * 7 + 1) % 10);
        await settle(800);
        const st = ids(state.waitlist);
        m.rowWrites = mock.log.slice(i0).filter(isQueuePosWrite).length;
        const q = G('_reorderQ'); m.batches = q ? q.stats.batches : null; m.requested = q ? q.stats.requested : null;
        m.stateEqDb = JSON.stringify(st) === JSON.stringify(dbOrder());
        m.stateEqDom = JSON.stringify(st) === JSON.stringify(H.queueDomIds());
        assert(m.stateEqDb && m.stateEqDom, 'divergência estado/DOM/banco');
        assert(m.batches !== null && m.batches < 50, 'sem coalescência');
    }, { stb: 'STB-113', objetivo: '', preparacao: '', cenario: '50 reordenações seguidas.', esperado: 'menos de 50 lotes; coerência.', limitacoes: '' });

    test('N113-08', 'Rotina das 22h em dois clientes com promoção e exclusão externas: nada recriado, tudo encerrado', async (m) => {
        seed({ waitlist: 4, bookings: 3 }); await login('admin');
        const B = await spawnClient('B'); await loginClient(B);
        const promoted = state.waitlist[0].id, removed = state.waitlist[1].id;
        const at22 = new Date(2026, 10, 22, 22, 1, 0).getTime() - Date.now();
        mock.realtimeDelay = 1500; // A e B ainda não sabem das mudanças externas
        await ext.promote(promoted, 7);
        await ext.remove(removed);
        _timeOffset = at22; B.run('_timeOffset = ' + at22);
        const sp22 = Date.parse('2026-11-23T01:01:00Z');
        _anchorVerifiedAutomationClock(sp22); B.run('_anchorVerifiedAutomationClock(' + sp22 + ')');
        lastClosingDate = ''; B.run("lastClosingDate = ''");
        closeAllActivities(); B.win.closeAllActivities();
        await wait(2500); await settle(800); await wait(500); await settle(300);
        const s = mock.db.sessions;
        m.active = s.filter(x => x.status === 'court' || x.status === 'waitlist').map(x => x.id);
        m.removedRecreated = !!dbRow(removed);
        m.promotedStatus = (dbRow(promoted) || {}).status;
        m.history = s.filter(x => x.status === 'history' && x.encerrado_por === 'automatico_22h').length;
        m.withdrawn = s.filter(x => x.status === 'withdrawn').length;
        m.rowsWithoutPlayers = s.filter(x => x.status !== 'history' && !mock.playersOf(x.id).length).length;
        assert(!m.removedRecreated, 'a rotina das 22h recriou uma sessão excluída');
        assert(m.active.length === 0, 'sessões ativas depois das 22h: ' + m.active.join(','));
        assert(m.promotedStatus === 'history', 'grupo promovido às 21:59 não foi encerrado como histórico (' + m.promotedStatus + ')');
    }, { stb: 'STB-113 (22h)', objetivo: 'Rotina das 22h concorrente e com retrato antigo.', preparacao: 'cliente B; Realtime atrasado 1,5 s; relógio 22:01.', cenario: 'promoção e exclusão externas → A e B encerram ao mesmo tempo.', esperado: 'excluída não volta; promovido vai para histórico (2ª passada); nada ativo.', limitacoes: 'Horário/regra das 22h inalterados.' });

    // =====================================================================
    // STB-119 — Realtime após logout / continuações de login
    // =====================================================================
    test('N119-01', 'Logout durante a carga inicial do login: nenhum canal Realtime', async (m) => {
        seed({ waitlist: 3 }); mock.session = { user: { id: 'mock-user-esportes' } }; freezeTime();
        const g = mock.addGate(isFullRead);
        loginAs('esportes');
        assert(await until(() => g.hit, 3000), 'carga não começou');
        logout(); await wait(60);
        g.release(); await wait(600);
        m.currentUser = currentUser; m.channels = mock.activeChannels().length;
        m.state = state.waitlist.length + state.bookings.length;
        m.syncGateHidden = document.getElementById('sync-gate').classList.contains('hidden');
        assert(m.currentUser === null && m.channels === 0, `currentUser=${m.currentUser}, canais=${m.channels}`);
        assert(m.state === 0, 'dados de staff no estado');
        assert(m.syncGateHidden, 'bloqueio de sincronização ficou na tela');
    }, { stb: 'STB-119', objetivo: '', preparacao: 'portão na leitura completa.', cenario: 'login → logout com a carga suspensa → liberar.', esperado: 'sem canal; sem dados.', limitacoes: '' });

    test('N119-02', 'Falha durante o login: sem exceções, aviso, sem automações; logout limpa o canal', async (m) => {
        seed({ waitlist: 3 }); mock.session = { user: { id: 'mock-user-esportes' } }; freezeTime();
        mock.addFault({ match: isFullRead, type: 'reject', code: '57014' });
        const toasts = spy(); const e0 = window.__errors.length;
        loginAs('esportes'); await wait(900);
        toasts.restore();
        m.toasts = toasts.slice(); m.hasLoadedOnce = hasLoadedOnce; m.errors = window.__errors.length - e0;
        m.channelsWhileLogged = mock.activeChannels().length;
        logout(); await wait(100);
        m.channelsAfterLogout = mock.activeChannels().length;
        assert(m.errors === 0, 'erros não tratados');
        assert(m.toasts.some(x => /Falha ao carregar/.test(x)), 'sem aviso');
        assert(m.hasLoadedOnce === false, 'automações liberadas sem carga');
        assert(m.channelsWhileLogged <= 1 && m.channelsAfterLogout === 0, 'canais incorretos');
    }, { stb: 'STB-119', objetivo: '', preparacao: 'leitura completa recusada.', cenario: 'login.', esperado: 'aviso; hasLoadedOnce false; logout zera canais.', limitacoes: 'Com a sessão ainda válida o canal é legítimo (o Realtime ajuda a recarregar).' });

    test('N119-03', 'Logout seguido de resposta atrasada (latência)', async (m) => {
        seed({ waitlist: 3 }); mock.session = { user: { id: 'mock-user-esportes' } }; freezeTime();
        mock.latencyFn = (op) => (!op.write ? 300 : 0);
        loginAs('esportes'); await wait(100); logout();
        await wait(900); mock.latencyFn = null;
        m.channels = mock.activeChannels().length; m.state = state.waitlist.length; m.user = currentUser;
        assert(m.channels === 0 && m.state === 0 && m.user === null, JSON.stringify(m));
    }, { stb: 'STB-119', objetivo: '', preparacao: 'leituras com 300 ms.', cenario: 'login → logout aos 100 ms.', esperado: 'sem canal/dados.', limitacoes: '' });

    test('N119-04', 'Login imediato com outro perfil: a continuação do login antigo não interfere', async (m) => {
        seed({ waitlist: 3 }); mock.session = { user: { id: 'mock-user-esportes' } }; freezeTime();
        const g = mock.addGate(isFullRead);
        loginAs('esportes');
        await until(() => g.hit, 3000);
        logout(); await wait(50);
        mock.db.sessions.find(s => s.status === 'waitlist').observation = 'visto-pela-diretora';
        await loginRole('diretora');
        g.release(); await wait(700); flushRender();
        m.user = currentUser; m.channels = mock.activeChannels().length;
        m.obs = state.waitlist[0].observation;
        const ch = mock.activeChannels()[0];
        m.channelGenIsCurrent = ch ? ch.__rqGen === currentSessionGen() || ch.__rqGen === undefined : null;
        assert(m.user === 'diretora' && m.channels === 1, `perfil ${m.user}, canais ${m.channels}`);
        assert(m.obs === 'visto-pela-diretora', 'a resposta antiga do login anterior sobrescreveu o estado');
    }, { stb: 'STB-119', objetivo: '', preparacao: 'portão na 1ª leitura completa.', cenario: 'login Esportes (suspenso) → logout → login Diretora → liberar a resposta antiga.', esperado: '1 canal (Diretora); estado da carga nova.', limitacoes: '' });

    test('N119-05', 'Login e logout repetidos (10×): sem canais, intervalos ou erros acumulados', async (m) => {
        seed({ waitlist: 3 }); freezeTime();
        const iv0 = window.__timers.intervals.size, e0 = window.__errors.length;
        for (let i = 0; i < 10; i++) {
            mock.session = { user: { id: 'mock-user-esportes' } };
            loginAs(i % 3 === 0 ? 'publico' : 'esportes');
            await wait(i % 2 ? 40 : 250);
            logout(); await wait(30);
        }
        await wait(600);
        m.channels = mock.activeChannels().length; m.intervalDelta = window.__timers.intervals.size - iv0; m.errors = window.__errors.length - e0;
        m.publicPollRunning = !!(G('_publicPoll') || {}).timer;
        assert(m.channels === 0, `${m.channels} canais`);
        assert(m.intervalDelta <= 0, `${m.intervalDelta} intervalos a mais`);
        assert(m.errors === 0 && !m.publicPollRunning, 'erros ou polling ativo');
    }, { stb: 'STB-119/STB-123', objetivo: '', preparacao: '', cenario: '10 ciclos login/logout (Esportes/Público) com tempos variados.', esperado: '0 canais; sem intervalos extras.', limitacoes: '' });

    test('N119-06', 'Reconexão após troca de usuário: o timer de reconexão antigo não abre canal', async (m) => {
        seed({ waitlist: 3 }); await login('admin');
        mock.emitStatus('CHANNEL_ERROR', new Error('mock')); // agenda reconexão em 3 s
        await wait(100);
        logout(); await wait(50);
        await loginRole('diretora');
        await wait(3600);
        m.channels = mock.activeChannels().length; m.user = currentUser;
        assert(m.channels === 1, `${m.channels} canais (esperado 1, da Diretora)`);
    }, { stb: 'STB-119', objetivo: '', preparacao: '', cenario: 'queda do canal → logout → login Diretora → esperar o timer antigo.', esperado: '1 canal.', limitacoes: '' });

    // =====================================================================
    // STB-120 — sucesso só com linha alterada
    // =====================================================================
    test('N120-01', 'UUID inexistente: não é sucesso', async (m) => {
        seed({ waitlist: 2 }); await login('admin');
        const r = await dbUpdateSessionR(crypto.randomUUID(), { observation: 'x' });
        m.result = { ok: r.ok, conflict: !!r.conflict, rejected: !!r.rejected, unknown: !!r.unknown };
        assert(!r.ok, 'UPDATE de UUID inexistente retornou ok');
        assert(r.conflict, 'zero linhas não classificado como conflito/indisponível');
    }, { stb: 'STB-120', objetivo: '', preparacao: '', cenario: 'UPDATE por id aleatório.', esperado: 'ok=false, conflict.', limitacoes: '' });

    test('N120-02', 'Registro excluído durante a atualização', async (m) => {
        seed({ waitlist: 3 }); await login('admin');
        const t = state.waitlist[2];
        mock.latencyFn = (op) => (op.write ? 200 : 0);
        const p = dbUpdateSessionR(t.id, { observation: 'x' }, null, { expect: { status: 'waitlist' } });
        await wait(50); await ext.remove(t.id);
        const r = await p; mock.latencyFn = null;
        m.result = { ok: r.ok, conflict: !!r.conflict };
        assert(!r.ok && r.conflict, JSON.stringify(m.result));
    }, { stb: 'STB-120', objetivo: '', preparacao: '', cenario: 'exclusão externa durante o UPDATE.', esperado: 'conflito.', limitacoes: '' });

    test('N120-03', 'Status alterado externamente: movimentação não é anunciada nem aplicada', async (m) => {
        seed({ waitlist: 3, bookings: 3 }); await login('admin');
        const t = state.waitlist[0];
        mock.latencyFn = (op) => (op.write ? 200 : 0);
        const toasts = spy();
        activeMoveId = t.id; const p = moveToCourt('Quadra 7');
        await wait(50); await ext.promote(t.id, 6);
        await p; mock.latencyFn = null; await settle(400);
        toasts.restore();
        m.toasts = toasts.slice(); m.db = { status: dbRow(t.id).status, court: dbRow(t.id).court_id === fid('c', 6) ? 'Quadra 6' : dbRow(t.id).court_id };
        m.where = where(t.id);
        assert(m.db.court === 'Quadra 6', 'a gravação passou por cima da mudança externa');
        assert(!m.toasts.some(x => /movido para/.test(x)), 'sucesso anunciado');
        assert(m.toasts.some(x => /mudou em outro computador/.test(x)), 'sem aviso do conflito');
        assert(m.where.courtName === 'Quadra 6', 'tela não reflete o servidor');
    }, { stb: 'STB-120', objetivo: '', preparacao: '', cenario: 'mover para Quadra 7 enquanto outro computador promove para a Quadra 6.', esperado: 'conflito; Quadra 6 preservada.', limitacoes: '' });

    test('N120-04', 'Atualização recusada por política simulada (RLS: 0 linhas; 42501: recusa)', async (m) => {
        seed({ waitlist: 3 }); await login('admin');
        const t = state.waitlist[0];
        mock.addFault({ match: (op) => op.write && op.action === 'update', type: 'zero-rows' });
        const r1 = await dbUpdateSessionR(t.id, { observation: 'x' });
        mock.addFault({ match: (op) => op.write && op.action === 'update', type: 'reject', code: '42501', message: 'permission denied for table sessions' });
        const r2 = await dbUpdateSessionR(t.id, { observation: 'y' });
        m.rls = { ok: r1.ok, conflict: !!r1.conflict }; m.denied = { ok: r2.ok, rejected: !!r2.rejected };
        assert(!r1.ok && r1.conflict, 'RLS (0 linhas) tratado como sucesso');
        assert(!r2.ok && r2.rejected, '42501 não tratado como recusa');
    }, { stb: 'STB-120', objetivo: '', preparacao: '', cenario: '', esperado: '', limitacoes: 'RLS real não testado (ETAPA 01b).' });

    test('N120-05', 'Atualização válida: ok com a linha devolvida e versão atualizada', async (m) => {
        seed({ waitlist: 3 }); await login('admin');
        const t = state.waitlist[0]; const v0 = t.updatedAt;
        const r = await dbUpdateSessionR(t.id, { observation: 'ok' }, null, { expect: { status: 'waitlist' } });
        m.ok = r.ok; m.rowObs = r.row && r.row.observation; m.versionChanged = !!(t.updatedAt && t.updatedAt !== v0);
        assert(r.ok && m.rowObs === 'ok', 'sem confirmação da linha');
        assert(m.versionChanged, 'versão local não acompanhou o servidor');
    }, { stb: 'STB-120', objetivo: '', preparacao: '', cenario: '', esperado: '', limitacoes: '' });

    test('N120-06', 'Resposta ambígua (2xx sem corpo): não é sucesso; a leitura decide', async (m) => {
        seed({ waitlist: 3, bookings: 3 }); await login('admin');
        const t = state.waitlist[0];
        mock.addFault({ match: (op) => op.write && op.action === 'update', type: 'ambiguous' });
        const r = await dbUpdateSessionR(t.id, { observation: 'amb' });
        m.direct = { ok: r.ok, unknown: !!r.unknown, ambiguous: !!r.ambiguous };
        const u = state.waitlist[1];
        mock.addFault({ match: (op) => op.write && op.action === 'update', type: 'ambiguous' });
        const toasts = spy();
        activeMoveId = u.id; await moveToCourt('Quadra 7'); await settle(300);
        toasts.restore();
        m.toasts = toasts.slice(); m.dbStatus = dbRow(u.id).status;
        assert(!r.ok && r.unknown, 'resposta ambígua tratada como sucesso');
        assert(m.dbStatus === 'court' && m.toasts.some(x => /confirmado pelo servidor/.test(x)), 'a leitura de verificação não confirmou');
    }, { stb: 'STB-120', objetivo: '', preparacao: "falha 'ambiguous' (grava e responde sem linhas).", cenario: '', esperado: 'unknown → leitura → confirmado.', limitacoes: '' });

    test('N120-07', 'Configurações: 0 linhas alteradas não é sucesso', async (m) => {
        seed({ waitlist: 1 }); await login('admin');
        mock.addFault({ match: (op) => op.write && op.table === 'club_settings', type: 'zero-rows' });
        const toasts = spy();
        const ok = await dbSaveSettings({ theme: 'light' });
        toasts.restore();
        m.ok = ok; m.toasts = toasts.slice();
        assert(ok === false && m.toasts.some(x => /Falha ao salvar/.test(x)), 'sucesso indevido em club_settings');
    }, { stb: 'STB-120', objetivo: 'Mesmo padrão nos outros helpers.', preparacao: '', cenario: '', esperado: '', limitacoes: '' });

    // =====================================================================
    // STB-122 — privacidade e integridade após logout
    // =====================================================================
    async function logoutDuring(m, { reject = false, hang = false } = {}) {
        seed({ waitlist: 4, bookings: 5 }); await login('admin');
        fastTimeout(400);
        const t = state.waitlist[0];
        if (hang) mock.addGate(isUpdateOf(t.id));
        else mock.latencyFn = (op) => (op.write && op.table === 'sessions' ? 300 : 0);
        if (reject) mock.addFault({ match: isUpdateOf(t.id), type: 'reject', code: '23505' });
        activeMoveId = t.id; const p = moveToCourt('Quadra Rápida');
        await wait(100);
        logout();
        const toasts = spy(); const i0 = mock.log.length;
        await Promise.race([p, wait(1500)]); await wait(1200); mock.latencyFn = null;
        toasts.restore();
        m.toasts = toasts.slice();
        m.callsAfterLogout = mock.log.length - i0;
        m.memory = { bookings: state.bookings.length, waitlist: state.waitlist.length, withdrawals: state.withdrawals.length, history: state.history.length, members: Object.keys(state.members).length };
        m.dom = { adminGrid: document.getElementById('admin-grid').innerHTML.length, adminWait: document.getElementById('admin-waitlist').innerHTML.length };
        m.confirmedSnapshot = G('_confirmedSessions') === null;
        m.staffKeys = staffKeys();
        m.channels = mock.activeChannels().length;
        m.pendingMarker = sessionStorage.getItem('rq_pending_ops');
        const sum = Object.values(m.memory).reduce((a, b) => a + b, 0);
        assert(sum === 0, 'estado em memória: ' + JSON.stringify(m.memory));
        assert(m.dom.adminGrid === 0 && m.dom.adminWait === 0, 'DOM do Admin com dados');
        assert(m.confirmedSnapshot, 'snapshot confirmado sobreviveu ao logout');
        assert(m.staffKeys.length === 0, 'cache local: ' + m.staffKeys.join(','));
        assert(m.channels === 0 && !m.pendingMarker, 'canal/marcador');
        assert(m.toasts.length === 0, 'mensagens: ' + m.toasts.join(' | '));
        assert(m.callsAfterLogout === 0, `${m.callsAfterLogout} chamadas originadas por callbacks antigos`);
    }
    test('N122-01', 'Logout durante gravação recusada: a recusa tardia não restaura dados', async (m) => { await logoutDuring(m, { reject: true }); },
        { stb: 'STB-122', objetivo: 'Recusa tardia executava restoreConfirmedSessions().', preparacao: 'gravação com 300 ms e recusa 23505.', cenario: 'mover → logout aos 100 ms.', esperado: 'memória, DOM, snapshot, storage, canais limpos; 0 chamadas novas.', limitacoes: '' });
    test('N122-02', 'Logout durante gravação confirmada', async (m) => { await logoutDuring(m, {}); },
        { stb: 'STB-122', objetivo: '', preparacao: 'gravação com 300 ms.', cenario: 'mover → logout.', esperado: 'idem.', limitacoes: 'O servidor aplica a gravação.' });
    test('N122-03', 'Logout durante gravação com resultado desconhecido: nenhuma verificação/cerca da sessão antiga', async (m) => { await logoutDuring(m, { hang: true }); },
        { stb: 'STB-122/STB-121', objetivo: '', preparacao: 'gravação presa; timeout 400 ms.', cenario: 'mover → logout.', esperado: 'sem leituras/cerca após o logout.', limitacoes: '' });

    test('N122-04', 'Logout com reordenação enfileirada: a reordenação pendente não é gravada', async (m) => {
        seed({ waitlist: 6 }); await login('admin');
        mock.latencyFn = (op) => (isQueuePosWrite(op) ? 300 : 0);
        H.reorderViaCallbacks(0, 3);          // em voo
        await wait(30);
        H.reorderViaCallbacks(4, 0);          // enfileirada (coalescida)
        const before = JSON.stringify(mock.db.sessions.filter(s => s.status === 'waitlist').map(s => [s.id, s.queue_position]).sort());
        await wait(20);
        logout();
        const i0 = mock.log.length;
        await wait(900); mock.latencyFn = null;
        m.writesAfterLogout = writesSince(i0).length;
        m.memory = state.waitlist.length;
        m.staffKeys = staffKeys();
        m.firstBatchMayApply = before !== JSON.stringify(mock.db.sessions.filter(s => s.status === 'waitlist').map(s => [s.id, s.queue_position]).sort());
        assert(m.writesAfterLogout === 0, `${m.writesAfterLogout} gravações da reordenação enfileirada saíram após o logout`);
        assert(m.memory === 0 && m.staffKeys.length === 0, 'estado/cache após logout');
    }, { stb: 'STB-122/STB-113', objetivo: '', preparacao: 'gravações de posição com 300 ms.', cenario: 'reordenar (em voo) → reordenar de novo (enfileirada) → logout.', esperado: 'nenhuma gravação nova depois do logout.', limitacoes: 'O lote já enviado pode ser aplicado no servidor (registrado).' });

    async function switchToPublic(m, role) {
        seed({ waitlist: 4, bookings: 3, members: 20 }); await loginRole(role, role === 'esportes' ? 'admin' : 'home');
        await loginRole('publico');
        await wait(600); flushRender();
        const pub = document.getElementById('public-waitlist').textContent + document.getElementById('public-grid').textContent;
        m.user = currentUser; m.staffKeys = staffKeys();
        m.titlesInDom = /\b10\d\d\b/.test(document.body.innerHTML.replace(/<script[\s\S]*?<\/script>/g, '')) && /title_snapshot|1000|1001/.test(document.getElementById('admin-grid').innerHTML);
        m.waitlistPublicShape = state.waitlist.every(w => /jogador/.test((w.players || [])[0] || ''));
        m.membersInState = Object.keys(state.members).length;
        m.adminDom = document.getElementById('admin-grid').innerHTML.length + document.getElementById('admin-waitlist').innerHTML.length;
        m.channels = mock.activeChannels().length;
        m.publicHasData = /jogador/.test(pub);
        assert(m.user === 'publico' && m.staffKeys.length === 0, 'cache de staff no perfil Público');
        assert(m.waitlistPublicShape && m.membersInState === 0 && m.adminDom === 0, 'dados privados expostos ao Público');
        assert(m.channels === 0, 'canal autenticado no Público');
    }
    test('N122-05', 'Troca Esportes → Público: só dados redigidos', async (m) => { await switchToPublic(m, 'esportes'); },
        { stb: 'STB-122', objetivo: '', preparacao: '', cenario: 'login Esportes → logout → Público.', esperado: 'sem sócios/títulos/cache/canal.', limitacoes: '' });
    test('N122-06', 'Troca Diretora → Público: só dados redigidos', async (m) => { await switchToPublic(m, 'diretora'); },
        { stb: 'STB-122', objetivo: '', preparacao: '', cenario: 'login Diretora → logout → Público.', esperado: 'idem.', limitacoes: '' });

    test('N122-07', 'Novo login com resposta pendente da sessão anterior: a resposta antiga não afeta a sessão nova', async (m) => {
        seed({ waitlist: 4, bookings: 5 }); await login('admin');
        const t = state.waitlist[0];
        mock.latencyFn = (op) => (op.write && op.table === 'sessions' ? 700 : 0);
        mock.addFault({ match: isUpdateOf(t.id), type: 'reject', code: '23505' });
        activeMoveId = t.id; const p = moveToCourt('Quadra Rápida');
        await wait(80);
        logout(); await wait(30);
        mock.latencyFn = (op) => (op.write && op.table === 'sessions' ? 700 : 0);
        await loginRole('esportes', 'admin');
        mock.db.sessions.find(s => s.status === 'waitlist' && s.id !== t.id).observation = 'sessao-nova';
        await requestSync('sessions', { delay: 0 });
        const toasts = spy(); const i0 = mock.log.length;
        await p; await wait(400); mock.latencyFn = null;
        toasts.restore();
        m.toastsFromOld = toasts.slice();
        m.readsAfterOld = readsSince(i0).length;
        m.newSessionData = state.waitlist.some(w => w.observation === 'sessao-nova');
        m.stateEqDb = JSON.stringify(ids(state.waitlist)) === JSON.stringify(dbOrder());
        assert(m.toastsFromOld.length === 0, 'mensagens da sessão anterior: ' + m.toastsFromOld.join(' | '));
        assert(m.readsAfterOld === 0, 'callback antigo disparou consultas na sessão nova');
        assert(m.newSessionData && m.stateEqDb, 'estado da sessão nova alterado pela resposta antiga');
    }, { stb: 'STB-122', objetivo: '', preparacao: 'gravação recusada com 700 ms.', cenario: 'mover → logout → novo login → resposta antiga chega.', esperado: 'sem efeito na sessão nova.', limitacoes: '' });

    // =====================================================================
    // STB-123 — polling público
    // =====================================================================
    const isPublicCourts = (op) => op.table === 'v_public_courts';
    test('N123-01', 'Polling público: sem consultas sobrepostas; resposta mais antiga não vence', async (m) => {
        seed({ waitlist: 3, bookings: 2 }); await loginRole('publico');
        const g = mock.addGate(isPublicCourts);
        loadPublicState();
        await until(() => g.hit, 2000);
        const i0 = mock.log.length;
        loadPublicState(); loadPublicState({ fromTimer: true });
        await wait(100);
        m.overlapping = mock.log.slice(i0).filter(isPublicCourts).length;
        mock.db.sessions.find(s => s.status === 'court').status = 'history'; // muda depois do retrato
        g.release(); await wait(400);
        m.bookingsAfter = state.bookings.length;
        m.dbCourts = mock.sessionsByStatus('court').length;
        assert(m.overlapping === 0, `${m.overlapping} consultas públicas sobrepostas`);
        assert(m.bookingsAfter === m.dbCourts, 'a resposta antiga ficou na tela (pedido explícito não reexecutado)');
    }, { stb: 'STB-123', objetivo: '', preparacao: 'portão na view pública.', cenario: '1ª consulta suspensa → 2 pedidos → banco muda → liberar.', esperado: '0 sobrepostas; termina com o dado novo.', limitacoes: '' });

    test('N123-02', 'Público → Esportes durante consulta: resposta pública não sobrescreve o staff', async (m) => {
        seed({ waitlist: 3, bookings: 2 }); await loginRole('publico');
        const g = mock.addGate(isPublicCourts);
        loadPublicState(); await until(() => g.hit, 2000);
        await loginRole('esportes', 'admin');
        g.release(); await wait(400); flushRender();
        m.staffShape = state.waitlist.every(w => !/jogador/.test((w.players || [])[0] || '') && (w.players || []).length > 0);
        m.titles = state.waitlist.every(w => (w.titles || []).length > 0);
        assert(m.staffShape && m.titles, 'dados reduzidos do Público aplicados na sessão Esportes');
    }, { stb: 'STB-123', objetivo: '', preparacao: '', cenario: '', esperado: '', limitacoes: '' });

    test('N123-03', 'Esportes → Público durante consulta autenticada', async (m) => {
        seed({ waitlist: 3, bookings: 2 }); await login('admin');
        const g = mock.addGate(isActiveRead);
        requestSync('sessions', { delay: 0 }); await until(() => g.hit, 2000);
        await loginRole('publico');
        g.release(); await wait(500); flushRender();
        m.publicShape = state.waitlist.every(w => /jogador/.test((w.players || [])[0] || ''));
        m.staffKeys = staffKeys();
        assert(m.publicShape && m.staffKeys.length === 0, 'resposta autenticada aplicada no Público');
    }, { stb: 'STB-123/STB-122', objetivo: '', preparacao: '', cenario: '', esperado: '', limitacoes: '' });

    test('N123-04', 'Polling interrompido durante resposta pendente: a resposta é descartada', async (m) => {
        seed({ waitlist: 3, bookings: 2 }); await loginRole('publico');
        const g = mock.addGate(isPublicCourts);
        loadPublicState(); await until(() => g.hit, 2000);
        const before = JSON.stringify(state.bookings);
        mock.db.sessions.find(s => s.status === 'court').status = 'history';
        stopPublicPolling();
        g.release(); await wait(300);
        m.unchanged = JSON.stringify(state.bookings) === before;
        const P = G('_publicPoll'); m.discarded = P ? P.stats.discarded : null;
        assert(m.unchanged, 'resposta aplicada depois de parar o polling');
    }, { stb: 'STB-123', objetivo: '', preparacao: '', cenario: '', esperado: '', limitacoes: '' });

    test('N123-05', 'Falha seguida de nova consulta: retomada segura', async (m) => {
        seed({ waitlist: 3, bookings: 2 }); await loginRole('publico');
        mock.addFault({ match: isPublicCourts, type: 'reject', code: '500' });
        await loadPublicState();
        m.offline = document.getElementById('conn-label') ? document.getElementById('conn-label').innerText : null;
        mock.db.sessions.find(s => s.status === 'court').observation = 'apos-falha';
        await loadPublicState();
        m.recovered = state.bookings.some(b => b.observation === 'apos-falha');
        assert(m.recovered, 'não retomou após a falha');
    }, { stb: 'STB-123', objetivo: '', preparacao: '', cenario: '', esperado: '', limitacoes: '' });

    test('N123-06', 'Inicialização repetida do polling: um único intervalo', async (m) => {
        seed({ waitlist: 2 }); await loginRole('publico');
        const iv0 = window.__timers.intervals.size;
        for (let i = 0; i < 10; i++) startPublicPolling();
        await wait(200);
        m.intervalDelta = window.__timers.intervals.size - iv0;
        assert(m.intervalDelta <= 0, `${m.intervalDelta} intervalos a mais`);
    }, { stb: 'STB-123', objetivo: '', preparacao: '', cenario: '10× startPublicPolling().', esperado: 'nenhum intervalo extra.', limitacoes: '' });

    // =====================================================================
    // STB-124 — isolamento de rede (camada de página; a camada do navegador é
    // comprovada pelo runner antes da suíte — ver net-selftest.html)
    // =====================================================================
    test('N124-01', 'Negação por padrão na página: fetch (string/URL/Request), XHR, WebSocket, EventSource, beacon, elemento, domínio fictício', async (m) => {
        const tries = {};
        const fx = async (label, input) => { try { await fetch(input); tries[label] = 'PASSOU (falha!)'; } catch (e) { tries[label] = 'bloqueado'; } };
        await fx('fetch-string', 'https://api.dominio-ficticio-stb124.invalid/x');
        await fx('fetch-URL', new URL('http://192.0.2.10/teste'));
        await fx('fetch-Request', new Request('https://outro-ficticio-stb124.invalid/y'));
        await fx('padrao-supabase-ficticio', 'https://projeto-ficticio.supabase.invalid/rest/v1/sessions'); // nunca um domínio real do Supabase
        await fx('relogio-externo', 'https://timeapi.io/api/Time/current/zone?timeZone=UTC');
        try { const x = new XMLHttpRequest(); x.open('GET', 'https://xhr-ficticio-stb124.invalid/'); x.send(); tries.xhr = 'PASSOU (falha!)'; } catch (e) { tries.xhr = 'bloqueado'; }
        try { new WebSocket('wss://ws-ficticio-stb124.invalid/socket'); tries.websocket = 'PASSOU (falha!)'; } catch (e) { tries.websocket = 'bloqueado'; }
        try { new EventSource('https://sse-ficticio-stb124.invalid/'); tries.eventsource = 'PASSOU (falha!)'; } catch (e) { tries.eventsource = 'bloqueado'; }
        tries.beacon = navigator.sendBeacon('https://beacon-ficticio-stb124.invalid/', 'x') ? 'PASSOU (falha!)' : 'bloqueado';
        const img = document.createElement('img'); img.src = 'https://img-ficticio-stb124.invalid/a.png'; document.body.appendChild(img); await wait(50); img.remove();
        let local = false; try { local = (await fetch('/index.html', { cache: 'no-store' })).ok; } catch (e) {}
        m.tries = tries; m.localAllowed = local;
        m.loggedKinds = [...new Set((window.__netLog || { blocked: [] }).blocked.map(b => b.kind))];
        m.protections = (window.__netLog || {}).protections || [];
        m.runnerNetworkLayer = window.__runnerNet || null;
        const leaked = Object.entries(tries).filter(([, v]) => v !== 'bloqueado').map(([k]) => k);
        assert(leaked.length === 0, 'escaparam: ' + leaked.join(','));
        assert(m.localAllowed, 'acesso local autorizado foi bloqueado');
        assert(m.loggedKinds.includes('elemento:img'), 'carregamento de recurso externo não registrado');
    }, { stb: 'STB-124', objetivo: 'Política de negação por padrão (não depende de lista de domínios).', preparacao: 'guard.js carregado antes de tudo.', cenario: 'tentativas a destinos fictícios/não resolvíveis e a um padrão tipo Supabase (sem rede: o guard recusa antes).', esperado: 'todas bloqueadas e registradas; /index.html local permitido.', limitacoes: 'O bloqueio de elementos (img/script/css) e redirecionamentos é feito pela camada CDP do runner; aqui só é registrado.' });

    test('N124-02', 'Redirecionamento local → destino não permitido é bloqueado (camada do navegador)', async (m) => {
        m.runnerNetworkLayer = window.__runnerNet || null;
        if (!window.__runnerNet) throw new Error('requer o runner (run-suite.mjs) — camada de rede do navegador ausente');
        let outcome;
        try { const r = await fetch('/__stb124/redirect?to=' + encodeURIComponent('http://redirect-destino-stb124.invalid/segredo')); outcome = 'resposta ' + r.status; } catch (e) { outcome = 'bloqueado'; }
        m.outcome = outcome;
        assert(outcome === 'bloqueado', 'o redirecionamento chegou ao destino: ' + outcome);
    }, { stb: 'STB-124', objetivo: '', preparacao: 'rota local /__stb124/redirect (servidor do runner) → 302 para .invalid.', cenario: 'fetch local que redireciona.', esperado: 'bloqueado pela interceptação CDP.', limitacoes: 'Só roda pelo runner.' });

    // =====================================================================
    // STB-125 — movimentação da reserva correta entre quadras
    // =====================================================================
    // Inicia um arraste "de quadra" pelo MESMO caminho do SortableJS: onStart
    // da instância de origem; o drop chega pelo onAdd da instância de destino.
    function startCourtDrag(court) {
        const z = zone(court); const item = z.firstElementChild;
        inst(z).options.onStart({ item, from: z, oldIndex: 0 });
        return { z, item };
    }
    async function dropCourt(ctx, destCourt) {
        const zd = zone(destCourt);
        const p = inst(zd).options.onAdd({ item: ctx.item, from: ctx.z, to: zd });
        inst(ctx.z) && inst(ctx.z).options.onEnd && inst(ctx.z).options.onEnd({ item: ctx.item, from: ctx.z, to: zd });
        if (!inst(ctx.z)) endDrag('drop');
        await p;
    }
    async function courtReplaceScenario(m, externalFn) {
        seed({ waitlist: 2, bookings: 3 }); await login('admin');
        const a = state.bookings.find(b => b.court === 'Quadra 1');
        const toasts = spy(); const w0 = mock.log.length;
        const ctx = startCourtDrag('Quadra 1');
        const extra = await externalFn(a.id);
        await wait(400); // sincronização aplicada durante o arraste
        await dropCourt(ctx, 'Quadra 5'); // Quadra 5: livre
        await settle(400);
        toasts.restore();
        m.toasts = toasts.slice();
        m.moveWrites = writesSince(w0).filter(o => o.table === 'sessions' && o.action === 'update' && o.payload && 'court_id' in o.payload).length;
        m.q5 = mock.db.sessions.filter(s => s.status === 'court' && s.court_id === fid('c', 5)).map(s => s.id);
        m.aStatus = dbRow(a.id) ? dbRow(a.id).status : '(excluída)';
        return { a, extra };
    }
    test('N125-01', 'Reserva substituída por outra durante o arraste: o grupo novo NÃO é movido', async (m) => {
        const { extra } = await courtReplaceScenario(m, async (id) => { await ext.toHistory(id); return ext.newBooking(1, 1); });
        m.newOnQ1 = (dbRow(extra) || {}).court_id === fid('c', 1);
        assert(m.moveWrites === 0 && m.q5.length === 0, 'outra reserva foi movida para a Quadra 5');
        assert(m.newOnQ1, 'a reserva nova saiu da Quadra 1');
        assert(m.toasts.some(x => /mudou em outro computador/.test(x)), 'sem aviso');
    }, { stb: 'STB-125', objetivo: '', preparacao: '', cenario: 'arrastar a reserva A da Quadra 1; outro computador encerra A e coloca C na Quadra 1; soltar na Quadra 5.', esperado: 'nada movido; C continua na Quadra 1.', limitacoes: 'Arraste pelos callbacks do SortableJS.' });
    test('N125-02', 'Reserva encerrada durante o arraste', async (m) => {
        await courtReplaceScenario(m, (id) => ext.toHistory(id));
        assert(m.moveWrites === 0 && m.q5.length === 0 && m.aStatus === 'history', JSON.stringify({ w: m.moveWrites, q5: m.q5, a: m.aStatus }));
    }, { stb: 'STB-125', objetivo: '', preparacao: '', cenario: '', esperado: '', limitacoes: '' });
    test('N125-03', 'Reserva excluída durante o arraste', async (m) => {
        await courtReplaceScenario(m, (id) => ext.remove(id));
        assert(m.moveWrites === 0 && m.q5.length === 0 && m.aStatus === '(excluída)', JSON.stringify({ w: m.moveWrites, q5: m.q5, a: m.aStatus }));
    }, { stb: 'STB-125', objetivo: '', preparacao: '', cenario: '', esperado: '', limitacoes: '' });
    test('N125-04', 'Quadra de destino ocupada por outro computador durante o arraste: nada é trocado', async (m) => {
        seed({ waitlist: 2, bookings: 3 }); await login('admin');
        const a = state.bookings.find(b => b.court === 'Quadra 1');
        const toasts = spy(); const w0 = mock.log.length;
        const ctx = startCourtDrag('Quadra 1');
        const d = ext.newBooking(2, 5); await wait(400);
        await dropCourt(ctx, 'Quadra 5'); await settle(400);
        toasts.restore();
        m.moveWrites = writesSince(w0).filter(o => o.action === 'update' && o.payload && 'court_id' in o.payload).length;
        m.aCourt = dbRow(a.id).court_id === fid('c', 1); m.dCourt = dbRow(d).court_id === fid('c', 5);
        m.toasts = toasts.slice();
        assert(m.moveWrites === 0 && m.aCourt && m.dCourt, 'troca indevida com a reserva nova do destino');
    }, { stb: 'STB-125', objetivo: '', preparacao: '', cenario: '', esperado: '', limitacoes: '' });
    test('N125-05', 'Drop com identificador desatualizado (cartão de outro grupo)', async (m) => {
        seed({ waitlist: 4, bookings: 3 }); await login('admin');
        const el = document.getElementById('admin-waitlist');
        const first = el.children[0], second = el.children[1];
        inst(el).options.onStart({ item: first, from: el, oldIndex: 0 });
        const w0 = mock.log.length;
        await handleDropOnCourt('Quadra 6', { item: second, from: el, to: zone('Quadra 6') });
        endDrag('drop'); await settle(300);
        m.writes = writesSince(w0).length;
        assert(m.writes === 0, 'grupo diferente do arrastado foi movido');
    }, { stb: 'STB-125', objetivo: '', preparacao: '', cenario: 'onStart com o grupo 1; drop chega com o cartão do grupo 2.', esperado: 'nada gravado.', limitacoes: '' });
    test('N125-06', 'Drops válidos entre quadras (mover para livre e trocar ocupadas)', async (m) => {
        seed({ waitlist: 2, bookings: 3 }); await login('admin');
        const a = state.bookings.find(b => b.court === 'Quadra 1').id, b2 = state.bookings.find(b => b.court === 'Quadra 2').id;
        let ctx = startCourtDrag('Quadra 1'); await dropCourt(ctx, 'Quadra 5'); await settle(400);
        m.moved = dbRow(a).court_id === fid('c', 5);
        ctx = startCourtDrag('Quadra 5'); await dropCourt(ctx, 'Quadra 2'); await settle(500);
        m.swapped = dbRow(a).court_id === fid('c', 2) && dbRow(b2).court_id === fid('c', 5);
        m.stateOk = where(a).courtName === 'Quadra 2' && where(b2).courtName === 'Quadra 5';
        assert(m.moved && m.swapped && m.stateOk, JSON.stringify(m));
    }, { stb: 'STB-125', objetivo: 'Fluxo válido preservado.', preparacao: '', cenario: '', esperado: '', limitacoes: 'Troca ainda em 3 transações (ETAPA 01b).' });
    test('N125-07', 'Mudança entre a validação do drop e a gravação: precondição no servidor impede mover silenciosamente', async (m) => {
        seed({ waitlist: 2, bookings: 3 }); await login('admin');
        const a = state.bookings.find(b => b.court === 'Quadra 1').id;
        const g = mock.addGate(isUpdateOf(a));
        const toasts = spy();
        const ctx = startCourtDrag('Quadra 1');
        const p = dropCourt(ctx, 'Quadra 5');
        await until(() => g.hit, 2000);
        await ext.toHistory(a); // outro computador encerra antes de a gravação executar
        g.release(); await p; await settle(400);
        toasts.restore();
        m.aStatus = dbRow(a).status; m.aCourt = dbRow(a).court_id; m.toasts = toasts.slice();
        assert(m.aStatus === 'history', 'a gravação passou por cima do encerramento');
        assert(!m.toasts.some(x => /Jogo movido/.test(x)), 'sucesso anunciado');
    }, { stb: 'STB-125/STB-120', objetivo: '', preparacao: '', cenario: '', esperado: '', limitacoes: '' });

    // =====================================================================
    // STB-126 — travamento após interrupção do arraste
    // =====================================================================
    const lockState = () => ({ active: dndState.active, sortableActive: !!window.__SortableOriginal.active, bodyClass: document.body.classList.contains('dragging-active'), scrollRaf: !!dndState.scrollRaf, watchdog: !!dndState.watchdog, dragOverZones: document.querySelectorAll('.court-drop-zone.drag-over').length });
    test('N126-01', 'pointercancel: cancela no modo toque; ignorado no DnD nativo (que termina normalmente)', async (m) => {
        seed({ waitlist: 5 }); await login('admin');
        const el = document.getElementById('admin-waitlist');
        const w0 = mock.log.length;
        // modo fallback (toque/ponteiro)
        inst(el).options.onStart({ item: el.children[1], from: el, oldIndex: 1, originalEvent: new PointerEvent('pointerdown') });
        window.dispatchEvent(new PointerEvent('pointercancel'));
        await wait(50);
        m.afterFallbackCancel = lockState();
        // DnD nativo real: o navegador dispara pointercancel ao começar o arraste
        const ctx = await H.dragStart(el.children[0]);
        window.dispatchEvent(new PointerEvent('pointercancel'));
        await wait(50);
        m.nativeStillActive = dndState.active;
        await H.dragCancel(ctx); await settle(200);
        m.afterNativeEnd = lockState();
        m.writes = writesSince(w0).length;
        assert(!m.afterFallbackCancel.active && !m.afterFallbackCancel.bodyClass, 'pointercancel não liberou a trava no modo toque');
        assert(m.nativeStillActive === true, 'pointercancel cancelou o arraste nativo (todo arraste com mouse morreria)');
        assert(!m.afterNativeEnd.active && !m.afterNativeEnd.sortableActive, 'trava após dragend');
        assert(m.writes === 0, 'gesto cancelado gravou');
    }, { stb: 'STB-126', objetivo: '', preparacao: '', cenario: '', esperado: '', limitacoes: 'Toque real não testado (evento sintético).' });

    async function interruptScenario(m, action) {
        seed({ waitlist: 5, bookings: 2 }); await login('admin');
        const el = document.getElementById('admin-waitlist');
        const before = ids(state.waitlist); const w0 = mock.log.length;
        await H.dragStart(el.children[1]);
        m.during = lockState();
        await action();
        await wait(800); flushRender();
        m.after = lockState(); m.live = live(); m.writes = writesSince(w0).length;
        m.orderUnchanged = JSON.stringify(before) === JSON.stringify(ids(state.waitlist));
        assert(m.during.sortableActive && m.during.active, 'arraste sintético não iniciou');
        assert(!m.after.active && !m.after.sortableActive && !m.after.bodyClass && !m.after.scrollRaf && !m.after.watchdog && m.after.dragOverZones === 0, 'resíduos: ' + JSON.stringify(m.after));
        assert(m.writes === 0 && m.orderUnchanged, 'gesto interrompido alterou dados');
    }
    test('N126-02', 'Admin → Início durante arraste (Sortable.active ainda definido)', async (m) => {
        await interruptScenario(m, async () => { switchView('home'); });
        assert(m.live === 0, `${m.live} instâncias com o Admin oculto`);
    }, { stb: 'STB-126', objetivo: '', preparacao: '', cenario: '', esperado: '', limitacoes: '' });
    test('N126-03', 'Admin → Público durante arraste', async (m) => { await interruptScenario(m, async () => { switchView('public'); }); },
        { stb: 'STB-126', objetivo: '', preparacao: '', cenario: '', esperado: '', limitacoes: '' });
    test('N126-04', 'Perda de visibilidade durante arraste', async (m) => {
        await interruptScenario(m, async () => {
            Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
            document.dispatchEvent(new Event('visibilitychange'));
            await wait(30);
            delete document.visibilityState;
        });
    }, { stb: 'STB-126', objetivo: '', preparacao: '', cenario: '', esperado: '', limitacoes: 'visibilityState simulado.' });
    test('N126-05', 'Gesto interrompido sem nenhum evento (Sortable.active definido): watchdog por inatividade cancela', async (m) => {
        setG('DND_IDLE_CANCEL_MS', 1500);
        await interruptScenario(m, async () => { await wait(2800); });
    }, { stb: 'STB-126', objetivo: '', preparacao: 'DND_IDLE_CANCEL_MS = 1,5 s (padrão 20 s).', cenario: 'iniciar arraste e não enviar mais nada.', esperado: 'cancelado pelo watchdog.', limitacoes: '' });
    test('N126-06', 'Retorno ao Admin e novo arraste após cancelamento: funciona e grava', async (m) => {
        seed({ waitlist: 6 }); await login('admin');
        let el = document.getElementById('admin-waitlist');
        await H.dragStart(el.children[1]);
        switchView('home'); await wait(800);
        switchView('admin'); await wait(800); flushRender();
        el = document.getElementById('admin-waitlist');
        m.liveBack = live(); m.domEqState = JSON.stringify(H.queueDomIds()) === JSON.stringify(ids(state.waitlist));
        const item = el.children[0]; const movedId = item.getAttribute('data-id');
        const ctx = await H.dragStart(item);
        await H.dragOver(ctx, el.children[3], 0.85);
        await H.dragDrop(ctx, el.children[3]); await settle(400);
        m.newIndexState = ids(state.waitlist).indexOf(movedId); m.newIndexDb = dbOrder().indexOf(movedId);
        assert(m.liveBack === 9 && m.domEqState, 'Admin não foi reconstruído após o cancelamento');
        assert(m.newIndexState > 0 && m.newIndexState === m.newIndexDb, 'novo arraste não funcionou');
    }, { stb: 'STB-126', objetivo: '', preparacao: '', cenario: '', esperado: '', limitacoes: '' });
    test('N126-07', 'Cancelamentos repetidos (30×): sem vazamento de listeners, instâncias, rAF ou intervalos', async (m) => {
        seed({ waitlist: 6 }); await login('admin');
        const l0 = window.__listeners.added - window.__listeners.removed, live0 = live(), iv0 = window.__timers.intervals.size;
        for (let i = 0; i < 30; i++) {
            const el = document.getElementById('admin-waitlist');
            await H.dragStart(el.children[i % 5]);
            if (i % 3 === 0) { switchView('home'); await wait(350); switchView('admin'); await wait(400); }
            else cancelActiveDrag('teste');
            flushRender();
        }
        await wait(500); flushRender();
        m.listenersNetDelta = (window.__listeners.added - window.__listeners.removed) - l0;
        m.liveDelta = live() - live0; m.rafs = window.__timers.rafs.size; m.intervalDelta = window.__timers.intervals.size - iv0;
        m.cancels = dndState.cancels; m.lock = lockState();
        assert(m.liveDelta === 0, `${m.liveDelta} instâncias a mais`);
        assert(m.intervalDelta <= 0 && !m.lock.active && !m.lock.watchdog, 'intervalos/trava residuais');
        assert(m.listenersNetDelta < 60, `listeners cresceram ${m.listenersNetDelta}`);
    }, { stb: 'STB-126', objetivo: '', preparacao: '', cenario: '', esperado: '', limitacoes: 'listenersNetDelta inclui listeners legítimos dos nós recriados pelo render; o limite é folgado e o valor é registrado.' });

    test('N126-08', 'Render (ex.: evento Realtime) entre o pointerdown e o início do arraste não quebra o gesto (achado no P-01)', async (m) => {
        seed({ waitlist: 5, bookings: 3 }); await login('admin');
        const el = document.getElementById('admin-waitlist');
        const item = el.children[1];
        const e0 = window.__errors.length, live0 = live();
        const r = item.getBoundingClientRect(); const x = r.left + r.width / 2, y = r.top + r.height / 2;
        item.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, buttons: 1, pointerType: 'mouse', isPrimary: true }));
        m.gesturePendingAfterPointerdown = !!window.__SortableOriginal.dragged;
        state.waitlist[0].activity = 'MUDOU-PREPARO'; // campo exibido no cartão da fila
        flushRender();                          // o render que antes destruía as instâncias aqui
        m.itemStillConnected = item.isConnected;
        const dt = new DataTransfer();
        item.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, clientX: x, clientY: y, dataTransfer: dt }));
        await wait(80);
        m.dragStarted = dndState.active;
        item.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }));
        await wait(400); flushRender();
        m.errors = window.__errors.length - e0; m.uncaught = window.__errors.slice(e0).map(e => e.msg);
        m.renderApplied = document.getElementById('admin-waitlist').textContent.includes('MUDOU-PREPARO');
        m.liveDelta = live() - live0; m.lock = dndState.active;
        assert(m.errors === 0, 'exceções: ' + m.uncaught.join(' | '));
        assert(m.itemStillConnected && m.dragStarted, 'o render no preparo destruiu o gesto');
        assert(m.renderApplied && !m.lock && m.liveDelta === 0, 'render adiado não foi aplicado depois / trava / instâncias');
    }, { stb: 'STB-126 (novo: STB-131)', objetivo: 'Render na janela de preparação do gesto.', preparacao: '', cenario: 'pointerdown → render → dragstart → dragend.', esperado: 'sem exceção; gesto inicia; render adiado aplicado depois.', limitacoes: 'Eventos sintéticos.' });

    // =====================================================================
    // Validação integrada e desempenho (§12)
    // =====================================================================
    test('P-01', 'Sessão prolongada simulada (~90 s): rajadas, reconexões, arrastes cancelados, reordenações, troca de abas', async (m) => {
        seed({ waitlist: 10, bookings: 5 }); await login('admin');
        state.history = H.syntheticHistory(5000);
        const h0 = await preciseHeapMB();
        const t0 = performance.now(), r0 = mock.stats.reads, w0 = mock.stats.writes, e0 = window.__errors.length, l0 = window.__listeners.added - window.__listeners.removed;
        const renderSamples = [];
        let cycles = 0;
        while (performance.now() - t0 < 90000) {
            cycles++;
            for (let i = 0; i < 10; i++) { await mock.externalWrite(db => { db.sessions.find(s => s.status === 'waitlist').observation = 'p-' + cycles + '-' + i; return ['sessions']; }); await wait(5); }
            if (cycles % 3 === 0) { mock.emitStatus('CHANNEL_ERROR', new Error('mock')); }
            const el = document.getElementById('admin-waitlist');
            if (el && el.children.length > 3 && state.currentView === 'admin') {
                await H.dragStart(el.children[cycles % 3]); cancelActiveDrag('p01'); flushRender();
                H.reorderViaCallbacks(cycles % 5, (cycles + 2) % 5);
            }
            if (cycles % 4 === 0) { switchView('home'); await wait(300); switchView('admin'); await wait(300); }
            const a = performance.now(); renderAdmin(); renderSamples.push(performance.now() - a);
            await wait(600);
        }
        await settle(800); await wait(3500); await settle(400);
        const h1 = await preciseHeapMB();
        Object.assign(m, {
            durationS: Math.round((performance.now() - t0) / 1000), cycles,
            heapBeforeMB: h0, heapAfterMB: h1, heapMethod: window.gc ? 'gc() explícito' : 'pressão de alocação', mockLogEntries: mock.log.length, reads: mock.stats.reads - r0, writes: mock.stats.writes - w0,
            errors: window.__errors.length - e0, channels: mock.activeChannels().length, liveSortables: live(),
            listenersNetDelta: (window.__listeners.added - window.__listeners.removed) - l0,
            rafs: window.__timers.rafs.size, intervals: window.__timers.intervals.size,
            renderAdminFirstMs: +(renderSamples.slice(0, 5).reduce((a, b) => a + b, 0) / Math.min(5, renderSamples.length)).toFixed(2),
            renderAdminLastMs: +(renderSamples.slice(-5).reduce((a, b) => a + b, 0) / Math.min(5, renderSamples.length)).toFixed(2),
            stateEqDb: JSON.stringify(ids(state.waitlist)) === JSON.stringify(dbOrder()),
            lastObservation: state.waitlist.some(w => /^p-/.test(w.observation || ''))
        });
        assert(m.errors === 0, `${m.errors} erros não tratados`);
        assert(m.channels === 1 && m.liveSortables <= 9, 'canais/instâncias acumulados');
        assert(m.stateEqDb, 'estado divergente do banco ao final');
    }, { stb: 'Fase E', objetivo: 'Estabilidade de sessão prolongada (curta).', preparacao: '5.000 registros de histórico sintético.', cenario: '90 s de atividade mista.', esperado: 'sem erros; 1 canal; ≤ 9 instâncias; estado = banco.', limitacoes: 'NÃO valida 12 horas; não extrapolar.' });

    // Incidente 04/12: estes clientes têm janelas JS próprias, mas são
    // iframes do mesmo Chrome, com banco e storage simulados/compartilhados.
    // Nenhuma recuperação, sessão ou chamada usa o Supabase do clube.
    for (const total of [2, 5, 10]) {
        test('INC04-' + total, 'Incidente 04/12: ' + total + ' clientes, reconexão, restauração por ID e fechamento', async (m) => {
            seed({ waitlist: 3, bookings: 1 });
            await login('admin');
            Object.defineProperty(document, 'hidden', { configurable: true, value: false });
            const clients = [];
            let display = null;
            for (let i = 1; i < total; i++) {
                const c = await spawnClient('inc' + total + '-' + i);
                Object.defineProperty(c.win.document, 'hidden', { configurable: true, value: false });
                if (i === 2) {
                    display = c;
                    c.win.loginAs('publico');
                    assert(await until(() => c.G('_publicPoll.applied') > 0, 5000), 'painel público não carregou');
                } else {
                    await loginClient(c);
                    clients.push(c);
                }
            }

            const before = state.waitlist[0].id;
            const archive = JSON.parse(JSON.stringify(dbRow(before)));
            const people = JSON.parse(JSON.stringify(mock.db.session_players.filter(p => p.session_id === before)));
            const oldCourt = state.bookings[0].id;
            assert(archive && people.length, 'fixture de recuperação incompleta');
            mock.realtimeDelay = 120000; // eventos não chegam durante a checagem
            await ext.remove(before);
            const fresh = ext.addWait(62);
            const windows = [window, ...clients.map(c => c.win), ...(display ? [display.win] : [])];
            assert(windows.length === total, 'nem todos os clientes foram iniciados');
            const refresh = () => windows.forEach(w => w.dispatchEvent(new w.Event('online')));
            const lists = () => [state, ...clients.map(c => c.state()), ...(display ? [display.state()] : [])]
                .map(s => (s.waitlist || []).map(x => x.id));
            refresh();
            assert(await until(() => lists().every(list => !list.includes(before) && list.includes(fresh)), 9000), 'pelo menos um painel ficou desatualizado na volta da rede');

            // Ensaio de restauração por ID no banco simulado; não é uma função
            // de recuperação do produto. Um jogo novo não pode ser substituído.
            await mock.externalWrite(db => {
                if (db.sessions.some(s => s.id === before)) throw Error('recuperação seria duplicada');
                db.sessions.push({ ...archive });
                db.session_players.push(...people.map(p => ({ ...p })));
                return ['sessions','session_players'];
            });
            refresh();
            assert(await until(() => lists().every(list => list.includes(fresh) && list.filter(id => id === before).length === 1), 9000), 'restauração não apareceu de forma consistente');
            assert(mock.db.session_players.filter(p => p.session_id === before).map(x => x.id).join() === people.map(x => x.id).join(), 'recuperação não preservou participantes por ID');
            if (display) assert(display.state().waitlist.every(row => !row.titles && row.players.every(p => /jogador/.test(p))), 'painel público não está redigido');

            const operators = [window, ...clients.map(c => c.win)];
            const setTime = (iso) => operators.forEach(w => w.eval('_anchorVerifiedAutomationClock(' + Date.parse(iso) + ')'));
            setTime('2026-11-23T00:59:00Z'); // 21:59 em São Paulo
            operators.forEach(w => w.closeAllActivities());
            assert(dbRow(before)?.status === 'waitlist' && dbRow(oldCourt)?.status === 'court', 'encerramento antecipado');
            const logFrom = mock.log.length;
            setTime('2026-11-23T01:00:01Z'); // 22:00 em São Paulo
            operators.forEach(w => w.closeAllActivities());
            if (display) display.win.closeAllActivities();
            assert(await until(() => dbRow(before)?.status === 'withdrawn' && dbRow(fresh)?.status === 'withdrawn'
                && dbRow(oldCourt)?.status === 'history', 9000), 'fechamento não convergiu no banco simulado');
            m.clients = total; m.operators = operators.length; m.publicDisplay = Boolean(display);
            m.overlapWrites = mock.log.slice(logFrom).filter(o => o.write && o.table === 'sessions').length;
            m.recoveredCount = mock.db.sessions.filter(s => s.id === before).length;
            m.recoveredPlayers = mock.db.session_players.filter(p => p.session_id === before).length;
            assert(m.recoveredCount === 1 && m.recoveredPlayers === people.length, 'encerramento duplicou ou perdeu o registro recuperado');
            assert(dbRow(oldCourt).history_date === '2026-11-22', 'encerramento arquivado no dia UTC errado');
        }, { stb: 'INC-2026-12-04', objetivo: 'Validar as duas mudanças juntas.', preparacao: 'Chrome isolado, registros fictícios.',
            cenario: 'Recepção/Esportes e, nos grupos de 5 e 10, painel público; perda de eventos, recuperação por ID e fechamento.',
            esperado: 'Clientes voltam ao mesmo estado sem sobreposição ou duplicação.',
            limitacoes: 'Iframes compartilham storage e Supabase simulado; não são computadores físicos nem validam recuperação em produção.' });
    }

})();
