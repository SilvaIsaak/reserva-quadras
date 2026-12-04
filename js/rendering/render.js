// Renderização das views (público, admin, dashboard) e navegação entre telas
function applyTheme() {
    let theme = state.settings.theme || 'dark';
    if(theme === 'auto') {
        const hour = new Date().getHours();
        theme = (hour >= 7 && hour < 18) ? 'light' : 'dark';
    }
    document.documentElement.setAttribute('data-theme', theme);
    updateThemeIcon();
}

function toggleTheme() {
    const themes = ['dark', 'light', 'auto'];
    const currentIdx = themes.indexOf(state.settings.theme || 'dark');
    const nextIdx = (currentIdx + 1) % themes.length;
    
    state.settings.theme = themes[nextIdx];
    applyTheme();
    saveLocal();
    // Só a conta esportes pode gravar club_settings (RLS). Para Público e
    // Diretora o tema é preferência local deste aparelho — antes a tentativa
    // de gravar falhava e mostrava "Falha ao salvar na nuvem" a cada clique.
    if (currentUser === 'esportes') dbSaveSettings({ theme: state.settings.theme });

    const labels = { 'dark': 'Escuro', 'light': 'Claro', 'auto': 'Automático' };
    showToast(`Tema ${labels[state.settings.theme]} ativado`, 'info');
}

function updateThemeIcon() {
    const icon = document.getElementById('theme-icon');
    if(!icon) return;
    
    const mode = state.settings.theme || 'dark';
    let iconClass = '';
    if(mode === 'auto') {
        iconClass = 'fas fa-wand-magic-sparkles text-indigo-400';
    } else if(mode === 'light') {
        iconClass = 'fas fa-sun text-amber-500';
    } else {
        iconClass = 'fas fa-moon text-indigo-400';
    }
    
    icon.className = iconClass + ' text-sm md:text-base';
}

if(!state.courts.includes("Quadra Rápida")) {
    state.courts.push("Quadra Rápida");
    storage.set('rq_pro_courts', JSON.stringify(state.courts));
}

// Datas dinâmicas via funções getTodayDate() e getWeekdayName()

function saveLocal() {
    storage.set('rq_pro_courts', state.courts);
    // STB-122: o cache operacional (reservas, fila, histórico, sócios) só é
    // gravado numa sessão staff. Um callback atrasado de uma sessão encerrada
    // (ou o perfil Público) nunca recria esse cache no aparelho.
    if (currentUser === 'esportes' || currentUser === 'diretora') {
        storage.set('rq_pro_bookings', state.bookings);
        storage.set('rq_pro_waitlist', state.waitlist);
        storage.set('rq_pro_withdrawals', state.withdrawals);
        storage.set('rq_pro_history', state.history);
        storage.set('rq_pro_members', state.members);
    }
    storage.set('rq_pro_settings', state.settings);
    storage.set('rq_pro_manually_released', state.manuallyReleasedLessons);
}

function switchView(view) {
    // Guard: check if currentUser has access
    if (currentUser && USER_ROLES[currentUser] && !USER_ROLES[currentUser].views.includes(view)) {
        return; // silently block
    }
    // STB-126: sair do Admin com um arraste em andamento cancela o gesto
    // (nada é gravado) antes de esconder a tela — senão a trava de render
    // sobrevivia e o Admin nunca mais era reconstruído.
    if (view !== 'admin' && typeof dndState !== 'undefined' && dndState.active) cancelActiveDrag('troca de aba');
    
    const targetView = document.getElementById(`${view}-view`);
    if(!targetView) return;

    state.currentView = view;
    
    const canvas = document.getElementById('tennis-canvas');
    const glass = document.getElementById('glass-overlay');
    if (view === 'public' && !state.settings.performanceMode) {
        if(canvas) canvas.style.display = 'block';
        if(glass) glass.style.display = 'block';
    } else {
        if(canvas) canvas.style.display = 'none';
        if(glass) glass.style.display = 'none';
    }

    const currentViewEl = document.querySelector('.view:not(.hidden)');
    if (currentViewEl && currentViewEl !== targetView) {
        gsap.to(currentViewEl, { 
            opacity: 0, 
            y: 10,
            duration: 0.2, 
            ease: "power2.in",
            onComplete: () => {
                currentViewEl.classList.add('hidden');
                showNewView(targetView, view);
            }
        });
    } else {
        showNewView(targetView, view);
    }
}

