// Cliente Supabase: leitura/escrita incremental por linha e sincronização em tempo real
let lastClosingDate = storage.get('last_closing_date') || '';
let supabaseClient = null;
let courtIdByName = {};
let memberIdByTitle = {};
let membersAsLoaded = {};
let _realtimeChannel = null;
let _publicPollTimer = null;
// Fica true só depois que a 1ª loadStateFromSupabase() desta sessão termina.
// Enquanto false, `state` ainda pode ser só o cache local (rq_pro_*) deste
// dispositivo — as automações de escrita (fechamento 22h, aulas automáticas)
// checam essa flag para nunca gravar no banco a partir de um retrato local
// desatualizado logo após o login/reabertura da página.
let hasLoadedOnce = false;

// ============================================================
// GERAÇÃO DA SESSÃO (STB-119/122/123) — todo login e todo logout incrementam
// este número. Uma continuação assíncrona (resposta de leitura, resultado de
// gravação, timer de reconexão, polling) captura a geração quando começa e,
// ao voltar, só toca em `state`, DOM, cache local ou canais se a geração
// ainda for a mesma. Sem isso, a continuação de um login abandonado abria o
// Realtime depois do logout, e a recusa tardia de uma gravação restaurava os
// dados operacionais na tela do perfil seguinte.
// Logout NÃO cancela gravações já enviadas ao servidor: elas podem ser
// aplicadas mesmo assim — só o efeito delas NESTA tela é descartado.
// ============================================================
let _sessionGen = 0;
function bumpSessionGen() { return ++_sessionGen; }
function currentSessionGen() { return _sessionGen; }
function isSessionCurrent(gen) { return gen === _sessionGen; }

function showSyncGate() {
    const el = document.getElementById('sync-gate');
    if (el) el.classList.remove('hidden');
}
function hideSyncGate() {
    const el = document.getElementById('sync-gate');
    if (el) el.classList.add('hidden');
}

function initSupabase() {
    if (!SUPABASE_URL.startsWith('http')) {
        showToast("Configure SUPABASE_URL e SUPABASE_ANON_KEY no topo do arquivo!", "warning");
        return;
    }
    supabaseClient = supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
    // Várias máquinas ficam logadas na mesma conta esportes/diretora por dias
    // (ver comentário em requestPasswordReset). Se a senha dessa conta é trocada
    // em QUALQUER uma delas, o Supabase invalida o refresh token de todas as
    // outras sessões abertas — a aba continua "logada" na UI, mas na próxima
    // renovação automática do token (a cada ~1h) o refresh falha com 400 e o
    // supabase-js dispara SIGNED_OUT sozinho. Sem escutar isso, a aba virava um
    // zumbi: seguia tentando gravar como anon pra sempre (42501 permission
    // denied), sem nunca voltar pra tela de login.
    supabaseClient.auth.onAuthStateChange((event) => {
        if (event === 'SIGNED_OUT' && currentUser && currentUser !== 'publico') {
            logout('Sessão expirada — faça login novamente.');
        }
    });
}

