// Cálculo de ocupação/analytics e exportações (CSV/JSON)
function exportFullSystemData() {
    const dataStr = "data:text/json;charset=utf-8," + encodeURIComponent(JSON.stringify(state, null, 4));
    const link = document.createElement('a');
    link.setAttribute("href", dataStr); link.setAttribute("download", `backup_sistema_quadras_${localDateStamp()}.json`);
    document.body.appendChild(link); link.click(); link.remove();
    showToast("Backup do sistema concluído!", "success");
}

// startHour/startMinute são os rótulos exibidos ("12:31-18:30"). Para somar
// minutos ocupados usa-se o intervalo semiaberto [fromMin, toMin), contíguo
// entre os períodos — com os rótulos a tarde tinha 359 min efetivos (não 360)
// e um jogo das 12:00 às 13:00 contava 59 min.
const PERIODS = {
    morning: { name: "Manhã", startHour: 6, startMinute: 30, endHour: 12, endMinute: 30, totalMinutes: 360, fromMin: 390, toMin: 750 },
    afternoon: { name: "Tarde", startHour: 12, startMinute: 31, endHour: 18, endMinute: 30, totalMinutes: 360, fromMin: 750, toMin: 1110 },
    evening: { name: "Noite", startHour: 18, startMinute: 31, endHour: 22, endMinute: 0, totalMinutes: 210, fromMin: 1110, toMin: 1320 }
};

// Status que representam indisponibilidade da quadra, não uso por sócios.
const NON_PLAY_ACTIVITIES = ['BLOCKED', 'RAIN', 'TOURNAMENT'];

// Constrói uma janela de N dias corridos terminando agora, com o início
// normalizado à meia-noite — necessário para o denominador de dias fechar.
function buildDateRange(days) {
    const end = getAccurateNow();
    const start = new Date(end.getFullYear(), end.getMonth(), end.getDate() - (Math.max(1, days) - 1));
    return { startDate: start, endDate: end };
}

// Dias de calendário no intervalo, inclusive nas duas pontas.
// A conta anterior (`Math.ceil(diff / 1 dia) + 1`) devolvia 2 para o filtro
// "Hoje" em qualquer horário do dia, dobrando o divisor e cortando a taxa
// de ocupação pela metade.
function countDaysInRange(startDate, endDate) {
    const s = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate());
    const e = new Date(endDate.getFullYear(), endDate.getMonth(), endDate.getDate());
    return Math.max(1, Math.round((e - s) / 86400000) + 1);
}

function calculateRollingOccupancyAnalytics() {
    const { startDate, endDate } = buildDateRange(30);
    return calculateOccupancyAnalytics(startDate, endDate);
}

function timeToMinutes(timeStr) {
    if (!timeStr) return 0;
    const [h, m] = timeStr.split(':').map(Number);
    return h * 60 + m;
}

// Data local (aaaa-mm-dd) para nome de arquivo exportado. `toISOString()`
// converte para UTC — entre 21h e 23h59 em Brasília (UTC-3) isso gera um
// arquivo com a data de amanhã.
function localDateStamp() {
    return getAccurateNow().toLocaleDateString('sv-SE');
}

// Campos de texto livre (observação, nomes) podem conter o próprio separador,
// aspas ou quebra de linha — sem isso, uma observação como "atrasado; trocou
// de quadra" desalinha todas as colunas à direita só naquela linha do CSV.
function csvField(v, sep) {
    let s = String(v ?? '');
    // Texto que começa com = + - @ (ou tab/CR) vira fórmula no Excel/Sheets
    // (injeção de CSV). Números, inclusive negativos, ficam como estão.
    if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s) && !/^-?\d+([.,]\d+)?$/.test(s)) s = "'" + s;
    if (s.includes(sep) || s.includes('"') || s.includes('\n') || s.includes('\r')) {
        return '"' + s.replace(/"/g, '""') + '"';
    }
    return s;
}

function parseDate(dateStr) {
    if (!dateStr) return null;
    const parts = dateStr.split('/');
    if (parts.length !== 3) return null;
    const [d, m, y] = parts.map(Number);
    if (!d || !m || !y) return null;
    // Construir no fuso local. `new Date("2026-08-06")` é interpretado como UTC,
    // o que no horário de Brasília cai no dia anterior às 21:00 — deslocando o
    // gráfico por dia da semana em 1 dia e zerando o KPI "Jogos Hoje".
    return new Date(y, m - 1, d);
}

