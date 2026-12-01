// Supabase simulado em memória para o harness de estabilidade.
// Substitui o global `supabase` do supabase-js (UMD) — o app chama
// supabase.createClient(...) e recebe este cliente. Nada sai do navegador.
//
// O que é emulado (o suficiente para os fluxos do app, não o PostgREST todo):
//  - from(t).select/insert/update/upsert/delete com eq/neq/in/is/not/order/range/single
//  - count:'exact', PK única (23505 "<tabela>_pkey"), índice único
//    sessions_court_active_unique (23505)
//  - sessions.updated_at + trigger BEFORE UPDATE set_updated_at (now() com
//    microssegundos, monotônico), como em supabase/schema.sql. Desligável:
//    features.updatedAtColumn=false (coluna ausente → 42703 se usada) e
//    features.updatedAtTrigger=false (coluna existe, trigger não)
//  - UPDATE com .select() devolve as linhas alteradas (0 linhas = nada mudou)
//  - upsert = INSERT ... ON CONFLICT (id) DO UPDATE só das colunas enviadas,
//    com defaultToNull (padrão do supabase-js) para colunas ausentes numa linha
//  - cada instrução é atômica (aplica numa cópia e só confirma se nada falhar)
//  - rpc sync_session_players / sync_member_names (transação única)
//  - Realtime: channel().on('postgres_changes').subscribe(); eventos emitidos
//    depois do commit com atraso configurável; status forçáveis (CHANNEL_ERROR...)
//  - auth por CLIENTE: getSession, signInWithPassword, signOut, onAuthStateChange
//  - abortSignal(): o abort/timeout do cliente resolve a resposta com
//    AbortError/TimeoutError (code '20'/'23', como o postgrest-js), mas o
//    "servidor" CONTINUA e aplica a gravação mesmo assim (abortar o HTTP não
//    cancela a transação)
//  - injeção de falhas: 'reject' (erro confirmado do banco), 'unknown' (rede
//    caiu antes de gravar), 'unknown-after-commit' (gravou, resposta perdida),
//    'late-commit' (o servidor aplica depois de commitDelay, reavaliando as
//    condições do WHERE nesse momento; a resposta nunca chega — só o timeout
//    do cliente a encerra — ou chega como erro de rede), 'zero-rows' (UPDATE
//    roda e não vê a linha — RLS/linha escondida), 'ambiguous' (grava e
//    devolve 2xx sem corpo)
//  - portões (addGate): segura a resposta de uma leitura (retrato já tirado)
//    ou o commit de uma gravação até o teste liberar — ordem determinística
//  - latência configurável por operação
//  - VÁRIOS CLIENTES: um iframe do harness (?child=1) usa o MESMO banco e o
//    mesmo Realtime da página principal (cada cliente com sua sessão de auth)
//
// LIMITAÇÃO: isto NÃO prova atomicidade, isolamento nem RLS do Postgres real.
(function () {
    // Iframe filho: reaproveita o banco simulado da página principal.
    try {
        if (window.parent !== window && window.parent.__mockSupabase) {
            const shared = window.parent.__mockSupabase;
            window.__mockSupabase = shared;
            window.__mockClientName = new URLSearchParams(location.search).get('client') || 'B';
            window.supabase = { createClient: () => shared.makeClient({ primary: false, name: window.__mockClientName }) };
            return;
        }
    } catch (e) { /* origem diferente: segue como cliente principal */ }

    const uuid = () => (crypto.randomUUID ? crypto.randomUUID()
        : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
            const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
        }));
    const clone = (v) => JSON.parse(JSON.stringify(v));
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const netError = () => ({ message: 'TypeError: Failed to fetch', details: 'mock: falha de rede', hint: '', code: '' });
    const pgError = (code, message) => ({ message, details: null, hint: null, code });
    const abortError = (signal) => {
        const r = signal && signal.reason;
        const name = (r && r.name) || 'AbortError';
        return { message: `${name}: ${(r && r.message) || 'signal is aborted without reason'}`, details: 'mock: requisição abortada pelo cliente', hint: '', code: String((r && r.code) ?? '') };
    };

    const TABLES = ['courts', 'sessions', 'session_players', 'members', 'member_names', 'club_settings', 'profiles'];

    let _lastMicros = 0;
    function nowStamp() {
        const micros = Math.max(Date.now() * 1000, _lastMicros + 1);
        _lastMicros = micros;
        const ms = Math.floor(micros / 1000), us = micros % 1000;
        return new Date(ms).toISOString().replace('Z', String(us).padStart(3, '0') + '+00:00');
    }
    const INITIAL_STAMP = '2026-11-22T12:00:00.000000+00:00';

    const mock = {
        db: {},
        latency: 0,              // ms padrão por operação
        latencyFn: null,         // (op) => ms, sobrepõe `latency`
        realtimeDelay: 5,        // ms entre o commit e a entrega do evento
        faults: [],              // [{ match(op) => bool, type, code, once }]
        gates: [],
        log: [],                 // operações executadas
        lateCommits: [],
        channels: [],
        clients: [],
        authListeners: [],       // (compatibilidade) ouvintes do cliente principal
        session: null,           // sessão do cliente PRINCIPAL (página do harness)
        role: 'esportes',
        features: { updatedAtColumn: true, updatedAtTrigger: true },
        stats: { reads: 0, writes: 0, rejected: 0, unknown: 0, events: 0, aborted: 0 },

        reset() {
            this.db = {};
            TABLES.forEach(t => { this.db[t] = []; });
            this.db.club_settings = [{ id: 1, club_name: 'ReservaQuadras', primary_color: '#6366f1', theme: 'dark', performance_mode: true, manually_released_lessons: [], fixed_schedules: null }];
            this.latency = 0; this.latencyFn = null; this.realtimeDelay = 5;
            this.faults = []; this.gates = []; this.log = []; this.lateCommits = []; this.session = null; this.role = 'esportes';
            this.features = { updatedAtColumn: true, updatedAtTrigger: true };
            this.stats = { reads: 0, writes: 0, rejected: 0, unknown: 0, events: 0, aborted: 0 };
        },

        // ---- helpers para os testes
        sessionsByStatus(status) { return this.db.sessions.filter(s => s.status === status); },
        playersOf(id) { return this.db.session_players.filter(p => p.session_id === id).sort((a, b) => a.position - b.position); },
        addFault(f) { this.faults.push(f); return f; },
        // Portão: a operação que casar espera `release()`. Leitura: o retrato
        // do banco é tirado ANTES de esperar (resposta velha). Gravação: o
        // commit acontece só depois de liberar.
        addGate(match) {
            let release; const p = new Promise(r => { release = r; });
            const g = { match, promise: p, release: () => release(), hit: false, op: null };
            this.gates.push(g);
            return g;
        },
        activeChannels() { return this.channels.filter(c => !c.removed); },
        channelsOf(clientName) { return this.activeChannels().filter(c => c.client === clientName); },
        emitStatus(status, err, clientName) {
            this.activeChannels().filter(c => !clientName || c.client === clientName).forEach(c => c._statusCb && c._statusCb(status, err));
        },
        // Simula uma mudança feita por OUTRO dispositivo (grava e emite evento).
        // Linhas de sessions alteradas ou criadas ganham updated_at novo, como
        // o trigger faria.
        async externalWrite(fn) {
            const before = new Map(this.db.sessions.map(s => [s.id, JSON.stringify({ ...s, updated_at: undefined })]));
            const changed = fn(this.db) || ['sessions'];
            if (this.features.updatedAtColumn) {
                this.db.sessions.forEach(s => {
                    const was = before.get(s.id);
                    if (was === undefined || was !== JSON.stringify({ ...s, updated_at: undefined })) s.updated_at = nowStamp();
                });
            }
            this._emit(changed);
        },

        _latencyFor(op) { return this.latencyFn ? this.latencyFn(op) : this.latency; },
        _fault(op) {
            const i = this.faults.findIndex(f => f.match(op));
            if (i === -1) return null;
            const f = this.faults[i];
            if (f.once !== false) this.faults.splice(i, 1);
            return f;
        },
        _gate(op) {
            const i = this.gates.findIndex(g => !g.hit && g.match(op));
            if (i === -1) return null;
            const g = this.gates[i]; g.hit = true; g.op = op;
            return g;
        },
        _ensureVersions() {
            if (!this.features.updatedAtColumn) return;
            for (const s of this.db.sessions) if (!s.updated_at) s.updated_at = INITIAL_STAMP;
        },
        _emit(tables) {
            const uniq = [...new Set(tables)];
            setTimeout(() => {
                uniq.forEach(table => {
                    this.activeChannels().forEach(ch => {
                        ch._handlers.filter(h => h.table === table).forEach(h => {
                            this.stats.events++;
                            try { h.cb({ table, eventType: 'UPDATE' }); } catch (e) { console.error('[mock] handler realtime lançou', e); }
                        });
                    });
                });
            }, this.realtimeDelay);
        },
        _checkConstraints(db, table) {
            if (table === 'sessions') {
                const seen = new Set();
                for (const s of db.sessions) {
                    if (s.status === 'court' && s.court_id) {
                        if (seen.has(s.court_id)) return pgError('23505', 'duplicate key value violates unique constraint "sessions_court_active_unique"');
                        seen.add(s.court_id);
                    }
                }
            }
            const ids = new Set();
            for (const r of db[table]) {
                if (ids.has(r.id)) return pgError('23505', `duplicate key value violates unique constraint "${table}_pkey"`);
                ids.add(r.id);
            }
            return null;
        },
        // Aplica uma instrução de forma atômica. Devolve { data, count, error }.
        _commit(op, apply) {
            this._ensureVersions();
            const work = op.write ? clone(this.db) : this.db;
            const res = apply(work);
            if (res.error) { if (op.write) this.stats.rejected++; return { data: null, error: res.error, count: null }; }
            if (op.write) {
                for (const t of (res.changed || [])) {
                    const err = this._checkConstraints(work, t);
                    if (err) { this.stats.rejected++; return { data: null, error: err, count: null }; }
                }
                this.db = work;
                this.stats.writes++;
                if (res.changed && res.changed.length) this._emit(res.changed);
            } else this.stats.reads++;
            return { data: res.data === undefined ? null : res.data, error: null, count: res.count ?? null };
        },

        // "Servidor": executa uma operação com latência, portões e falhas.
        // Roda até o fim mesmo que o cliente aborte a requisição.
        async _serverWork(op, apply) {
            this.log.push(op);
            const ms = this._latencyFor(op);
            const fault = this._fault(op);
            const gate = this._gate(op);
            if (fault && fault.type === 'late-commit') {
                if (op.write && ms) await sleep(ms);
                setTimeout(() => {
                    const r = this._commit(op, apply);
                    this.lateCommits.push({ table: op.table, action: op.action, ok: !r.error, rows: Array.isArray(r.data) ? r.data.length : null, at: Date.now() });
                }, fault.commitDelay ?? 0);
                this.stats.unknown++;
                if (fault.hang !== false) return new Promise(() => {}); // só o abort do cliente encerra
                await sleep(fault.responseDelay ?? 0);
                return { data: null, error: netError(), count: null };
            }
            // Escrita: a latência acontece ANTES de gravar (requisição em voo).
            // Leitura: o retrato do banco é tirado na hora e a resposta chega
            // depois (como no servidor real) — é isso que torna uma resposta
            // "velha" quando outra mudança acontece no meio.
            if (op.write && ms) await sleep(ms);
            if (op.write && gate) await gate.promise;
            if (fault && fault.type === 'unknown') { this.stats.unknown++; return { data: null, error: netError(), count: null }; }
            if (fault && fault.type === 'reject') { this.stats.rejected++; return { data: null, error: pgError(fault.code || 'P0001', fault.message || 'mock: rejeitado'), count: null }; }
            if (fault && fault.type === 'zero-rows' && op.write) return { data: [], error: null, count: null };
            const out = this._commit(op, apply);
            if (out.error) return out;
            if (fault && fault.type === 'unknown-after-commit') { this.stats.unknown++; return { data: null, error: netError(), count: null }; }
            if (fault && fault.type === 'ambiguous') return { data: null, error: null, count: null };
            if (!op.write && ms) await sleep(ms);
            if (!op.write && gate) await gate.promise;
            return out;
        },
        // Cliente: espera a resposta do "servidor" OU o abort do cliente.
        _run(op, apply, signal) {
            if (signal && signal.aborted) { this.stats.aborted++; return Promise.resolve({ data: null, error: abortError(signal), count: null }); }
            const server = this._serverWork(op, apply);
            if (!signal) return server;
            return new Promise(res => {
                const onAbort = () => { this.stats.aborted++; op.abortedByClient = true; res({ data: null, error: abortError(signal), count: null }); };
                signal.addEventListener('abort', onAbort, { once: true });
                server.then(r => { signal.removeEventListener('abort', onAbort); res(r); });
            });
        }
    };

    // ------------------------------------------------------------------ views
    function viewRows(db, name) {
        if (name === 'v_public_courts') {
            return db.courts.slice().sort((a, b) => a.sort_order - b.sort_order).map(c => {
                const s = db.sessions.find(x => x.court_id === c.id && x.status === 'court');
                return {
                    court_id: c.id, court_name: c.name, sort_order: c.sort_order,
                    session_id: s ? s.id : null, status: s ? s.status : null, type: s ? s.type : null,
                    activity: s ? s.activity : null, start_time: s ? s.start_time : null, end_time: s ? s.end_time : null,
                    observation: s ? s.observation : null,
                    player_names: s ? db.session_players.filter(p => p.session_id === s.id).sort((a, b) => a.position - b.position).map(p => p.name_snapshot) : null
                };
            });
        }
        if (name === 'v_public_waitlist') {
            return db.sessions.filter(s => s.status === 'waitlist')
                .sort((a, b) => ((a.queue_position ?? 999999) - (b.queue_position ?? 999999)) || String(a.registration_time).localeCompare(String(b.registration_time)))
                .map(s => ({ session_id: s.id, registration_time: s.registration_time, activity: s.activity, player_count: db.session_players.filter(p => p.session_id === s.id).length }));
        }
        return null;
    }

    const SESSION_DEFAULTS = {
        status: null, court_id: null, type: null, activity: null, start_time: null, end_time: null,
        registration_time: null, registration_date: null, observation: null, repeat: false, promoted_from: null,
        queue_position: null, withdrawn_at: null, withdrawn_date: null, history_date: null, weekday: null,
        play_duration_min: null, wait_duration_min: null, encerrado_por: null
    };
    function withDefaults(table, row) {
        const base = table === 'sessions' ? { ...SESSION_DEFAULTS } : {};
        const out = { ...base, ...row };
        if (!out.id) out.id = uuid();
        if (table === 'sessions' && mock.features.updatedAtColumn) out.updated_at = nowStamp();
        if (table === 'sessions' && !mock.features.updatedAtColumn) delete out.updated_at;
        return out;
    }
    const missingColumn = (t, c) => pgError('42703', `column ${t}.${c} does not exist`);

    // ---------------------------------------------------------- query builder
    class Query {
        constructor(table) {
            this.table = table; this.filters = []; this.filterCols = []; this.filterSpec = []; this.eqVals = {}; this.action = 'select'; this.payload = null;
            this.orderCol = null; this.rangeFrom = null; this.rangeTo = null; this.wantSingle = false;
            this.withCount = false; this.returning = false; this.signal = null;
        }
        select(cols, opts) {
            if (this.action === 'select') { this.withCount = !!(opts && opts.count); }
            else this.returning = true;
            return this;
        }
        insert(rows) { this.action = 'insert'; this.payload = rows; return this; }
        update(row) { this.action = 'update'; this.payload = row; return this; }
        upsert(rows) { this.action = 'upsert'; this.payload = rows; return this; }
        delete() { this.action = 'delete'; return this; }
        _f(kind, c, v) { this.filterCols.push(c); this.filterSpec.push(kind + ':' + c); if (kind === 'eq') this.eqVals[c] = v; }
        eq(c, v) { this._f('eq', c, v); this.filters.push(r => r[c] === v); return this; }
        neq(c, v) { this._f('neq', c); this.filters.push(r => r[c] !== v); return this; }
        in(c, arr) { this._f('in', c); const s = new Set(arr); this.filters.push(r => s.has(r[c])); return this; }
        is(c, v) { this._f('is', c); this.filters.push(r => (v === null ? (r[c] === null || r[c] === undefined) : r[c] === v)); return this; }
        not(c, op, v) { this._f('not', c); if (op === 'is' && v === null) this.filters.push(r => r[c] !== null && r[c] !== undefined); return this; }
        order(c) { this.orderCol = c; return this; }
        range(a, b) { this.rangeFrom = a; this.rangeTo = b; return this; }
        single() { this.wantSingle = true; return this; }
        abortSignal(signal) { this.signal = signal || null; return this; }
        then(resolve, reject) { return this._exec().then(resolve, reject); }
        _match(r) { return this.filters.every(f => f(r)); }

        _exec() {
            const t = this.table;
            const isView = t.startsWith('v_');
            const write = ['insert', 'update', 'upsert', 'delete'].includes(this.action);
            const op = { table: t, action: this.action, write, payload: this.payload, filterCols: this.filterCols.slice(), filterSpec: this.filterSpec.slice(), eq: { ...this.eqVals }, at: Date.now() };
            return mock._run(op, (db) => {
                if (!isView && !db[t]) return { error: pgError('42P01', `relation "${t}" does not exist`) };
                if (t === 'sessions' && !mock.features.updatedAtColumn) {
                    if (this.filterCols.includes('updated_at')) return { error: missingColumn(t, 'updated_at') };
                    const pl = Array.isArray(this.payload) ? this.payload : (this.payload ? [this.payload] : []);
                    if (pl.some(r => r && 'updated_at' in r)) return { error: missingColumn(t, 'updated_at') };
                }
                if (this.action === 'select') {
                    let rows = isView ? viewRows(db, t) : db[t].filter(r => this._match(r));
                    if (this.orderCol) rows = rows.slice().sort((a, b) => String(a[this.orderCol]).localeCompare(String(b[this.orderCol]), undefined, { numeric: true }));
                    const count = rows.length;
                    if (this.rangeFrom !== null) rows = rows.slice(this.rangeFrom, this.rangeTo + 1);
                    rows = clone(rows);
                    if (this.wantSingle) {
                        if (rows.length !== 1) return { error: pgError('PGRST116', 'JSON object requested, multiple (or no) rows returned') };
                        return { data: rows[0] };
                    }
                    return { data: rows, count: this.withCount ? count : null };
                }
                if (this.action === 'insert') {
                    const list = (Array.isArray(this.payload) ? this.payload : [this.payload]).map(r => withDefaults(t, r));
                    db[t].push(...list);
                    const data = this.wantSingle ? clone(list[0]) : clone(list);
                    return { data: this.returning ? data : null, changed: [t] };
                }
                if (this.action === 'update') {
                    const rows = db[t].filter(r => this._match(r));
                    rows.forEach(r => {
                        Object.assign(r, clone(this.payload));
                        // trigger BEFORE UPDATE set_updated_at → now()
                        if (t === 'sessions' && mock.features.updatedAtColumn && mock.features.updatedAtTrigger) r.updated_at = nowStamp();
                    });
                    return { data: this.returning ? clone(rows) : null, changed: rows.length ? [t] : [] };
                }
                if (this.action === 'upsert') {
                    const list = Array.isArray(this.payload) ? this.payload : [this.payload];
                    const allCols = [...new Set(list.flatMap(r => Object.keys(r)))];
                    for (const raw of list) {
                        const row = {}; allCols.forEach(c => { row[c] = c in raw ? raw[c] : null; }); // defaultToNull
                        const existing = db[t].find(r => r.id === row.id);
                        if (existing) {
                            Object.assign(existing, clone(row));
                            if (t === 'sessions' && mock.features.updatedAtColumn && mock.features.updatedAtTrigger) existing.updated_at = nowStamp();
                        } else db[t].push(withDefaults(t, clone(row)));
                    }
                    return { data: null, changed: [t] };
                }
                if (this.action === 'delete') {
                    const before = db[t].length;
                    const removed = db[t].filter(r => this._match(r)).map(r => r.id);
                    db[t] = db[t].filter(r => !this._match(r));
                    const changed = [t];
                    if (t === 'sessions') { db.session_players = db.session_players.filter(p => !removed.includes(p.session_id)); changed.push('session_players'); }
                    if (t === 'members') { db.member_names = db.member_names.filter(n => !removed.includes(n.member_id)); changed.push('member_names'); }
                    return { data: null, changed: before !== db[t].length ? changed : [] };
                }
                return { error: pgError('XXXXX', 'mock: ação desconhecida') };
            }, this.signal);
        }
    }

    function rpc(name, args) {
        const op = { table: 'rpc:' + name, action: 'rpc', write: true, payload: args };
        let signal = null;
        const builder = {
            abortSignal(s) { signal = s || null; return builder; },
            then(resolve, reject) {
                return mock._run(op, (db) => {
                    if (name === 'sync_session_players') {
                        if (!db.sessions.find(s => s.id === args.p_session_id)) {
                            // FK real: session_players.session_id references sessions(id)
                            if ((args.p_rows || []).length) return { error: pgError('23503', 'insert or update on table "session_players" violates foreign key constraint') };
                        }
                        db.session_players = db.session_players.filter(p => p.session_id !== args.p_session_id);
                        (args.p_rows || []).forEach(r => db.session_players.push({ id: uuid(), session_id: args.p_session_id, ...r }));
                        return { data: null, changed: ['session_players'] };
                    }
                    if (name === 'sync_member_names') {
                        db.member_names = db.member_names.filter(n => n.member_id !== args.p_member_id);
                        (args.p_names || []).forEach(n => db.member_names.push({ id: uuid(), member_id: args.p_member_id, name: n }));
                        return { data: null, changed: ['member_names'] };
                    }
                    return { error: pgError('42883', `function ${name} does not exist`) };
                }, signal).then(resolve, reject);
            }
        };
        return builder;
    }

    // Cada cliente (página principal ou iframe) tem sua sessão de auth e seus
    // ouvintes; o banco e o Realtime são compartilhados.
    function makeClient(opts = {}) {
        const primary = opts.primary !== false;
        const name = opts.name || (primary ? 'A' : 'B');
        const own = { session: primary ? null : (mock.nextChildSession || null), listeners: primary ? mock.authListeners : [] };
        if (!primary) mock.nextChildSession = null;
        const getSess = () => (primary ? mock.session : own.session);
        const setSess = (v) => { if (primary) mock.session = v; else own.session = v; };
        const client = {
            __mock: true, __name: name,
            from: (t) => new Query(t === 'profiles' ? 'profiles' : t),
            rpc,
            channel(chName) {
                const ch = {
                    name: chName, client: name, removed: false, _handlers: [], _statusCb: null, createdAt: Date.now(),
                    on(type, filter, cb) { this._handlers.push({ table: filter.table, cb }); return this; },
                    subscribe(cb) { this._statusCb = cb; setTimeout(() => { if (!this.removed && cb) cb('SUBSCRIBED'); }, 1); return this; }
                };
                mock.channels.push(ch);
                return ch;
            },
            removeChannel(ch) { if (ch) ch.removed = true; return Promise.resolve('ok'); },
            getChannels() { return mock.channelsOf(name); },
            auth: {
                async getSession() { return { data: { session: getSess() } }; },
                async signInWithPassword() {
                    const s = { user: { id: 'mock-user-' + mock.role } };
                    setSess(s);
                    if (!mock.db.profiles.find(p => p.id === s.user.id)) mock.db.profiles.push({ id: s.user.id, role: mock.role });
                    return { data: { session: s }, error: null };
                },
                // Como no supabase-js real, SIGNED_OUT é entregue de forma
                // assíncrona (entregar dentro do signOut() fazia o logout() do
                // app reentrar em si mesmo — artefato do mock, não do app).
                async signOut() { setSess(null); setTimeout(() => own.listeners.forEach(cb => cb('SIGNED_OUT', null)), 0); return { error: null }; },
                onAuthStateChange(cb) { own.listeners.push(cb); return { data: { subscription: { unsubscribe() {} } } }; },
                async updateUser() { return { error: null }; },
                async resetPasswordForEmail() { return { error: null }; }
            }
        };
        mock.clients.push({ name, primary, client, setSession: setSess, getSession: getSess });
        return client;
    }

    mock.makeClient = makeClient;
    mock.nowStamp = nowStamp;
    mock.reset();
    window.__mockSupabase = mock;
    window.__mockClientName = 'A';
    window.supabase = { createClient: () => makeClient({ primary: true, name: 'A' }) };
})();