function showNewView(targetView, view) {
    targetView.classList.remove('hidden');
    document.querySelectorAll('.nav-link').forEach(l => {
        l.classList.remove('active', 'text-white');
        l.classList.add('text-gray-400');
    });
    const activeNavLink = document.getElementById(`nav-${view}`);
    if(activeNavLink) activeNavLink.classList.add('active', 'text-white');

    // Sincronizar bottom nav
    updateBottomNav(view);
    
    render();
    
    gsap.fromTo(targetView, 
        { opacity: 0, y: -10 }, 
        { opacity: 1, y: 0, duration: 0.4, ease: "power3.out" }
    );
}

function updateBottomNav(activeView) {
    document.querySelectorAll('#mobile-bottom-nav .bottom-nav-btn').forEach(btn => {
        btn.classList.remove('active');
    });
    const activeBtn = document.getElementById(`bnav-${activeView}`);
    if (activeBtn) activeBtn.classList.add('active');
}

function switchSettingsTab(tabId) {
    // Update buttons
    document.querySelectorAll('.settings-tab-btn').forEach(btn => {
        const isActive = btn.getAttribute('data-tab') === tabId;
        btn.classList.toggle('active', isActive);
        btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
    });

    // Update panels
    document.querySelectorAll('.settings-panel').forEach(panel => {
        if (panel.id === `settings-panel-${tabId}`) {
            panel.classList.add('active');
            gsap.fromTo(panel, { opacity: 0, y: 10 }, { opacity: 1, y: 0, duration: 0.3 });
        } else {
            panel.classList.remove('active');
        }
    });
}


let renderRequested = false;
// render() agenda UM render no próximo frame. A trava `renderRequested` é
// sempre liberada em `finally`: antes, uma exceção em qualquer parte (ex.: um
// registro malformado vindo do banco ou do cache) deixava a trava em true e
// NENHUM render seguinte executava — a tela congelava até o F5 (STB-033).
function render() {
    if (renderRequested) return;
    renderRequested = true;
    requestAnimationFrame(() => {
        try {
            _renderNow();
        } finally {
            renderRequested = false;
        }
    });
}

// Cada parte da tela é isolada: uma falha na grade pública não impede o Admin
// de atualizar (e vice-versa). A falha é registrada no console e avisada na
// tela — nunca escondida.
let _renderErrorToastAt = 0;
function reportRenderError(part, err, record) {
    window.__renderErrors = (window.__renderErrors || 0) + 1;
    console.error(`[render] falha ao montar "${part}"`, record !== undefined ? { registro: record } : '', err);
    if (Date.now() - _renderErrorToastAt > 60000) {
        _renderErrorToastAt = Date.now();
        try { showToast(`Erro ao exibir parte da tela (${part}). Os dados não foram alterados; avise a equipe técnica.`, 'error'); } catch (_) {}
    }
}
function _renderPart(part, fn) {
    try { fn(); } catch (err) { reportRenderError(part, err); }
}
// Monta o HTML de UM item (quadra, grupo da fila). Se o registro estiver
// malformado, mostra um cartão de erro no lugar dele em vez de derrubar a
// lista inteira. Para dados válidos devolve exatamente o mesmo HTML de antes.
function renderItemSafely(part, record, fn, fallbackHtml) {
    try { return fn(); }
    catch (err) {
        reportRenderError(part, err, record && (record.id ?? record));
        return fallbackHtml;
    }
}

function _renderNow() {
    if(state.settings.performanceMode) document.body.classList.add('performance-mode');
    else document.body.classList.remove('performance-mode');

    // O perfil Público (e a tela de login, antes de qualquer perfil) só
    // monta a grade pública: não monta Admin, Dashboard nem Ajustes —
    // antes o DOM oculto recebia o JSON completo de sócios do cache local.
    if (currentUser !== 'esportes' && currentUser !== 'diretora') {
        _renderPart('Público', renderPublic);
        return;
    }

    _renderPart('Integridade', checkSessionInvariants); // ids duplicados → corrige com o servidor
    _renderPart('Público', renderPublic);
    // Com um arraste em andamento, a fila e as quadras do Admin NÃO são
    // reconstruídas (isso destruía o nó arrastado e a instância SortableJS
    // ativa — o grupo "voltava" para a posição anterior). O estado continua
    // sendo atualizado; endDrag() aplica este render pendente (STB-008).
    // Também adia enquanto um gesto está em PREPARAÇÃO (pointerdown já
    // recebido, onStart ainda não): reconstruir o Admin nessa janela destruía
    // instâncias, zerava o estado global do SortableJS e um callback agendado
    // da biblioteca lançava exceção (achado no teste P-01).
    if (dndState.active) dndState.pendingRender = true;
    else if (dndGesturePending()) deferAdminRenderWhileGesturePending();
    else _renderPart('Admin', renderAdmin);
    _renderPart('Placar', renderHomeScoreboard);
    // Analytics de 30 dias é caro: só recalcula com o Início visível.
    // showNewView() chama render() ao entrar no Início, então nada fica velho.
    if (state.currentView === 'home') _renderPart('Início', updateDashboard);
    _renderPart('Ajustes', () => {
        const clubNameEl = document.getElementById('set-club-name');
        const courtsEl = document.getElementById('set-courts');
        const membersEl = document.getElementById('set-members');
        const performanceEl = document.getElementById('set-performance');
        // render() roda a cada evento de tempo real (ex.: alguém libera uma
        // quadra em outro dispositivo) — sem o check de foco, digitar em
        // Configurações enquanto isso acontece apaga o que já foi digitado.
        if(clubNameEl && document.activeElement !== clubNameEl) clubNameEl.value = state.settings.clubName;
        if(courtsEl && document.activeElement !== courtsEl) courtsEl.value = state.courts.join(', ');
        if(membersEl && document.activeElement !== membersEl) membersEl.value = JSON.stringify(state.members, null, 4);
        if(performanceEl) performanceEl.checked = state.settings.performanceMode;
    });
}