function ptBrDateToISO(dateStr) {
    if (!dateStr) return null;
    const parts = dateStr.split('/');
    if (parts.length !== 3) return null;
    const [d, m, y] = parts;
    return `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
}

function isoDateToPtBr(dateStr) {
    if (!dateStr) return null;
    const [y, m, d] = dateStr.split('-');
    return `${d}/${m}/${y}`;
}

function getCourtId(name) { return courtIdByName[name] || null; }
function getCourtName(id) { return Object.keys(courtIdByName).find(n => courtIdByName[n] === id) || null; }


let _lastConnectionState = null;
let _connectionToastsReady = false;
setTimeout(() => { _connectionToastsReady = true; }, 8000);

function setConnectionState(online) {
    const dot = document.getElementById('conn-dot');
    const label = document.getElementById('conn-label');
    if (dot) {
        dot.classList.toggle('bg-emerald-400', online);
        dot.classList.toggle('animate-pulse', online);
        dot.classList.toggle('bg-red-500', !online);
    }
    if (label) {
        label.innerText = online ? 'ONLINE' : 'OFFLINE';
        label.classList.toggle('text-emerald-400', online);
        label.classList.toggle('text-red-400', !online);
    }
    const statusEl = document.getElementById('cloud-status');
    if (statusEl) {
        statusEl.innerText = online ? 'CONECTADO' : 'SEM CONEXÃO';
        statusEl.classList.remove('text-gray-500');
        statusEl.classList.toggle('text-emerald-400', online);
        statusEl.classList.toggle('text-red-400', !online);
    }
    if (_connectionToastsReady && _lastConnectionState !== null && _lastConnectionState !== online) {
        showToast(
            online ? 'Conexão restabelecida — sincronizando.'
                   : 'Sem conexão! As alterações ficam só neste dispositivo até a internet voltar.',
            online ? 'success' : 'warning'
        );
    }
    _lastConnectionState = online;
}

// --- Leitura: reconstrói o state local a partir das tabelas do Supabase.
// Nunca faz merge parcial — o servidor é sempre a verdade completa, o que
// por si só impede o bug antigo de uma aba desatualizada apagar o banco.
// O "Max Rows" da API do Supabase (padrão 1000) corta a resposta no servidor
// mesmo que o cliente peça um .range() maior — só pedir um intervalo maior
// não resolve. A única forma confiável de trazer tudo é paginar de verdade:
// buscar em blocos e continuar até a página vir menor que o tamanho pedido.
//
// Crítico: sem uma ordenação que NUNCA empata, o Postgres não garante a
// mesma ordem entre a consulta da página 1 e a da página 2 — com milhares
// de linhas empatadas (ex.: session_players.position repete 0,1,2,3 em
// milhares de sessões), isso fazia linhas inteiras desaparecerem em
// silêncio entre uma página e outra (o "só aparece 1 jogador" era exatamente
// isso). `id` é único por linha, então ordenar por ele sempre garante uma
// ordem estável e cobertura completa.
// Busca a 1ª página já pedindo a contagem total, depois dispara todas as
// páginas restantes em paralelo (em vez de uma de cada vez) — como isso
// roda a cada reconexão em tempo real, buscar página por página em série
// deixava qualquer atualização visivelmente lenta com milhares de linhas.
async function fetchAllRows(table, applyQuery) {
    const pageSize = 1000;
    const buildQuery = (withCount) => {
        let q = supabaseClient.from(table).select('*', withCount ? { count: 'exact' } : undefined);
        if (applyQuery) q = applyQuery(q);
        return q.order('id');
    };
    const first = await buildQuery(true).range(0, pageSize - 1);
    if (first.error) return { data: null, error: first.error };
    const total = first.count ?? first.data.length;
    if (!first.data || first.data.length < pageSize || total <= pageSize) {
        return { data: first.data || [], error: null };
    }
    const pageCount = Math.ceil(total / pageSize);
    const rest = await Promise.all(
        Array.from({ length: pageCount - 1 }, (_, i) => {
            const p = i + 1;
            return buildQuery(false).range(p * pageSize, p * pageSize + pageSize - 1);
        })
    );
    const failed = rest.find(r => r.error);
    if (failed) return { data: null, error: failed.error };
    return { data: first.data.concat(...rest.map(r => r.data || [])), error: null };
}

// ============================================================
// LEITURA EM DUAS FASES — fetch* só busca (não toca em `state`); apply*
// aplica. Separar as fases permite ao agendador (abaixo) descartar uma
// resposta que ficou velha antes de ela sobrescrever o estado.
// ============================================================
async function fetchCourts() {
    const res = await supabaseClient.from('courts').select('*').order('sort_order');
    if (res.error) { console.error('Erro ao carregar "courts" do Supabase:', res.error); return null; }
    return res.data || [];
}
function applyCourts(rows) {
    courtIdByName = {};
    rows.forEach(c => { courtIdByName[c.name] = c.id; });
    state.courts = rows.map(c => c.name);
}

async function fetchMembers() {
    const [membersRes, namesRes] = await Promise.all([fetchAllRows('members'), fetchAllRows('member_names')]);
    if (membersRes.error || namesRes.error) {
        console.error('Erro ao carregar sócios do Supabase:', membersRes.error || namesRes.error);
        return null;
    }
    return { members: membersRes.data || [], names: namesRes.data || [] };
}
function applyMembers(d) {
    memberIdByTitle = {};
    const namesByMember = {};
    d.names.forEach(n => {
        (namesByMember[n.member_id] = namesByMember[n.member_id] || []).push(n.name);
    });
    const newMembers = {};
    d.members.forEach(m => {
        memberIdByTitle[m.membership_number] = m.id;
        newMembers[m.membership_number] = namesByMember[m.id] || [];
    });
    state.members = newMembers;
    // Retrato do banco: saveMembersBase() compara com ele para gravar só a diferença.
    membersAsLoaded = JSON.parse(JSON.stringify(newMembers));
}

async function fetchSettings() {
    const res = await supabaseClient.from('club_settings').select('*').eq('id', 1).single();
    if (res.error) { console.error('Erro ao carregar "club_settings" do Supabase:', res.error); return null; }
    return res.data || {};
}
function applySettings(row) {
    if (!row || row.id === undefined) return;
    state.settings.clubName = row.club_name;
    state.settings.primaryColor = row.primary_color;
    state.settings.theme = row.theme;
    // performance_mode não é lido: é preferência de cada aparelho
    // (localStorage), ver togglePerformanceMode() em settings.js.
    state.manuallyReleasedLessons = row.manually_released_lessons || [];
    // null = grade padrão embutida no cliente (FIXED_SCHEDULES em config.js)
    // segue valendo. Objeto salvo pelo editor de horários é a fonte de
    // verdade a partir daqui — mutação in-place porque FIXED_SCHEDULES é
    // `const` e outros arquivos (automation.js/editor.js) guardam a
    // referência ao mesmo objeto.
    if (row.fixed_schedules && typeof row.fixed_schedules === 'object') {
        Object.keys(FIXED_SCHEDULES).forEach(k => delete FIXED_SCHEDULES[k]);
        Object.assign(FIXED_SCHEDULES, row.fixed_schedules);
        storage.set('rq_pro_fixed_schedules', FIXED_SCHEDULES);
    }
}

function _sessionRowToLocal(s, rowPlayersSorted) {
    const local = {
        id: s.id,
        court: s.court_id ? getCourtName(s.court_id) : null,
        type: s.type || undefined,
        activity: s.activity,
        startTime: s.start_time,
        endTime: s.end_time,
        registrationTime: s.registration_time,
        registrationDate: isoDateToPtBr(s.registration_date),
        observation: s.observation,
        repeat: s.repeat,
        promotedFrom: s.promoted_from || undefined,
        players: rowPlayersSorted.map(p => p.name_snapshot),
        titles: rowPlayersSorted.map(p => p.title_snapshot || ''),
        queuePosition: s.queue_position
    };
    // Versão da linha no servidor (coluna updated_at + trigger em
    // supabase/schema.sql). Usada como precondição das gravações críticas e
    // para a "cerca" que prova que uma gravação sem resposta não será mais
    // aplicada (ver _resolveUnknownUpdate). Se o banco não devolver a coluna,
    // o campo fica ausente e as gravações seguem só com precondição de status.
    if (s.updated_at !== undefined && s.updated_at !== null) local.updatedAt = s.updated_at;
    if (s.created_at !== undefined && s.created_at !== null) local.createdAt = s.created_at;
    if (s.status === 'history') {
        local.date = isoDateToPtBr(s.history_date);
        local.weekday = s.weekday;
        local.playDuration = s.play_duration_min || 0;
        local.waitDuration = s.wait_duration_min || 0;
        local.tempoEsperaMin = s.wait_duration_min || 0;
        local.totalJogadores = rowPlayersSorted.length;
        local.periodoStr = getPeriodoStr(s.start_time);
        local.encerradoPor = s.encerrado_por;
        // Mesma forma que o encerramento local grava (ver historyActivity).
        local.activity = historyActivity(local);
    }
    if (s.status === 'withdrawn') {
        local.withdrawnAt = s.withdrawn_at;
        local.withdrawnDate = isoDateToPtBr(s.withdrawn_date);
    }
    return local;
}

// created_at do PostgREST tem microssegundos ("…12:00:00.123456+00:00");
// Date.parse só vai até ms. Chave comparável: segundos UTC + fração em 6 dígitos.
function _tsKey(t) {
    if (!t) return '~';
    const ms = Date.parse(t);
    if (Number.isNaN(ms)) return '~' + String(t);
    const m = /\d{2}:\d{2}:\d{2}\.(\d+)/.exec(t);
    return String(Math.floor(ms / 1000)).padStart(14, '0') + '.' + ((m ? m[1] : '') + '000000').slice(0, 6);
}
function compareWaitlistRows(a, b) {
    const qa = a.queue_position ?? Infinity, qb = b.queue_position ?? Infinity;
    if (qa !== qb) return qa < qb ? -1 : 1;
    const ca = _tsKey(a.created_at), cb = _tsKey(b.created_at);
    if (ca !== cb) return ca < cb ? -1 : 1;
    const ia = String(a.id), ib = String(b.id);
    return ia < ib ? -1 : ia > ib ? 1 : 0;
}
function _bucketSessionRows(rows, playersRows) {
    const playersBySession = {};
    (playersRows || []).forEach(p => {
        (playersBySession[p.session_id] = playersBySession[p.session_id] || []).push(p);
    });
    const buckets = { court: [], waitlist: [], withdrawn: [], history: [] };
    // STB-112: ordem determinística da fila, a MESMA da TV (v_public_waitlist
    // da 01b) e de reorder_waitlist: queue_position (nulos por último),
    // created_at, id. Antes o desempate dependia da ordem em que o servidor
    // devolvia as linhas — dois computadores podiam mostrar filas diferentes.
    const waitRows = (rows || []).filter(s => s.status === 'waitlist').sort(compareWaitlistRows);
    (rows || []).filter(s => s.status !== 'waitlist').concat(waitRows).forEach(s => {
        const rowPlayers = (playersBySession[s.id] || []).slice().sort((a, b) => a.position - b.position);
        buckets[s.status].push(_sessionRowToLocal(s, rowPlayers));
    });
    return buckets;
}

// Carga completa — inclui o histórico (só usado nos relatórios/dashboard).
// Usada no login/F5, não no tempo real.
async function fetchSessionsFull() {
    const [sessionsRes, playersRes] = await Promise.all([fetchAllRows('sessions'), fetchAllRows('session_players')]);
    if (sessionsRes.error || playersRes.error) {
        console.error('Erro ao carregar sessões do Supabase:', sessionsRes.error || playersRes.error);
        return null;
    }
    return { full: true, rows: sessionsRes.data, players: playersRes.data };
}

// Carga rápida para o tempo real: quadras/fila/desistências (dezenas de
// linhas) + o histórico do DIA (alimenta o "Painel ao vivo" do Início; sem
// isso um jogo encerrado em outro aparelho sumia das métricas até o F5).
async function fetchActiveSessions() {
    const sessionsRes = await fetchAllRows('sessions', q => q.neq('status', 'history'));
    if (sessionsRes.error) {
        console.error('Erro ao carregar sessões ativas do Supabase:', sessionsRes.error);
        return null;
    }
    const activeIds = sessionsRes.data.map(s => s.id);
    let players = [];
    if (activeIds.length > 0) {
        const playersRes = await supabaseClient.from('session_players').select('*').in('session_id', activeIds);
        if (playersRes.error) {
            console.error('Erro ao carregar jogadores das sessões ativas:', playersRes.error);
            return null;
        }
        players = playersRes.data || [];
    }
    let todayRows = null, todayPlayers = [];
    try {
        const todayIso = getAccurateNow().toLocaleDateString('sv-SE');
        const histRes = await fetchAllRows('sessions', q => q.eq('status', 'history').eq('history_date', todayIso));
        if (histRes.error) throw histRes.error;
        const ids = histRes.data.map(s => s.id);
        if (ids.length > 0) {
            const pr = await supabaseClient.from('session_players').select('*').in('session_id', ids);
            if (pr.error) throw pr.error;
            todayPlayers = pr.data || [];
        }
        todayRows = histRes.data;
    } catch (err) {
        // Não derruba o tempo real das quadras por causa do painel.
        console.error('Erro ao atualizar o histórico do dia:', err);
    }
    return { full: false, rows: sessionsRes.data, players, todayRows, todayPlayers };
}

// Último estado de sessões CONFIRMADO pelo servidor (cópia profunda). É para
// ele que a tela volta quando uma gravação é recusada — nunca um "desfazer"
// local por splice, que duplicava grupos quando uma recarga chegava entre o
// movimento otimista e a recusa (STB-111).
// Só é atualizado por (a) respostas de leitura NÃO obsoletas (STB-118) e
// (b) linhas devolvidas pelo servidor em gravações confirmadas
// (_confirmSessionRow). Uma resposta obsoleta nunca chega aqui: se chegasse,
// a próxima recusa "restauraria" a fila antiga.
let _confirmedSessions = null;
// queue_position confirmado pelo servidor, por id. A reordenação só grava as
// linhas cuja posição mudou em relação a ele (menos requisições e menos
// janelas de corrida).
let _serverQueuePos = new Map();
const _deepCopy = (v) => (typeof structuredClone === 'function' ? structuredClone(v) : JSON.parse(JSON.stringify(v)));

function applySessions(d) {
    const buckets = _bucketSessionRows(d.rows, d.players);
    state.bookings = buckets.court;
    state.waitlist = buckets.waitlist;
    state.withdrawals = buckets.withdrawn;
    const todayPtBr = getTodayDate();
    if (d.full) {
        state.history = buckets.history;
    } else if (d.todayRows) {
        const todayHist = _bucketSessionRows(d.todayRows, d.todayPlayers).history;
        state.history = state.history.filter(h => h.date !== todayPtBr).concat(todayHist);
    }
    _serverQueuePos = new Map();
    (d.rows || []).forEach(s => { if (s.status === 'waitlist') _serverQueuePos.set(String(s.id), s.queue_position); });
    _confirmedSessions = _deepCopy({
        bookings: state.bookings, waitlist: state.waitlist, withdrawals: state.withdrawals,
        todayHistory: state.history.filter(h => h.date === todayPtBr), date: todayPtBr
    });
    if (typeof dndState !== 'undefined' && dndState.active) dndState.syncsDuringDrag++;
}

function getServerQueuePos(id) { return _serverQueuePos.has(String(id)) ? _serverQueuePos.get(String(id)) : undefined; }

function restoreConfirmedSessions(gen = _sessionGen) {
    if (!isSessionCurrent(gen) || !_confirmedSessions) return false;
    const c = _deepCopy(_confirmedSessions);
    state.bookings = c.bookings;
    state.waitlist = c.waitlist;
    state.withdrawals = c.withdrawals;
    state.history = state.history.filter(h => h.date !== c.date).concat(c.todayHistory);
    saveLocal();
    return true;
}

// Atualiza o retrato confirmado com a linha que o PRÓPRIO servidor devolveu
// numa gravação confirmada. Sem isso, uma recusa logo depois de um sucesso
// "restaurava" o grupo para antes do sucesso até a próxima leitura — e, se
// essa leitura falhasse, a tela ficava com dados antigos.
function _confirmSessionRow(row, playersHint) {
    if (!_confirmedSessions || !row || !row.id) return;
    const c = _confirmedSessions;
    const id = String(row.id);
    let prev = null;
    for (const k of ['bookings', 'waitlist', 'withdrawals', 'todayHistory']) {
        const i = c[k].findIndex(x => String(x.id) === id);
        if (i !== -1) { prev = prev || c[k][i]; c[k].splice(i, 1); }
    }
    const src = (playersHint && playersHint.players) ? playersHint : (prev || _findLocalSession(id));
    const players = (src && src.players) || [];
    const titles = (src && src.titles) || [];
    const local = _sessionRowToLocal(row, players.map((n, i) => ({ name_snapshot: n, title_snapshot: titles[i] || '', position: i })));
    const bucket = { court: 'bookings', waitlist: 'waitlist', withdrawn: 'withdrawals', history: 'todayHistory' }[row.status];
    if (!bucket) return;
    if (bucket === 'todayHistory' && local.date !== c.date) return;
    c[bucket].push(_deepCopy(local));
    if (bucket === 'waitlist') c.waitlist.sort((a, b) => (a.queuePosition ?? 999999) - (b.queuePosition ?? 999999));
}

function _findLocalSession(id) {
    const k = String(id);
    for (const list of [state.bookings, state.waitlist, state.withdrawals, state.history]) {
        const x = (list || []).find(e => String(e.id) === k);
        if (x) return x;
    }
    return null;
}
function _knownVersion(id) {
    const x = _findLocalSession(id);
    if (x && x.updatedAt) return x.updatedAt;
    if (_confirmedSessions) {
        for (const k of ['bookings', 'waitlist', 'withdrawals', 'todayHistory']) {
            const y = _confirmedSessions[k].find(e => String(e.id) === String(id));
            if (y && y.updatedAt) return y.updatedAt;
        }
    }
    return null;
}
// Gravação confirmada: só a VERSÃO e a posição da fila vêm do servidor para o
// objeto local (os demais campos o usuário já vê pelo otimismo). Ignorada se a
// sessão do app mudou (logout/novo login) enquanto a gravação estava em voo.
function _afterConfirmedRow(row, gen, playersHint) {
    if (!row || !isSessionCurrent(gen)) return;
    const id = String(row.id);
    if (row.updated_at) {
        for (const list of [state.bookings, state.waitlist, state.withdrawals, state.history]) {
            (list || []).forEach(e => { if (String(e.id) === id) e.updatedAt = row.updated_at; });
        }
    }
    if (row.status === 'waitlist') _serverQueuePos.set(id, row.queue_position);
    else _serverQueuePos.delete(id);
    _confirmSessionRow(row, playersHint);
}

// ============================================================
// GRAVAÇÕES EM VOO — uma carga de sessões que começou antes (ou durante) uma
// gravação local traz o estado antigo e desfaria a mudança otimista na tela.
// O agendador espera as gravações terminarem e descarta respostas que ficaram
// velhas (a "época" mudou enquanto a consulta estava em voo).
// Uma gravação conta como "em voo" desde que é PEDIDA (inclusive enquanto
// espera na fila de gravações da mesma linha ou da reordenação), não só
// enquanto a requisição HTTP está aberta.
// ============================================================
const _writeTracker = {
    inflight: 0, epoch: 0, _idle: [],
    begin() { this.inflight++; this.epoch++; },
    end() {
        this.inflight = Math.max(0, this.inflight - 1); this.epoch++;
        if (this.inflight === 0) this._idle.splice(0).forEach(r => r());
    },
    idle(timeoutMs = 5000) {
        if (this.inflight === 0) return Promise.resolve();
        return new Promise(r => { this._idle.push(r); setTimeout(r, timeoutMs); });
    }
};

// ============================================================
// AGENDADOR DE SINCRONIZAÇÃO (STB-016/017/024/030, STB-118)
//  - pedidos viram invalidações pendentes (Set: agrupa repetidos, preserva
//    tabelas diferentes); nada é descartado;
//  - uma carga por vez (single-flight): respostas nunca chegam fora de ordem
//    — duas cargas completas pedidas em sequência viram duas rodadas, nunca
//    duas consultas concorrentes cujas respostas pudessem se inverter;
//  - o que chegou durante uma carga roda logo depois, uma vez;
//  - teto de rodadas seguidas evita laço; a geração invalida tudo no
//    logout/login.
// STB-118: uma resposta de sessões que ficou velha (gravação local durante a
// consulta) NÃO toca em nada de sessões — nem quadras/fila, nem histórico,
// nem o retrato confirmado. Só agenda nova leitura. Se essa nova leitura
// falhar, a tela continua com o estado local mais recente (otimista), nunca
// volta para o retrato antigo da resposta descartada.
// ============================================================
const _syncScheduler = { running: false, pending: new Set(), timer: null, timerAt: 0, generation: 0, reqSeq: 0, waiters: [], stats: { cycles: 0, staleDiscarded: 0 } };
const _SYNC_EXPAND = {
    full: ['courts', 'sessionsFull', 'members', 'settings'],
    sessionsFull: ['sessionsFull'], // só a parte de sessões da carga completa (nova tentativa após resposta velha)
    courts: ['courts', 'sessions'], // court_id -> nome muda; sessions precisa recalcular
    sessions: ['sessions'], members: ['members'], settings: ['settings']
};
const _RELOAD_MAP = { sessions: 'sessions', session_players: 'sessions', courts: 'courts', members: 'members', member_names: 'members', club_settings: 'settings' };
const _RECONCILE_PARTS = ['courts', 'sessions', 'members', 'settings'];

function requestSync(parts, opts = {}) {
    if (!supabaseClient) return Promise.resolve(false);
    const s = _syncScheduler;
    const ticket = ++s.reqSeq;
    (Array.isArray(parts) ? parts : [parts]).forEach(p => { if (_SYNC_EXPAND[p]) s.pending.add(p); });
    const done = new Promise(res => s.waiters.push({ ticket, res }));
    if (!s.running) {
        const delay = opts.delay ?? 80;
        const at = Date.now() + delay;
        // Debounce sem inanição: o timer não é empurrado para frente por novos
        // eventos; só é antecipado por pedidos urgentes (delay menor).
        if (!s.timer || at < s.timerAt) {
            clearTimeout(s.timer);
            s.timerAt = at;
            s.timer = setTimeout(() => { s.timer = null; _drainSync(); }, delay);
        }
    }
    return done;
}

async function _drainSync() {
    const s = _syncScheduler;
    if (s.running) return;
    s.running = true;
    const gen = s.generation;
    try {
        let rounds = 0;
        while (s.pending.size && gen === s.generation) {
            if (++rounds > 5) {
                // Mudanças sem parar: dá um respiro em vez de girar em laço.
                if (!s.timer) { s.timerAt = Date.now() + 500; s.timer = setTimeout(() => { s.timer = null; _drainSync(); }, 500); }
                break;
            }
            const covered = s.reqSeq;
            const parts = new Set(s.pending);
            s.pending.clear();
            let ok = false;
            try { ok = await _runSyncCycle(parts, gen); }
            catch (err) { console.error('Erro ao sincronizar:', err); if (gen === s.generation) setConnectionState(false); }
            if (gen !== s.generation) break;
            // Só libera quem esperava se nada ficou pendente (ex.: resposta de
            // sessões descartada por estar velha → ainda vai buscar de novo).
            if (!s.pending.size) s.waiters = s.waiters.filter(w => { if (w.ticket <= covered) { w.res(ok); return false; } return true; });
        }
    } finally {
        // Só a rodada da geração atual pode limpar/rearmar: uma rodada antiga
        // que termina depois do logout não pode marcar "livre" o agendador
        // da sessão nova (cancelPendingSync já o liberou).
        if (gen === s.generation) {
            s.running = false;
            if (s.pending.size && !s.timer && supabaseClient) {
                s.timerAt = Date.now();
                s.timer = setTimeout(() => { s.timer = null; _drainSync(); }, 0);
            }
        }
    }
}

async function _runSyncCycle(parts, gen) {
    const keys = new Set();
    parts.forEach(p => (_SYNC_EXPAND[p] || []).forEach(k => keys.add(k)));
    if (keys.has('sessionsFull')) keys.delete('sessions');
    const userFacingFull = parts.has('full');
    const wantsFullSessions = keys.has('sessionsFull');
    const touchesSessions = keys.has('sessions') || wantsFullSessions;
    if (touchesSessions) await _writeTracker.idle();
    if (gen !== _syncScheduler.generation) return false;
    const epoch0 = _writeTracker.epoch;
    const FETCH = { courts: fetchCourts, sessions: fetchActiveSessions, sessionsFull: fetchSessionsFull, members: fetchMembers, settings: fetchSettings };
    const order = [...keys];
    _syncScheduler.stats.cycles++;
    const results = await Promise.all(order.map(k => FETCH[k]()));
    // Logout (ou troca de conta) enquanto a consulta estava em voo: descarta,
    // senão dados de staff voltariam para o `state` depois de limpos.
    if (gen !== _syncScheduler.generation) return false;
    const data = {};
    order.forEach((k, i) => { data[k] = results[i]; });
    const failed = order.filter(k => data[k] === null);
    if (failed.length) {
        console.error(`Erro ao sincronizar (${failed.join(', ')}) — ver erros acima.`);
        if (userFacingFull) showToast("Falha ao carregar dados da nuvem — mostrando último snapshot salvo neste dispositivo.", "error");
        setConnectionState(false);
        return false;
    }
    if (data.courts) applyCourts(data.courts); // antes das sessões: court_id → nome
    if (data.members) applyMembers(data.members);
    if (data.settings) applySettings(data.settings);
    let sessionsApplied = false;
    if (touchesSessions) {
        const stale = _writeTracker.epoch !== epoch0 || _writeTracker.inflight > 0;
        if (stale) {
            _syncScheduler.stats.staleDiscarded++;
            console.info('[sync] resposta de sessões descartada (gravação local durante a consulta) — buscando de novo');
            _syncScheduler.pending.add(wantsFullSessions ? 'sessionsFull' : 'sessions');
        } else {
            applySessions(data.sessionsFull || data.sessions);
            sessionsApplied = true;
        }
    }
    saveLocal();
    render();
    setConnectionState(true);
    // As automações (22h, aulas) só gravam depois que as SESSÕES de uma carga
    // completa foram de fato aplicadas nesta sessão do app.
    if (wantsFullSessions && sessionsApplied) hasLoadedOnce = true;
    return true;
}

// Carga completa (login, F5, importação) — devolve true/false.
function loadStateFromSupabase() {
    return requestSync('full', { delay: 0 });
}

// Carga seletiva: só a(s) fonte(s) da tabela que mudou.
function loadStateIncremental(changedTable, opts = {}) {
    const part = _RELOAD_MAP[changedTable] || changedTable;
    return requestSync(part, opts);
}

// Descarta pedidos pendentes e invalida cargas em voo (logout/login).
function cancelPendingSync() {
    const s = _syncScheduler;
    s.generation++;
    clearTimeout(s.timer); s.timer = null;
    s.pending.clear();
    s.running = false; // a rodada antiga, se houver, termina sem efeito (ver finally de _drainSync)
    s.waiters.splice(0).forEach(w => w.res(false));
    hasLoadedOnce = false;
}

// --- Realtime (staff autenticado): qualquer mudança vira um pedido de
// recarga da fonte afetada — nunca um merge parcial local.
// STB-119: o canal pertence à geração da sessão em que foi aberto. Handlers,
// status e o timer de reconexão de um canal de sessão anterior não fazem nada.
let _realtimeRetryTimer = null;
let _realtimeRetryDelay = 3000;
let _realtimeNeedsReconcile = false;

function startRealtimeSync() {
    if (!supabaseClient || _realtimeChannel) return;
    // Só staff autenticado tem canal; o Público usa polling das views redigidas.
    if (!currentUser || currentUser === 'publico') return;
    const gen = _sessionGen;
    const ch = supabaseClient.channel('rq_business_tables');
    ch.__rqGen = gen;
    _realtimeChannel = ch;
    const alive = () => _realtimeChannel === ch && isSessionCurrent(gen);
    ['sessions', 'session_players', 'courts', 'members', 'member_names', 'club_settings'].forEach(table => {
        ch.on('postgres_changes', { event: '*', schema: 'public', table }, () => {
            if (alive()) loadStateIncremental(table);
        });
    });
    ch.subscribe((status, err) => {
        if (!alive()) return; // canal antigo já descartado
        console.log('[realtime] status:', status, err || '');
        if (status === 'SUBSCRIBED') {
            _realtimeRetryDelay = 3000;
            if (_realtimeNeedsReconcile) {
                // O que mudou durante a queda não gerou evento para este
                // aparelho: recarrega tudo que o tempo real cobre.
                _realtimeNeedsReconcile = false;
                requestSync(_RECONCILE_PARTS, { delay: 0 });
            }
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
            // Sem isso, uma falha de inscrição ficava muda e o canal antigo
            // continuava vivo no cliente ao lado do novo.
            console.error('[realtime] canal caiu:', status, err || '');
            _realtimeNeedsReconcile = true;
            _realtimeChannel = null;
            try { supabaseClient.removeChannel(ch); } catch (e) {}
            clearTimeout(_realtimeRetryTimer);
            const delay = _realtimeRetryDelay;
            _realtimeRetryDelay = Math.min(_realtimeRetryDelay * 2, 30000);
            _realtimeRetryTimer = setTimeout(() => {
                _realtimeRetryTimer = null;
                if (isSessionCurrent(gen) && currentUser && currentUser !== 'publico') startRealtimeSync();
            }, delay);
        }
    });
}
function stopRealtimeSync() {
    clearTimeout(_realtimeRetryTimer); _realtimeRetryTimer = null;
    _realtimeRetryDelay = 3000;
    _realtimeNeedsReconcile = false;
    if (_realtimeChannel) {
        const ch = _realtimeChannel;
        _realtimeChannel = null; // antes de remover: o CLOSED resultante é ignorado
        try { supabaseClient.removeChannel(ch); } catch (e) {}
    }
    cancelPendingSync();
}

// --- Painel público (perfil "publico", sem login): consome as views
// redigidas via polling simples (não precisa de tempo real segundo a segundo)
// e nunca recebe nome/título de sócio — ver supabase/schema.sql.
// STB-123: uma consulta por vez por geração do polling; parar o polling (ou
// trocar de perfil) invalida a resposta em voo; respostas fora de ordem são
// descartadas pelo número de sequência. Uma resposta do Público nunca é
// aplicada depois que a aba entrou como staff (e vice-versa: o polling só
// existe no perfil Público).
const _publicPoll = { timer: null, gen: 0, seq: 0, applied: 0, inflightGen: null, again: false, stats: { started: 0, applied: 0, discarded: 0, skipped: 0 } };
async function loadPublicState(opts = {}) {
    if (!supabaseClient) return;
    const P = _publicPoll;
    if (currentUser !== 'publico') return;
    if (P.inflightGen === P.gen) {
        // Já há uma consulta desta geração em voo: o tick do intervalo é
        // descartado; um pedido explícito (F5 do painel, internet voltou)
        // roda logo depois que a atual terminar.
        if (opts.fromTimer) P.stats.skipped++; else P.again = true;
        return;
    }
    const gen = P.gen, sGen = _sessionGen, seq = ++P.seq;
    P.inflightGen = gen;
    P.stats.started++;
    const current = () => gen === P.gen && isSessionCurrent(sGen) && currentUser === 'publico';
    try {
        const [viewRes, waitRes] = await Promise.all([
            supabaseClient.from('v_public_courts').select('*'),
            supabaseClient.from('v_public_waitlist').select('*')
        ]);
        if (!current() || seq <= P.applied) { P.stats.discarded++; return; }
        if (viewRes.error || waitRes.error) throw viewRes.error || waitRes.error;
        P.applied = seq;
        P.stats.applied++;
        // v_public_courts já traz todas as quadras (mesmo livres), na ordem
        // certa — não precisa (e o perfil publico não tem acesso) à tabela
        // courts diretamente.
        state.courts = (viewRes.data || []).map(r => r.court_name);
        state.bookings = (viewRes.data || []).filter(r => r.session_id).map(r => ({
            id: r.session_id, court: r.court_name, type: r.type, activity: r.activity,
            startTime: r.start_time, endTime: r.end_time, observation: r.observation,
            // título de sócio nunca vem na view pública — só o nome mesmo.
            players: r.type ? [] : ((r.player_names && r.player_names.length) ? r.player_names : ['Quadra em uso'])
        }));
        state.waitlist = (waitRes.data || []).map(r => ({
            id: r.session_id, registrationTime: r.registration_time, activity: r.activity,
            players: [`${r.player_count || 0} jogador${r.player_count === 1 ? '' : 'es'}`]
        }));
        render();
        setConnectionState(true);
    } catch (err) {
        if (!current()) return;
        console.error("Erro ao carregar painel público:", err);
        setConnectionState(false);
    } finally {
        if (P.inflightGen === gen) P.inflightGen = null;
        if (P.again && gen === P.gen) { P.again = false; loadPublicState(); }
    }
}
function startPublicPolling() {
    stopPublicPolling(); // idempotente: nunca dois intervalos
    _publicPoll.timer = setInterval(() => loadPublicState({ fromTimer: true }), 5000);
    loadPublicState();
}
function stopPublicPolling() {
    const P = _publicPoll;
    if (P.timer) { clearInterval(P.timer); P.timer = null; }
    P.gen++;          // invalida a resposta em voo
    P.again = false;
}

// --- Escrita: cada helper grava só a linha (ou linhas) afetada(s) — nunca
// existe um "salvar tudo" que sobrescreva o banco inteiro (a causa raiz da
// perda de dados no Firebase).
function _showSyncError(err) {
    console.error("Erro ao salvar no Supabase:", err);
    showToast("Falha ao salvar na nuvem — dados gravados apenas neste dispositivo.", "error");
}

// ============================================================
// CICLO DE VIDA DE UMA GRAVAÇÃO (STB-021/047/110, STB-120, STB-121)
// Estados de um resultado:
//   ok        → o servidor devolveu a linha gravada (sucesso OPERACIONAL, não
//               só HTTP 2xx);
//   conflict  → a instrução rodou e não alterou nenhuma linha: a precondição
//               (status/quadra/versão) não valia mais, a linha não existe ou o
//               RLS a escondeu. Nada foi gravado. Não presume "registro
//               inexistente";
//   rejected  → o servidor RECUSOU com código (23505, 42501...); nada gravado;
//   unknown   → timeout, rede caída ou resposta ambígua: a gravação PODE ter
//               acontecido (abortar o HTTP não cancela a transação). Nunca
//               tratado como recusa. Fica pendente até haver evidência:
//               `resolve()` lê a linha e, se preciso, usa a "cerca" de versão
//               (ver _resolveUnknownUpdate).
// ============================================================
let WRITE_TIMEOUT_MS = 15000;
const _UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// UUID gerado no cliente: a sessão nasce com o id definitivo (sem id
// temporário Date.now()), e uma nova tentativa com o MESMO id não cria uma
// segunda linha — a chave primária recusa (idempotência por PK).
function newSessionId() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    const b = crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
    const h = [...b].map(x => x.toString(16).padStart(2, '0')).join('');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function _isUnknownOutcome(err) {
    if (!err) return true;
    if (err.name === 'AbortError' || err.name === 'TimeoutError') return true;
    if (!err.code) return true; // sem código do servidor = não houve resposta confirmada
    return /failed to fetch|networkerror|network request failed|load failed|timeout|aborterror/i.test(String(err.message || ''));
}
function _writeResult(err) {
    const unknown = _isUnknownOutcome(err);
    console.error(unknown ? 'Gravação sem confirmação do servidor:' : 'Gravação recusada pelo servidor:', err);
    return { ok: false, unknown, rejected: !unknown, error: err };
}
// STB-120: resposta de UPDATE com `.select()` — conta as linhas devolvidas.
// 0 linhas não é sucesso; resposta sem lista de linhas é ambígua (unknown).
function _classifyRowsResponse(res) {
    if (!res) return { ok: false, unknown: true, ambiguous: true, error: new Error('resposta vazia') };
    if (res.error) return _writeResult(res.error);
    if (!Array.isArray(res.data)) {
        console.error('Gravação com resposta ambígua (sem linhas devolvidas):', res);
        return { ok: false, unknown: true, ambiguous: true, error: new Error('resposta sem linhas') };
    }
    if (res.data.length === 0) return { ok: false, conflict: true };
    if (res.data.length > 1) {
        console.error('[integridade] UPDATE por id alterou mais de uma linha:', res.data.length);
        return { ok: false, rejected: true, integrity: true, error: new Error('mais de uma linha alterada') };
    }
    return { ok: true, row: res.data[0] };
}
// Toda escrita (e as leituras de verificação) ganha um prazo: sem isso uma
// requisição pendurada nunca resolvia e a operação ficava "em andamento" para
// sempre. Estourar o prazo dá resultado DESCONHECIDO, não recusa.
function _withTimeout(builder, ms = WRITE_TIMEOUT_MS) {
    if (!builder || typeof builder.abortSignal !== 'function') return builder;
    let signal;
    if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) signal = AbortSignal.timeout(ms);
    else { const c = new AbortController(); setTimeout(() => c.abort(), ms); signal = c.signal; }
    return builder.abortSignal(signal);
}

// Gravações da MESMA linha são serializadas neste cliente: a segunda só sai
// depois que a primeira respondeu, e então usa a versão (updated_at) que o
// servidor devolveu. Sem isso, duas gravações próprias em sequência rápida
// (reordenar e logo promover) colidiam na precondição de versão.
const _rowChains = new Map();
function _serializeRow(id, fn) {
    const k = String(id);
    const prev = _rowChains.get(k) || Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(() => {}, () => {});
    _rowChains.set(k, tail);
    tail.then(() => { if (_rowChains.get(k) === tail) _rowChains.delete(k); });
    return run;
}

async function _readSessionRow(id) {
    try {
        const res = await _withTimeout(supabaseClient.from('sessions').select('*').eq('id', id));
        if (res.error || !Array.isArray(res.data)) return { error: res.error || new Error('leitura ambígua') };
        return { row: res.data[0] || null };
    } catch (err) { return { error: err }; }
}

// Substitui os jogadores da sessão via RPC (uma transação no banco) — nunca
// DELETE e INSERT como duas chamadas separadas (ver sync_session_players em
// supabase/schema.sql). Devolve o erro (ou null).
async function _syncSessionPlayers(sessionId, players, titles) {
    const rows = (players || []).map((name, i) => ({
        name_snapshot: name, title_snapshot: (titles && titles[i]) || null,
        member_id: (titles && memberIdByTitle[titles[i]]) || null, position: i
    }));
    try {
        const { error } = await _withTimeout(supabaseClient.rpc('sync_session_players', { p_session_id: sessionId, p_rows: rows }));
        return error || null;
    } catch (err) { return err; }
}

function _localToSessionRow(local, status) {
    return {
        status,
        court_id: local.court ? getCourtId(local.court) : null,
        type: local.type || null,
        activity: local.activity || null,
        start_time: local.startTime || null,
        end_time: local.endTime || null,
        registration_time: local.registrationTime || null,
        registration_date: ptBrDateToISO(local.registrationDate),
        observation: local.observation || null,
        repeat: !!local.repeat,
        promoted_from: local.promotedFrom || null,
        queue_position: local.queuePosition ?? null,
        // Só preenchidos ao importar backups (histórico/desistências já arquivados)
        withdrawn_at: local.withdrawnAt || null,
        withdrawn_date: ptBrDateToISO(local.withdrawnDate),
        history_date: ptBrDateToISO(local.date),
        weekday: local.weekday || null,
        play_duration_min: local.playDuration ?? null,
        wait_duration_min: local.waitDuration ?? null,
        encerrado_por: local.encerradoPor || null
    };
}

function _chunkArray(arr, size) {
    const out = [];
    for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
    return out;
}

// Participantes esperados, no contrato de _syncSessionPlayers: uma linha por
// jogador, position = índice (a ordem faz parte do contrato), name_snapshot =
// nome enviado, title_snapshot = título ou null. Copiado no momento do pedido.
function _expectedPlayerRows(players, titles) {
    return (players || []).map((name, i) => ({ position: i, name: name, title: (titles && titles[i]) || null }));
}
function _playersMatch(rows, expected) {
    if (rows.length !== expected.length) return false;
    const sorted = rows.slice().sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
    return expected.every((e, i) => sorted[i].position === e.position && sorted[i].name_snapshot === e.name
        && (sorted[i].title_snapshot || null) === e.title);
}
// Inscrição sem confirmação (STB-109/121): a sessão existe? os participantes
// são EXATAMENTE os enviados?
//  'absent'     → a sessão não está no servidor;
//  'unresolved' → falha ao ler a sessão OU os jogadores (erro, exceção,
//                 resposta sem lista): sem evidência, a operação segue pendente
//                 (`sessionFound` diz se a sessão foi vista);
//  'partial'    → leitura válida, mas jogadores ausentes, incompletos ou
//                 diferentes (nome, título, ordem): gravação parcial;
//  'applied'    → sessão + participantes idênticos (zero esperados = lista vazia).
async function _resolveUnknownInsert(id, expected) {
    const read = await _readSessionRow(id);
    if (read.error) return { state: 'unresolved' };
    if (!read.row) return { state: 'absent' };
    let pr;
    try { pr = await _withTimeout(supabaseClient.from('session_players').select('position,name_snapshot,title_snapshot').eq('session_id', id)); }
    catch (err) { return { state: 'unresolved', sessionFound: true, row: read.row }; }
    if (!pr || pr.error || !Array.isArray(pr.data)) return { state: 'unresolved', sessionFound: true, row: read.row };
    if (_playersMatch(pr.data, expected)) return { state: 'applied', row: read.row };
    return { state: 'partial', reason: pr.data.length < expected.length ? 'incompleta' : 'divergente', row: read.row };
}
// STB-119/122: resultado de uma gravação que NÃO foi enviada porque a sessão
// do app que a pediu terminou (logout/troca de perfil) enquanto ela esperava.
function _staleWrite(kind, id, gen, extra) {
    return { ok: false, stale: true, notSent: true, kind, id, gen, ...(extra || {}) };
}

// Cria uma sessão nova com id gerado no cliente.
// LIMITAÇÃO (ETAPA 01b, proposta create_session): sessão e jogadores ainda
// são DUAS transações. Se a segunda falhar, a sessão existe sem jogadores —
// devolvemos { partial: true } para a tela reconciliar e avisar, em vez de
// fingir que nada foi gravado (STB-109).
// Idempotência por PK (STB-110/121): se o mesmo id já existe, é a nossa
// tentativa anterior (resposta perdida) que chegou ao banco — confirmamos
// lendo a linha, em vez de tratar como recusa.
async function dbInsertSessionR(local, status) {
    const gen = _sessionGen;
    _writeTracker.begin();
    try {
        if (!_UUID_RE.test(String(local.id))) local.id = newSessionId();
        const id = local.id;
        const expected = _expectedPlayerRows(local.players, local.titles);
        const expectedPlayers = expected.length;
        // ETAPA 01b: sessão + jogadores numa transação, repetível com o mesmo id.
        const viaRpc = await _dbCreateSessionRpc(local, status, gen);
        if (viaRpc !== null) return viaRpc;
        const resolve = () => _resolveUnknownInsert(id, expected);
        const row = { id, ..._localToSessionRow(local, status) };
        let res;
        try { res = await _withTimeout(supabaseClient.from('sessions').insert(row).select('*').single()); }
        catch (err) { res = { data: null, error: err }; }
        let confirmedRow = res.data || null;
        if (res.error) {
            const dupPk = res.error.code === '23505' && /sessions_pkey/.test(String(res.error.message || ''));
            if (!dupPk) {
                const r = _writeResult(res.error);
                return { ...r, kind: 'insert', id, gen, expectedPlayers, resolve: r.unknown ? resolve : null };
            }
            const read = await _readSessionRow(id);
            if (read.error || !read.row) return { ok: false, unknown: true, rejected: false, error: res.error, kind: 'insert', id, gen, expectedPlayers, resolve };
            confirmedRow = read.row;
        } else if (!confirmedRow) {
            return { ok: false, unknown: true, ambiguous: true, rejected: false, error: new Error('resposta sem linha'), kind: 'insert', id, gen, expectedPlayers, resolve };
        }
        // Gravação DEPENDENTE depois de uma espera: só sai se a sessão do app
        // que pediu a inscrição ainda é a atual (STB-119/122). A sessão já
        // enviada pode ter sido gravada sem jogadores (STB-109, ETAPA 01b).
        if (!isSessionCurrent(gen)) return _staleWrite('insert', id, gen, { sessionSent: true });
        let pErr = await _syncSessionPlayers(id, local.players, local.titles);
        if (pErr && isSessionCurrent(gen)) pErr = await _syncSessionPlayers(id, local.players, local.titles); // 1 nova tentativa (idempotente)
        if (!isSessionCurrent(gen)) return _staleWrite('insert', id, gen, { sessionSent: true });
        if (pErr) {
            const r = _writeResult(pErr);
            return { ...r, partial: true, unknown: true, rejected: false, id, kind: 'insert', gen, expectedPlayers, resolve };
        }
        _afterConfirmedRow(confirmedRow, gen, { players: local.players, titles: local.titles });
        return { ok: true, id, row: confirmedRow, kind: 'insert', gen };
    } finally {
        _writeTracker.end();
    }
}
// Compatibilidade: devolve o id ou null (avisa na tela em caso de falha).
async function dbInsertSession(local, status) {
    const r = await dbInsertSessionR(local, status);
    if (!r.ok && isSessionCurrent(r.gen)) _showSyncError(r.error);
    return r.ok ? r.id : null;
}

function _patchToRow(patch) {
    const row = {};
    if ('status' in patch) row.status = patch.status;
    if ('court' in patch) row.court_id = patch.court ? getCourtId(patch.court) : null;
    if ('type' in patch) row.type = patch.type || null;
    if ('activity' in patch) row.activity = patch.activity || null;
    if ('startTime' in patch) row.start_time = patch.startTime || null;
    if ('endTime' in patch) row.end_time = patch.endTime || null;
    if ('registrationTime' in patch) row.registration_time = patch.registrationTime || null;
    if ('observation' in patch) row.observation = patch.observation || null;
    if ('repeat' in patch) row.repeat = !!patch.repeat;
    if ('promotedFrom' in patch) row.promoted_from = patch.promotedFrom || null;
    if ('queuePosition' in patch) row.queue_position = patch.queuePosition;
    if ('withdrawnAt' in patch) row.withdrawn_at = patch.withdrawnAt || null;
    if ('withdrawnDate' in patch) row.withdrawn_date = ptBrDateToISO(patch.withdrawnDate);
    if ('date' in patch) row.history_date = ptBrDateToISO(patch.date);
    if ('weekday' in patch) row.weekday = patch.weekday || null;
    if ('playDuration' in patch) row.play_duration_min = patch.playDuration;
    if ('waitDuration' in patch) row.wait_duration_min = patch.waitDuration;
    if ('encerradoPor' in patch) row.encerrado_por = patch.encerradoPor || null;
    return row;
}

// Precondições compatíveis com o schema atual (sem RPC nova): a linha precisa
// AINDA estar no status/quadra que esta tela viu. `expect.court` é o nome da
// quadra (null = sem quadra).
function _applyExpect(q, expect) {
    if (!expect) return q;
    if ('status' in expect) q = q.eq('status', expect.status);
    if ('court' in expect) {
        if (expect.court === null) q = q.is('court_id', null);
        else { const cid = getCourtId(expect.court); if (cid) q = q.eq('court_id', cid); }
    }
    return q;
}
// O que identifica que a gravação "pegou" (STB-121): TODAS as colunas do
// patch efetivamente enviado. Campo omitido no patch não entra no alvo (não é
// comparado); limpeza explícita entra como null e exige null no banco.
// Representações equivalentes são normalizadas: '13:00' ≡ '13:00:00' (o
// Postgres devolve `time` com segundos), '' ≡ null ≡ ausente.
// LIMITE DE AUTORIA: se outro operador gravar exatamente o mesmo estado, a
// leitura não distingue quem gravou — os efeitos pedidos estão no banco, e o
// resultado é 'applied'. Atribuir autoria exige um id de operação persistido
// no servidor (idempotência transacional — ETAPA 01b).
const _TIME_RE = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?$/;
function _normCol(v) {
    if (v === undefined || v === null || v === '') return null;
    if (typeof v === 'string') {
        const t = _TIME_RE.exec(v);
        if (t) {
            const frac = (t[4] || '').replace(/0+$/, '');
            return `${t[1].padStart(2, '0')}:${t[2]}:${t[3] || '00'}${frac ? '.' + frac : ''}`;
        }
    }
    return v;
}
function _targetOf(row) {
    const t = {};
    for (const k of Object.keys(row)) t[k] = _normCol(row[k]);
    return t;
}
function _rowMatches(row, target) {
    const keys = Object.keys(target || {});
    return keys.length > 0 && keys.every(k => _normCol(row[k]) === target[k]);
}
// Só transições de status/quadra têm verificação por leitura (como antes):
// edições simples sem resposta seguem o caminho de "sem confirmação".
const _hasTransition = (row) => 'status' in row || 'court_id' in row;

// Resultado desconhecido de um UPDATE crítico → busca evidência:
//  1. lê a linha: se já está no estado-alvo, a gravação pegou ('applied');
//  2. se a versão mudou por outro motivo, a gravação (que exigia a versão
//     antiga) não pode mais ser aplicada ('superseded');
//  3. se a versão é a mesma, envia a CERCA: um UPDATE condicional que só
//     troca updated_at (o trigger set_updated_at grava now()). Se a cerca
//     pegar, a gravação original — que exigia a versão antiga — nunca mais
//     será aplicada, mesmo que ainda esteja em trânsito no servidor
//     ('not-applied', definitivo). Se o servidor não trocar a versão (trigger
//     ausente), não há como provar nada pelo cliente ('unresolved').
// Sem versão conhecida não existe cerca: só leitura ('unresolved' até ver o
// alvo). A garantia transacional definitiva é da ETAPA 01b.
let _fenceUnavailable = false;
const _fenceStats = { sent: 0, proved: 0, unavailable: 0 };
async function _resolveUnknownUpdate(id, target, T0, gen) {
    const read = await _readSessionRow(id);
    if (read.error) return { state: 'unresolved' };
    const row = read.row;
    if (!row) return { state: 'superseded', reason: 'ausente' };
    if (_rowMatches(row, target)) return { state: 'applied', row };
    if (!T0 || row.updated_at === undefined) return { state: 'unresolved' };
    if (row.updated_at !== T0) return { state: 'superseded', reason: 'alterado', row };
    if (_fenceUnavailable) return { state: 'unresolved' };
    // A cerca é uma GRAVAÇÃO: não sai depois de logout/troca de perfil (STB-119/122).
    if (gen !== undefined && !isSessionCurrent(gen)) return { state: 'stale-session' };
    _writeTracker.begin();
    let f;
    try {
        _fenceStats.sent++;
        f = await _withTimeout(supabaseClient.from('sessions').update({ updated_at: T0 }).eq('id', id).eq('updated_at', T0).select('*'));
    } catch (err) { f = { error: err }; }
    finally { _writeTracker.end(); }
    if (f.error || !Array.isArray(f.data)) return { state: 'unresolved' };
    if (f.data.length === 1) {
        if (f.data[0].updated_at !== T0) { _fenceStats.proved++; return { state: 'not-applied', reason: 'cerca', row: f.data[0] }; }
        _fenceUnavailable = true; _fenceStats.unavailable++;
        console.warn('[gravação] o banco não atualiza updated_at — sem cerca de versão; resultados desconhecidos só se resolvem por leitura');
        return { state: 'unresolved' };
    }
    const again = await _readSessionRow(id);
    if (again.error) return { state: 'unresolved' };
    if (again.row && _rowMatches(again.row, target)) return { state: 'applied', row: again.row };
    return { state: 'superseded', reason: 'alterado' };
}

// Atualiza só os campos passados em `patch`. `playersTitles` (opcional)
// reescreve os jogadores; omita para não tocá-los.
// opts.expect   → precondição de estado ({ status, court }) — STB-113/120/125;
// opts.critical → transição de status/quadra: exige também a versão conhecida
//                 da linha (updated_at), o que habilita a cerca acima.
async function dbUpdateSessionR(id, patch, playersTitles, opts = {}) {
    // opts.gen: geração da OPERAÇÃO que pediu esta gravação (operações de vários
    // passos, como a troca entre quadras). Sem ela, vale a geração atual.
    const gen = opts.gen !== undefined ? opts.gen : _sessionGen;
    _writeTracker.begin();
    try {
        return await _serializeRow(id, async () => {
            // STB-119/122: a geração foi capturada no PEDIDO; confere-se aqui, no
            // callback que de fato envia (pode ter esperado outra gravação da
            // mesma linha). Limpar _rowChains no logout não cancela callbacks já
            // encadeados — esta checagem é o que impede o envio.
            if (!isSessionCurrent(gen)) return _staleWrite('update', id, gen);
            const row = _patchToRow(patch);
            const T0 = opts.critical ? _knownVersion(id) : null;
            let q = supabaseClient.from('sessions').update(row).eq('id', id);
            q = _applyExpect(q, opts.expect);
            if (T0) q = q.eq('updated_at', T0);
            const target = _targetOf(row);
            let out;
            try { out = _classifyRowsResponse(await _withTimeout(q.select('*'))); }
            catch (err) { out = _writeResult(err); }
            Object.assign(out, { kind: 'update', id, gen, version: T0, target });
            if (out.unknown) {
                out.resolve = _hasTransition(row) ? () => _resolveUnknownUpdate(id, target, T0, gen) : null;
                return out;
            }
            if (!out.ok) return out;
            if (playersTitles) {
                // Gravação dependente depois de uma espera (STB-119/122).
                if (!isSessionCurrent(gen)) return _staleWrite('update', id, gen, { sessionSent: true, row: out.row });
                const pErr = await _syncSessionPlayers(id, playersTitles.players, playersTitles.titles);
                if (pErr) {
                    _afterConfirmedRow(out.row, gen);
                    return { ..._writeResult(pErr), partial: true, kind: 'update', id, gen };
                }
            }
            _afterConfirmedRow(out.row, gen, playersTitles);
            return out;
        });
    } finally {
        _writeTracker.end();
    }
}
// Compatibilidade: true/false (avisa na tela em caso de falha).
async function dbUpdateSession(id, patch, playersTitles, opts) {
    const r = await dbUpdateSessionR(id, patch, playersTitles, opts);
    if (!r.ok && isSessionCurrent(r.gen)) {
        if (r.conflict) showToast('A sessão foi alterada em outro computador — atualizando...', 'warning');
        else _showSyncError(r.error);
        if (r.conflict || r.unknown) requestSync('sessions', { delay: 0 });
    }
    return r.ok;
}

// STB-113: reordenação da fila SEM upsert. Cada linha recebe só
// `queue_position`, por UPDATE condicional (`id` + `status = 'waitlist'`).
// Uma reordenação nunca muda status, nunca recria linha excluída e nunca
// devolve à fila um grupo que outro computador promoveu, encerrou ou
// removeu: para ele o UPDATE não encontra linha (vai em `left`).
// LIMITAÇÃO (ETAPA 01b, reorder_waitlist): são N transações, não uma; duas
// reordenações simultâneas em computadores diferentes podem intercalar
// posições (sem perda nem ressurreição de grupos).
async function dbReorderWaitlist(changes) {
    const gen = _sessionGen;
    const out = { ok: true, left: [], rejected: [], unknown: [], stale: [], applied: 0, gen };
    if (!changes.length) return out;
    _writeTracker.begin();
    try {
        const results = await Promise.all(changes.map(c => _serializeRow(c.id, async () => {
            if (!isSessionCurrent(gen)) return _staleWrite('reorder', c.id, gen); // STB-119/122
            try {
                return _classifyRowsResponse(await _withTimeout(
                    supabaseClient.from('sessions').update({ queue_position: c.pos }).eq('id', c.id).eq('status', 'waitlist').select('*')));
            } catch (err) { return _writeResult(err); }
        }).then(r => ({ c, r }))));
        results.forEach(({ c, r }) => {
            if (r.ok) { out.applied++; _afterConfirmedRow(r.row, gen); }
            else if (r.stale) out.stale.push(c.id);
            else if (r.conflict) out.left.push(c.id);
            else if (r.unknown) out.unknown.push(c.id);
            else out.rejected.push(c.id);
        });
        out.ok = !out.left.length && !out.rejected.length && !out.unknown.length && !out.stale.length;
        return out;
    } finally { _writeTracker.end(); }
}

// Encerramento em lote (22h e fechamento retroativo) SEM upsert: cada linha
// só muda se AINDA estiver no status esperado. Uma linha que outro computador
// já encerrou, promoveu ou excluiu é pulada (`skipped`) — nunca recriada.
async function dbCloseSessionsConditional(items) {
    const gen = _sessionGen;
    const out = { done: [], skipped: [], rejected: [], unknown: [], stale: [], gen };
    if (!items.length) return out;
    _writeTracker.begin();
    try {
        const results = await Promise.all(items.map(it => _serializeRow(it.id, async () => {
            if (!isSessionCurrent(gen)) return _staleWrite('close', it.id, gen); // STB-119/122
            try {
                let q = supabaseClient.from('sessions').update(it.row).eq('id', it.id).eq('status', it.expectStatus);
                // O fechamento retroativo só pode afetar a mesma versão lida.
                if (it.expectCreatedAt && it.expectUpdatedAt) {
                    q = q.eq('created_at', it.expectCreatedAt).eq('updated_at', it.expectUpdatedAt);
                }
                return _classifyRowsResponse(await _withTimeout(q.select('*')));
            } catch (err) { return _writeResult(err); }
        }).then(r => ({ it, r }))));
        results.forEach(({ it, r }) => {
            if (r.ok) { out.done.push(it.id); _afterConfirmedRow(r.row, gen); }
            else if (r.stale) out.stale.push(it.id);
            else if (r.conflict) out.skipped.push(it.id);
            else if (r.unknown) out.unknown.push(it.id);
            else out.rejected.push(it.id);
        });
        return out;
    } finally { _writeTracker.end(); }
}

// Ação destrutiva e explícita (Ajustes). Com prazo (STB-117) e sem nova
// tentativa automática: um resultado desconhecido é avisado como tal.
async function dbDeleteAllSessions() {
    _writeTracker.begin();
    try {
        let res;
        try { res = await _withTimeout(supabaseClient.from('sessions').delete().not('id', 'is', null)); }
        catch (err) { res = { error: err }; }
        if (res.error) {
            const r = _writeResult(res.error);
            if (r.unknown) {
                showToast('Sem confirmação do servidor para a exclusão — confira os dados antes de repetir.', 'warning');
                requestSync('sessions', { delay: 0 });
            } else _showSyncError(res.error);
            return false;
        }
        return true;
    } finally { _writeTracker.end(); }
}

// ============================================================
// ETAPA 01b — MOVIMENTAÇÕES TRANSACIONAIS (RPCs de
// supabase/migrations/2026-12-01-etapa01b-rpcs-transacionais.sql)
//
// ATIVAÇÃO: `RPC01B_ENABLED` fica DESLIGADA até a migração ser aplicada e
// conferida no banco de produção (ver docs/stability/sprint-00/etapa-01b).
// Desligada, o app usa exatamente o caminho da 01a.2. Ligada, cada operação
// vira UMA chamada/UMA transação; se o banco responder que a função não
// existe (PGRST202 do PostgREST, 42883 do Postgres), NADA foi gravado e o app
// volta ao caminho anterior até recarregar a página.
//
// Contrato das RPCs: { status: applied|already|conflict|mismatch, reason, row|rows }.
//  applied/already → confirmado (repetição segura devolve 'already');
//  conflict        → estado esperado não vale mais; nada gravado;
//  mismatch        → (inscrição) o id já existe com outra composição; nada gravado.
// Resultado DESCONHECIDO (timeout/rede): `resolve()` REPETE a mesma chamada,
// que é idempotente — se a original chegou, a repetição devolve 'already'; se
// não chegou, aplica agora (o mesmo efeito que a original teria); se o
// estado mudou, devolve conflito e nada é gravado.
// ============================================================
let RPC01B_ENABLED = false;
let _rpc01b = 'unknown'; // 'unknown' | 'on' | 'off' (função ausente no banco)
const _rpc01bStats = { calls: 0, fallbacks: 0 };
function rpc01bActive() { return RPC01B_ENABLED && _rpc01b !== 'off'; }
function _rpcMissing(err) { return !!err && (err.code === 'PGRST202' || err.code === '42883'); }

// → { unavailable } | { result } (falha classificada) | { data } (resposta com status)
async function _callRpc01b(fn, params) {
    if (!rpc01bActive()) return { unavailable: true };
    _rpc01bStats.calls++;
    let res;
    try { res = await _withTimeout(supabaseClient.rpc(fn, params)); }
    catch (err) { res = { data: null, error: err }; }
    if (!res) return { result: { ok: false, unknown: true, ambiguous: true, error: new Error('resposta vazia') } };
    if (res.error) {
        if (_rpcMissing(res.error)) {
            _rpc01b = 'off'; _rpc01bStats.fallbacks++;
            console.warn(`[01b] ${fn} não existe no banco — usando o caminho anterior (aplique a migração da ETAPA 01b).`);
            return { unavailable: true };
        }
        return { result: _writeResult(res.error) };
    }
    const d = res.data;
    if (!d || typeof d !== 'object' || !['applied', 'already', 'conflict', 'mismatch'].includes(d.status)) {
        console.error(`[01b] ${fn}: resposta ambígua`, d);
        return { result: { ok: false, unknown: true, ambiguous: true, error: new Error('resposta da RPC sem status') } };
    }
    _rpc01b = 'on';
    return { data: d };
}
const _rpcRows = (d) => (Array.isArray(d.rows) ? d.rows : []).concat(d.row ? [d.row] : [], d.archived ? [d.archived] : []).filter(r => r && r.id);

// Executa uma RPC 01b com o ciclo de vida da 01a.2 (geração, gravações em voo,
// serialização por linha, resultado desconhecido com `resolve`).
// Devolve null se a RPC não está disponível (o chamador usa o caminho anterior).
async function _rpc01bWrite({ fn, params, kind, id, gen, target, playersHint }) {
    if (!rpc01bActive()) return null;
    _writeTracker.begin();
    try {
        return await _serializeRow(id, async () => {
            if (!isSessionCurrent(gen)) return _staleWrite(kind, id, gen);
            const c = await _callRpc01b(fn, params);
            if (c.unavailable) return null;
            const base = { kind, id, gen, target: target || null, rpc: fn };
            const confirm = (d) => _rpcRows(d).forEach(r => _afterConfirmedRow(r, gen, String(r.id) === String(id) ? playersHint : undefined));
            const resolve = async () => {
                if (!isSessionCurrent(gen)) return { state: 'stale-session' };
                _writeTracker.begin();
                let again;
                try { again = await _callRpc01b(fn, params); } finally { _writeTracker.end(); }
                if (!isSessionCurrent(gen)) return { state: 'stale-session' };
                if (again.unavailable || again.result) return { state: 'unresolved' };
                const d = again.data;
                if (d.status === 'applied' || d.status === 'already') { confirm(d); return { state: 'applied', row: d.row || null }; }
                if (d.status === 'mismatch') return { state: 'partial', reason: 'divergente', row: d.row || null };
                // conflito na repetição: a original não está gravada OU foi
                // superada por outra mudança — em ambos os casos nada mais será aplicado.
                return { state: kind === 'insert' ? 'not-applied' : 'superseded', reason: d.reason };
            };
            if (c.result) return { ...c.result, ...base, resolve: c.result.unknown ? resolve : null };
            const d = c.data;
            if (d.status === 'applied' || d.status === 'already') {
                confirm(d);
                return { ok: true, ...base, row: d.row || null, rows: d.rows || null, already: d.status === 'already', data: d };
            }
            if (d.status === 'mismatch') return { ok: false, rejected: true, mismatch: true, ...base, row: d.row || null, reason: d.reason };
            return { ok: false, conflict: true, ...base, reason: d.reason || null, data: d };
        });
    } finally { _writeTracker.end(); }
}

// Fila → quadra (STB-006/020). `patch`: { court, startTime?, endTime?, registrationTime?, promotedFrom? }.
// Sem RPC: o mesmo UPDATE condicional da 01a.2.
const _PROMOTE_COLS = { startTime: 'start_time', endTime: 'end_time', registrationTime: 'registration_time', promotedFrom: 'promoted_from' };
async function dbPromoteToCourtR(id, patch, opts = {}) {
    const gen = opts.gen !== undefined ? opts.gen : _sessionGen;
    const p = {};
    for (const [k, col] of Object.entries(_PROMOTE_COLS)) if (k in patch) p[col] = patch[k] || null;
    const full = { status: 'court', ...patch };
    const r = await _rpc01bWrite({
        fn: 'promote_to_court', kind: 'update', id, gen, target: _targetOf(_patchToRow(full)),
        params: { p_session: id, p_court: getCourtId(patch.court), p_patch: p, p_expected_status: 'waitlist' }
    });
    if (r !== null) return r;
    return dbUpdateSessionR(id, full, null, { expect: { status: 'waitlist' }, critical: true, gen });
}

// Linhas de jogadores no contrato de sync_session_players/create_session.
function _playerRows(players, titles) {
    return (players || []).map((name, i) => ({
        name_snapshot: name, title_snapshot: (titles && titles[i]) || null,
        member_id: (titles && memberIdByTitle[titles[i]]) || null, position: i
    }));
}

// Inscrição atômica (STB-109/110/112). Devolve null sem RPC.
async function _dbCreateSessionRpc(local, status, gen) {
    const id = local.id;
    const expected = _expectedPlayerRows(local.players, local.titles);
    const r = await _rpc01bWrite({
        fn: 'create_session', kind: 'insert', id, gen, playersHint: { players: local.players, titles: local.titles },
        params: { p_id: id, p_row: { id, ..._localToSessionRow(local, status) }, p_players: _playerRows(local.players, local.titles) }
    });
    if (r) r.expectedPlayers = expected.length;
    return r;
}

// Troca atômica entre quadras (STB-020/125). Devolve null sem RPC.
async function dbSwapCourtsR(idA, courtA, idB, courtB, opts = {}) {
    const gen = opts.gen !== undefined ? opts.gen : _sessionGen;
    return _rpc01bWrite({
        fn: 'swap_courts', kind: 'update', id: idA, gen, target: { court_id: _normCol(getCourtId(courtB)) },
        params: { p_a: idA, p_court_a: getCourtId(courtA), p_b: idB, p_court_b: getCourtId(courtB) }
    });
}

// Status manual: arquiva a atividade da quadra (se houver) e cria o status
// numa transação. `archivePatch` no formato de dbUpdateSession (sem status).
// Devolve null sem RPC.
async function dbSetManualStatusR(court, existing, archivePatch, statusLocal, opts = {}) {
    const gen = opts.gen !== undefined ? opts.gen : _sessionGen;
    const arch = archivePatch ? _patchToRow(archivePatch) : {};
    delete arch.status;
    const r = await _rpc01bWrite({
        fn: 'set_manual_status', kind: 'insert', id: statusLocal.id, gen,
        playersHint: { players: statusLocal.players, titles: statusLocal.titles },
        params: {
            p_court: getCourtId(court), p_expected_existing: existing ? existing.id : null, p_archive: arch,
            p_new_id: statusLocal.id, p_new_row: _localToSessionRow(statusLocal, 'court'),
            p_players: _playerRows(statusLocal.players, statusLocal.titles)
        }
    });
    if (r) r.expectedPlayers = (statusLocal.players || []).length;
    return r;
}

// Reversão do histórico (para a quadra ou para a frente da fila). Devolve null sem RPC.
async function dbRevertSessionR(id, target, court, patch, opts = {}) {
    const gen = opts.gen !== undefined ? opts.gen : _sessionGen;
    const p = {};
    if (patch && 'registrationTime' in patch) p.registration_time = patch.registrationTime || null;
    return _rpc01bWrite({
        fn: 'revert_session', kind: 'update', id, gen,
        target: target === 'court' ? { status: 'court', court_id: _normCol(getCourtId(court)) } : { status: 'waitlist' },
        params: { p_id: id, p_target: target, p_court: target === 'court' ? getCourtId(court) : null, p_patch: p }
    });
}

// Ordem da fila numa transação (STB-009/112/113). `ids`: ordem completa
// desejada. Devolve null sem RPC; senão o mesmo formato de dbReorderWaitlist.
async function dbReorderWaitlistRpc(ids) {
    const gen = _sessionGen;
    if (!rpc01bActive()) return null;
    _writeTracker.begin();
    try {
        const c = await _callRpc01b('reorder_waitlist', { p_ids: ids });
        if (c.unavailable) return null;
        const out = { ok: false, left: [], rejected: [], unknown: [], stale: [], arrived: [], applied: 0, gen, rpc: true };
        if (c.result) { (c.result.unknown ? out.unknown : out.rejected).push(...ids); return out; }
        const d = c.data;
        _rpcRows(d).forEach(r => _afterConfirmedRow(r, gen));
        out.applied = _rpcRows(d).length;
        out.left = (d.left || []).map(String);
        out.arrived = (d.arrived || []).map(String);
        out.ok = !out.left.length;
        return out;
    } finally { _writeTracker.end(); }
}

// ============================================================
// RECONCILIAÇÃO E OPERAÇÕES PENDENTES (STB-004/111/013, STB-121, STB-122)
// ============================================================

// Volta a tela para o último estado CONFIRMADO e busca o atual. Usado quando
// uma gravação foi recusada ou comprovadamente não aplicada.
// `restore: false`: não volta ao estado anterior — a tela só muda quando o
// servidor responder. Nada acontece se a sessão do app mudou (STB-122).
// Devolve true só se a leitura do servidor foi aplicada.
async function reconcileSessions(msg, type = 'warning', { restore = true, gen = _sessionGen } = {}) {
    if (!isSessionCurrent(gen)) return false;
    if (msg) showToast(msg, type);
    if (restore) restoreConfirmedSessions(gen);
    render();
    const ok = await requestSync('sessions', { delay: 0 });
    if (!isSessionCurrent(gen)) return false;
    render();
    return ok;
}

// Chaves (id do grupo, "court:<nome>", "form:inscricao") com operação em
// andamento. Enquanto uma chave está aqui, uma nova operação sobre ela é
// recusada: evita o reenvio que duplicava grupos quando a resposta anterior
// se perdia.
//  _pendingOps → operação em curso (liberada no fim da função que a abriu);
//  _heldKeys   → operação com resultado DESCONHECIDO ainda sem evidência: a
//                chave continua bloqueada mesmo depois que a função terminou,
//                até a verificação em segundo plano decidir (STB-121);
//  _timedLocks → operações de antes de uma recarga, ainda dentro da janela
//                em que poderiam ser aplicadas.
const _pendingOps = new Set();
const _heldKeys = new Map();
const _timedLocks = new Map();
const _holdTimers = new Set();
function _isLocked(k) {
    if (_pendingOps.has(k) || _heldKeys.has(k)) return true;
    const t = _timedLocks.get(k);
    if (t && t > Date.now()) return true;
    if (t) _timedLocks.delete(k);
    return false;
}
function beginOp(keys) {
    const k = keys.filter(Boolean).map(String);
    if (k.some(_isLocked)) {
        const held = k.some(x => _heldKeys.has(x) || _timedLocks.has(x));
        showToast(held
            ? 'Aguarde: a operação anterior com este grupo/quadra ainda não foi confirmada pelo servidor.'
            : 'Aguarde: a operação anterior com este grupo/quadra ainda está sendo confirmada.', 'warning');
        return null;
    }
    k.forEach(x => _pendingOps.add(x));
    k.__gen = _sessionGen; // dono da trava (STB-132)
    return k;
}
// STB-132: o fim de uma operação da sessão ENCERRADA não libera a mesma
// chave aberta pela sessão nova (o logout já limpou as travas antigas).
function endOp(keys) {
    if (keys && keys.__gen !== undefined && !isSessionCurrent(keys.__gen)) return;
    (keys || []).forEach(x => _pendingOps.delete(x));
}

// Marcadores mínimos de operações sem confirmação, para a recarga da página
// (sessionStorage da aba). Só UUIDs, status, id de quadra e horários/datas —
// nenhum nome, título, contagem de jogadores ou observação. Não prometem
// confirmação após a recarga: servem para avisar e bloquear a repetição
// durante a janela em que a gravação antiga ainda poderia chegar.
// Formato v2 (STB-121): `target` = colunas do patch enviado (normalizadas).
// Marcador sem `v: 2` (legado: só status/quadra) ou com alvo incompleto não
// tem dados suficientes para confirmar nada — fica como "não confirmada".
const _MARKER_PRIVATE_COLS = ['observation', 'encerrado_por'];
const _PENDING_KEY = 'rq_pending_ops';
const PENDING_WINDOW_MS = 120000;
function _readMarkers() {
    try { const v = JSON.parse(sessionStorage.getItem(_PENDING_KEY) || '[]'); return Array.isArray(v) ? v : []; } catch (e) { return []; }
}
function _writeMarkers(list) {
    try { if (list.length) sessionStorage.setItem(_PENDING_KEY, JSON.stringify(list)); else sessionStorage.removeItem(_PENDING_KEY); } catch (e) {}
}
function _addMarker(m) { _writeMarkers(_readMarkers().filter(x => x.opId !== m.opId).concat(m)); }
function _removeMarker(opId) { _writeMarkers(_readMarkers().filter(x => x.opId !== opId)); }
function _clearMarkers() { _writeMarkers([]); }

// Depois da 1ª carga completa de uma sessão staff: confere operações que
// estavam sem confirmação quando a página foi recarregada.
function recoverPendingOps() {
    const list = _readMarkers();
    if (!list.length) return;
    _clearMarkers();
    const now = Date.now();
    let confirmed = 0, unconfirmed = 0, insertsToCheck = 0;
    for (const m of list) {
        if (!m || !m.id || now - (m.at || 0) > 10 * 60000) continue;
        const local = _findLocalSession(m.id);
        let applied = false;
        if (m.kind === 'insert') {
            // Reauditoria A (STB-109/121): o marcador não guarda nomes nem
            // títulos (privacidade da aba), então após a recarga NÃO há como
            // comprovar composição e ordem dos jogadores. Presença da sessão e
            // quantidade de jogadores (inclusive zero) não são evidência:
            // a inscrição fica sem confirmação e o operador confere o grupo.
            insertsToCheck++;
            const until = (m.at || now) + PENDING_WINDOW_MS;
            if (until > now) (m.keys || []).forEach(k => _timedLocks.set(String(k), until));
            continue;
        }
        if (m.v !== 2 || m.incomplete) applied = false; // legado/insuficiente: nunca confirma
        else if (local) {
            const status = state.bookings.includes(local) ? 'court' : state.waitlist.includes(local) ? 'waitlist'
                : state.withdrawals.includes(local) ? 'withdrawn' : 'history';
            applied = _rowMatches(_localToSessionRow(local, status), m.target || {});
        }
        if (applied) confirmed++;
        else {
            unconfirmed++;
            const until = (m.at || now) + PENDING_WINDOW_MS;
            if (until > now) (m.keys || [m.id]).forEach(k => _timedLocks.set(String(k), until));
        }
    }
    if (confirmed) showToast(`${confirmed} operação(ões) feita(s) antes da recarga foi(ram) confirmada(s) pelo servidor.`, 'success');
    if (unconfirmed) showToast(`${unconfirmed} operação(ões) iniciada(s) antes da recarga não aparece(m) no servidor — confira antes de repetir.`, 'warning');
    if (insertsToCheck) showToast(`${insertsToCheck} inscrição(ões) feita(s) antes da recarga ficou(aram) sem confirmação dos jogadores — confira os jogadores do grupo antes de repetir.`, 'warning');
}

// Inscrição sem confirmação: o MESMO grupo reenviado reaproveita o MESMO id
// (a PK impede a duplicata se a primeira tentativa chegar depois — STB-110).
const _unknownInsertIds = new Map();
function insertSignature(entry, mode) {
    const pairs = (entry.players || []).map((p, i) => `${String((entry.titles || [])[i] || '').trim()}|${String(p).trim().toLowerCase()}`).sort();
    return JSON.stringify([mode, entry.activity || '', mode === 'court' ? (entry.court || '') : '', pairs]);
}
function reuseOrNewSessionId(sig) {
    const hit = _unknownInsertIds.get(sig);
    if (hit && Date.now() - hit.at < 10 * 60000) return hit.id;
    _unknownInsertIds.delete(sig);
    return newSessionId();
}
function rememberUnknownInsert(sig, id) { if (sig) _unknownInsertIds.set(sig, { id, at: Date.now() }); }
function forgetInsertId(id) { for (const [k, v] of _unknownInsertIds) if (v.id === id) _unknownInsertIds.delete(k); }

// Verificação em segundo plano de um resultado desconhecido que a primeira
// tentativa não resolveu. As chaves da operação ficam bloqueadas até haver
// evidência ou até a janela acabar (aí o aviso diz "não confirmada", nunca
// "não gravada").
const _HOLD_DELAYS = [2000, 4000, 8000, 15000, 30000, 60000];
function _watchUnresolved(result, keys, msgs, gen) {
    const token = {};
    const opId = newSessionId();
    (keys || []).forEach(k => _heldKeys.set(String(k), token));
    const target = {}; let incomplete = false;
    for (const [k, v] of Object.entries(result.target || {})) {
        if (_MARKER_PRIVATE_COLS.includes(k)) incomplete = true; else target[k] = v;
    }
    // Inscrição: o marcador só identifica a operação (sem nomes, títulos nem
    // contagem) — após recarga ela nunca é dada como confirmada (reauditoria A).
    _addMarker({ opId, v: 2, kind: result.kind, id: result.id, keys: keys || [], target, incomplete, at: Date.now() });
    let i = 0;
    const finish = () => {
        for (const [k, t] of _heldKeys) if (t === token) _heldKeys.delete(k);
        _removeMarker(opId);
    };
    const step = async () => {
        if (!isSessionCurrent(gen)) return;
        const v = result.resolve ? await result.resolve() : { state: 'unresolved' };
        if (!isSessionCurrent(gen)) return;
        if ((v.state === 'unresolved' || v.state === 'absent') && i < _HOLD_DELAYS.length) { schedule(); return; }
        finish();
        if (v.state === 'applied' || v.state === 'partial') {
            if (result.kind === 'insert') forgetInsertId(result.id);
            showToast(v.state === 'partial' ? (msgs.partialMsg || 'A gravação chegou ao servidor, mas incompleta — confira o grupo.')
                : (msgs.confirmedMsg || 'A operação pendente foi confirmada pelo servidor.'), v.state === 'partial' ? 'error' : 'success');
            requestSync('sessions', { delay: 0 });
        } else if (v.state === 'not-applied') {
            reconcileSessions(msgs.notAppliedMsg || 'A alteração não foi gravada — pode tentar de novo.', 'warning', { gen });
        } else if (v.state === 'superseded') {
            reconcileSessions(msgs.supersededMsg || 'O grupo foi alterado em outro computador — a tela mostra o estado atual.', 'warning', { restore: false, gen });
        } else {
            showToast(msgs.expiredMsg || 'Não foi possível confirmar a operação com o servidor — confira o estado atual antes de repetir.', 'warning');
            requestSync('sessions', { delay: 0 });
        }
    };
    const schedule = () => {
        const t = setTimeout(() => { _holdTimers.delete(t); step(); }, _HOLD_DELAYS[i++]);
        _holdTimers.add(t);
    };
    schedule();
}

// Trata o resultado de uma gravação de sessão de forma uniforme e devolve:
//  'ok'          → confirmada;
//  'conflict'    → precondição não valia mais (outro computador mexeu);
//  'rejected'    → recusada pelo servidor;
//  'confirmed'   → era desconhecida; a evidência mostrou que pegou;
//  'not-applied' → era desconhecida; a cerca provou que NÃO pegou;
//  'superseded'  → era desconhecida; a linha mudou e a gravação não pode mais pegar;
//  'unresolved'  → sem evidência: chaves seguem bloqueadas, verificação em 2º plano;
//  'stale-session' → logout/novo login enquanto isso: nada foi tocado.
// Mensagens de sucesso NUNCA são mostradas sem confirmação (STB-090).
async function settleWrite(result, msgs = {}) {
    const gen = result.gen ?? _sessionGen;
    if (!isSessionCurrent(gen)) return 'stale-session';
    if (result.ok) return 'ok';
    const syncFailedNote = 'Não foi possível buscar o estado atual do servidor — a tela mostra o último estado confirmado.';
    if (result.conflict) {
        const ok = await reconcileSessions(msgs.conflictMsg || msgs.rejectedMsg || 'O grupo foi alterado ou removido em outro computador — mostrando o estado atual.', 'warning', { gen });
        if (!ok && isSessionCurrent(gen)) showToast(syncFailedNote, 'warning');
        return isSessionCurrent(gen) ? 'conflict' : 'stale-session';
    }
    if (result.unknown) {
        showToast(msgs.unknownMsg || 'Sem confirmação do servidor — conferindo o estado real...', 'warning');
        const v = result.resolve ? await result.resolve() : { state: 'unresolved' };
        if (!isSessionCurrent(gen)) return 'stale-session';
        if (v.state === 'applied') {
            showToast(msgs.confirmedMsg || 'Confirmado pelo servidor.', 'success');
            await reconcileSessions(null, 'info', { restore: false, gen });
            return isSessionCurrent(gen) ? 'confirmed' : 'stale-session';
        }
        // Leitura válida mostrou gravação parcial/divergente (STB-109): não é
        // sucesso nem pendência — o operador precisa conferir o grupo.
        if (v.state === 'partial') {
            showToast(msgs.partialMsg || 'A gravação chegou ao servidor, mas incompleta — confira o grupo.', 'error');
            await reconcileSessions(null, 'info', { restore: false, gen });
            return isSessionCurrent(gen) ? 'partial' : 'stale-session';
        }
        if (v.state === 'not-applied') {
            await reconcileSessions(msgs.notAppliedMsg || 'A alteração não foi gravada — pode tentar de novo.', 'warning', { gen });
            return isSessionCurrent(gen) ? 'not-applied' : 'stale-session';
        }
        if (v.state === 'superseded') {
            await reconcileSessions(msgs.supersededMsg || 'O grupo foi alterado em outro computador — a tela mostra o estado atual.', 'warning', { restore: false, gen });
            return isSessionCurrent(gen) ? 'superseded' : 'stale-session';
        }
        // Sem evidência: não desfaz, não confirma, não libera a repetição.
        if (result.resolve) {
            result.target = result.target || null;
            _watchUnresolved(result, msgs.op, msgs, gen);
            showToast(msgs.pendingMsg || 'Ainda sem confirmação do servidor. A operação fica bloqueada até ser confirmada.', 'warning');
        }
        await reconcileSessions(null, 'info', { restore: false, gen });
        return isSessionCurrent(gen) ? 'unresolved' : 'stale-session';
    }
    const ok = await reconcileSessions(msgs.rejectedMsg || 'O servidor recusou a alteração — mostrando o estado atual.', 'warning', { gen });
    if (!ok && isSessionCurrent(gen)) showToast(syncFailedNote, 'warning');
    return isSessionCurrent(gen) ? 'rejected' : 'stale-session';
}

// Mensagem de sucesso de uma gravação CONFIRMADA, só se a sessão do app que a
// pediu ainda for a atual (STB-122: nada da sessão encerrada aparece na tela).
function okToast(result, msg, type = 'success') {
    if (result && result.ok && isSessionCurrent(result.gen)) showToast(msg, type);
}

// Logout/troca de perfil: nada da sessão anterior sobrevive na memória
// (retrato confirmado, travas, verificações em 2º plano, marcadores,
// mapeamentos de sócios). Gravações já enviadas podem ainda ser aplicadas
// no servidor — só o efeito delas nesta tela foi invalidado pela geração.
function clearSessionScopedState() {
    _confirmedSessions = null;
    _serverQueuePos = new Map();
    _pendingOps.clear();
    _heldKeys.clear();
    _timedLocks.clear();
    _holdTimers.forEach(t => clearTimeout(t)); _holdTimers.clear();
    _unknownInsertIds.clear();
    _rowChains.clear();
    memberIdByTitle = {};
    membersAsLoaded = {};
    _clearMarkers();
}

// Invariante: um id aparece uma vez só entre quadras e fila. Se quebrar, é
// erro de integridade: registra, avisa e deixa o servidor decidir.
let _integrityToastAt = 0;
function checkSessionInvariants() {
    const seen = new Set(), dup = new Set();
    for (const x of state.bookings) { const k = String(x.id); if (seen.has(k)) dup.add(k); seen.add(k); }
    for (const x of state.waitlist) { const k = String(x.id); if (seen.has(k)) dup.add(k); seen.add(k); }
    if (!dup.size) return true;
    console.error('[integridade] grupos com o mesmo id no estado local:', [...dup]);
    const keep = new Set();
    const firstOnly = (arr) => arr.filter(x => { const k = String(x.id); if (keep.has(k)) return false; keep.add(k); return true; });
    state.bookings = firstOnly(state.bookings);
    state.waitlist = firstOnly(state.waitlist);
    if (Date.now() - _integrityToastAt > 30000) {
        _integrityToastAt = Date.now();
        showToast('Registro duplicado detectado na tela — atualizando com o servidor.', 'warning');
    }
    requestSync('sessions', { delay: 0 });
    return false;
}

async function dbUpsertMember(title, names) {
    try {
        let memberId = memberIdByTitle[title];
        if (!memberId) {
            const { data, error } = await supabaseClient.from('members').insert({ membership_number: title }).select('id').single();
            if (error) throw error;
            memberId = data.id;
            memberIdByTitle[title] = memberId;
        }
        // RPC (uma transação) — mesmo motivo de _syncSessionPlayers acima:
        // nunca DELETE + INSERT como duas chamadas separadas.
        const { error } = await supabaseClient.rpc('sync_member_names', { p_member_id: memberId, p_names: names || [] });
        if (error) throw error;
        return true;
    } catch (err) { _showSyncError(err); return false; }
}

// Retorna true/false. Título com histórico (session_players.member_id) é
// rejeitado pela FK enquanto a migração
// supabase/migrations/2026-11-19-session-players-on-delete.sql não for aplicada.
async function dbDeleteMemberTitle(title) {
    try {
        const memberId = memberIdByTitle[title];
        if (!memberId) return true;
        const { error } = await supabaseClient.from('members').delete().eq('id', memberId);
        if (error) throw error;
        delete memberIdByTitle[title];
        return true;
    } catch (err) {
        if (err && err.code === '23503') {
            showToast(`O título ${title} tem jogos no histórico e não pode ser excluído até a migração do banco ser aplicada.`, 'error');
        } else {
            _showSyncError(err);
        }
        return false;
    }
}

// Sincroniza só o que mudou entre duas bases de sócios (títulos removidos,
// novos ou com nomes alterados). Usado pelo botão "Atualizar Base" — antes ele
// apagava e regravava a tabela inteira a cada salvamento.
async function dbSyncMembersDiff(oldMembers, newMembers) {
    const norm = (v) => Array.isArray(v) ? v : (v == null ? [] : [v]);
    let ok = true;
    for (const title of Object.keys(oldMembers || {})) {
        if (!(title in newMembers)) ok = (await dbDeleteMemberTitle(title)) && ok;
    }
    for (const [title, names] of Object.entries(newMembers || {})) {
        const before = oldMembers ? oldMembers[title] : undefined;
        if (before === undefined || JSON.stringify(norm(before)) !== JSON.stringify(norm(names))) {
            ok = (await dbUpsertMember(title, norm(names))) && ok;
        }
    }
    return ok;
}

// Sincroniza a lista de quadras com o texto livre editado em Configurações.
async function dbSyncCourts(names) {
    try {
        const existing = Object.keys(courtIdByName);
        const toRemove = existing.filter(n => !names.includes(n));
        for (const name of toRemove) {
            const { error } = await supabaseClient.from('courts').delete().eq('id', courtIdByName[name]);
            if (error) throw error;
            delete courtIdByName[name];
        }
        for (let i = 0; i < names.length; i++) {
            if (courtIdByName[names[i]]) {
                const { data, error } = await supabaseClient.from('courts').update({ sort_order: i }).eq('id', courtIdByName[names[i]]).select('id');
                if (error) throw error;
                if (!Array.isArray(data) || data.length !== 1) throw Object.assign(new Error(`A quadra ${names[i]} não foi atualizada (nenhuma linha alterada).`), { code: 'NOROWS' });
            } else {
                const { data, error } = await supabaseClient.from('courts').insert({ name: names[i], sort_order: i }).select('id').single();
                if (error) throw error;
                courtIdByName[names[i]] = data.id;
            }
        }
        return true;
    } catch (err) { _showSyncError(err); return false; }
}

async function dbSaveSettings(patch) {
    try {
        const row = {};
        if ('clubName' in patch) row.club_name = patch.clubName;
        if ('primaryColor' in patch) row.primary_color = patch.primaryColor;
        if ('theme' in patch) row.theme = patch.theme;
        if ('performanceMode' in patch) row.performance_mode = patch.performanceMode;
        if ('manuallyReleasedLessons' in patch) row.manually_released_lessons = patch.manuallyReleasedLessons;
        if ('fixedSchedules' in patch) row.fixed_schedules = patch.fixedSchedules;
        // STB-120: sucesso só com a linha devolvida (0 linhas = RLS/sem linha).
        const { data, error } = await supabaseClient.from('club_settings').update(row).eq('id', 1).select('id');
        if (error) throw error;
        if (!Array.isArray(data) || data.length !== 1) throw Object.assign(new Error('Configurações não foram gravadas (nenhuma linha alterada).'), { code: 'NOROWS' });
        return true;
    } catch (err) { _showSyncError(err); return false; }
}

// Substitui TODOS os dados — usado só pela importação de backup completo via
// JSON (ação administrativa rara e explícita).
// Substitui a base de sócios inteira em lote — usado só pela importação de
// backup (milhares de títulos; o padrão um-a-um seria milhares de round-trips).
async function dbBulkImportMembers(membersObj) {
    const { error: delErr } = await supabaseClient.from('members').delete().not('id', 'is', null);
    if (delErr) throw delErr;
    memberIdByTitle = {};
    const titles = Object.keys(membersObj || {});
    for (const chunk of _chunkArray(titles, 500)) {
        const { data, error } = await supabaseClient.from('members')
            .insert(chunk.map(title => ({ membership_number: title })))
            .select('id, membership_number');
        if (error) throw error;
        data.forEach(row => { memberIdByTitle[row.membership_number] = row.id; });
    }
    const nameRows = [];
    for (const title of titles) {
        const names = Array.isArray(membersObj[title]) ? membersObj[title] : [membersObj[title]];
        names.forEach(name => nameRows.push({ member_id: memberIdByTitle[title], name }));
    }
    for (const chunk of _chunkArray(nameRows, 500)) {
        const { error } = await supabaseClient.from('member_names').insert(chunk);
        if (error) throw error;
    }
}

// Insere sessões em lote (500 por vez) e recupera os UUIDs reais na mesma
// ordem de entrada — uma única instrução INSERT ... VALUES (...), (...)
// devolve as linhas do RETURNING na ordem em que foram listadas.
async function dbBulkInsertSessions(locals, status) {
    if (locals.length === 0) return;
    for (const chunk of _chunkArray(locals, 500)) {
        const rows = chunk.map(local => _localToSessionRow(local, status));
        const { data, error } = await supabaseClient.from('sessions').insert(rows).select('id');
        if (error) throw error;
        chunk.forEach((local, i) => { local.id = data[i].id; });
    }
    const playerRows = [];
    locals.forEach(local => {
        (local.players || []).forEach((name, i) => {
            playerRows.push({
                session_id: local.id, name_snapshot: name,
                title_snapshot: (local.titles && local.titles[i]) || null,
                member_id: (local.titles && memberIdByTitle[local.titles[i]]) || null,
                position: i
            });
        });
    });
    for (const chunk of _chunkArray(playerRows, 500)) {
        const { error } = await supabaseClient.from('session_players').insert(chunk);
        if (error) throw error;
    }
}

// Retorna true só se todas as etapas confirmarem. As funções db* que engolem
// o próprio erro e devolvem false agora interrompem a importação.
async function dbImportFullSystemData(importedState) {
    try {
        if (!(await dbDeleteAllSessions())) throw new Error('Falha ao apagar sessões');
        await dbBulkImportMembers(importedState.members || {});
        if (importedState.courts && !(await dbSyncCourts(importedState.courts))) throw new Error('Falha ao gravar quadras');
        if (importedState.settings && !(await dbSaveSettings(importedState.settings))) throw new Error('Falha ao gravar configurações');
        await dbBulkInsertSessions(importedState.bookings || [], 'court');
        await dbBulkInsertSessions((importedState.waitlist || []).map((w, i) => ({ ...w, queuePosition: i })), 'waitlist');
        await dbBulkInsertSessions(importedState.withdrawals || [], 'withdrawn');
        await dbBulkInsertSessions(importedState.history || [], 'history');
        return true;
    } catch (err) { _showSyncError(err); return false; }
}


function refreshCloudSync() {
    if (currentUser === 'publico') loadPublicState();
    else if (!currentUser) return;
    else loadStateFromSupabase();
}

// Recuperar sessão do usuário. "publico" é só uma preferência local (sem
// privilégio nenhum); diretora/esportes só são restaurados se existir uma
// sessão de verdade no Supabase Auth — um `rq_pro_user` salvo no
// localStorage não basta (isso seria só um "cadeado" decorativo no cliente).
async function restoreSession() {
    // Perfil da própria aba primeiro (F5); sem ele, o padrão do aparelho.
    // Um perfil de staff sempre exige sessão válida no Supabase Auth (abaixo).
    const savedUser = getTabProfile() || storage.get('rq_pro_user');
    if (savedUser === 'publico') {
        loginAs('publico', { restored: true });
        return;
    }
    if (supabaseClient) {
        // Se o usuário escolher um perfil enquanto estas consultas estão em
        // voo, a escolha dele vale — a restauração atrasada não o sobrescreve.
        const gen = _sessionGen;
        const { data: { session } } = await supabaseClient.auth.getSession();
        if (!isSessionCurrent(gen) || currentUser) return;
        if (session) {
            const { data: profile } = await supabaseClient.from('profiles').select('role').eq('id', session.user.id).single();
            if (!isSessionCurrent(gen) || currentUser) return;
            if (profile && USER_ROLES[profile.role]) {
                loginAs(profile.role, { restored: true });
                return;
            }
        }
    }
    // Sem sessão: garante que tela de login está visível e todas as views ocultas
    document.querySelectorAll('.view').forEach(v => v.classList.add('hidden'));
    const loginScreen = document.getElementById('login-screen');
    if (loginScreen) {
        loginScreen.style.display = 'flex';
        gsap.fromTo(loginScreen, { opacity: 0 }, { opacity: 1, duration: 0.4 });
    }
}