function calculateOccupancyAnalytics(startDate, endDate) {
    const courtData = {};
    const hourlyUsage = {};
    const activityData = {
        lessons: { totalMinutes: 0, count: 0 },
        other: { totalMinutes: 0, count: 0 },
        byType: {}
    };
    
    state.courts.forEach(court => {
        courtData[court] = {
            courtName: court,
            totalPlayMinutes: 0,
            totalLessonMinutes: 0,
            periods: {
                morning: { occupiedMinutes: 0, occupancyRate: 0 },
                afternoon: { occupiedMinutes: 0, occupancyRate: 0 },
                evening: { occupiedMinutes: 0, occupancyRate: 0 }
            },
            lessonPeriods: {
                morning: { occupiedMinutes: 0, occupancyRate: 0 },
                afternoon: { occupiedMinutes: 0, occupancyRate: 0 },
                evening: { occupiedMinutes: 0, occupancyRate: 0 }
            }
        };
    });
    
    for (let hour = 0; hour < 24; hour++) {
        hourlyUsage[hour] = {};
        state.courts.forEach(court => {
            hourlyUsage[hour][court] = 0;
        });
    }
    
    const relevantHistory = state.history.filter(h => {
        if (!h.date) return false;
        // Bloqueio e chuva são indisponibilidade, não uso: contá-los como ocupação
        // fazia uma quadra em manutenção aparecer como 100% ocupada.
        if (NON_PLAY_ACTIVITIES.includes(String(h.activity || '').toUpperCase())) return false;
        const [d, m, y] = h.date.split('/').map(Number);
        const histDate = new Date(y, m - 1, d);
        return histDate >= startDate && histDate <= endDate;
    });
    
    const daysInRange = countDaysInRange(startDate, endDate);
    
    relevantHistory.forEach(h => {
        if (!h.court || !courtData[h.court]) return;
        
        const court = h.court;
        const activity = historyActivity(h);
        const startMin = timeToMinutes(h.startTime);
        let endMin = h.endTime ? timeToMinutes(h.endTime) : startMin + 60;
        // Sessão que cruzou a meia-noite (ex.: 23:30 → 00:15): antes ficava
        // com duração negativa e era descartada.
        if (endMin < startMin) endMin += 1440;

        if (startMin === 0 && endMin === 0) return;
        
        const totalMinutes = endMin - startMin;
        if (totalMinutes > 0) {
            courtData[court].totalPlayMinutes += totalMinutes;
            const isLesson = activity.toLowerCase().includes('aula') || activity.toLowerCase() === 'aula';
            
            if (isLesson) {
                activityData.lessons.totalMinutes += totalMinutes;
                activityData.lessons.count++;
                courtData[court].totalLessonMinutes += totalMinutes;
            } else {
                activityData.other.totalMinutes += totalMinutes;
                activityData.other.count++;
            }
            
            if (!activityData.byType[activity]) {
                activityData.byType[activity] = { totalMinutes: 0, count: 0 };
            }
            activityData.byType[activity].totalMinutes += totalMinutes;
            activityData.byType[activity].count++;
            
            Object.keys(PERIODS).forEach(period => {
                const p = PERIODS[period];
                const pStart = p.fromMin;
                const pEnd = p.toMin;
                
                const overlapStart = Math.max(startMin, pStart);
                const overlapEnd = Math.min(endMin, pEnd);
                
                if (overlapStart < overlapEnd) {
                    const overlap = (overlapEnd - overlapStart);
                    courtData[court].periods[period].occupiedMinutes += overlap;
                    if (isLesson) {
                        courtData[court].lessonPeriods[period].occupiedMinutes += overlap;
                    }
                }
            });
            
            for (let hour = Math.floor(startMin / 60); hour <= Math.floor((endMin - 1) / 60); hour++) {
                if (hour >= 0 && hour < 24) {
                    const hourStart = hour * 60;
                    const hourEnd = (hour + 1) * 60;
                    const overlap = Math.max(0, Math.min(endMin, hourEnd) - Math.max(startMin, hourStart));
                    if (overlap > 0) {
                        hourlyUsage[hour][court] += overlap;
                    }
                }
            }
        }
    });
    
    Object.values(courtData).forEach(court => {
        Object.keys(PERIODS).forEach(period => {
            const totalPeriodMinutes = PERIODS[period].totalMinutes * daysInRange;
            court.periods[period].occupancyRate = totalPeriodMinutes > 0 
                ? Math.min((court.periods[period].occupiedMinutes / totalPeriodMinutes) * 100, 100) 
                : 0;
            court.lessonPeriods[period].occupancyRate = totalPeriodMinutes > 0 
                ? Math.min((court.lessonPeriods[period].occupiedMinutes / totalPeriodMinutes) * 100, 100) 
                : 0;
        });
    });
    
    const courtsArray = Object.values(courtData);
    const totalAllMinutes = courtsArray.reduce((sum, c) => sum + c.totalPlayMinutes, 0);
    
    const averageByPeriod = { morning: 0, afternoon: 0, evening: 0 };
    Object.keys(PERIODS).forEach(period => {
        const sum = courtsArray.reduce((sum, c) => sum + c.periods[period].occupancyRate, 0);
        averageByPeriod[period] = courtsArray.length > 0 ? sum / courtsArray.length : 0;
    });
    
    // Taxa média ponderada: minutos ocupados dentro dos períodos / minutos
    // disponíveis. Antes era a média simples dos 3 períodos, que têm durações
    // diferentes (360/360/210) — noite 100% cheia e resto vazio dava 33,3% em
    // vez de 22,6%. Aulas e Outras usam o mesmo numerador, então somam a média.
    const totalAvailableMinutes = state.courts.length * (PERIODS.morning.totalMinutes + PERIODS.afternoon.totalMinutes + PERIODS.evening.totalMinutes) * daysInRange;
    const sumPeriods = (key) => courtsArray.reduce((sum, c) =>
        sum + Object.keys(PERIODS).reduce((s, p) => s + c[key][p].occupiedMinutes, 0), 0);
    const inPeriodMinutes = sumPeriods('periods');
    const inPeriodLessonMinutes = sumPeriods('lessonPeriods');
    const rateOf = (min) => totalAvailableMinutes > 0 ? Math.min((min / totalAvailableMinutes) * 100, 100) : 0;
    const overallAverage = rateOf(inPeriodMinutes);
    const lessonsRate = rateOf(inPeriodLessonMinutes);
    const otherRate = rateOf(inPeriodMinutes - inPeriodLessonMinutes);
    
    return {
        dateRange: { start: startDate, end: endDate },
        courts: courtsArray,
        overall: {
            averageOccupancyRate: overallAverage,
            averageByPeriod,
            totalPlayMinutes: totalAllMinutes
        },
        hourlyUsage,
        activityData: {
            ...activityData,
            lessonsRate,
            otherRate
        }
    };
}

function formatHours(totalMinutes) {
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return `${hours}h ${minutes}m`;
}