function updateDashboard() {
    const todayStr = getTodayDate();
    // Bloqueio/Chuva/Torneio vão para o histórico com playDuration, mas não
    // são jogos — a análise de 30 dias já os exclui; o painel do dia também.
    const todayHistory = state.history.filter(h => h.date === todayStr
        && !NON_PLAY_ACTIVITIES.includes(String(h.activity || '').toUpperCase()));
    const todayWithdrawals = state.withdrawals.filter(w => w.withdrawnDate === todayStr);
    // Contar quadras únicas, não reservas — nada impede hoje duas reservas
    // apontarem para a mesma quadra (sync duplicada/corrida entre dispositivos),
    // e nesse caso .length contava as duas, passando do total real de quadras.
    const occupied = new Set(state.bookings.filter(b => !b.type || b.type === 'lesson').map(b => b.court)).size;
    const wait = state.waitlist.length;
    const total = todayHistory.length;
    const withdrawals = todayWithdrawals.length;
    
    const avgPlay = todayHistory.length > 0 ? Math.round(todayHistory.reduce((acc, curr) => acc + (curr.playDuration || 0), 0) / todayHistory.length) : 0;
    const avgWait = todayHistory.length > 0 ? Math.round(todayHistory.reduce((acc, curr) => acc + (curr.waitDuration || 0), 0) / todayHistory.length) : 0;
    const totalMinToday = todayHistory.reduce((acc, curr) => acc + (curr.playDuration || 0), 0);
    
    const setElText = (id, text) => { const el = document.getElementById(id); if(el) el.innerText = text; };

    setElText('stat-occupied', occupied);
    setElText('stat-wait', wait);
    setElText('stat-total', total);
    setElText('stat-withdrawals', withdrawals);
    setElText('stat-avg', avgPlay > 0 ? `${avgPlay}m` : "--");
    setElText('stat-total-min', totalMinToday > 0 ? `${totalMinToday}m` : "--");
    setElText('stat-avg-wait', avgWait > 0 ? `${avgWait}m` : "--");
    
    const lessonsToday = todayHistory.filter(h => historyActivity(h).toLowerCase().includes('aula'));
    const batebolaToday = todayHistory.filter(h => historyActivity(h).toLowerCase().includes('bate'));
    const gamesToday = todayHistory.filter(h => ['simples', 'dupla'].some(term => historyActivity(h).toLowerCase().includes(term)));
    const rankingToday = todayHistory.filter(h => historyActivity(h).toLowerCase().includes('ranking'));
    
    setElText('stat-lessons-today', lessonsToday.length);
    setElText('stat-batebola-today', batebolaToday.length);
    setElText('stat-games-today', gamesToday.length);
    setElText('stat-ranking-today', rankingToday.length);
    
    const lessonsMin = lessonsToday.reduce((acc, curr) => acc + (curr.playDuration || 0), 0);
    const batebolaMin = batebolaToday.reduce((acc, curr) => acc + (curr.playDuration || 0), 0);
    const gamesMin = gamesToday.reduce((acc, curr) => acc + (curr.playDuration || 0), 0);
    const rankingMin = rankingToday.reduce((acc, curr) => acc + (curr.playDuration || 0), 0);
    
    setElText('stat-lessons-min', lessonsMin > 0 ? `${lessonsMin} min` : "-- min");
    setElText('stat-batebola-min', batebolaMin > 0 ? `${batebolaMin} min` : "-- min");
    setElText('stat-games-min', gamesMin > 0 ? `${gamesMin} min` : "-- min");
    setElText('stat-ranking-min', rankingMin > 0 ? `${rankingMin} min` : "-- min");
    
    // Ignorar marcadores automáticos: aulas entram no histórico com players: ["AULA"]
    // e bloqueios com ["BLOCKED"]/["RAIN"], que venciam qualquer sócio real na contagem.
    // O `|| []` também evita quebrar o dashboard num registro sem jogadores.
    const playerCounts = {};
    todayHistory.forEach(h => (h.players || []).forEach(p => {
        const key = String(p).toUpperCase();
        if (key === 'AULA' || NON_PLAY_ACTIVITIES.includes(key)) return;
        playerCounts[p] = (playerCounts[p] || 0) + 1;
    }));
    const topPlayer = Object.entries(playerCounts).sort((a,b) => b[1] - a[1])[0];
    setElText('stat-top-player', topPlayer ? topPlayer[0] : "--");
    
    const courtCounts = {}; todayHistory.forEach(h => courtCounts[h.court] = (courtCounts[h.court] || 0) + (h.playDuration || 0));
    const topCourt = Object.entries(courtCounts).sort((a,b) => b[1] - a[1])[0];
    setElText('stat-top-court', topCourt ? topCourt[0] : "--");
    setElText('stat-top-court-count', topCourt ? `${topCourt[1]} min` : "0 min");
    
    const hourCounts = {}; todayHistory.forEach(h => { const hour = h.startTime ? h.startTime.split(':')[0] : null; if(hour) hourCounts[hour] = (hourCounts[hour] || 0) + 1; });
    const peakHour = Object.entries(hourCounts).sort((a,b) => b[1] - a[1])[0];
    setElText('stat-peak-hour', peakHour ? `${peakHour[0]}:00` : "--");
    setElText('stat-peak-count', peakHour ? `${peakHour[1]} entradas` : "0 entradas");
    
    const activities = {}; todayHistory.forEach(h => {
        const activity = historyActivity(h);
        activities[activity] = (activities[activity] || 0) + 1;
    });
    const totalActs = Object.values(activities).reduce((a,b) => a+b, 0);
    const distContainer = document.getElementById('stat-activity-distribution');
    const legendContainer = document.getElementById('stat-activity-legend');
    if(distContainer && legendContainer) {
        distContainer.innerHTML = ''; legendContainer.innerHTML = '';
        Object.entries(activities).forEach(([act, count], i) => {
            const pct = (count / totalActs) * 100; const color = CC_CHART_COLORS[i % CC_CHART_COLORS.length];
            distContainer.innerHTML += `<div style="width: ${pct}%; background:${color}" title="${escapeHtml(act)}: ${count}"></div>`;
            legendContainer.innerHTML += `<div class="cc-legend-row"><span class="cc-legend-dot" style="background:${color}"></span><span class="cc-legend-name">${escapeHtml(act)}</span><span class="cc-legend-val">${count} <span>(${Math.round(pct)}%)</span></span></div>`;
        });
        if (!totalActs) legendContainer.innerHTML = '<div class="cc-empty">Nenhuma atividade encerrada hoje</div>';
    }
    
    const { startDate, endDate } = buildDateRange(30);
    const analytics = calculateOccupancyAnalytics(startDate, endDate);
    
    setElText('occ-avg-rate', analytics.overall.averageOccupancyRate.toFixed(1) + '%');
    setElText('occ-lessons-kpi', analytics.activityData.lessonsRate.toFixed(1) + '%');
    setElText('occ-morning-rate', analytics.overall.averageByPeriod.morning.toFixed(1) + '%');
    setElText('occ-afternoon-rate', analytics.overall.averageByPeriod.afternoon.toFixed(1) + '%');
    setElText('occ-evening-rate', analytics.overall.averageByPeriod.evening.toFixed(1) + '%');
    setElText('occ-lessons-hours', formatHours(analytics.activityData.lessons.totalMinutes));
    setElText('occ-lessons-rate', analytics.activityData.lessonsRate.toFixed(1) + '%');
    setElText('occ-other-hours', formatHours(analytics.activityData.other.totalMinutes));
    setElText('occ-other-rate', analytics.activityData.otherRate.toFixed(1) + '%');
    
    const lessonsOccupancyContainer = document.getElementById('lessons-occupancy-by-court');
    if(lessonsOccupancyContainer) {
        lessonsOccupancyContainer.innerHTML = '';
        const getColor = (rate) => {
            if(rate < 15) return 'bg-emerald-500/50';
            if(rate < 25) return 'bg-emerald-500';
            if(rate < 50) return 'bg-yellow-500';
            if(rate < 75) return 'bg-orange-500';
            return 'bg-red-500';
        };
        
        analytics.courts.forEach(court => {
            if (court.totalLessonMinutes > 0) {
                lessonsOccupancyContainer.innerHTML += `
                    <div class="space-y-2 cc-subtile p-4">
                        <div class="flex items-center justify-between">
                            <span class="font-bold text-white text-sm">${escapeHtml(court.courtName)}</span>
                            <span class="text-xs font-bold data-mono" style="color:var(--st-lesson)">${formatHours(court.totalLessonMinutes)} em aulas</span>
                        </div>
                        <div class="flex gap-2">
                            <div class="flex-1">
                                <div class="flex justify-between text-[10px] text-gray-500 mb-1">
                                    <span>Manhã</span>
                                    <span>${court.lessonPeriods.morning.occupancyRate.toFixed(1)}%</span>
                                </div>
                                <div class="h-1.5 cc-track rounded-full overflow-hidden">
                                    <div class="${getColor(court.lessonPeriods.morning.occupancyRate)} h-full" style="width: ${Math.min(court.lessonPeriods.morning.occupancyRate, 100)}%"></div>
                                </div>
                            </div>
                            <div class="flex-1">
                                <div class="flex justify-between text-[10px] text-gray-500 mb-1">
                                    <span>Tarde</span>
                                    <span>${court.lessonPeriods.afternoon.occupancyRate.toFixed(1)}%</span>
                                </div>
                                <div class="h-1.5 cc-track rounded-full overflow-hidden">
                                    <div class="${getColor(court.lessonPeriods.afternoon.occupancyRate)} h-full" style="width: ${Math.min(court.lessonPeriods.afternoon.occupancyRate, 100)}%"></div>
                                </div>
                            </div>
                            <div class="flex-1">
                                <div class="flex justify-between text-[10px] text-gray-500 mb-1">
                                    <span>Noite</span>
                                    <span>${court.lessonPeriods.evening.occupancyRate.toFixed(1)}%</span>
                                </div>
                                <div class="h-1.5 cc-track rounded-full overflow-hidden">
                                    <div class="${getColor(court.lessonPeriods.evening.occupancyRate)} h-full" style="width: ${Math.min(court.lessonPeriods.evening.occupancyRate, 100)}%"></div>
                                </div>
                            </div>
                        </div>
                    </div>
                `;
            }
        });
    }
    
    const occupancyContainer = document.getElementById('occupancy-by-court');
    if(occupancyContainer) {
        occupancyContainer.innerHTML = '';
        const getColor = (rate) => {
            if(rate < 25) return 'bg-emerald-500';
            if(rate < 50) return 'bg-yellow-500';
            if(rate < 75) return 'bg-orange-500';
            return 'bg-red-500';
        };
        
        analytics.courts.forEach(court => {
            occupancyContainer.innerHTML += `
                <div class="space-y-2">
                    <div class="flex items-center justify-between">
                        <span class="font-bold text-white text-sm">${escapeHtml(court.courtName)}</span>
                        <span class="text-xs text-gray-400">${formatHours(court.totalPlayMinutes)}</span>
                    </div>
                    <div class="flex gap-2">
                        <div class="flex-1">
                            <div class="flex justify-between text-xs text-gray-500 mb-1">
                                <span>Manhã</span>
                                <span>${court.periods.morning.occupancyRate.toFixed(1)}%</span>
                            </div>
                            <div class="h-2 cc-track rounded-full overflow-hidden">
                                <div class="${getColor(court.periods.morning.occupancyRate)} h-full" style="width: ${Math.min(court.periods.morning.occupancyRate, 100)}%"></div>
                            </div>
                        </div>
                        <div class="flex-1">
                            <div class="flex justify-between text-xs text-gray-500 mb-1">
                                <span>Tarde</span>
                                <span>${court.periods.afternoon.occupancyRate.toFixed(1)}%</span>
                            </div>
                            <div class="h-2 cc-track rounded-full overflow-hidden">
                                <div class="${getColor(court.periods.afternoon.occupancyRate)} h-full" style="width: ${Math.min(court.periods.afternoon.occupancyRate, 100)}%"></div>
                            </div>
                        </div>
                        <div class="flex-1">
                            <div class="flex justify-between text-xs text-gray-500 mb-1">
                                <span>Noite</span>
                                <span>${court.periods.evening.occupancyRate.toFixed(1)}%</span>
                            </div>
                            <div class="h-2 cc-track rounded-full overflow-hidden">
                                <div class="${getColor(court.periods.evening.occupancyRate)} h-full" style="width: ${Math.min(court.periods.evening.occupancyRate, 100)}%"></div>
                            </div>
                        </div>
                    </div>
                </div>
            `;
        });
    }
    
    const activityOccupancyContainer = document.getElementById('occupancy-by-activity');
    if(activityOccupancyContainer) {
        activityOccupancyContainer.innerHTML = '';
        const activityColors = {
            'Aula': CC_COLOR.ochre,
            'Bate-bola': CC_COLOR.terracota,
            'Simples': CC_COLOR.verde,
            'Dupla': CC_COLOR.verde,
            'Ranking infantil': CC_COLOR.slate,
            'Ranking adulto': CC_COLOR.slate
        };
        
        Object.entries(analytics.activityData.byType)
            .sort((a, b) => b[1].totalMinutes - a[1].totalMinutes)
            .forEach(([activity, data]) => {
                const color = activityColors[activity] || CC_COLOR.plum;
                const pct = analytics.overall.totalPlayMinutes > 0 
                    ? (data.totalMinutes / analytics.overall.totalPlayMinutes) * 100 
                    : 0;
                
                activityOccupancyContainer.innerHTML += `
                    <div class="space-y-2">
                        <div class="flex items-center justify-between">
                            <span class="font-bold text-white text-sm">${escapeHtml(activity)}</span>
                            <div class="flex items-center gap-3">
                                <span class="text-xs text-gray-400">${data.count}x</span>
                                <span class="text-xs text-gray-400">${formatHours(data.totalMinutes)}</span>
                            </div>
                        </div>
                        <div class="h-3 cc-track rounded-full overflow-hidden">
                            <div class="h-full rounded-full" style="width: ${Math.min(pct, 100)}%; background:${color}"></div>
                        </div>
                    </div>
                `;
            });
    }

    if (typeof updateDashboardExtra === 'function') {
        updateDashboardExtra();
    }
}

