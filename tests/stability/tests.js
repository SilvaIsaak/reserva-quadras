// Suíte de estabilidade (ETAPA 01a) — roda no harness, contra o Supabase
// SIMULADO de mock-supabase.js. Nenhum teste aqui fala com banco real.
//
// Uso (console do harness):  await runStabilitySuite()            // tudo
//                             await runStabilitySuite({ only: ['T05'] })
// Resultado também fica em window.__suite.
//
// Os testes verificam comportamento observável (DOM, `state`, banco simulado),
// então rodam tanto no código original (para registrar o "antes") quanto no
// corrigido.
(function () {
    const mock = window.__mockSupabase;
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    async function until(pred, timeout = 3000, step = 10) {
        const t0 = performance.now();
        while (performance.now() - t0 < timeout) { try { if (pred()) return true; } catch (e) {} await wait(step); }
        return false;
    }
    const clone = (v) => JSON.parse(JSON.stringify(v));
    const ids = (arr) => arr.map(x => String(x.id));
    const dupes = (arr) => { const s = new Set(), d = []; arr.forEach(x => { const k = String(x.id); if (s.has(k)) d.push(k); s.add(k); }); return d; };

    // Relógio congelado num DOMINGO 15:10: a grade fixa padrão deixa todas as
    // quadras livres no fim de semana, então a automação de aulas não mexe no
    // banco simulado no meio dos testes (determinismo).
    const FROZEN = new Date(2026, 10, 22, 15, 10, 0).getTime();
    function freezeTime() {
        _timeOffset = FROZEN - Date.now();
        const d = getTodayDate();
        storage.set('last_active_date', d);
        storage.set('last_reset_date', d);
        lastClosingDate = '';
    }

    // ------------------------------------------------------------ fixtures
    const COURTS = ["Quadra 1", "Quadra 2", "Quadra 3", "Quadra 4", "Quadra 5", "Quadra 6", "Quadra 7", "Quadra Rápida"];
    const NAMES = ['Ana', 'Bruno', 'Caio', 'Duda', 'Eva', 'Fábio', 'Gil', 'Hugo', 'Iris', 'Júlia'];
    const fid = (prefix, n) => `${prefix}000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

    function seed({ waitlist = 12, bookings = 5, members = 1400, todayHistory = 3 } = {}) {
        mock.reset();
        const db = mock.db;
        COURTS.forEach((name, i) => db.courts.push({ id: fid('c', i + 1), name, sort_order: i }));
        for (let i = 0; i < members; i++) {
            const id = fid('a', i + 1);
            db.members.push({ id, membership_number: String(2000 + i) });
            ['Sócio ' + i, 'Dependente ' + i, 'Convidado 1'].forEach((n, k) => db.member_names.push({ id: fid('b', i * 3 + k + 1), member_id: id, name: n }));
        }
        const today = getTodayDate().split('/').reverse().join('-');
        const addSession = (id, row, players) => {
            db.sessions.push({ ...row, id, repeat: false });
            players.forEach((p, k) => db.session_players.push({ id: fid('d', db.session_players.length + 1), session_id: id, name_snapshot: p, title_snapshot: String(1000 + k), member_id: null, position: k }));
        };
        for (let i = 0; i < bookings; i++) {
            addSession(fid('e', i + 1), { status: 'court', court_id: fid('c', i + 1), activity: 'Dupla', start_time: '14:0' + i, registration_time: '13:5' + i, registration_date: today }, [0, 1, 2, 3].map(k => `${NAMES[(i + k) % 10]} Q${i}`));
        }
        for (let i = 0; i < waitlist; i++) {
            addSession(fid('f', i + 1), { status: 'waitlist', activity: 'Dupla', registration_time: '14:' + String(10 + i).padStart(2, '0'), registration_date: today, queue_position: i }, [0, 1, 2, 3].map(k => `${NAMES[(i + k) % 10]} F${i}`));
        }
        for (let i = 0; i < todayHistory; i++) {
            addSession(fid('9', i + 1), { status: 'history', court_id: fid('c', 8), activity: 'Simples', start_time: '08:00', end_time: '09:00', history_date: today, weekday: 'domingo', play_duration_min: 60, wait_duration_min: 5, encerrado_por: 'admin' }, [`Hist ${i}A`, `Hist ${i}B`]);
        }
        mock.session = { user: { id: 'mock-user-esportes' } };
        db.profiles.push({ id: 'mock-user-esportes', role: 'esportes' });
    }

    function syntheticHistory(n) {
        const today = new Date(FROZEN);
        return Array.from({ length: n }, (_, i) => {
            const d = new Date(today); d.setDate(d.getDate() - (1 + (i % 60))); // nunca "hoje"
            return { id: 'h' + i, court: COURTS[i % 8], date: d.toLocaleDateString('pt-BR'), startTime: '08:00', endTime: '09:00', playDuration: 60, waitDuration: 10, activity: ['Dupla', 'Simples', 'AULA', 'Bate-bola'][i % 4], players: ['A' + i, 'B' + i, 'C' + i, 'D' + i], titles: ['1', '2', '3', '4'], registrationTime: '07:50' };
        });
    }

    async function login(view = 'admin') {
        if (currentUser) { logout(); await wait(50); }
        mock.session = { user: { id: 'mock-user-esportes' } }; // logout() encerrou a sessão simulada
        freezeTime();
        loginAs('esportes');
        const ok = await until(() => hasLoadedOnce && document.getElementById('sync-gate').classList.contains('hidden') && state.courts.length === COURTS.length, 5000);
        if (!ok) throw new Error('login no harness não completou');
        await wait(120);
        if (state.currentView !== view) switchView(view);
        await until(() => !document.getElementById(view + '-view').classList.contains('hidden'), 2000);
        await wait(500);
        flushRender();
    }

    // render() agenda via requestAnimationFrame; com o painel do navegador oculto
    // o rAF é estrangulado. flushRender executa o MESMO render() de forma
    // síncrona (troca temporária do rAF) — diferença metodológica registrada.
    function flushRender() {
        const raf = window.requestAnimationFrame;
        window.requestAnimationFrame = (cb) => { cb(performance.now()); return 0; };
        renderRequested = false; // um rAF real pendente deixaria render() sem efeito
        try { render(); } finally { window.requestAnimationFrame = raf; }
    }
    async function settle(ms = 250) {
        await wait(ms);
        await until(() => !syncBusy(), 4000);
        await wait(30);
        flushRender();
    }
    function syncBusy() {
        if (typeof _syncScheduler !== 'undefined') return _syncScheduler.running || _syncScheduler.pending.size > 0 || !!_syncScheduler.timer;
        return typeof _isLoadingState !== 'undefined' && _isLoadingState;
    }

    const live = () => window.__sc.created - window.__sc.destroyed;
    const queueDomIds = () => [...document.querySelectorAll('#admin-waitlist .queue-item')].map(n => n.getAttribute('data-id'));
    const dbQueueIds = () => mock.sessionsByStatus('waitlist').slice().sort((a, b) => (a.queue_position ?? 1e9) - (b.queue_position ?? 1e9)).map(s => s.id);
    function heapMB() { return performance.memory ? +(performance.memory.usedJSHeapSize / 1048576).toFixed(1) : null; }
    async function gcPressure() { let junk = []; for (let i = 0; i < 150; i++) junk.push(new Array(100000).fill(i)); junk = null; await wait(2500); }

    // --------------------------------------------- arraste nativo sintético
    // SortableJS 1.15 em desktop usa HTML5 DnD nativo. Disparamos a mesma
    // sequência de eventos que o navegador dispara (pointerdown → dragstart →
    // dragenter/dragover → drop → dragend). Não é um arraste "humano", mas passa
    // pelo código real do SortableJS e do app.
    const center = (el, fy = 0.5) => { const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height * fy }; };
    async function dragStart(itemEl) {
        const p = center(itemEl);
        itemEl.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, clientX: p.x, clientY: p.y, button: 0, buttons: 1, pointerType: 'mouse', isPrimary: true }));
        await wait(5);
        const dt = new DataTransfer();
        itemEl.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, clientX: p.x, clientY: p.y, dataTransfer: dt }));
        await wait(40);
        return { dt, itemEl };
    }
    async function dragOver(ctx, targetEl, fy = 0.85) {
        const p = center(targetEl, fy);
        targetEl.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, clientX: p.x, clientY: p.y, dataTransfer: ctx.dt }));
        targetEl.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, clientX: p.x, clientY: p.y, dataTransfer: ctx.dt }));
        await wait(220); // animation: 150 no SortableJS
    }
    async function dragDrop(ctx, targetEl) {
        const p = center(targetEl || ctx.itemEl);
        (targetEl || ctx.itemEl).dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, clientX: p.x, clientY: p.y, dataTransfer: ctx.dt }));
        ctx.itemEl.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, clientX: p.x, clientY: p.y, dataTransfer: ctx.dt }));
        await wait(60);
    }
    async function dragCancel(ctx) {
        ctx.itemEl.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: ctx.dt }));
        await wait(60);
    }

    // Reordenação pelo MESMO caminho que o SortableJS usa ao soltar: move o nó
    // no DOM e dispara os callbacks onStart/onEnd da instância real da fila.
    // Usado no teste de 500 reordenações (o arraste sintético completo leva
    // ~300 ms por movimento).
    function reorderViaCallbacks(from, to) {
        const el = document.getElementById('admin-waitlist');
        const inst = window.__SortableOriginal.get(el);
        if (!inst) throw new Error('fila sem instância Sortable');
        const kids = [...el.children];
        const node = kids[from];
        inst.options.onStart && inst.options.onStart({ item: node, from: el, oldIndex: from });
        node.remove();
        const ref = [...el.children][to] || null;
        el.insertBefore(node, ref);
        inst.options.onEnd && inst.options.onEnd({ item: node, from: el, to: el, oldIndex: from, newIndex: to });
    }

    // ------------------------------------------------------------ runner
    const T = [];
    const test = (id, name, fn, meta) => T.push({ id, name, fn, meta: meta || null });
    const assert = (cond, msg) => { if (!cond) throw new Error(msg); };

    // ============================================================ TESTES
    test('T01', '1.500 renderizações consecutivas (vazamento SortableJS, heap, renderAdmin)', async (m) => {
        seed(); await login('admin');
        state.history = syntheticHistory(10000);
        const s0 = { ...window.__sc }, l0 = { ...window.__listeners };
        await gcPressure(); await gcPressure(); const h0 = heapMB();
        const timeAdmin = (n) => { const a = performance.now(); for (let i = 0; i < n; i++) renderAdmin(); return (performance.now() - a) / n; };
        const first = timeAdmin(20);
        for (let i = 0; i < 1500; i++) flushRender();
        const last = timeAdmin(20);
        await gcPressure(); const h1 = heapMB();
        const s1 = { ...window.__sc }, l1 = { ...window.__listeners };
        const renders = 1500 + 40;
        const created = s1.created - s0.created, destroyed = s1.destroyed - s0.destroyed;
        Object.assign(m, {
            renders, sortableCreated: created, sortableDestroyed: destroyed,
            leakedPerRender: +((created - destroyed) / renders).toFixed(2), liveSortables: live(),
            heapBeforeMB: h0, heapAfterMB: h1, renderAdminFirstMs: +first.toFixed(2), renderAdminLastMs: +last.toFixed(2),
            listenersNetDelta: (l1.added - l1.removed) - (l0.added - l0.removed)
        });
        assert(created - destroyed <= 9, `instâncias vivas cresceram em ${created - destroyed}`);
        assert(last < first * 3 + 2, `renderAdmin degradou de ${first.toFixed(2)} para ${last.toFixed(2)} ms`);
    });

    test('T02', 'Uma instância por elemento e inicialização idempotente', async (m) => {
        seed(); await login('admin');
        const before = live();
        for (let i = 0; i < 10; i++) initSortable();
        const zones = [...document.querySelectorAll('.court-drop-zone')];
        const perZone = zones.map(z => (window.__SortableOriginal.get(z) ? 1 : 0));
        Object.assign(m, { liveBefore: before, liveAfter: live(), zones: zones.length, zonesWithInstance: perZone.reduce((a, b) => a + b, 0), waitlistHasInstance: !!window.__SortableOriginal.get(document.getElementById('admin-waitlist')) });
        assert(live() === before, `10 chamadas de initSortable mudaram as instâncias vivas de ${before} para ${live()}`);
        assert(m.zonesWithInstance === zones.length && m.waitlistHasInstance, 'nem todo elemento tem instância');
    });

    test('T03', 'Sem instâncias SortableJS com o Admin oculto', async (m) => {
        seed(); await login('admin');
        const inAdmin = live();
        switchView('home'); await wait(700); flushRender();
        const inHome = live();
        switchView('admin'); await wait(700); flushRender();
        Object.assign(m, { liveInAdmin: inAdmin, liveInHome: inHome, liveBackInAdmin: live() });
        assert(inHome === 0, `${inHome} instâncias vivas com o Admin oculto`);
        assert(live() === inAdmin, 'ao voltar ao Admin as instâncias não foram recriadas corretamente');
    });

    test('T04', '500 reordenações da fila (estado, DOM e banco simulado coerentes)', async (m) => {
        seed({ waitlist: 12 }); await login('admin');
        const n0 = state.waitlist.length;
        let errors = 0;
        for (let i = 0; i < 500; i++) {
            const from = (i * 7) % n0, to = (i * 3 + 1) % n0;
            try { reorderViaCallbacks(from, to); } catch (e) { errors++; }
            if (i % 25 === 0) await wait(5); // deixa ecos do Realtime simulado entrarem no meio
        }
        await settle(600);
        const st = ids(state.waitlist), dom = queueDomIds(), db = dbQueueIds();
        Object.assign(m, { reorders: 500, callbackErrors: errors, groupsBefore: n0, groupsState: st.length, groupsDom: dom.length, groupsDb: db.length, dupState: dupes(state.waitlist).length, stateEqDom: JSON.stringify(st) === JSON.stringify(dom), stateEqDb: JSON.stringify(st) === JSON.stringify(db), writes: mock.stats.writes });
        assert(errors === 0, `${errors} erros nos callbacks`);
        assert(st.length === n0 && db.length === n0 && dom.length === n0, 'grupos perdidos ou criados');
        assert(m.dupState === 0, 'IDs duplicados no estado');
        assert(m.stateEqDom && m.stateEqDb, 'ordem divergente entre estado, DOM e banco');
    });

    test('T05', 'Arraste durante renderização (nó e instância preservados; ordem persistida)', async (m) => {
        seed({ waitlist: 6 }); await login('admin');
        const el = document.getElementById('admin-waitlist');
        const item = el.children[0]; const movedId = item.getAttribute('data-id');
        const inst = window.__SortableOriginal.get(el);
        const ctx = await dragStart(item);
        m.dragStarted = !!window.__SortableOriginal.active;
        flushRender(); flushRender();
        m.nodeConnectedAfterRender = item.isConnected;
        m.sameInstance = window.__SortableOriginal.get(el) === inst;
        await dragOver(ctx, el.children[3], 0.85);
        await dragDrop(ctx, el.children[3]);
        await settle(400);
        const pos = ids(state.waitlist).indexOf(movedId);
        Object.assign(m, { finalIndexState: pos, finalIndexDb: dbQueueIds().indexOf(movedId), dragLockReleased: typeof dndState === 'undefined' ? null : !dndState.active, dupState: dupes(state.waitlist).length });
        assert(m.dragStarted, 'o arraste sintético não iniciou no SortableJS');
        assert(m.nodeConnectedAfterRender && m.sameInstance, 'render() destruiu o arraste em andamento');
        assert(pos > 0 && m.finalIndexDb === pos, `grupo não ficou na nova posição (estado ${pos}, banco ${m.finalIndexDb})`);
        assert(m.dupState === 0, 'duplicação');
    });

    test('T06', 'Arraste durante evento Realtime (grupo novo não some; grupo movido não ressuscita)', async (m) => {
        seed({ waitlist: 6 }); await login('admin');
        const el = document.getElementById('admin-waitlist');
        const item = el.children[0]; const movedId = item.getAttribute('data-id');
        const goneId = el.children[4].getAttribute('data-id');
        const ctx = await dragStart(item);
        // Outro computador: inscreve um grupo novo e manda o 5º grupo para a Quadra Rápida
        const newId = fid('7', 1);
        await mock.externalWrite(db => {
            db.sessions.push({ id: newId, status: 'waitlist', activity: 'Simples', registration_time: '15:00', queue_position: 99, repeat: false });
            db.session_players.push({ id: fid('8', 1), session_id: newId, name_snapshot: 'Novo A', title_snapshot: '1', member_id: null, position: 0 }, { id: fid('8', 2), session_id: newId, name_snapshot: 'Novo B', title_snapshot: '2', member_id: null, position: 1 });
            const s = db.sessions.find(x => x.id === goneId); s.status = 'court'; s.court_id = fid('c', 8);
            return ['sessions', 'session_players'];
        });
        await wait(400); // carga incremental acontece durante o arraste
        m.nodeConnectedDuringSync = item.isConnected;
        await dragOver(ctx, el.children[2], 0.85);
        await dragDrop(ctx, el.children[2]);
        await settle(500);
        const st = ids(state.waitlist);
        const goneRow = mock.db.sessions.find(s => s.id === goneId);
        Object.assign(m, { newGroupInState: st.includes(newId), newGroupInDb: dbQueueIds().includes(newId), goneGroupStatusDb: goneRow.status, goneGroupInState: st.includes(goneId), dupState: dupes(state.waitlist).length, groupsState: st.length, groupsDb: dbQueueIds().length, stateEqDb: JSON.stringify(st) === JSON.stringify(dbQueueIds()) });
        assert(m.nodeConnectedDuringSync, 'sincronização reconstruiu a fila durante o arraste');
        assert(m.newGroupInState && m.newGroupInDb, 'grupo inscrito por outro computador sumiu');
        assert(m.goneGroupStatusDb === 'court' && !m.goneGroupInState, 'grupo que foi para a quadra voltou para a fila (ressuscitado)');
        assert(m.dupState === 0 && m.stateEqDb, 'estado divergente do banco');
    });

    test('T07', 'Cancelamento do arraste (trava liberada, listeners e rolagem limpos)', async (m) => {
        seed({ waitlist: 6 }); await login('admin');
        const el = document.getElementById('admin-waitlist');
        const before = ids(state.waitlist);
        const l0 = window.__listeners.added - window.__listeners.removed;
        const ctx = await dragStart(el.children[1]);
        m.bodyClassDuring = document.body.classList.contains('dragging-active');
        flushRender(); // render pedido durante o arraste
        await dragCancel(ctx);
        await settle(300);
        const l1 = window.__listeners.added - window.__listeners.removed;
        Object.assign(m, { bodyClassAfter: document.body.classList.contains('dragging-active'), dragLockAfter: typeof dndState === 'undefined' ? null : dndState.active, orderUnchanged: JSON.stringify(before) === JSON.stringify(ids(state.waitlist)), domEqState: JSON.stringify(queueDomIds()) === JSON.stringify(ids(state.waitlist)), listenersNetDelta: l1 - l0, scrollRafActive: typeof dndState === 'undefined' ? null : !!dndState.scrollRaf });
        assert(!m.bodyClassAfter, 'classe dragging-active ficou presa');
        assert(m.dragLockAfter !== true, 'trava de arraste ficou ativa');
        assert(m.orderUnchanged && m.domEqState, 'cancelar alterou a ordem');
    });

    test('T08', 'Rolagem automática durante o arraste e parada ao soltar', async (m) => {
        seed({ waitlist: 30 }); await login('admin');
        window.scrollTo(0, 0); await wait(50);
        const el = document.getElementById('admin-waitlist');
        const ctx = await dragStart(el.children[0]);
        const y0 = window.scrollY;
        // dragover perto da borda inferior: no HTML5 DnD nativo o navegador NÃO
        // dispara mousemove — só drag/dragover.
        document.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, clientX: 200, clientY: window.innerHeight - 20, dataTransfer: ctx.dt }));
        await wait(300);
        const y1 = window.scrollY;
        await dragCancel(ctx);
        const y2 = window.scrollY; await wait(250); const y3 = window.scrollY;
        Object.assign(m, { scrollBefore: y0, scrollDuringDrag: y1, scrolledByDragover: y1 > y0, keptScrollingAfterEnd: y3 > y2, maxScroll: document.documentElement.scrollHeight - window.innerHeight });
        assert(m.maxScroll > 50, 'página sem rolagem suficiente para o teste');
        assert(m.scrolledByDragover, 'dragover perto da borda não rolou a página');
        assert(!m.keptScrollingAfterEnd, 'a rolagem continuou depois de soltar');
    });

    test('T09', 'Resposta atrasada do banco durante movimentação fila→quadra', async (m) => {
        seed({ waitlist: 4, bookings: 5 }); await login('admin');
        const target = state.waitlist[0];
        mock.latencyFn = (op) => (op.write && op.table === 'sessions' ? 400 : 0);
        activeMoveId = target.id;
        const p = moveToCourt('Quadra Rápida');
        await wait(100);
        // outro computador mexe em outra coisa → recarga enquanto a gravação está em voo
        await mock.externalWrite(db => { db.sessions.find(s => s.status === 'court').observation = 'mudou'; return ['sessions']; });
        await wait(150);
        m.optimisticVisibleDuringWrite = state.bookings.some(b => String(b.id) === String(target.id) && b.court === 'Quadra Rápida');
        await p; mock.latencyFn = null;
        await settle(400);
        const row = mock.db.sessions.find(s => s.id === target.id);
        Object.assign(m, { dbStatus: row.status, onCourtInState: state.bookings.filter(b => b.id === target.id).length, inWaitlistState: state.waitlist.filter(w => w.id === target.id).length });
        assert(m.dbStatus === 'court', 'gravação não confirmada no banco simulado');
        assert(m.onCourtInState === 1 && m.inWaitlistState === 0, 'estado final divergente');
        assert(m.optimisticVisibleDuringWrite, 'uma recarga com dados antigos desfez a movimentação otimista durante a gravação');
    });

    test('T10', 'Eventos fora de ordem / resposta antiga não sobrescreve estado recente', async (m) => {
        seed({ waitlist: 4 }); await login('admin');
        let n = 0;
        mock.latencyFn = (op) => (!op.write && op.table === 'sessions' ? (++n === 1 ? 350 : 5) : 0);
        await mock.externalWrite(db => { db.sessions.find(s => s.status === 'waitlist').activity = 'Simples'; return ['sessions']; }); // evento 1 (carga lenta)
        await wait(150); // a 1ª carga já tirou o retrato do banco (resposta ainda em voo)
        await mock.externalWrite(db => { db.sessions.find(s => s.status === 'waitlist').activity = 'Bate-bola'; return ['sessions']; }); // evento 2
        await wait(900); mock.latencyFn = null; await settle(300);
        const first = state.waitlist[0];
        Object.assign(m, { finalActivityState: first.activity, finalActivityDb: mock.sessionsByStatus('waitlist').sort((a, b) => a.queue_position - b.queue_position)[0].activity });
        assert(m.finalActivityState === 'Bate-bola', `estado ficou com "${m.finalActivityState}" (evento mais recente perdido)`);
    });

    test('T11', 'Falha de gravação confirmada (rejeição) na movimentação fila→quadra', async (m) => {
        seed({ waitlist: 4, bookings: 5 }); await login('admin');
        const target = state.waitlist[1];
        mock.addFault({ match: op => op.write && op.table === 'sessions' && op.action === 'update', type: 'reject', code: '23505', message: 'duplicate key value violates unique constraint "sessions_court_active_unique"' });
        activeMoveId = target.id;
        await moveToCourt('Quadra Rápida');
        await settle(400);
        Object.assign(m, { inWaitlist: state.waitlist.filter(w => w.id === target.id).length, onCourt: state.bookings.filter(b => b.id === target.id).length, waitlistEqDb: JSON.stringify(ids(state.waitlist)) === JSON.stringify(dbQueueIds()), dupState: dupes(state.waitlist).length });
        assert(m.inWaitlist === 1 && m.onCourt === 0, 'grupo não voltou exatamente uma vez para a fila');
        assert(m.waitlistEqDb && m.dupState === 0, 'fila divergente do banco');
    });

    test('T12', 'Rollback com atualização intercalada não duplica (STB-111)', async (m) => {
        seed({ waitlist: 4, bookings: 5 }); await login('admin');
        const target = state.waitlist[0];
        mock.latencyFn = (op) => (op.write && op.table === 'sessions' ? 300 : 0);
        mock.addFault({ match: op => op.write && op.table === 'sessions' && op.action === 'update', type: 'reject', code: '23505' });
        activeMoveId = target.id;
        let maxCopies = 0;
        const copies = () => [...state.waitlist, ...state.bookings].filter(x => String(x.id) === String(target.id)).length;
        const sampler = setInterval(() => { maxCopies = Math.max(maxCopies, copies()); }, 2);
        const origToast = window.showToast; window.showToast = function () { maxCopies = Math.max(maxCopies, copies()); return origToast.apply(this, arguments); };
        const p = moveToCourt('Quadra Rápida');
        await wait(20);
        await mock.externalWrite(db => { db.sessions.find(s => s.status === 'court').observation = 'x'; return ['sessions']; });
        await p; mock.latencyFn = null;
        await wait(100);
        clearInterval(sampler); window.showToast = origToast;
        m.dupImmediatelyAfterRollback = maxCopies;
        await settle(400);
        Object.assign(m, { dupAfterSettle: state.waitlist.filter(w => w.id === target.id).length, waitlistEqDb: JSON.stringify(ids(state.waitlist)) === JSON.stringify(dbQueueIds()) });
        assert(m.dupImmediatelyAfterRollback <= 1, `grupo apareceu duplicado durante o rollback (${m.dupImmediatelyAfterRollback} cópias)`);
        assert(m.dupAfterSettle === 1 && m.waitlistEqDb, 'estado final divergente');
    });

    test('T13', 'IDs duplicados no estado são detectados e corrigidos pelo servidor', async (m) => {
        seed({ waitlist: 4 }); await login('admin');
        state.waitlist.push(state.waitlist[0]); // corrupção artificial
        flushRender();
        await settle(400);
        Object.assign(m, { dupState: dupes(state.waitlist).length, domItems: queueDomIds().length, uniqueDomItems: new Set(queueDomIds()).size });
        assert(m.dupState === 0, 'duplicação permaneceu no estado');
        assert(m.domItems === m.uniqueDomItems, 'duplicação permaneceu na tela');
    });

    test('T14', 'Exceção durante renderização não congela a aplicação', async (m) => {
        seed({ waitlist: 3, bookings: 2 }); await login('admin');
        state.bookings.push({ id: 'malformado', court: 'Quadra Rápida', activity: 'Dupla', players: undefined });
        const errBefore = window.__errors.length;
        let thrown = null;
        try { flushRender(); } catch (e) { thrown = String(e); }
        m.thrownOutOfRender = thrown;
        m.renderRequestedAfter = renderRequested;
        m.courtCardsWhileMalformed = document.querySelectorAll('#admin-grid .court-card').length;
        m.errorCardShown = document.getElementById('admin-grid').textContent.includes('Registro inválido');
        m.otherCourtsRendered = document.getElementById('admin-grid').textContent.includes('Quadra 1');
        state.bookings = state.bookings.filter(b => b.id !== 'malformado');
        state.waitlist[0].activity = 'Simples';
        flushRender();
        const txt = document.getElementById('admin-waitlist').textContent;
        Object.assign(m, { recoveredRender: txt.includes('Simples'), uncaughtErrorsDelta: window.__errors.length - errBefore });
        assert(m.renderRequestedAfter === false, 'renderRequested ficou true depois da exceção');
        assert(m.recoveredRender, 'renderizações seguintes não executaram');
        assert(m.errorCardShown && m.otherCourtsRendered && m.courtCardsWhileMalformed === 8, 'o registro malformado não foi isolado num cartão de erro (ou derrubou as outras quadras)');
    });

    test('T15', 'Resultado desconhecido (gravou, resposta perdida): sem rollback cego e sem reenvio', async (m) => {
        seed({ waitlist: 4, bookings: 5 }); await login('admin');
        const target = state.waitlist[0];
        mock.addFault({ match: op => op.write && op.table === 'sessions' && op.action === 'update', type: 'unknown-after-commit' });
        activeMoveId = target.id;
        const toasts = []; const origToast = window.showToast;
        window.showToast = function (msg) { toasts.push(String(msg)); return origToast.apply(this, arguments); };
        let sawRollback = false;
        const sampler = setInterval(() => { if (state.waitlist.some(w => String(w.id) === String(target.id))) sawRollback = true; }, 2);
        await moveToCourt('Quadra Rápida');
        await settle(500);
        clearInterval(sampler); window.showToast = origToast;
        m.toasts = toasts; m.blindRollbackSeen = sawRollback;
        const row = mock.db.sessions.find(s => s.id === target.id);
        Object.assign(m, { dbStatus: row.status, onCourtState: state.bookings.filter(b => b.id === target.id).length, inWaitlistState: state.waitlist.filter(w => w.id === target.id).length });
        assert(m.dbStatus === 'court', 'mock não gravou');
        assert(m.onCourtState === 1 && m.inWaitlistState === 0, 'estado local não reflete o banco após resultado desconhecido');
        assert(!toasts.some(t => /ocupada por outro dispositivo/.test(t)), 'a tela afirmou que a quadra estava ocupada, mas o banco aceitou a movimentação');
        assert(!sawRollback, 'o grupo voltou para a fila às cegas antes de o servidor confirmar o resultado');
    });

    test('T16', 'Eventos durante carga incremental e completa não são descartados', async (m) => {
        seed({ waitlist: 4 }); await login('admin');
        // (a) evento durante incremental
        mock.latencyFn = (op) => (!op.write && op.table === 'sessions' ? 250 : 0);
        await mock.externalWrite(db => { db.sessions.find(s => s.status === 'waitlist').observation = 'v1'; return ['sessions']; });
        await wait(150);
        await mock.externalWrite(db => { db.sessions.find(s => s.status === 'waitlist').observation = 'v2'; return ['sessions']; });
        await wait(1200); mock.latencyFn = null; await settle(300);
        m.incrementalFinal = state.waitlist[0].observation;
        // (b) carga completa pedida durante incremental
        mock.latencyFn = (op) => (!op.write && op.table === 'sessions' ? 250 : 0);
        await mock.externalWrite(db => { db.sessions.find(s => s.status === 'court').observation = 'y'; return ['sessions']; });
        await wait(100);
        mock.db.sessions.find(s => s.status === 'waitlist').observation = 'v3'; // sem evento: só a carga completa vê
        await loadStateFromSupabase();
        mock.latencyFn = null; await settle(300);
        m.fullLoadFinal = state.waitlist[0].observation;
        assert(m.incrementalFinal === 'v2', `evento durante carga incremental perdido (ficou "${m.incrementalFinal}")`);
        assert(m.fullLoadFinal === 'v3', `carga completa descartada (ficou "${m.fullLoadFinal}")`);
    });

    test('T17', 'Reconexão Realtime: canal antigo removido, um canal ativo e estado reconciliado', async (m) => {
        seed({ waitlist: 4 }); await login('admin');
        const ch0 = mock.activeChannels().length;
        mock.emitStatus('CHANNEL_ERROR', new Error('mock'));
        // mudança feita por outro dispositivo durante a queda (sem evento)
        mock.db.sessions.find(s => s.status === 'waitlist').observation = 'durante-queda';
        await wait(4500);
        await settle(300);
        Object.assign(m, { channelsBefore: ch0, channelsAfter: mock.activeChannels().length, totalChannelsCreated: mock.channels.length, reconciled: state.waitlist[0].observation === 'durante-queda' });
        assert(m.channelsAfter === 1, `${m.channelsAfter} canais ativos após reconexão`);
        assert(m.reconciled, 'mudança feita durante a queda não apareceu após reconectar');
    });

    test('T18', 'Logout limpa timers e canais; carga atrasada não repopula o estado', async (m) => {
        seed({ waitlist: 4 }); await login('admin');
        mock.latencyFn = (op) => (!op.write ? 300 : 0);
        await mock.externalWrite(db => { db.sessions.find(s => s.status === 'waitlist').observation = 'pós-logout'; return ['sessions']; });
        await wait(120);
        logout();
        await wait(900); mock.latencyFn = null;
        Object.assign(m, { channelsAfter: mock.activeChannels().length, waitlistAfterLogout: state.waitlist.length, bookingsAfterLogout: state.bookings.length });
        assert(m.channelsAfter === 0, 'canal Realtime continuou ativo após logout');
        assert(m.waitlistAfterLogout === 0 && m.bookingsAfterLogout === 0, 'carga em voo repopulou dados de staff depois do logout');
    });

    test('T19', 'Duas abas: evento storage do perfil Público não apaga o Admin; perfil por aba', async (m) => {
        seed({ waitlist: 6, bookings: 3 }); await login('admin');
        const before = { w: state.waitlist.length, b: state.bookings.length };
        // Outra aba entrando como Público: clearStaffData remove os caches e grava rq_pro_user
        ['rq_pro_bookings', 'rq_pro_waitlist', 'rq_pro_withdrawals', 'rq_pro_history', 'rq_pro_members'].forEach(k => {
            const old = localStorage.getItem(k); localStorage.removeItem(k);
            window.dispatchEvent(new StorageEvent('storage', { key: k, oldValue: old, newValue: null, storageArea: localStorage }));
        });
        localStorage.setItem('rq_pro_user', JSON.stringify('publico'));
        window.dispatchEvent(new StorageEvent('storage', { key: 'rq_pro_user', newValue: '"publico"', storageArea: localStorage }));
        await wait(100); flushRender();
        Object.assign(m, { waitlistBefore: before.w, waitlistAfter: state.waitlist.length, bookingsBefore: before.b, bookingsAfter: state.bookings.length, adminQueueDom: queueDomIds().length, currentUserAfter: currentUser });
        // F5 desta aba: deve continuar Esportes (perfil da aba), não virar Público
        const tabProfile = (typeof getTabProfile === 'function') ? getTabProfile() : null;
        m.tabProfile = tabProfile;
        assert(m.waitlistAfter === before.w && m.bookingsAfter === before.b && m.adminQueueDom === before.w, 'a aba Admin perdeu fila/reservas por causa da outra aba');
        assert(m.currentUserAfter === 'esportes', 'perfil da aba mudou');
        assert(tabProfile === 'esportes', 'perfil desta aba não está isolado (um F5 entraria como Público)');
        // F5 simulado com o restoreSession real (sessionStorage sobrevive ao F5 da aba)
        mock.session = { user: { id: 'mock-user-esportes' } };
        currentUser = null; stopRealtimeSync();
        await restoreSession();
        await until(() => currentUser === 'esportes' && hasLoadedOnce, 3000);
        await wait(300);
        Object.assign(m, { userAfterReload: currentUser, deviceDefaultAfterReload: storage.get('rq_pro_user') });
        assert(m.userAfterReload === 'esportes', 'o F5 da aba do Esportes abriu como ' + m.userAfterReload);
        assert(m.deviceDefaultAfterReload === 'publico', 'o F5 da aba do Esportes mudou o perfil padrão do aparelho (a TV reabriria como Esportes)');
    });

    test('T20', 'Alternância entre as quatro abas (sem erros, sem acúmulo, trava livre)', async (m) => {
        seed({ waitlist: 6 }); await login('admin');
        const errBefore = window.__errors.length;
        const views = ['home', 'public', 'admin', 'settings'];
        const lives = [];
        for (let i = 0; i < 20; i++) { switchView(views[i % 4]); await wait(450); flushRender(); lives.push(live()); }
        switchView('admin'); await wait(600); flushRender();
        Object.assign(m, { switches: 20, maxLive: Math.max(...lives), liveEnd: live(), uncaughtErrors: window.__errors.length - errBefore, lockFree: typeof dndState === 'undefined' ? null : !dndState.active });
        assert(m.uncaughtErrors === 0, `${m.uncaughtErrors} erros não tratados`);
        assert(m.maxLive <= 9, `até ${m.maxLive} instâncias vivas`);
    });

    test('T21', 'Preservação do redesign (HTML renderizado idêntico ao do código original)', async (m) => {
        seed({ waitlist: 5, bookings: 4, members: 20 }); await login('admin');
        const snap = captureRedesign();
        const golden = window.__golden;
        m.hasGolden = !!golden;
        if (!golden) throw new Error('golden.json ausente');
        const keys = Object.keys(golden).filter(k => !k.startsWith('_'));
        const diffs = [];
        for (const k of keys) if ((await sha256(snap[k] || '')) !== golden[k]) diffs.push(k);
        m.sections = keys.length; m.differentSections = diffs;
        assert(diffs.length === 0, `seções diferentes: ${diffs.join(', ')}`);
    });

    test('T22', 'Regressão dos fluxos operacionais (banco simulado)', async (m) => {
        seed({ waitlist: 3, bookings: 2, members: 30 }); await login('admin');
        const steps = {};
        // 1) inscrição na fila
        openBookingModal('queue');
        const rowInputs = document.querySelectorAll('#player-rows input');
        rowInputs[0].value = '2001'; searchMember(0, '2001'); document.getElementById('p-name-0').value = 'Sócio 1';
        rowInputs[1].value = '2002'; searchMember(1, '2002'); document.getElementById('p-name-1').value = 'Sócio 2';
        updateActivityOptions(); document.getElementById('field-activity').value = 'Simples';
        document.getElementById('booking-form').dispatchEvent(new Event('submit', { cancelable: true }));
        await settle(400);
        steps.queueInsert = mock.sessionsByStatus('waitlist').length === 4 && state.waitlist.length === 4;
        // 2) inscrição direta em quadra livre
        openBookingModal('court');
        const ri = document.querySelectorAll('#player-rows input');
        ri[0].value = '2003'; searchMember(0, '2003'); document.getElementById('p-name-0').value = 'Sócio 3';
        updateActivityOptions(); document.getElementById('field-activity').value = 'Individual';
        document.getElementById('field-court').value = 'Quadra 6';
        document.getElementById('booking-form').dispatchEvent(new Event('submit', { cancelable: true }));
        await settle(400);
        const q6 = mock.db.sessions.find(s => s.status === 'court' && s.court_id === fid('c', 6));
        steps.courtInsert = !!q6 && mock.playersOf(q6.id).length === 1 && state.bookings.some(b => b.court === 'Quadra 6');
        // 3) mover da fila para quadra pelo modal
        activeMoveId = state.waitlist[0].id; const movedId = activeMoveId;
        await moveToCourt('Quadra 7'); await settle(400);
        steps.moveModal = mock.db.sessions.find(s => s.id === movedId).status === 'court' && state.bookings.some(b => b.id === movedId && b.court === 'Quadra 7');
        // 4) encerrar quadra (vai para o histórico)
        releaseCourt('Quadra 7'); await settle(400);
        steps.release = mock.db.sessions.find(s => s.id === movedId).status === 'history' && !state.bookings.some(b => b.court === 'Quadra 7');
        document.querySelectorAll('#toast-container > div').forEach(t => t.remove());
        // 5) reverter
        await revertHistoryEntry(movedId); await settle(400);
        steps.revert = mock.db.sessions.find(s => s.id === movedId).status === 'court' && state.bookings.some(b => b.id === movedId);
        // 6) editar grupo da fila
        const wid = state.waitlist[0].id;
        openWaitlistEditModal(wid);
        document.getElementById('we-observation').value = 'editado';
        saveWaitlistEdit(); await settle(400);
        steps.editWaitlist = mock.db.sessions.find(s => s.id === wid).observation === 'editado';
        // 7) remover da fila (confirm automático)
        const oc = window.confirm; window.confirm = () => true;
        const rid = state.waitlist[state.waitlist.length - 1].id;
        removeFromWaitlist(rid); await settle(400);
        window.confirm = oc;
        steps.removeWaitlist = mock.db.sessions.find(s => s.id === rid).status === 'withdrawn' && !state.waitlist.some(w => w.id === rid);
        // 8) status manual (Chuva) em quadra livre
        openAdminAction('Quadra Rápida'); await setCourtStatus('rain'); await settle(400);
        steps.manualStatus = mock.db.sessions.some(s => s.status === 'court' && s.court_id === fid('c', 8) && s.type === 'rain');
        // 9) troca de quadras por arraste (callbacks do SortableJS)
        const zA = document.querySelector('.court-drop-zone[data-court="Quadra 1"]'), zB = document.querySelector('.court-drop-zone[data-court="Quadra 2"]');
        const a = state.bookings.find(b => b.court === 'Quadra 1').id, b2 = state.bookings.find(b => b.court === 'Quadra 2').id;
        const instB = window.__SortableOriginal.get(zB);
        await instB.options.onAdd({ item: zA.firstElementChild, from: zA, to: zB });
        await settle(500);
        steps.swapCourts = mock.db.sessions.find(s => s.id === a).court_id === fid('c', 2) && mock.db.sessions.find(s => s.id === b2).court_id === fid('c', 1);
        // invariantes finais
        steps.noDupes = dupes([...state.bookings, ...state.waitlist]).length === 0;
        steps.validators = validateGroup('Dupla', ['a', 'b'], ['1', '2']) !== null && validateGroup('Simples', ['a', 'b'], ['1', '2']) === null;
        Object.assign(m, steps);
        const failed = Object.keys(steps).filter(k => !steps[k]);
        assert(failed.length === 0, `falharam: ${failed.join(', ')}`);
    });

    async function sha256(s) {
        const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
        return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
    }

    test('T23', 'Rajada de 30 eventos Realtime: agrupados, sem excesso de consultas e sem perder o último', async (m) => {
        seed({ waitlist: 4 }); await login('admin');
        await settle(200);
        const reads0 = mock.stats.reads;
        for (let i = 0; i < 30; i++) {
            await mock.externalWrite(db => { db.sessions.find(s => s.status === 'waitlist').observation = 'rajada-' + i; return ['sessions']; });
            await wait(3);
        }
        await wait(600); await settle(300);
        const sessionReads = mock.log.slice(-200).filter(o => !o.write && o.table === 'sessions').length;
        Object.assign(m, { events: 30, readsDuringBurst: mock.stats.reads - reads0, finalObservation: state.waitlist[0].observation });
        assert(m.finalObservation === 'rajada-29', `último evento perdido (ficou "${m.finalObservation}")`);
        assert(m.readsDuringBurst <= 30, `${m.readsDuringBurst} leituras para 30 eventos (sem agrupamento)`);
    });

    test('T24', 'Resultado desconhecido sem gravação: reenvio bloqueado enquanto pendente; estado do servidor prevalece', async (m) => {
        seed({ waitlist: 4, bookings: 5 }); await login('admin');
        const target = state.waitlist[0];
        mock.latencyFn = (op) => (op.write && op.table === 'sessions' ? 300 : 0);
        mock.addFault({ match: op => op.write && op.table === 'sessions' && op.action === 'update', type: 'unknown' });
        const toasts = []; const origToast = window.showToast;
        window.showToast = function (msg) { toasts.push(String(msg)); return origToast.apply(this, arguments); };
        activeMoveId = target.id;
        const p1 = moveToCourt('Quadra Rápida');
        await wait(50);
        const writesBefore = mock.log.filter(o => o.write).length;
        const logIdxBefore = mock.log.length;
        // segundo clique no mesmo grupo enquanto o primeiro não foi reconciliado
        activeMoveId = target.id;
        const p2 = moveToCourt('Quadra 7');
        await Promise.all([p1, p2]); mock.latencyFn = null;
        await settle(400);
        window.showToast = origToast;
        const row = mock.db.sessions.find(s => s.id === target.id);
        // AJUSTE DOCUMENTADO (ETAPA 01a.2, STB-121 — ver docs/stability/sprint-00/etapa-01a2/RELATORIO-TESTES.md):
        // a 1ª operação, com resultado desconhecido, agora busca EVIDÊNCIA antes de
        // dizer 'não foi gravada' — e a única evidência possível pelo cliente é a
        // 'cerca' de versão (UPDATE que só troca updated_at). Ela é uma gravação de
        // RECONCILIAÇÃO da 1ª operação, não uma nova tentativa do 2º clique; por isso
        // não entra em secondAttemptWrites. O total bruto fica registrado em
        // allWritesAfterSecondClick e fenceWrites para conferência do auditor.
        const _isFence = o => o.action === 'update' && o.payload && Object.keys(o.payload).length === 1 && 'updated_at' in o.payload;
        const _after = mock.log.slice(logIdxBefore).filter(o => o.write);
        Object.assign(m, { allWritesAfterSecondClick: mock.log.filter(o => o.write).length - writesBefore, fenceWrites: _after.filter(_isFence).length });
        Object.assign(m, { toasts, secondAttemptWrites: _after.filter(o => !_isFence(o)).length, dbStatus: row.status, copies: [...state.waitlist, ...state.bookings].filter(x => x.id === target.id).length, inWaitlist: state.waitlist.some(w => w.id === target.id) });
        assert(m.dbStatus === 'waitlist', 'mock gravou');
        assert(m.secondAttemptWrites === 0, 'o segundo clique gerou uma gravação enquanto o resultado do primeiro era desconhecido');
        assert(m.copies === 1 && m.inWaitlist, 'estado final divergente do servidor');
        assert(toasts.some(t => /não foi gravada/.test(t)), 'o usuário não foi avisado de que nada foi gravado');
        // (b) duplo envio do formulário de inscrição com o servidor lento
        mock.latencyFn = (op) => (op.write && op.table === 'sessions' ? 300 : 0);
        const t2 = []; window.showToast = function (msg) { t2.push(String(msg)); return origToast.apply(this, arguments); };
        const before = mock.db.sessions.length;
        const fill = () => {
            openBookingModal('queue');
            const ri = document.querySelectorAll('#player-rows input');
            ri[0].value = '2001'; searchMember(0, '2001'); document.getElementById('p-name-0').value = 'Sócio 1';
            updateActivityOptions(); document.getElementById('field-activity').value = 'Individual';
            document.getElementById('booking-form').dispatchEvent(new Event('submit', { cancelable: true }));
        };
        fill(); await wait(30); fill();
        await wait(500); mock.latencyFn = null; await settle(400);
        window.showToast = origToast;
        Object.assign(m, { doubleSubmitInserted: mock.db.sessions.length - before, doubleSubmitWarned: t2.some(t => /Aguarde/.test(t)) });
        assert(m.doubleSubmitInserted === 1, `duplo envio criou ${m.doubleSubmitInserted} grupos`);
        assert(m.doubleSubmitWarned, 'o segundo envio não foi avisado');
    });

    test('T25', 'Inscrição parcial (sessão gravada, jogadores não): sem sucesso simulado, grupo visível e aviso', async (m) => {
        seed({ waitlist: 2, bookings: 2, members: 30 }); await login('admin');
        mock.addFault({ match: op => op.table === 'rpc:sync_session_players', type: 'reject', code: '42501', once: false });
        const toasts = []; const origToast = window.showToast;
        window.showToast = function (msg) { toasts.push(String(msg)); return origToast.apply(this, arguments); };
        openBookingModal('queue');
        const ri = document.querySelectorAll('#player-rows input');
        ri[0].value = '2001'; searchMember(0, '2001'); document.getElementById('p-name-0').value = 'Sócio 1';
        updateActivityOptions(); document.getElementById('field-activity').value = 'Individual';
        document.getElementById('booking-form').dispatchEvent(new Event('submit', { cancelable: true }));
        await settle(600);
        mock.faults = [];
        window.showToast = origToast;
        const created = mock.sessionsByStatus('waitlist').find(s => mock.playersOf(s.id).length === 0);
        Object.assign(m, { toasts, sessionWithoutPlayersInDb: !!created, visibleInState: !!created && state.waitlist.some(w => w.id === created.id) });
        assert(m.sessionWithoutPlayersInDb, 'cenário não reproduzido');
        assert(m.visibleInState, 'a sessão gravada sem jogadores sumiu da tela (o operador não saberia que ela existe)');
        assert(toasts.some(t => /jogadores não/.test(t)), 'sem aviso de inscrição parcial');
        assert(!toasts.some(t => /^Inscrição confirmada/.test(t)), 'sucesso anunciado para inscrição parcial');
    });

    // Captura o HTML das áreas redesenhadas para um conjunto fixo de dados.
    function captureRedesign() {
        flushRender();
        const pick = (id) => { const el = document.getElementById(id); return el ? el.innerHTML.replace(/\s+/g, ' ').trim() : null; };
        return { 'admin-grid': pick('admin-grid'), 'admin-waitlist': pick('admin-waitlist'), 'public-grid': pick('public-grid'), 'public-waitlist': pick('public-waitlist'), 'home-scoreboard': pick('home-scoreboard'), 'home-scoreboard-summary': pick('home-scoreboard-summary') };
    }

    async function runStabilitySuite(opts = {}) {
        const only = opts.only ? new Set(opts.only) : null;
        const results = [];
        window.__suite = { done: false, results };
        for (const t of T) {
            if (only && !only.has(t.id)) continue;
            const metrics = {};
            const errs0 = window.__errors.length, mockErr0 = mock.stats.rejected + mock.stats.unknown;
            const t0 = performance.now();
            let status = 'PASSOU', error = null;
            try { await t.fn(metrics); } catch (e) { status = 'FALHOU'; error = String(e && e.message || e); }
            mock.latencyFn = null; mock.faults = [];
            results.push({ id: t.id, name: t.name, meta: t.meta, status, error, ms: Math.round(performance.now() - t0), uncaught: window.__errors.slice(errs0).map(e => e.msg.slice(0, 200)), uncaughtStacks: window.__errors.slice(errs0).map(e => e.stack || null), metrics });
            document.querySelectorAll('#toast-container > div').forEach(n => n.remove());
            ['booking-modal', 'move-modal', 'admin-modal', 'edit-modal', 'waitlist-edit-modal', 'undo-modal', 'release-lesson-modal'].forEach(id => { try { hideModal(id); } catch (e) {} });
        }
        window.__suite.done = true;
        window.__suite.blockedRequests = window.__blockedRequests.slice();
        return results;
    }

    Object.assign(window, { runStabilitySuite, captureRedesign, stabilityTest: test, stabilityAssert: assert, stabilityTestIds: () => T.map(t => t.id), H: { seed, login, flushRender, settle, wait, until, live, freezeTime, syntheticHistory, dragStart, dragOver, dragDrop, dragCancel, reorderViaCallbacks, queueDomIds, dbQueueIds, fid, ids, dupes, clone, COURTS, heapMB, gcPressure, sha256 } });

    // golden.json (opcional) — HTML das áreas redesenhadas capturado no código original
    fetch('./golden.json', { cache: 'no-store' }).then(r => r.ok ? r.json() : null).then(g => { window.__golden = g; }).catch(() => {});
})();