function exportOccupancyByCourt() {
    const { startDate, endDate } = buildDateRange(30);
    const analytics = calculateOccupancyAnalytics(startDate, endDate);
    
    if (analytics.courts.length === 0) return showToast("Nenhum dado de ocupação para exportar!", "warning");
    
    const sep = ";";
    const headers = [
        "Quadra", 
        "Total de Jogo (min)", 
        "Total de Jogo (horas)",
        "Ocupação Manhã (%)", 
        "Ocupação Tarde (%)", 
        "Ocupação Noite (%)",
        "Minutos Manhã",
        "Minutos Tarde",
        "Minutos Noite"
    ];
    
    const rows = analytics.courts.map(court => [
        court.courtName,
        court.totalPlayMinutes,
        formatHours(court.totalPlayMinutes),
        court.periods.morning.occupancyRate.toFixed(2),
        court.periods.afternoon.occupancyRate.toFixed(2),
        court.periods.evening.occupancyRate.toFixed(2),
        court.periods.morning.occupiedMinutes,
        court.periods.afternoon.occupiedMinutes,
        court.periods.evening.occupiedMinutes
    ]);
    
    const csvContent = [headers, ...rows].map(e => e.map(v => csvField(v, sep)).join(sep)).join("\n");
    const blob = new Blob(["\ufeff" + csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.setAttribute("href", url);
    link.setAttribute("download", `ocupacao_por_quadra_${localDateStamp()}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    showToast("Dados de ocupação por quadra exportados!", "success");
}

function exportOccupancySummary() {
    const { startDate, endDate } = buildDateRange(30);
    const analytics = calculateOccupancyAnalytics(startDate, endDate);
    
    if (analytics.courts.length === 0) return showToast("Nenhum dado de ocupação para exportar!", "warning");
    
    const sep = ";";
    const content = [
        ["RELATÓRIO DE OCUPAÇÃO DE QUADRAS"],
        [""],
        ["Período Analisado", `${startDate.toLocaleDateString("pt-BR")} - ${endDate.toLocaleDateString("pt-BR")}`],
        [""],
        ["INDICADORES GERAIS"],
        ["Taxa Média de Ocupação", `${analytics.overall.averageOccupancyRate.toFixed(2)}%`],
        ["Total de Horas de Jogo", formatHours(analytics.overall.totalPlayMinutes)],
        ["Total de Quadras", analytics.courts.length],
        [""],
        ["DADOS POR TIPO DE ATIVIDADE"],
        ["Aulas - Total de Horas", formatHours(analytics.activityData.lessons.totalMinutes)],
        ["Aulas - Número de Sessões", analytics.activityData.lessons.count],
        ["Aulas - Taxa de Ocupação", `${analytics.activityData.lessonsRate.toFixed(2)}%`],
        ["Outras Atividades - Total de Horas", formatHours(analytics.activityData.other.totalMinutes)],
        ["Outras Atividades - Número de Sessões", analytics.activityData.other.count],
        ["Outras Atividades - Taxa de Ocupação", `${analytics.activityData.otherRate.toFixed(2)}%`],
        [""],
        ["TAXA MÉDIA POR PERÍODO"],
        ["Manhã (06:30-12:30)", `${analytics.overall.averageByPeriod.morning.toFixed(2)}%`],
        ["Tarde (12:31-18:30)", `${analytics.overall.averageByPeriod.afternoon.toFixed(2)}%`],
        ["Noite (18:31-22:00)", `${analytics.overall.averageByPeriod.evening.toFixed(2)}%`],
        [""],
        ["TOP 5 QUADRAS MAIS UTILIZADAS"],
        ...[...analytics.courts]
            .sort((a, b) => b.totalPlayMinutes - a.totalPlayMinutes)
            .slice(0, 5)
            .map((court, index) => [`${index + 1}. ${court.courtName}`, formatHours(court.totalPlayMinutes)])
    ];
    
    const csvContent = content.map(e => e.map(v => csvField(v, sep)).join(sep)).join("\n");
    const blob = new Blob(["\ufeff" + csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.setAttribute("href", url);
    link.setAttribute("download", `resumo_ocupacao_${localDateStamp()}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    showToast("Resumo de ocupação exportado!", "success");
}

// Confere a forma do backup antes de apagar qualquer coisa na nuvem.
// Devolve uma mensagem de erro ou null.
function validateBackup(data) {
    if (typeof data !== 'object' || data === null || Array.isArray(data)) return "o arquivo não é um backup do sistema";
    const known = ['courts', 'bookings', 'waitlist', 'history', 'withdrawals', 'members', 'settings'];
    if (!known.some(k => k in data)) return "nenhum dado do sistema encontrado no arquivo";
    for (const k of ['courts', 'bookings', 'waitlist', 'history', 'withdrawals']) {
        if (k in data && !Array.isArray(data[k])) return `"${k}" deveria ser uma lista`;
    }
    if ('courts' in data && (data.courts.length === 0 || data.courts.some(c => typeof c !== 'string' || !c.trim()))) return "lista de quadras inválida";
    for (const k of ['bookings', 'waitlist', 'history', 'withdrawals']) {
        if (k in data && data[k].some(s => typeof s !== 'object' || s === null || !Array.isArray(s.players))) return `registro inválido em "${k}"`;
    }
    if ('members' in data && (typeof data.members !== 'object' || data.members === null || Array.isArray(data.members))) return "base de sócios inválida";
    return null;
}

function importFullSystemData(input) {
    const file = input.files[0]; if (!file) return;
    const reader = new FileReader();
    reader.onload = async (e) => {
        input.value = ''; // permite escolher o mesmo arquivo de novo
        let importedState;
        try {
            importedState = JSON.parse(e.target.result);
        } catch (err) { showToast("Erro ao importar arquivo: JSON inválido.", "error"); return; }
        const invalid = validateBackup(importedState);
        if (invalid) { showToast(`Backup recusado: ${invalid}.`, "error"); return; }
        if (!confirm("Isso irá substituir TODOS os dados atuais, na nuvem e em todos os dispositivos. Deseja continuar?")) return;

        showToast("Restaurando backup...", "info");
        const ok = await dbImportFullSystemData(importedState);
        // Em qualquer caso, o estado vem do banco (o que de fato foi gravado).
        await loadStateFromSupabase();
        render();
        if (ok) showToast("Dados restaurados com sucesso!", "success");
        else showToast("A restauração falhou no meio. Confira os dados e tente de novo com o mesmo arquivo.", "error");
    };
    reader.readAsText(file);
}

function renderPublic() {
    const grid = document.getElementById('public-grid');
    if(!grid) return;
    // Mesmos estados, textos e dados de antes; só a composição do cartão mudou
    // (cabeçalho com selo de estado, linhas com ícone e rodapé de horários).
    const row = (icon, html) => `<div class="pub-court-card__row"><i class="${icon}" aria-hidden="true"></i><div class="min-w-0">${html}</div></div>`;
    grid.innerHTML = state.courts.map(c => renderItemSafely('Público · quadra', c, () => {
        const b = state.bookings.find(book => book.court === c);
        let stateClass = "is-free", statusLabel = "LIVRE", rows = row('fas fa-circle-check', `<p class="pub-court-card__message">Pronta para uso</p>`);

        if(b) {
            if(b.type === 'blocked') { stateClass = "is-blocked"; statusLabel = "BLOQUEADA"; rows = row('fas fa-wrench', `<p class="pub-court-card__message">MANUTENÇÃO</p>`); }
            else if(b.type === 'lesson') { stateClass = "is-lesson"; statusLabel = "AULA"; rows = row('fas fa-graduation-cap', `<p class="pub-court-card__message">QUADRA EM AULA</p>`); }
            else if(b.type === 'rain') { stateClass = "is-rain"; statusLabel = "CHUVA"; rows = row('fas fa-cloud-rain', `<p class="pub-court-card__message">QUADRA MOLHADA</p>`); }
            else if(b.type === 'tournament') { stateClass = "is-tournament"; statusLabel = "TORNEIO"; rows = row('fas fa-trophy', `<p class="pub-court-card__message">COMPETIÇÃO ATIVA</p>`); }
            else {
                stateClass = "is-busy"; statusLabel = "OCUPADA";
                rows = row('fas fa-table-tennis-paddle-ball', `<p class="pub-court-card__activity">${escapeHtml(b.activity)}</p>`)
                     + row('fas fa-user-group', `<div class="pub-court-card__players">${b.players.map(p => `<div class="truncate">${escapeHtml(p)}</div>`).join('')}</div>`);
            }
        }

        return `
            <article class="pub-court-card ${stateClass}" aria-label="${escapeHtml(c)}: ${statusLabel}">
                <header class="pub-court-card__head">
                    <h4 class="pub-court-card__name">${escapeHtml(c)}</h4>
                    <span class="pub-court-card__status">${statusLabel}</span>
                </header>

                <div class="pub-court-card__body">
                    ${rows}
                    ${b && b.observation ? `<p class="pub-court-card__obs">${escapeHtml(b.observation)}</p>` : ''}
                </div>

                ${b && !b.type ? `
                    <footer class="pub-court-card__times">
                        <i class="far fa-clock" aria-hidden="true"></i>
                        <span><span class="t-label">Início:</span> <span class="t-value">${escapeHtml(b.startTime || '--:--')}</span></span>
                        ${b.endTime ? `
                            <span class="t-sep" aria-hidden="true">•</span>
                            <span><span class="t-label">Previsão:</span> <span class="t-value t-value--forecast">${escapeHtml(b.endTime)}</span></span>
                        ` : ''}
                    </footer>
                ` : ''}
            </article>`;
    }, `<article class="pub-court-card is-blocked"><header class="pub-court-card__head"><h4 class="pub-court-card__name">${escapeHtml(c)}</h4><span class="pub-court-card__status">—</span></header></article>`)).join('');

    const wait = document.getElementById('public-waitlist');
    if(!wait) return;
    wait.className = "pub-queue-list";
    wait.innerHTML = state.waitlist.length ? `
        <div class="pub-queue-row pub-queue-row--head" aria-hidden="true">
            <span>Pos.</span><span>Jogadores</span><span>Atividade</span><span class="text-right">Inscrição</span>
        </div>
        <ol class="pub-queue-rows">
        ${state.waitlist.map((item, i) => renderItemSafely('Público · fila', item, () => `
            <li class="pub-queue-row">
                <span class="pub-queue-row__pos"><span class="sr-only">Grupo </span>${i+1}º</span>
                <span class="pub-queue-row__players">${item.players.map(p => escapeHtml(p)).join(' / ')}</span>
                <span class="pub-queue-row__activity">${escapeHtml(item.activity)}</span>
                <span class="pub-queue-row__time"><i class="far fa-clock" aria-hidden="true"></i>${escapeHtml(item.registrationTime || '')}</span>
            </li>`, '')).join('')}
        </ol>` : '<div class="cc-empty"><i class="fas fa-mug-hot" aria-hidden="true"></i>Fila de Espera Vazia</div>';
}

// ============================================================
// ABA PÚBLICO — Sub-tabs: Status | Análise
// ============================================================

let currentAnalyticsPeriod = 'rolling';

function changeAnalyticsPeriod(period) {
    currentAnalyticsPeriod = period;
    
    // Atualizar botões
    const btnDay = document.getElementById('btn-period-day');
    const btnWeek = document.getElementById('btn-period-week');
    const btnRolling = document.getElementById('btn-period-rolling');
    
    [btnDay, btnWeek, btnRolling].forEach(btn => {
        if (btn) {
            btn.classList.remove('is-active');
            btn.setAttribute('aria-pressed', 'false');
        }
    });

    const activeBtn = document.getElementById(`btn-period-${period}`);
    if (activeBtn) {
        activeBtn.classList.add('is-active');
        activeBtn.setAttribute('aria-pressed', 'true');
    }
    
    // Atualizar legenda
    const subtitle = document.getElementById('pub-analytics-subtitle');
    const labelTotal = document.getElementById('pub-label-total');
    const labelHours = document.getElementById('pub-label-hours');
    const labelBusiest = document.getElementById('pub-label-busiest');
    const labelCourtOcc = document.getElementById('pub-court-occ-label');

    if (subtitle) {
        const labels = { 
            'day': 'Hoje', 'week': 'Últimos 7 dias', 'rolling': 'Últimos 30 dias' };
        subtitle.innerText = `Dados: ${labels[period]} — transparência para os sócios`;
        
        if (labelTotal) labelTotal.innerText = period === 'day' ? 'Jogos Hoje' : (period === 'week' ? 'Jogos na Semana' : 'Jogos nos Últimos 30 dias');
        if (labelHours) labelHours.innerText = period === 'day' ? 'Horas Hoje' : (period === 'week' ? 'Horas na Semana' : 'Horas nos Últimos 30 dias');
        if (labelBusiest) labelBusiest.innerText = period === 'day' ? 'Horário de Pico' : 'Dia Mais Movido';
        if (labelCourtOcc) labelCourtOcc.innerText = labels[period];
    }
    
    renderPublicAnalytics();
}

function renderPublicAnalytics() {
    let analytics;
    let startDate, endDate;
    
    if (currentAnalyticsPeriod === 'rolling') {
        analytics = calculateRollingOccupancyAnalytics();
        startDate = analytics.dateRange.start;
        endDate = analytics.dateRange.end;
    } else {
        endDate = new Date();
        
        // Janelas normalizadas: 1 = apenas hoje, 7 = últimos 7 dias, 30 = últimos 30 dias.
        // O início vai para a meia-noite, senão o primeiro dia entra só pela metade
        // e o divisor de dias não fecha com os dados realmente incluídos.
        const _days = currentAnalyticsPeriod === 'day' ? 1 : (currentAnalyticsPeriod === 'week' ? 7 : 30);
        const _range = buildDateRange(_days);
        startDate = _range.startDate;
        endDate = _range.endDate;
        analytics = calculateOccupancyAnalytics(startDate, endDate);
    }

    // Função de cor de barra
    const barColor = (rate) => {
        if (rate < 25) return 'bg-emerald-500';
        if (rate < 50) return 'bg-yellow-500';
        if (rate < 75) return 'bg-orange-500';
        return 'bg-red-500';
    };
    const barColorHex = (rate) => {
        if (rate < 25) return '#10b981';
        if (rate < 50) return '#eab308';
        if (rate < 75) return '#f97316';
        return '#ef4444';
    };

    // ---- KPIs ----
    const totalGames = state.history.filter(h => {
        if (!h.date) return false;
        const histDate = parseDate(h.date);
        return histDate && histDate >= startDate && histDate <= endDate;
    }).length;

    const totalHours = Math.round(analytics.overall.totalPlayMinutes / 60);
    const avgOcc = analytics.overall.averageOccupancyRate;

    const elGames = document.getElementById('pub-stat-total-month');
    const elHours = document.getElementById('pub-stat-hours-month');
    const elOcc = document.getElementById('pub-stat-occ-rate');
    if (elGames) elGames.innerText = totalGames;
    if (elHours) elHours.innerText = totalHours + 'h';
    if (elOcc) elOcc.innerText = avgOcc.toFixed(1) + '%';

    // Dia mais movido ou Horário de Pico
    const elDay = document.getElementById('pub-stat-busiest-day');
    const elDayCount = document.getElementById('pub-stat-busiest-day-count');

    if (currentAnalyticsPeriod === 'day') {
        const hourlyCounts = Array(24).fill(0);
        state.history.forEach(h => {
            if (!h.date) return;
            const dt = parseDate(h.date);
            const today = new Date();
            if (dt && dt.getDate() === today.getDate() && dt.getMonth() === today.getMonth() && dt.getFullYear() === today.getFullYear()) {
                const startMin = timeToMinutes(h.startTime);
                const hour = Math.floor(startMin / 60);
                if (hour >= 0 && hour < 24) hourlyCounts[hour]++;
            }
        });
        const peakHour = hourlyCounts.indexOf(Math.max(...hourlyCounts));
        const peakCount = Math.max(...hourlyCounts);
        if (elDay) elDay.innerText = peakHour !== -1 && peakCount > 0 ? `${peakHour}:00` : '--';
        if (elDayCount) elDayCount.innerText = peakCount > 0 ? `${peakCount} entradas` : '-- atividades';
    } else {
        const diasNome = ["Domingo","Segunda","Terça","Quarta","Quinta","Sexta","Sábado"];
        const byWd = [0,1,2,3,4,5,6].map(wd => ({ name: diasNome[wd], count: 0 }));
        state.history.forEach(h => {
            if (!h.date) return;
            const dt = parseDate(h.date);
            if (dt && dt >= startDate && dt <= endDate) byWd[dt.getDay()].count++;
        });
        const busiest = byWd.reduce((a, b) => b.count > a.count ? b : a, byWd[0]);
        if (elDay) elDay.innerText = busiest.name;
        if (elDayCount) elDayCount.innerText = busiest.count + ' atividades';
    }

    // ---- Ocupação por quadra ----
    const courtContainer = document.getElementById('pub-court-occ');
    if (courtContainer) {
        courtContainer.innerHTML = '';
        analytics.courts.forEach(court => {
            const avgRate = (court.periods.morning.occupancyRate + court.periods.afternoon.occupancyRate + court.periods.evening.occupancyRate) / 3;
            const color = barColor(avgRate);
            courtContainer.innerHTML += `
                <div class="space-y-3">
                    <div class="flex items-center justify-between">
                        <span class="font-bold text-white text-sm">${court.courtName}</span>
                        <div class="flex items-center gap-3">
                            <span class="text-xs text-gray-400">${formatHours(court.totalPlayMinutes)} usadas</span>
                            <span class="text-xs font-bold" style="color:${barColorHex(avgRate)}">${avgRate.toFixed(1)}%</span>
                        </div>
                    </div>
                    <div class="h-3 cc-track rounded-full overflow-hidden">
                        <div class="${color} h-full transition-all duration-700 rounded-full" style="width:${Math.min(avgRate,100)}%"></div>
                    </div>
                    <div class="flex gap-4 text-[10px] text-gray-500">
                        <span>Manhã: ${court.periods.morning.occupancyRate.toFixed(0)}%</span>
                        <span>Tarde: ${court.periods.afternoon.occupancyRate.toFixed(0)}%</span>
                        <span>Noite: ${court.periods.evening.occupancyRate.toFixed(0)}%</span>
                    </div>
                </div>
            `;
        });
        if (analytics.courts.length === 0) {
            courtContainer.innerHTML = '<p class="text-center text-gray-500 py-6 text-sm">Nenhum dado disponível ainda.</p>';
        }
    }

    // ---- Período (Manhã/Tarde/Noite) ----
    const periodContainer = document.getElementById('pub-period-bars');
    if (periodContainer) {
        const daysInRange = countDaysInRange(startDate, endDate);
        const periods = [
            { name: 'Manhã', key: 'morning', icon: 'fa-sun', color: CC_COLOR.ochre },
            { name: 'Tarde', key: 'afternoon', icon: 'fa-cloud-sun', color: CC_COLOR.terracota },
            { name: 'Noite', key: 'evening', icon: 'fa-moon', color: CC_COLOR.verde }
        ];
        periodContainer.innerHTML = '';
        periods.forEach(p => {
            const totalMins = PERIODS[p.key].totalMinutes * daysInRange * analytics.courts.length;
            const occupied = analytics.courts.reduce((sum, c) => sum + c.periods[p.key].occupiedMinutes, 0);
            const rate = totalMins > 0 ? Math.min((occupied / totalMins) * 100, 100) : 0;
            periodContainer.innerHTML += `
                <div class="cc-subtile p-4 space-y-2.5 text-center">
                    <i class="fas ${p.icon} text-xl" style="color:${p.color}" aria-hidden="true"></i>
                    <p class="font-bold text-white text-sm">${p.name}</p>
                    <p class="text-[10px] text-gray-500 font-bold">${PERIODS[p.key].name === 'Manhã' ? '06:30-12:30' : PERIODS[p.key].name === 'Tarde' ? '12:31-18:30' : '18:31-22:00'}</p>
                    <div class="h-2 cc-track rounded-full overflow-hidden">
                        <div class="h-full rounded-full" style="width:${Math.min(rate,100)}%;background:${p.color}"></div>
                    </div>
                    <p class="font-bold text-xl data-mono" style="color:${p.color}">${rate.toFixed(1)}%</p>
                    <p class="text-[10px] text-gray-500">${formatHours(occupied)} utilizadas</p>
                </div>
            `;
        });
    }

    // ---- Mix de Atividades ----
    const actBar = document.getElementById('pub-activity-bar');
    const actBreakdown = document.getElementById('pub-activity-breakdown');
    const actColors = CC_CHART_COLORS;
    const sortedActivities = Object.entries(analytics.activityData.byType).sort((a,b) => b[1].totalMinutes - a[1].totalMinutes);
    const totalMins = analytics.overall.totalPlayMinutes;
    if (actBar && actBreakdown) {
        if (sortedActivities.length === 0) {
            actBar.innerHTML = '<div class="w-full h-full cc-track rounded-full"></div>';
            actBreakdown.innerHTML = '<p class="text-center text-gray-500 text-sm py-4">Nenhum dado disponível.</p>';
        } else {
            actBar.innerHTML = sortedActivities.map(([act, data], i) => {
                const pct = totalMins > 0 ? (data.totalMinutes / totalMins) * 100 : 0;
                const col = actColors[i % actColors.length];
                return `<div title="${escapeHtml(act)}: ${pct.toFixed(1)}%" style="width:${pct}%;background:${col}" class="h-full first:rounded-l-full last:rounded-r-full"></div>`;
            }).join('');

            actBreakdown.innerHTML = sortedActivities.map(([act, data], i) => {
                const pct = totalMins > 0 ? (data.totalMinutes / totalMins) * 100 : 0;
                const col = actColors[i % actColors.length];
                return `
                    <div class="flex items-center justify-between py-2 border-b border-white/5 last:border-0">
                        <div class="flex items-center gap-3">
                            <span class="w-3 h-3 rounded-full shrink-0" style="background:${col}"></span>
                            <span class="font-bold text-white text-sm">${escapeHtml(act)}</span>
                        </div>
                        <div class="flex items-center gap-4 text-xs text-gray-400">
                            <span>${data.count}x</span>
                            <span>${formatHours(data.totalMinutes)}</span>
                            <span class="font-bold" style="color:${col}">${pct.toFixed(1)}%</span>
                        </div>
                    </div>
                `;
            }).join('');
        }
    }

    // ---- Barras por dia da semana ou por hora ----
    const wdChart = document.getElementById('pub-weekday-chart');
    const wdTip = document.getElementById('pub-weekday-tip');
    const wdTitle = document.querySelector('#pub-panel-analytics .fa-calendar-week')?.parentElement?.querySelector('h3');
    const wdSubtitle = document.querySelector('#pub-panel-analytics .fa-calendar-week')?.parentElement?.querySelector('p');

    if (wdChart) {
        if (currentAnalyticsPeriod === 'day') {
            if (wdTitle) wdTitle.innerText = 'Atividade por Hora';
            if (wdSubtitle) wdSubtitle.innerText = 'Distribuição de jogos ao longo do dia';
            
            const hourlyCounts = Array(24).fill(0);
            state.history.forEach(h => {
                if (!h.date) return;
                const dt = parseDate(h.date);
                if (dt && dt >= startDate && dt <= endDate) {
                    const startMin = timeToMinutes(h.startTime);
                    const hour = Math.floor(startMin / 60);
                    if (hour >= 0 && hour < 24) hourlyCounts[hour]++;
                }
            });
            
            const maxCount = Math.max(...hourlyCounts, 1);
            wdChart.innerHTML = hourlyCounts.map((count, hour) => {
                if (hour < 6 || hour > 22) return ''; // Só mostra horário de funcionamento
                const heightPct = (count / maxCount) * 100;
                const col = CC_COLOR.terracota;
                return `
                    <div class="flex-1 flex flex-col items-center gap-1.5">
                        <span class="text-[8px] font-bold" style="color:${col}">${count > 0 ? count : ''}</span>
                        <div class="w-full cc-track rounded-t-lg overflow-hidden relative" style="height:96px">
                            <div class="absolute bottom-0 left-0 right-0 rounded-t-lg transition-all duration-700" style="height:${heightPct}%;background:${col}40;border-top:2px solid ${col}"></div>
                        </div>
                        <span class="text-[8px] font-bold text-gray-400">${hour}h</span>
                    </div>
                `;
            }).join('');
            
            if (wdTip) {
                const peakHour = hourlyCounts.indexOf(Math.max(...hourlyCounts));
                wdTip.innerText = Math.max(...hourlyCounts) > 0
                    ? `📅 O horário de pico foi às ${peakHour}:00 com ${Math.max(...hourlyCounts)} atividades.`
                    : '📅 Nenhuma atividade registrada no período.';
            }
        } else {
            if (wdTitle) wdTitle.innerText = 'Atividade por Dia da Semana';
            if (wdSubtitle) wdSubtitle.innerText = 'Qual dia tem mais jogos';
            
            const diasNome = ["Domingo","Segunda","Terça","Quarta","Quinta","Sexta","Sábado"];
            const byWd = [0,1,2,3,4,5,6].map(wd => ({ name: diasNome[wd], count: 0 }));
            state.history.forEach(h => {
                if (!h.date) return;
                const dt = parseDate(h.date);
                if (dt && dt >= startDate && dt <= endDate) byWd[dt.getDay()].count++;
            });
            const busiest = byWd.reduce((a, b) => b.count > a.count ? b : a, byWd[0]);

            const maxCount = Math.max(...byWd.map(d => d.count), 1);
            const daysShort = ["Dom","Seg","Ter","Qua","Qui","Sex","Sáb"];
            const dayColors = [CC_COLOR.sage, CC_COLOR.verde, CC_COLOR.verde, CC_COLOR.verde, CC_COLOR.verde, CC_COLOR.verde, CC_COLOR.sage];
            wdChart.innerHTML = byWd.map((wd, i) => {
                const heightPct = (wd.count / maxCount) * 100;
                const col = wd.name === busiest.name ? CC_COLOR.terracota : dayColors[i];
                return `
                    <div class="flex-1 flex flex-col items-center gap-1.5">
                        <span class="text-[9px] font-bold" style="color:${col}">${wd.count > 0 ? wd.count : ''}</span>
                        <div class="w-full cc-track rounded-t-lg overflow-hidden relative" style="height:96px">
                            <div class="absolute bottom-0 left-0 right-0 rounded-t-lg transition-all duration-700" style="height:${heightPct}%;background:${col}40;border-top:2px solid ${col}"></div>
                        </div>
                        <span class="text-[10px] font-bold text-gray-400">${daysShort[i]}</span>
                    </div>
                `;
            }).join('');
            if (wdTip) {
                wdTip.innerText = busiest.count > 0
                    ? `📅 ${busiest.name} é o dia mais ativo do clube com ${busiest.count} atividades no período.`
                    : '📅 Nenhuma atividade registrada no período.';
            }
        }
    }
}

// renderAdmin e releaseCourt foram movidos para as seções de tarefas abaixo para evitar duplicatas.


function exportDashboardData() {
    if (state.history.length === 0) return showToast("Nenhum dado para exportar!", "warning");
    const sep = ";";
    const headers = [
        "ID", "Data do Jogo", "Dia da Semana", "Quadra", "Jogadores", "Títulos",
        "Atividade", "Data da Inscrição", "Hora da Inscrição", "Hora de Início", "Hora de Fim",
        "Tempo de Espera (min)", "Tempo de Jogo (min)", "Observação", "Repetido",
        // Novas colunas G.2
        "Encerrado Por", "Período do Dia", "Total de Jogadores", "Tempo na Quadra (hh:mm)"
    ];
    const rows = state.history.map(h => {
        const totalMins = h.playDuration || 0;
        const hh = String(Math.floor(totalMins / 60)).padStart(2, '0');
        const mm = String(totalMins % 60).padStart(2, '0');
        return [
            h.id || "", h.date || "", h.weekday || "", h.court || "",
            (h.players || []).join(' | '), (h.titles || []).join(' | '),
            h.activity || "", h.registrationDate || "", h.registrationTime || "",
            h.startTime || "--", h.endTime || "--",
            h.waitDuration || 0, h.playDuration || 0,
            h.observation || "", h.repeat ? "Sim" : "Não",
            h.encerradoPor || "admin",
            getPeriodoStr(h.startTime),
            (h.players || []).length,
            `${hh}:${mm}`
        ];
    });
    const csvContent = [headers, ...rows].map(e => e.map(v => csvField(v, sep)).join(sep)).join("\n");
    const blob = new Blob(["\ufeff" + csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.setAttribute("href", url);
    link.setAttribute("download", `historico_completo_quadras_${localDateStamp()}.csv`);
    document.body.appendChild(link); link.click(); document.body.removeChild(link);
    showToast("Histórico completo exportado com sucesso!", "success");
}

/** G.3: Atualiza KPIs de período, quadra ociosa e pico de espera no dashboard */
function updateDashboardExtra() {
    const todayDate = getTodayDate();
    // Mesmo filtro de updateDashboard(): Bloqueio/Chuva/Torneio não são jogo.
    const todayHistory = state.history.filter(h => h.date === todayDate
        && !NON_PLAY_ACTIVITIES.includes(String(h.activity || '').toUpperCase()));

    // Média por período
    const periods = { morning: [], afternoon: [], evening: [] };
    todayHistory.forEach(h => {
        const p = getPeriodoStr(h.startTime);
        if (p === 'Manhã') periods.morning.push(h.playDuration || 0);
        else if (p === 'Tarde') periods.afternoon.push(h.playDuration || 0);
        else if (p === 'Noite') periods.evening.push(h.playDuration || 0);
    });
    const avg = arr => arr.length > 0 ? Math.round(arr.reduce((a,b) => a+b, 0) / arr.length) : null;
    const fmtAvg = v => v !== null ? `${v}m` : '--';
    const el = id => document.getElementById(id);
    if (el('stat-avg-morning')) el('stat-avg-morning').innerText = fmtAvg(avg(periods.morning));
    if (el('stat-avg-afternoon')) el('stat-avg-afternoon').innerText = fmtAvg(avg(periods.afternoon));
    if (el('stat-avg-evening')) el('stat-avg-evening').innerText = fmtAvg(avg(periods.evening));

    // Quadra mais ociosa (menor totalPlayMinutes entre as que tiveram ao menos 1 atividade)
    const courtMins = {};
    todayHistory.forEach(h => { courtMins[h.court] = (courtMins[h.court] || 0) + (h.playDuration || 0); });
    const courtEntries = Object.entries(courtMins).filter(([,v]) => v > 0);
    if (courtEntries.length > 0) {
        const laziest = courtEntries.sort((a, b) => a[1] - b[1])[0];
        if (el('stat-laziest-court')) el('stat-laziest-court').innerText = laziest[0];
        if (el('stat-laziest-court-min')) el('stat-laziest-court-min').innerText = `${laziest[1]} min`;
    } else {
        if (el('stat-laziest-court')) el('stat-laziest-court').innerText = '--';
        if (el('stat-laziest-court-min')) el('stat-laziest-court-min').innerText = '-- min';
    }

    // Pico de espera (maior waitDuration registrado hoje)
    const withWait = todayHistory.filter(h => (h.waitDuration || 0) > 0);
    if (withWait.length > 0) {
        const peak = withWait.sort((a, b) => (b.waitDuration || 0) - (a.waitDuration || 0))[0];
        if (el('stat-peak-wait')) el('stat-peak-wait').innerText = `${peak.waitDuration}m`;
        if (el('stat-peak-wait-name')) el('stat-peak-wait-name').innerText = (peak.players || ['--'])[0];
    } else {
        if (el('stat-peak-wait')) el('stat-peak-wait').innerText = '--';
        if (el('stat-peak-wait-name')) el('stat-peak-wait-name').innerText = '--';
    }
}

// ============================================================
// TAREFA H — FIXED_SCHEDULES melhorias
// ============================================================

// H.2: Fins de semana já incluídos na constante FIXED_SCHEDULES.

// H.3: Variável para quadra sendo liberada via modal

function exportOccupancyComplete() {
    const { startDate, endDate } = buildDateRange(30);
    const analytics = calculateOccupancyAnalytics(startDate, endDate);
    if (analytics.courts.length === 0) return showToast("Nenhum dado de ocupação para exportar!", "warning");

    const sep = ";";
    let allContent = [];

    allContent.push(["RELATÓRIO COMPLETO DE OCUPAÇÃO DAS QUADRAS"]);
    allContent.push(["Período Analisado", `${startDate.toLocaleDateString("pt-BR")} - ${endDate.toLocaleDateString("pt-BR")}`]);
    allContent.push(["Data de Geração", new Date().toLocaleString("pt-BR")]);
    allContent.push([""]);

    allContent.push(["=================================================================="]);
    allContent.push(["1. RESUMO GERAL"]);
    allContent.push(["=================================================================="]);
    allContent.push([""]);
    allContent.push(["Descrição", "Valor", "Observação"]);
    allContent.push(["Total de Quadras", analytics.courts.length, ""]);
    allContent.push(["Total de Horas de Jogo", formatHours(analytics.overall.totalPlayMinutes), `Total: ${analytics.overall.totalPlayMinutes} minutos`]);
    allContent.push(["Taxa Média de Ocupação", `${analytics.overall.averageOccupancyRate.toFixed(2)}%`, "Cálculo: Média das taxas dos 3 períodos"]);
    allContent.push([""]);

    allContent.push(["=================================================================="]);
    allContent.push(["2. RESUMO POR PERÍODO DO DIA"]);
    allContent.push(["=================================================================="]);
    allContent.push([""]);
    allContent.push(["Período", "Horário", "Minutos Totais Disponíveis", "Minutos Ocupados", "Taxa de Ocupação (%)", "Fórmula"]);
    const daysInRange = countDaysInRange(startDate, endDate);
    const morningTotalMin = PERIODS.morning.totalMinutes * daysInRange * analytics.courts.length;
    const morningOccupiedMin = analytics.courts.reduce((sum, c) => sum + c.periods.morning.occupiedMinutes, 0);
    const morningRate = morningTotalMin > 0 ? Math.min((morningOccupiedMin / morningTotalMin) * 100, 100) : 0;
    const afternoonTotalMin = PERIODS.afternoon.totalMinutes * daysInRange * analytics.courts.length;
    const afternoonOccupiedMin = analytics.courts.reduce((sum, c) => sum + c.periods.afternoon.occupiedMinutes, 0);
    const afternoonRate = afternoonTotalMin > 0 ? Math.min((afternoonOccupiedMin / afternoonTotalMin) * 100, 100) : 0;
    const eveningTotalMin = PERIODS.evening.totalMinutes * daysInRange * analytics.courts.length;
    const eveningOccupiedMin = analytics.courts.reduce((sum, c) => sum + c.periods.evening.occupiedMinutes, 0);
    const eveningRate = eveningTotalMin > 0 ? Math.min((eveningOccupiedMin / eveningTotalMin) * 100, 100) : 0;
    allContent.push(["Manhã", "06:30 - 12:30", morningTotalMin, morningOccupiedMin, morningRate.toFixed(2), "Minutos Ocupados / Minutos Totais * 100"]);
    allContent.push(["Tarde", "12:31 - 18:30", afternoonTotalMin, afternoonOccupiedMin, afternoonRate.toFixed(2), "Minutos Ocupados / Minutos Totais * 100"]);
    allContent.push(["Noite", "18:31 - 22:00", eveningTotalMin, eveningOccupiedMin, eveningRate.toFixed(2), "Minutos Ocupados / Minutos Totais * 100"]);
    allContent.push([""]);

    allContent.push(["=================================================================="]);
    allContent.push(["3. DADOS POR TIPO DE ATIVIDADE"]);
    allContent.push(["=================================================================="]);
    allContent.push([""]);
    allContent.push(["Tipo de Atividade", "Total de Horas", "Total de Minutos", "Número de Sessões", "Percentual do Total (%)", "Fórmula"]);
    const totalMinutesAll = analytics.overall.totalPlayMinutes;
    Object.entries(analytics.activityData.byType)
        .sort((a, b) => b[1].totalMinutes - a[1].totalMinutes)
        .forEach(([activity, data]) => {
            const pct = totalMinutesAll > 0 ? ((data.totalMinutes / totalMinutesAll) * 100) : 0;
            allContent.push([activity, formatHours(data.totalMinutes), data.totalMinutes, data.count, pct.toFixed(2), "Minutos da Atividade / Total Geral * 100"]);
        });
    allContent.push([""]);

    allContent.push(["=================================================================="]);
    allContent.push(["4. DETALHAMENTO POR QUADRA"]);
    allContent.push(["=================================================================="]);
    allContent.push([""]);
    allContent.push(["Quadra", "Total de Minutos", "Total de Horas", "Minutos Manhã", "Minutos Tarde", "Minutos Noite", "Ocupação Manhã (%)", "Ocupação Tarde (%)", "Ocupação Noite (%)", "Taxa Média (%)"]);
    analytics.courts.forEach(court => {
        const avgRate = (court.periods.morning.occupancyRate + court.periods.afternoon.occupancyRate + court.periods.evening.occupancyRate) / 3;
        allContent.push([court.courtName, court.totalPlayMinutes, formatHours(court.totalPlayMinutes), court.periods.morning.occupiedMinutes, court.periods.afternoon.occupiedMinutes, court.periods.evening.occupiedMinutes, court.periods.morning.occupancyRate.toFixed(2), court.periods.afternoon.occupancyRate.toFixed(2), court.periods.evening.occupancyRate.toFixed(2), avgRate.toFixed(2)]);
    });
    allContent.push([""]);

    allContent.push(["=================================================================="]);
    allContent.push(["5. OCUPAÇÃO DE AULAS POR QUADRA"]);
    allContent.push(["=================================================================="]);
    allContent.push([""]);
    allContent.push(["Quadra", "Total de Minutos em Aulas", "Total de Horas em Aulas", "Minutos Manhã (Aulas)", "Minutos Tarde (Aulas)", "Minutos Noite (Aulas)", "Ocupação Manhã (%)", "Ocupação Tarde (%)", "Ocupação Noite (%)"]);
    analytics.courts.forEach(court => {
        if (court.totalLessonMinutes > 0) {
            allContent.push([court.courtName, court.totalLessonMinutes, formatHours(court.totalLessonMinutes), court.lessonPeriods.morning.occupiedMinutes, court.lessonPeriods.afternoon.occupiedMinutes, court.lessonPeriods.evening.occupiedMinutes, court.lessonPeriods.morning.occupancyRate.toFixed(2), court.lessonPeriods.afternoon.occupancyRate.toFixed(2), court.lessonPeriods.evening.occupancyRate.toFixed(2)]);
        }
    });
    allContent.push([""]);

    // G.4: Nova seção — Resumo por Dia da Semana
    allContent.push(["=================================================================="]);
    allContent.push(["6. LEGENDA E MÉTODOS DE CÁLCULO"]);
    allContent.push(["=================================================================="]);
    allContent.push([""]);
    allContent.push(["Conceito", "Definição"]);
    allContent.push(["Minutos Totais Disponíveis", "Número de minutos que a quadra estava disponível no período analisado"]);
    allContent.push(["Minutos Ocupados", "Número de minutos efetivamente utilizados por jogadores ou aulas"]);
    allContent.push(["Taxa de Ocupação (%)", "(Minutos Ocupados / Minutos Totais Disponíveis) × 100"]);
    allContent.push(["Taxa Média", "Média aritmética das taxas de ocupação dos três períodos do dia"]);
    allContent.push([""]);

    allContent.push(["=================================================================="]);
    allContent.push(["7. RESUMO POR DIA DA SEMANA (últimos 30 dias)"]);
    allContent.push(["=================================================================="]);
    allContent.push([""]);
    allContent.push(["Dia da Semana", "Total de Atividades", "Minutos Totais", "Taxa de Ocupação Média (%)"]);
    const diasSemana = ["Domingo","Segunda","Terça","Quarta","Quinta","Sexta","Sábado"];
    const totalDisp = PERIODS.morning.totalMinutes + PERIODS.afternoon.totalMinutes + PERIODS.evening.totalMinutes;
    const periodoInicio = startDate.toLocaleDateString('pt-BR');
    const periodoFim = endDate.toLocaleDateString('pt-BR');
    const byWeekday = [0,1,2,3,4,5,6].map(wd => ({ name: diasSemana[wd], total: 0, minutes: 0, dayCount: 0 }));
    // Contar quantos de cada dia ocorreram no range
    for (let d = new Date(startDate); d <= endDate; d.setDate(d.getDate() + 1)) {
        byWeekday[d.getDay()].dayCount++;
    }
    state.history.forEach(h => {
        // parseDate() constrói a data no fuso local — `new Date("aaaa-mm-dd")`
        // é interpretado como UTC meia-noite, que em Brasília (UTC-3) cai no
        // dia anterior às 21h, deslocando o dia da semana e podendo excluir
        // indevidamente registros do primeiro dia do intervalo.
        const entryDate = parseDate(h.date);
        if (!entryDate) return;
        if (entryDate >= startDate && entryDate <= endDate) {
            const wd = entryDate.getDay();
            byWeekday[wd].total++;
            byWeekday[wd].minutes += (h.playDuration || 0);
        }
    });
    byWeekday.forEach(wd => {
        const availableMins = wd.dayCount * totalDisp * analytics.courts.length;
        const rate = availableMins > 0 ? ((wd.minutes / availableMins) * 100).toFixed(2) : "0.00";
        allContent.push([wd.name, wd.total, wd.minutes, rate]);
    });
    allContent.push([""]);

    const csvContent = allContent.map(e => e.map(v => csvField(v, sep)).join(sep)).join("\n");
    const blob = new Blob(["\ufeff" + csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.setAttribute("href", url);
    link.setAttribute("download", `relatorio_completo_ocupacao_${localDateStamp()}.csv`);
    document.body.appendChild(link); link.click(); document.body.removeChild(link);
    showToast("Relatório completo exportado com sucesso!", "success");
}
// ============================================================
// EDIÇÃO DE GRUPO NA FILA DE ESPERA
// ============================================================