function renderAdmin() {
    const grid = document.getElementById('admin-grid');
    if (!grid) return;
    // As zonas das quadras vão ser recriadas: destrói as instâncias SortableJS
    // presas aos nós atuais antes de eles saírem do DOM (STB-007).
    teardownCourtSortables();
    grid.innerHTML = state.courts.map(c => renderItemSafely('Admin · quadra', c, () => {
        const b = state.bookings.find(book => book.court === c);
        let stateClass = "is-free", stateLabel = "Livre";
        if (b) {
            if (b.type === 'blocked') { stateClass = "is-blocked"; stateLabel = "Bloqueada"; }
            else if (b.type === 'lesson') { stateClass = "is-lesson"; stateLabel = "Aula"; }
            else if (b.type === 'rain') { stateClass = "is-rain"; stateLabel = "Chuva"; }
            else if (b.type === 'tournament') { stateClass = "is-tournament"; stateLabel = "Torneio"; }
            else { stateClass = "is-busy"; stateLabel = "Ocupada"; }
        }

        // H.1: Badge de aula ignorada
        const fixedStatus = getFixedStatus(c);
        const ignoredBadge = (b && ['blocked','rain','tournament'].includes(b.type) && fixedStatus === 'lesson')
            ? `<p class="text-[9px] font-black text-amber-400 bg-amber-500/10 border border-amber-500/30 rounded-lg px-2 py-1">⚠ Aula ignorada — quadra bloqueada</p>`
            : '';

        // H.4: Próxima transição
        const nextTrans = getNextTransition(c);
        const transitionBadge = nextTrans
            ? `<p class="text-[9px] font-bold ${nextTrans.color}">${nextTrans.label}</p>`
            : '';

        // Selo da linha de atividade: modalidade nos jogos; estado nos demais.
        const chipLabel = !b ? 'Livre' : (b.type ? stateLabel : escapeHtml(b.activity));
        const chipIcon = !b ? 'fas fa-circle-check'
            : b.type === 'lesson' ? 'fas fa-graduation-cap'
            : b.type === 'blocked' ? 'fas fa-wrench'
            : b.type === 'rain' ? 'fas fa-cloud-rain'
            : b.type === 'tournament' ? 'fas fa-trophy'
            : 'fas fa-table-tennis-paddle-ball';
        const courtIcon = `<svg class="cc-court-icon" viewBox="0 0 30 20" aria-hidden="true"><rect x="1" y="1" width="28" height="18" rx="2"/><path d="M15 1v18M7 1v18M23 1v18M7 10h16"/></svg>`;

        return `
            <div class="court-card ${stateClass} court-drop-zone" data-court="${escapeHtml(c)}">
                <div class="court-card-head">
                    <div class="court-card-title">
                        ${courtIcon}
                        <div class="court-card-title-copy">
                            <span class="court-card-name">${escapeHtml(c)}<span class="sr-only">: ${stateLabel}</span></span>
                            <span class="court-card-highlight-label" aria-hidden="true">${stateLabel}</span>
                        </div>
                    </div>
                    <div class="court-card-actions">
                        ${b ? `<button onclick="openEditModal('${escapeJsAttr(c)}')" class="court-card-icon-btn" title="Editar" aria-label="Editar ${escapeHtml(c)}"><i class="fas fa-pen"></i></button>` : ''}
                        <button onclick="openAdminAction('${escapeJsAttr(c)}')" class="court-card-icon-btn" title="Status manual" aria-label="Status manual de ${escapeHtml(c)}">
                            <i class="fas fa-gear"></i>
                        </button>
                    </div>
                </div>
                <div class="court-card-body flex-1 pointer-events-none">
                    ${b ? `
                        <div class="court-card-chip-row">
                            <i class="${chipIcon}" aria-hidden="true"></i>
                            <span class="court-card-chip">${chipLabel}</span>
                        </div>
                        ${b.players.length ? `<div class="court-card-players">
                            ${b.players.map(p => `<div class="court-card-player"><i class="far fa-user" aria-hidden="true"></i><span class="truncate">${escapeHtml(p)}</span></div>`).join('')}
                        </div>` : ''}
                        ${b.observation ? `<p class="court-card-obs"><i class="far fa-calendar" aria-hidden="true"></i><span>${escapeHtml(b.observation)}</span></p>` : ''}
                        ${ignoredBadge}
                        ${transitionBadge}
                    ` : `
                        <div class="court-card-free">
                            ${courtIcon}
                            <p class="court-card-empty">Disponível para uso</p>
                            ${transitionBadge}
                        </div>
                    `}
                </div>
                ${b ? `
                    <dl class="court-card-times">
                        <div><dt>Inscrição</dt><dd>${b.registrationTime || '--:--'}</dd></div>
                        <div><dt>Início</dt><dd>${b.startTime || '--:--'}</dd></div>
                        ${b.endTime ? `<div><dt>Previsão</dt><dd>${escapeHtml(b.endTime)}</dd></div>` : ''}
                    </dl>
                ` : ''}
                <div class="court-card-actions-row pointer-events-auto${b && !b.startTime ? ' has-start' : ''}">
                    ${b ? (!b.startTime ? `
                        <button onclick="startMatch('${escapeJsAttr(c)}')" class="court-card-btn court-card-btn--start"><i class="fas fa-play" aria-hidden="true"></i> Iniciar</button>
                        <button onclick="releaseCourt('${escapeJsAttr(c)}')" class="court-card-btn court-card-btn--end"><i class="fas fa-square" aria-hidden="true"></i> Encerrar</button>
                        <button onclick="openUndoModal('${escapeJsAttr(c)}')" class="court-card-btn court-card-btn--undo"><i class="fas fa-rotate-left" aria-hidden="true"></i> Reverter</button>
                    ` : `
                        <button onclick="releaseCourt('${escapeJsAttr(c)}')" class="court-card-btn court-card-btn--end"><i class="fas fa-square" aria-hidden="true"></i> Encerrar</button>
                        <button onclick="openUndoModal('${escapeJsAttr(c)}')" class="court-card-btn court-card-btn--undo"><i class="fas fa-rotate-left" aria-hidden="true"></i> Reverter</button>
                    `) : `
                        <button onclick="openUndoModal('${escapeJsAttr(c)}')" class="court-card-btn court-card-btn--undo court-card-btn--wide"><i class="fas fa-rotate-left" aria-hidden="true"></i> Reverter último</button>
                    `}
                </div>
            </div>
        `;
    }, `<div class="court-card is-blocked"><div class="court-card-head"><span class="court-card-name">${escapeHtml(c)}</span></div><p class="court-card-empty">Registro inválido — veja o console</p></div>`)).join('');

    // Manter waitlist render (reaproveitado do original)
    const adminWait = document.getElementById('admin-waitlist');
    if (!adminWait) return;
    adminWait.innerHTML = state.waitlist.map((item, i) => renderItemSafely('Admin · fila', item, () => `<div class="queue-item" data-id="${item.id}"><span class="queue-position data-mono">${i+1}</span><div class="queue-body"><div class="queue-players">${item.players.map(p => `<div class="truncate">${escapeHtml(p)}</div>`).join('')}</div><div class="queue-meta"><span>${escapeHtml(item.activity)}</span><span class="data-mono">${item.registrationTime}</span>${item.repeat ? '<span class="cc-badge-danger">Sem preferência</span>' : ''}</div></div><div class="queue-actions"><button onclick="openWaitlistEditModal('${item.id}')" class="court-card-icon-btn" title="Editar Grupo" aria-label="Editar Grupo"><i class="fas fa-pen text-[10px]"></i></button><button onclick="openMoveModal('${item.id}')" class="court-card-icon-btn" title="Mover para Quadra" aria-label="Mover para Quadra"><i class="fas fa-right-left text-[10px]"></i></button><button onclick="removeFromWaitlist('${item.id}')" class="court-card-icon-btn cc-icon-btn--danger" title="Remover da Fila" aria-label="Remover da Fila"><i class="fas fa-trash-can text-[10px]"></i></button></div></div>`, `<div class="queue-item"><span class="queue-position data-mono">${i+1}</span><div class="queue-body">Registro inválido — veja o console</div></div>`)).join('') || '<div class="cc-empty"><i class="fas fa-list-ol" aria-hidden="true"></i>Nenhum grupo aguardando</div>';
    initSortable();
}

// Faixa de placar do Início — visão rápida de todas as quadras, sem o
// detalhe operacional completo do Admin (que fica em renderAdmin()).
function renderHomeScoreboard() {
    const el = document.getElementById('home-scoreboard');
    if (!el) return;
    const canOpenAdmin = !!(USER_ROLES[currentUser] && USER_ROLES[currentUser].views.includes('admin'));
    el.innerHTML = state.courts.map(c => renderItemSafely('Placar', c, () => {
        const b = state.bookings.find(book => book.court === c);
        let stateClass = 'is-free', label = 'Livre', time = '--:--';
        if (b) {
            if (['blocked', 'rain', 'tournament'].includes(b.type)) {
                stateClass = 'is-off';
                label = b.type === 'rain' ? 'Chuva' : b.type === 'tournament' ? 'Torneio' : 'Bloqueada';
                time = b.startTime || '--:--';
            } else if (b.type === 'lesson') {
                stateClass = 'is-lesson'; label = 'Aula'; time = b.startTime || '--:--';
            } else {
                stateClass = 'is-busy'; label = 'Ocupada'; time = b.startTime || '--:--';
            }
        }
        // Só quem tem acesso ao Admin recebe o atalho (para a Diretora o chip
        // parecia clicável e não fazia nada). Acessível por teclado.
        const action = canOpenAdmin
            ? ` role="button" tabindex="0" aria-label="${escapeHtml(c)}: ${label}. Abrir Admin" onclick="switchView('admin')" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();switchView('admin');}"`
            : '';
        return `<div class="scoreboard-chip ${stateClass}${canOpenAdmin ? '' : ' is-static'}"${action}>
            <div class="chip-name"><i class="fas fa-table-tennis-paddle-ball" aria-hidden="true"></i><span class="truncate">${escapeHtml(c)}</span></div>
            <div class="chip-label">${label}</div>
            <div class="chip-time">${b ? `desde ${time}` : '&nbsp;'}</div>
        </div>`;
    }, `<div class="scoreboard-chip is-off is-static"><div class="chip-name"><span class="truncate">${escapeHtml(c)}</span></div><div class="chip-label">Erro</div></div>`)).join('');

    // Resumo do cabeçalho do painel. "Em uso" segue a mesma regra do KPI
    // "Quadras ocupadas" (jogo ou aula; ver updateDashboard) — bloqueio,
    // chuva e torneio contam à parte, como indisponíveis, e não como livres.
    const summary = document.getElementById('home-scoreboard-summary');
    if (summary) {
        const total = state.courts.length;
        const isInUse = b => !b.type || b.type === 'lesson';
        const busy = state.courts.filter(c => state.bookings.some(b => b.court === c && isInUse(b))).length;
        const free = state.courts.filter(c => !state.bookings.some(b => b.court === c)).length;
        const unavailable = total - busy - free;
        const sep = '<span class="sep" aria-hidden="true">•</span>';
        summary.innerHTML = `<span>${total} quadras</span><span class="sep" aria-hidden="true">|</span><span>${busy} em uso</span>`
            + (unavailable > 0 ? `${sep}<span>${unavailable} indisponíve${unavailable === 1 ? 'l' : 'is'}</span>` : '')
            + `${sep}<span>${free} livre${free === 1 ? '' : 's'}</span>`;
    }
}

// G.4: exportOccupancyComplete com seção "Resumo por Dia da Semana"
