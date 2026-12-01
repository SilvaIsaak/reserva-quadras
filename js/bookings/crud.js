// CRUD de reservas e fila de espera: criar, editar, mover, encerrar, desfazer, drag-and-drop

// Regras de composição do grupo, usadas na inscrição, na edição de quadra e
// na edição da fila. Devolve a mensagem de erro ou null.
function validateGroup(activity, players, titles) {
    if (players.length === 0) return "Adicione jogadores!";
    const seen = new Set();
    for (let i = 0; i < players.length; i++) {
        const key = `${String(titles[i] || '').trim()}|${String(players[i]).trim().toLowerCase()}`;
        if (seen.has(key)) return `${players[i]} foi adicionado(a) mais de uma vez no mesmo grupo.`;
        seen.add(key);
    }
    if (activity === "Dupla" && players.length !== 4) return "Reserva de Dupla exige exatamente 4 jogadores!";
    if ((activity === "Simples" || activity === "Ranking infantil" || activity === "Ranking adulto") && players.length !== 2) return `A atividade ${activity} exige exatamente 2 jogadores!`;
    if (activity === "Individual" && players.length !== 1) return "Atividade Individual exige exatamente 1 jogador!";
    if (activity === "Bate-bola" && (players.length < 2 || players.length > 3)) {
        if (players.length === 4) return "Com 4 jogadores, selecione a opção Dupla!";
        return "Bate-bola permitido para 2 ou 3 jogadores!";
    }
    return null;
}
// Função para encerrar todas as atividades às 22:00
function closeAllActivities(options) {
    // Só esportes tem permissão de escrita no banco (RLS) — publico/diretora
    // rodando essa automação em segundo plano só gerava erro de permissão.
    if (currentUser !== 'esportes') return;
    const opts = options || {};
    // Sem snapshot explícito, este fechamento usaria state.bookings AO VIVO —
    // que logo após o login ainda pode ser só o cache local (rq_pro_*) deste
    // dispositivo, desatualizado em relação ao que outras máquinas já
    // gravaram no Supabase. Com snapshot (fechamento retroativo, ver
    // closeStaleActivities) os dados já vêm congelados, então não precisa
    // esperar — só o corte automático das 22h ao vivo precisa desse cuidado.
    if (!opts.snapshot && !hasLoadedOnce) return;
    const now = getAccurateNow();
    // `dateStr` permite encerrar retroativamente um dia anterior (ver closeStaleActivities)
    const currentDate = opts.dateStr || now.toLocaleDateString('pt-BR');
    const weekdayName = (() => {
        const d = parseDate(currentDate);
        return d ? d.toLocaleDateString('pt-BR', { weekday: 'long' })
                 : now.toLocaleDateString('pt-BR', { weekday: 'long' });
    })();
    
    // Verificar se já encerramos hoje (o "follow-up" é a 2ª passada da MESMA
    // execução, para linhas que mudaram de status no meio do encerramento)
    if (lastClosingDate === currentDate && !opts.followUp) {
        return;
    }
    
    const currentHour = now.getHours();
    
    // Verificar se é 22:00 ou depois (o fechamento retroativo ignora o horário)
    if (!opts.force && currentHour < 22) {
        return;
    }
    
    // Encerrar todas as atividades
    const endTime = "22:00";

    // No fechamento retroativo (opts.snapshot), usar o retrato capturado em
    // closeStaleActivities — não state.bookings ao vivo, que a essa altura já
    // pode ter sido sobrescrito pela carga do Supabase com as reservas de HOJE
    // (ver comentário em closeStaleActivities). Sem isso, reservas recém-criadas
    // eram arquivadas com a data antiga e desapareciam do quadro.
    const onlyIds = opts.onlyIds || null;
    const bookingsToClose = opts.snapshot ? opts.snapshot.bookings : state.bookings.filter(b => !onlyIds || onlyIds.has(String(b.id)));
    for (const booking of bookingsToClose) {
        let playDuration = 0;
        if (booking.startTime) {
            try {
                const [h1, m1] = booking.startTime.split(':').map(Number);
                const h2 = 22;
                const m2 = 0;
                playDuration = (h2 * 60 + m2) - (h1 * 60 + m1);
                if (playDuration < 0) playDuration += 24 * 60;
            } catch(e) {}
        }
        
        let waitDuration = 0;
        if (booking.registrationTime && booking.startTime && !booking.type) {
            try {
                const [h1, m1] = booking.registrationTime.split(':').map(Number);
                const [h2, m2] = booking.startTime.split(':').map(Number);
                waitDuration = (h2 * 60 + m2) - (h1 * 60 + m1);
            } catch(e) {}
        }
        
        // Adicionar ao histórico
        state.history.push({
            ...booking,
            date: currentDate,
            weekday: weekdayName,
            endTime: endTime,
            playDuration: playDuration > 0 ? playDuration : 0,
            waitDuration: waitDuration > 0 ? waitDuration : 0,
            tempoEsperaMin: waitDuration > 0 ? waitDuration : 0,
            totalJogadores: (booking.players || []).length,
            periodoStr: getPeriodoStr(booking.startTime),
            activity: booking.type === 'lesson' ? "AULA" : (booking.activity || "OUTRO"),
            encerradoPor: "automatico_22h"
        });
    }

    // Remover só as reservas que foram de fato arquivadas — com snapshot,
    // isso preserva qualquer reserva nova que tenha entrado em state.bookings
    // depois que o retrato foi capturado (nunca zera o array inteiro nesse caso).
    const closedIds = new Set(bookingsToClose.map(b => b.id));
    state.bookings = state.bookings.filter(b => !closedIds.has(b.id));

    // Mover fila de espera para desistências
    const waitlistToClose = opts.snapshot ? opts.snapshot.waitlist : state.waitlist.filter(w => !onlyIds || onlyIds.has(String(w.id)));
    for (const entry of waitlistToClose) {
        state.withdrawals.push({
            ...entry,
            withdrawnAt: endTime,
            withdrawnDate: currentDate
        });
    }
    const closedWaitlistIds = new Set(waitlistToClose.map(w => w.id));
    state.waitlist = state.waitlist.filter(w => !closedWaitlistIds.has(w.id));

    // Atualizar a última data de encerramento
    lastClosingDate = currentDate;
    storage.set('last_closing_date', lastClosingDate);

    saveLocal();
    // STB-113 (rotina das 22h): UPDATE condicional por linha — a linha só é
    // encerrada se AINDA estiver em quadra/fila. Antes era um upsert parcial:
    // recriava (sem jogadores) uma sessão que outro computador tinha excluído
    // e sobrescrevia o status de um grupo promovido no último segundo.
    _persistClosing([
        ...bookingsToClose.map(b => {
            const h = state.history.find(x => x.id === b.id);
            return { id: b.id, expectStatus: 'court', row: { status: 'history', history_date: ptBrDateToISO(currentDate), weekday: weekdayName, end_time: endTime, play_duration_min: h.playDuration, wait_duration_min: h.waitDuration, encerrado_por: 'automatico_22h' } };
        }),
        ...waitlistToClose.map(w => ({ id: w.id, expectStatus: 'waitlist', row: { status: 'withdrawn', withdrawn_at: endTime, withdrawn_date: ptBrDateToISO(currentDate) } }))
    ], opts, currentDate);
    render();
    
    // Mostrar notificação
    if (opts.followUp) {
        showToast("Atividades alteradas durante o encerramento das 22:00 também foram encerradas.", "info");
    } else if (opts.force) {
        showToast(`Atividades pendentes de ${currentDate} foram encerradas e gravadas no histórico.`, "info");
    } else {
        showToast("Todas as atividades encerradas automaticamente às 22:00!", "info");
    }
}

// Resultado do encerramento em lote. Linhas puladas (status já mudou em outro
// computador) nunca são recriadas; depois de buscar o estado real, as que
// ainda estiverem ativas recebem uma 2ª passada (só no encerramento ao vivo
// das 22h — o retroativo não arquiva com a data antiga o que mudou hoje).
async function _persistClosing(items, opts, currentDate) {
    const gen = currentSessionGen();
    const r = await dbCloseSessionsConditional(items);
    if (!isSessionCurrent(gen)) return r;
    if (!r.skipped.length && !r.rejected.length && !r.unknown.length) return r;
    if (r.rejected.length) showToast(`${r.rejected.length} encerramento(s) recusado(s) pelo servidor — mostrando o estado atual.`, 'warning');
    if (r.unknown.length) showToast(`${r.unknown.length} encerramento(s) sem confirmação do servidor — conferindo...`, 'warning');
    const ok = await reconcileSessions(null, 'info', { restore: r.rejected.length > 0, gen });
    if (!ok || !isSessionCurrent(gen)) return r;
    if (!opts.snapshot && !opts.followUp && (r.skipped.length || r.unknown.length)) {
        const again = new Set([...r.skipped, ...r.unknown].map(String));
        if ([...state.bookings, ...state.waitlist].some(x => again.has(String(x.id)))) {
            closeAllActivities({ ...opts, followUp: true, onlyIds: again, dateStr: currentDate });
        }
    }
    return r;
}

// Grava uma reserva no histórico com as métricas derivadas já calculadas.
function archiveBookingToHistory(booking, reason, endTimeStr) {
    // Devolve a promessa para quem precisa esperar a quadra ficar livre no
    // banco antes de inserir outra sessão nela (índice único por quadra).
    // Precondição: a reserva AINDA está nesta quadra (STB-120/125).
    const a = _buildArchive(booking, reason, endTimeStr);
    state.history.push(a.historyEntry);
    return dbUpdateSession(booking.id, a.patch, null, { expect: { status: 'court', court: booking.court }, critical: true });
}

// Calcula o arquivamento (sem efeitos): a entrada do histórico da tela, com
// as métricas derivadas, e o patch para o banco. Compartilhado pelo caminho
// da 01a.2 e pelo status manual transacional da 01b.
function _buildArchive(booking, reason, endTimeStr) {
    const now = getAccurateNow();
    const endTime = endTimeStr || now.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });

    let playDuration = 0;
    if (booking.startTime) {
        try {
            const [h1, m1] = booking.startTime.split(':').map(Number);
            const [h2, m2] = endTime.split(':').map(Number);
            playDuration = (h2 * 60 + m2) - (h1 * 60 + m1);
            if (playDuration < 0) playDuration += 24 * 60;
        } catch (e) {}
    }

    let waitDuration = 0;
    if (booking.registrationTime && booking.startTime && !booking.type) {
        try {
            const [h1, m1] = booking.registrationTime.split(':').map(Number);
            const [h2, m2] = booking.startTime.split(':').map(Number);
            waitDuration = (h2 * 60 + m2) - (h1 * 60 + m1);
        } catch (e) {}
    }

    const historyEntry = {
        ...booking,
        date: getTodayDate(),
        weekday: getWeekdayName(),
        endTime,
        playDuration: playDuration > 0 ? playDuration : 0,
        waitDuration: waitDuration > 0 ? waitDuration : 0,
        tempoEsperaMin: waitDuration > 0 ? waitDuration : 0,
        totalJogadores: (booking.players || []).length,
        periodoStr: getPeriodoStr(booking.startTime),
        activity: booking.type === 'lesson' ? "AULA" : (booking.activity || "OUTRO"),
        encerradoPor: reason
    };
    return { historyEntry, patch: {
        status: 'history', date: getTodayDate(), weekday: getWeekdayName(), endTime,
        playDuration: playDuration > 0 ? playDuration : 0, waitDuration: waitDuration > 0 ? waitDuration : 0,
        encerradoPor: reason
    } };
}

// Retrato das reservas/fila "de ontem" capturado na primeira detecção de
// virada de dia — antes que restoreSession()/loginAs() completem e a carga do
// Supabase sobrescreva state.bookings com as reservas de HOJE. closeStaleActivities
// tenta de novo a cada 30s até o login confirmar currentUser; sem congelar esse
// retrato, a tentativa que finalmente executa usaria state.bookings já atualizado
// e arquivaria reservas recém-criadas (de hoje) sob a data antiga, apagando-as
// do quadro assim que a recepção começasse a inserir dados.
let _staleActivitiesSnapshot = null;

// Fechamento retroativo. O encerramento das 22:00 só roda com a página aberta —
// se a recepção fechasse o navegador às 21h, na manhã seguinte as quadras
// apareciam ocupadas com os jogadores do dia anterior (e ficavam assim o dia
// inteiro), e o histórico daquele dia nunca era gravado.
function closeStaleActivities() {
    const todayDate = getTodayDate();
    const lastActive = storage.get('last_active_date');

    if (lastActive && lastActive !== todayDate) {
        if (!_staleActivitiesSnapshot) {
            _staleActivitiesSnapshot = { bookings: state.bookings.slice(), waitlist: state.waitlist.slice() };
        }
        if (_staleActivitiesSnapshot.bookings.length > 0 || _staleActivitiesSnapshot.waitlist.length > 0) {
            // No boot, restoreSession() ainda pode não ter restaurado currentUser
            // (é assíncrona) — closeAllActivities já se protege com esse mesmo
            // guard e vira um no-op nesse caso. Sem retornar aqui antes de marcar
            // "last_active_date", esse dia ficava marcado como processado mesmo
            // sem ter fechado nada, e o fechamento retroativo nunca mais era
            // tentado de novo (o setInterval seguinte já vê lastActive === todayDate).
            if (currentUser !== 'esportes') return;
            lastClosingDate = ''; // liberar o guard "já encerramos hoje" para a data anterior
            closeAllActivities({ force: true, dateStr: lastActive, snapshot: _staleActivitiesSnapshot });
        }
        _staleActivitiesSnapshot = null;
    }

    storage.set('last_active_date', todayDate);
}

// Reflete o estado real da conexão no indicador da barra e no painel de nuvem.

let currentBookingMode = 'court';

function updateActivityOptions(prefix = '') {
    const players = [];
    const idPrefix = prefix === 'edit' ? 'edit-p-name-' : 'p-name-';
    const activityId = prefix === 'edit' ? 'edit-activity' : 'field-activity';
    
    for(let i=0; i<4; i++) {
        const el = document.getElementById(`${idPrefix}${i}`);
        const n = el ? el.value : '';
        if(n) players.push(n);
    }
    const count = players.length;
    const select = document.getElementById(activityId);
    if (!select) return;
    const currentValue = select.value;
    let options = '';
    if (count === 1) {
        options = '<option value="Individual">🏃 Individual</option>';
    } else if (count === 2) {
        options = `
            <option value="Simples">🎾 Jogo Simples</option>
            <option value="Ranking infantil">🏆 Ranking Infantil</option>
            <option value="Ranking adulto">🏆 Ranking Adulto</option>
            <option value="Bate-bola">🔄 Bate-bola</option>
        `;
    } else if (count === 3) {
        options = '<option value="Bate-bola">🔄 Bate-bola</option>';
    } else if (count === 4) {
        options = '<option value="Dupla">🎾 Jogo Dupla</option>';
    } else {
        options = `
            <option value="Dupla">🎾 Jogo Dupla</option>
            <option value="Simples">🎾 Jogo Simples</option>
            <option value="Ranking infantil">🏆 Ranking Infantil</option>
            <option value="Ranking adulto">🏆 Ranking Adulto</option>
            <option value="Bate-bola">🔄 Bate-bola</option>
            <option value="Individual">🏃 Individual</option>
        `;
    }
    select.innerHTML = options;
    const newOptions = Array.from(select.options).map(o => o.value);
    if (newOptions.includes(currentValue)) select.value = currentValue;
    if (prefix !== 'edit') toggleDuration();
}

function openBookingModal(mode = 'court') {
    currentBookingMode = mode;
    showModal('booking-modal');
    gsap.fromTo("#booking-modal > div:last-child", { scale: 0.8, opacity: 0 }, { scale: 1, opacity: 1, duration: 0.4, ease: "back.out" });
    const titleEl = document.getElementById('booking-modal-title');
    const subtitleEl = document.getElementById('booking-modal-subtitle');
    const courtBox = document.getElementById('court-field-box');
    if(mode === 'queue') {
        titleEl.innerText = "Inscrição na Fila";
        subtitleEl.innerText = "Entrar na fila de espera global";
        courtBox.classList.add('hidden');
        document.getElementById('field-court').required = false;
    } else {
        titleEl.innerText = "Inscrição Direta";
        subtitleEl.innerText = "Alocar diretamente em uma quadra livre";
        courtBox.classList.remove('hidden');
        document.getElementById('field-court').required = true;
    }
    document.getElementById('booking-form').reset();
    document.getElementById('field-observation').value = '';
    document.getElementById('field-start').value = new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    const select = document.getElementById('field-court');
    select.innerHTML = state.courts.map(c => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');
    const container = document.getElementById('player-rows');
    container.innerHTML = '';
    for(let i=0; i<4; i++) {
        container.innerHTML += `
            <div class="grid grid-cols-2 gap-4">
                <input type="text" placeholder="Título" oninput="searchMember(${i}, this.value)" class="input-glass p-4 rounded-2xl text-sm font-bold">
                <select id="p-name-${i}" onchange="updateActivityOptions()" class="input-glass p-4 rounded-2xl text-sm font-bold">
                    <option value="">Nome...</option>
                </select>
            </div>
        `;
    }
    updateActivityOptions();
}

function closeBookingModal() {
    gsap.to("#booking-modal > div:last-child", { scale: 0.8, opacity: 0, duration: 0.3, onComplete: () => {
        hideModal('booking-modal');
    }});
}

function toggleDuration() {
    const act = document.getElementById('field-activity').value;
    document.getElementById('dur-box').classList.toggle('hidden', act !== 'Bate-bola');
}

function searchMember(idx, title, prefix = '') {
    const cleanTitle = title.trim();
    let nameId;
    if (prefix === 'edit') nameId = `edit-p-name-${idx}`;
    else if (prefix === 'we') nameId = `we-p-name-${idx}`;
    else nameId = `p-name-${idx}`;
    if(!cleanTitle) {
        document.getElementById(nameId).innerHTML = '<option value="">Nome...</option>';
        updateActivityOptions(prefix);
        return;
    }
    let names = state.members[cleanTitle];
    if(!names) {
        const foundKey = Object.keys(state.members).find(k => k.trim() === cleanTitle);
        if(foundKey) names = state.members[foundKey];
    }
    if(!names) {
        const searchNum = parseFloat(cleanTitle);
        const foundKey = Object.keys(state.members).find(k => {
            const keyNum = parseFloat(k);
            return (!isNaN(searchNum) && !isNaN(keyNum) && searchNum === keyNum) || String(k).trim() === String(cleanTitle);
        });
        if(foundKey) names = state.members[foundKey];
    }
    const select = document.getElementById(nameId);
    if(names && names.length > 0) {
        // Sócios com nome real primeiro, "Convidado N" por último — mantém a
        // ordem original dentro de cada grupo (sort é estável).
        const sortedNames = names.slice().sort((a, b) => (/^convidado/i.test(a) ? 1 : 0) - (/^convidado/i.test(b) ? 1 : 0));
        select.innerHTML = '<option value="">Selecionar Nome...</option>' + sortedNames.map(n => `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join('');
        updateActivityOptions(prefix);
    } else {
        select.innerHTML = '<option value="">Título não encontrado</option>';
        updateActivityOptions(prefix);
    }
    select.onchange = () => {
        const selectedName = select.value;
        if (!selectedName) return;
        const alreadyPlayedDupla = state.history.some(h => 
            h.date === getTodayDate() && h.activity === "Dupla" && h.titles && h.titles.includes(cleanTitle) && h.players && h.players.includes(selectedName)
        );
        if(alreadyPlayedDupla) showToast(`O sócio ${selectedName} (Título ${cleanTitle}) já jogou Dupla hoje! Ficará sem preferência (Regra 6.2).`, 'warning');
        updateActivityOptions(prefix);
    };
}

function openAdminAction(court) {
    state.activeAdminCourt = court;
    document.getElementById('admin-court-title').innerText = court;
    document.getElementById('admin-observation').value = '';
    showModal('admin-modal');
    gsap.fromTo("#admin-modal > div:last-child", { y: 100, opacity: 0 }, { y: 0, opacity: 1, duration: 0.4 });
}

function closeAdminModal() { hideModal('admin-modal'); }

function openMoveModal(id) {
    activeMoveId = id;
    const container = document.getElementById('move-court-options');
    container.innerHTML = state.courts.map(c => {
        const isOccupied = state.bookings.some(b => b.court === c);
        const btnClass = isOccupied ? "bg-white/5 border-white/10 text-gray-500 cursor-not-allowed" : "bg-indigo-500/10 border-indigo-500/20 text-indigo-400 hover:bg-indigo-500 hover:text-white";
        return `<button ${isOccupied ? 'disabled' : `onclick="moveToCourt('${escapeJsAttr(c)}')"`} class="w-full py-4 rounded-2xl border font-black uppercase tracking-widest text-xs transition-all flex justify-between items-center px-6 ${btnClass}"><span>${escapeHtml(c)}</span>${isOccupied ? '<span class="text-[8px] bg-red-500/20 text-red-400 px-2 py-1 rounded-lg">OCUPADA</span>' : '<i class="fas fa-chevron-right"></i>'}</button>`;
    }).join('');
    showModal('move-modal');
    gsap.fromTo("#move-modal > div:last-child", { scale: 0.8, opacity: 0 }, { scale: 1, opacity: 1, duration: 0.4, ease: "back.out" });
}
function closeMoveModal() {
    gsap.to("#move-modal > div:last-child", { scale: 0.8, opacity: 0, duration: 0.3, onComplete: () => {
        hideModal('move-modal');
    }});
}

async function moveToCourt(court) {
    const waitIdx = state.waitlist.findIndex(w => String(w.id) === String(activeMoveId));
    if (waitIdx === -1) {
        // Antes era ignorado em silêncio (ex.: 2º clique com a 1ª movimentação
        // ainda em andamento, ou grupo que saiu da fila em outro computador).
        showToast('Este grupo não está mais na fila — nada foi movido.', 'warning');
        return;
    }
    {
        const op = beginOp([state.waitlist[waitIdx].id, 'court:' + court]);
        if (!op) return;
        try {
            await _moveWaitlistEntryToCourt(waitIdx, court, op);
        } finally { endOp(op); }
    }
}
// Mensagens do ciclo de vida de uma movimentação para quadra (STB-121): nunca
// "não foi gravada" sem prova; nunca "movido" sem confirmação.
function _moveMsgs(court, entry, op) {
    const who = (entry && entry.players && entry.players[0]) || 'Grupo';
    return {
        op,
        rejectedMsg: `A ${court} já foi ocupada por outro dispositivo — atualizando...`,
        conflictMsg: `O grupo ou a ${court} mudou em outro computador — nada foi movido. Atualizando...`,
        unknownMsg: `Sem confirmação do servidor para a ${court} — conferindo...`,
        confirmedMsg: `${who} está na ${court} (confirmado pelo servidor).`,
        notAppliedMsg: `A movimentação para a ${court} não foi gravada (confirmado pelo servidor) — pode tentar de novo.`,
        supersededMsg: `O grupo foi alterado em outro computador antes da confirmação — a tela mostra o estado atual.`,
        pendingMsg: `Ainda sem confirmação para a ${court}. O grupo e a quadra ficam bloqueados até o servidor confirmar.`,
        expiredMsg: `Não foi possível confirmar a movimentação para a ${court} — confira a quadra antes de repetir.`
    };
}

async function _moveWaitlistEntryToCourt(waitIdx, court, op) {
    {
        const entry = state.waitlist.splice(waitIdx, 1)[0];
        entry.court = court;
        entry.registrationTime = entry.registrationTime || new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
        entry.startTime = new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
        if(entry.activity === "Bate-bola") {
            const [h, m] = entry.startTime.split(':').map(Number);
            const end = new Date();
            end.setHours(h + 1, m);
            entry.endTime = end.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
        }
        state.bookings.push(entry);
        saveLocal();
        render(); closeMoveModal();
        // Precondição: o grupo AINDA está na fila, na versão que esta tela viu.
        const r = await dbPromoteToCourtR(entry.id, { court: entry.court, registrationTime: entry.registrationTime, startTime: entry.startTime, endTime: entry.endTime });
        if (!r.ok) {
            // Nunca devolve o grupo à fila por splice (duplicava quando uma
            // recarga chegava no meio — STB-111). Recusa/conflito → estado
            // confirmado + servidor. Sem resposta → evidência antes de liberar
            // nova tentativa (settleWrite).
            await settleWrite(r, _moveMsgs(court, entry, op));
            return;
        }
        if (!isSessionCurrent(r.gen)) return; // logout/novo login enquanto gravava (STB-122)
        showToast(`${entry.players[0]} movido para a ${court}`, "success");
        confetti({ particleCount: 100, spread: 50, origin: { y: 0.8 } });
    }
}

let activeEditCourt = null;
function openEditModal(court) {
    activeEditCourt = court;
    const b = state.bookings.find(book => book.court === court);
    if(b) {
        const container = document.getElementById('edit-player-rows');
        // Montar as 4 linhas numa única atribuição a innerHTML: escrever
        // dentro do loop com `+=` reserializa o container a cada volta, o que
        // apaga o select.value já setado nas linhas anteriores (select.value é
        // uma propriedade do DOM, não um atributo HTML — não sobrevive a essa
        // reserialização). Por isso editar sempre pedia pra reinserir tudo.
        let rowsHtml = '';
        for(let i=0; i<4; i++) {
            const title = (b.titles && b.titles[i]) || '';
            rowsHtml += `
                <div class="grid grid-cols-2 gap-4">
                    <input type="text" id="edit-p-title-${i}" value="${escapeHtml(title)}" placeholder="Título" oninput="searchMember(${i}, this.value, 'edit')" class="input-glass p-4 rounded-2xl text-sm font-bold">
                    <select id="edit-p-name-${i}" onchange="updateActivityOptions('edit')" class="input-glass p-4 rounded-2xl text-sm font-bold">
                        <option value="">Nome...</option>
                    </select>
                </div>
            `;
        }
        container.innerHTML = rowsHtml;
        for(let i=0; i<4; i++) {
            const title = (b.titles && b.titles[i]) || '';
            const player = (b.players && b.players[i]) || '';
            if(title) {
                searchMember(i, title, 'edit');
                const select = document.getElementById(`edit-p-name-${i}`);
                if(select) select.value = player;
            }
        }
        updateActivityOptions('edit');
        document.getElementById('edit-activity').value = b.activity;
        document.getElementById('edit-observation').value = b.observation || '';
        document.getElementById('edit-registration').value = b.registrationTime || '';
        document.getElementById('edit-start').value = b.startTime || '';
        showModal('edit-modal');
        gsap.fromTo("#edit-modal > div:last-child", { scale: 0.8, opacity: 0 }, { scale: 1, opacity: 1, duration: 0.4, ease: "back.out" });
    }
}
function closeEditModal() { hideModal('edit-modal'); }
function saveEdit() {
    const b = state.bookings.find(book => book.court === activeEditCourt);
    if(b) {
        const players = [], titles = [];
        const activity = document.getElementById('edit-activity').value;
        for(let i=0; i<4; i++) {
            const t = document.getElementById(`edit-p-title-${i}`).value.trim();
            const n = document.getElementById(`edit-p-name-${i}`).value;
            if(t && n) {
                players.push(n); titles.push(t);
            }
        }

        const groupError = validateGroup(activity, players, titles);
        if (groupError) return showToast(groupError, "error");

        b.players = players;
        b.titles = titles;
        b.activity = activity;
        b.observation = document.getElementById('edit-observation').value.trim();
        b.registrationTime = document.getElementById('edit-registration').value;
        b.startTime = document.getElementById('edit-start').value;
        if(b.activity === "Bate-bola" && b.startTime) {
            const [h, m] = b.startTime.split(':').map(Number);
            const end = new Date();
            end.setHours(h + 1, m);
            b.endTime = end.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
        }
        saveLocal();
        // "Salvas" só depois da confirmação do servidor (STB-090/120).
        dbUpdateSessionR(b.id, { activity: b.activity, observation: b.observation, registrationTime: b.registrationTime, startTime: b.startTime, endTime: b.endTime }, { players: b.players, titles: b.titles }, { expect: { status: 'court' } })
            .then(r => r.ok ? okToast(r, "Alterações salvas!", "success") : settleWrite(r, {
                rejectedMsg: 'A edição não foi gravada — mostrando o estado do servidor.',
                conflictMsg: 'A reserva foi encerrada ou alterada em outro computador — a edição não foi gravada.',
                unknownMsg: 'Sem confirmação do servidor para a edição — conferindo...'
            }));
        render(); closeEditModal();
    }
}

const memberForm = document.getElementById('member-form');
if(memberForm) {
    memberForm.onsubmit = (e) => {
        e.preventDefault();
        const title = document.getElementById('mem-title').value.trim();
        const names = document.getElementById('mem-names').value.split(',').map(n => n.trim()).filter(n => n !== '');
        if(title && names.length > 0) {
            state.members[title] = names;
            saveLocal();
            dbUpsertMember(title, names);
            showToast(`Sócio ${title} cadastrado com sucesso!`, 'success');
            closeMemberModal(); document.getElementById('member-form').reset();
        }
    };
}

async function setCourtStatus(type) {
    const obs = document.getElementById('admin-observation').value.trim();
    if(type === 'free') {
        // Se for liberar, usar a função releaseCourt que adiciona ao histórico
        releaseCourt(state.activeAdminCourt);
    } else {
        // Para outros status, remover qualquer reserva existente e adicionar o novo status
        const _court = state.activeAdminCourt;
        const _existing = state.bookings.find(b => b.court === _court);
        // Se havia atividade em andamento, gravar no histórico antes de sobrescrever.
        // Antes o registro era descartado em silêncio, sem confirmação e sem volta.
        if (_existing && !['blocked', 'rain', 'tournament'].includes(_existing.type)) {
            const _label = (_existing.players || []).join(', ') || 'atividade em andamento';
            if (!confirm(`A ${_court} tem uma atividade em andamento (${_label}).\n\nEla será encerrada e registrada no histórico. Continuar?`)) {
                return;
            }
        }
        // ETAPA 01b: arquivar a atividade e criar o status numa transação
        // (set_manual_status). Sem a RPC, segue o caminho da 01a.2 abaixo.
        if (rpc01bActive() && await _setCourtStatusRpc(_court, _existing, type, obs)) { closeAdminModal(); return; }
        // Encerrar a sessão anterior NO BANCO antes de inserir a nova: o índice
        // sessions_court_active_unique só permite uma sessão ativa por quadra.
        // Antes, trocar um status manual por outro (Chuva → Bloqueio) não
        // encerrava o antigo e o insert sempre falhava com "ocupada por outro
        // dispositivo"; e o arquivamento sem await podia chegar depois do insert.
        if (_existing) {
            const archived = await archiveBookingToHistory(_existing, `encerrado_por_${type}`);
            if (archived === false) {
                await reconcileSessions(`Não foi possível encerrar o status atual da ${_court} — atualizando...`);
                closeAdminModal();
                return;
            }
        }
        state.bookings = state.bookings.filter(b => b.court !== state.activeAdminCourt);
        const statusBooking = {
            id: newSessionId(), court: state.activeAdminCourt, type: type,
            activity: type.toUpperCase(),
            players: [type.toUpperCase()], observation: obs, startTime: new Date().toTimeString().slice(0,5)
        };
        state.bookings.push(statusBooking);
        saveLocal();
        render();
        const op = beginOp(['court:' + _court]);
        if (!op) { await reconcileSessions(); closeAdminModal(); return; }
        try {
            const r = await dbInsertSessionR(statusBooking, 'court');
            // Recusa: outro dispositivo já tinha uma sessão ativa nessa quadra
            // (sessions_court_active_unique). Sem resposta: o servidor decide.
            const outcome = await _settleInsert(r, statusBooking, { rejectedMsg: `A ${_court} já está ocupada por outro dispositivo — atualizando...` });
            if (outcome === 'ok') showToast(`Status da quadra atualizado!`, 'success');
        } finally { endOp(op); }
    }
    closeAdminModal();
}

// Devolve false se a RPC não existe no banco (nada foi gravado: o chamador
// segue o caminho anterior); true quando a operação foi tratada aqui.
async function _setCourtStatusRpc(court, existing, type, obs) {
    const gen = currentSessionGen();
    const op = beginOp(['court:' + court]);
    if (!op) { await reconcileSessions(); return true; }
    try {
        const statusBooking = {
            id: newSessionId(), court, type, activity: type.toUpperCase(),
            players: [type.toUpperCase()], observation: obs, startTime: new Date().toTimeString().slice(0, 5)
        };
        // Arquivamento calculado sem tocar na tela (só vale se o servidor confirmar).
        const archive = existing ? _buildArchive(existing, `encerrado_por_${type}`) : null;
        const r = await dbSetManualStatusR(court, existing, archive ? archive.patch : null, statusBooking, { gen });
        if (r === null) return false;
        if (!isSessionCurrent(gen)) return true;
        if (r.ok) {
            if (archive && !state.history.some(h => String(h.id) === String(existing.id) && h.date === archive.historyEntry.date)) state.history.push(archive.historyEntry);
            state.bookings = state.bookings.filter(b => b.court !== court && String(b.id) !== String(statusBooking.id)).concat(statusBooking);
            saveLocal();
            render();
            showToast(r.already ? 'Status da quadra já estava atualizado (confirmado pelo servidor).' : 'Status da quadra atualizado!', 'success');
            return true;
        }
        await _settleInsert(r, statusBooking, {
            rejectedMsg: `Não foi possível alterar o status da ${court} — atualizando...`,
            conflictMsg: `A ${court} mudou em outro computador — o status não foi alterado. Atualizando...`
        });
        return true;
    } finally { endOp(op); }
}

const bookingForm = document.getElementById('booking-form');
if(bookingForm) {
    bookingForm.onsubmit = (e) => {
        e.preventDefault();
        const players = [], titles = [];
        let repeat = false;
        const activity = document.getElementById('field-activity').value;
        for(let i=0; i<4; i++) {
            const t = document.querySelector(`#player-rows div:nth-child(${i+1}) input`).value;
            const n = document.getElementById(`p-name-${i}`).value;
            if(t && n) {
                players.push(n); titles.push(t);
                if(activity === "Dupla" && state.history.some(h => h.date === getTodayDate() && h.activity === "Dupla" && h.titles && h.titles.includes(t) && h.players && h.players.includes(n))) repeat = true;
            }
        }
        const groupError = validateGroup(activity, players, titles);
        if (groupError) return showToast(groupError, "error");
        // Uma inscrição por vez até o servidor responder: um segundo envio
        // durante uma resposta perdida criava o mesmo grupo duas vezes (STB-110).
        const op = beginOp(['form:inscricao']);
        if (!op) return;
        const entry = {
            id: null, court: currentBookingMode === 'queue' ? null : document.getElementById('field-court').value,
            activity, registrationTime: document.getElementById('field-start').value, registrationDate: new Date().toLocaleDateString('pt-BR'),
            startTime: null, endTime: null, observation: document.getElementById('field-observation').value.trim(), players, titles, repeat
        };
        // STB-110/121: o MESMO grupo reenviado depois de uma inscrição sem
        // confirmação reaproveita o MESMO id — se a 1ª tentativa chegar ao
        // banco com atraso, a chave primária impede a duplicata.
        const sig = insertSignature(entry, currentBookingMode);
        entry.id = reuseOrNewSessionId(sig);
        let pending;
        if(currentBookingMode === 'queue') {
            entry.queuePosition = state.waitlist.length;
            state.waitlist.push(entry);
            saveLocal();
            pending = dbInsertSessionR(entry, 'waitlist').then(r => _settleInsert(r, entry, { sig, okMsg: "Adicionado à fila de espera!", rejectedMsg: 'O servidor recusou a inscrição na fila — atualizando...' }));
        } else pending = processEntry(entry, sig);
        Promise.resolve(pending).finally(() => endOp(op));
        closeBookingModal(); render();
    };
}

// Resultado de uma inscrição nova (id gerado no cliente — dá para perguntar
// ao servidor se ela existe depois de uma resposta perdida).
// Uma inscrição sem resposta NÃO é dada como "não gravada" (STB-121): se
// ainda não aparece no servidor, pode chegar com atraso. O aviso diz isso, e
// o mesmo grupo reenviado reaproveita o id (sem duplicata).
async function _settleInsert(r, entry, { rejectedMsg, conflictMsg, okMsg, sig } = {}) {
    const gen = r.gen;
    if (!isSessionCurrent(gen)) return 'stale-session';
    if (r.ok) { forgetInsertId(entry.id); if (okMsg) showToast(okMsg, 'success'); return 'ok'; }
    // ETAPA 01b (create_session): o id já existe no servidor com OUTRA
    // composição de jogadores — nada foi gravado e a inscrição existente não
    // é dada como equivalente.
    if (r.mismatch) {
        forgetInsertId(entry.id);
        showToast('Já existe uma inscrição com este identificador e jogadores diferentes (ordem, nome ou título). Nada foi gravado — confira a fila antes de enviar de novo.', 'error');
        await reconcileSessions(null, 'info', { restore: true, gen });
        return 'mismatch';
    }
    if (!r.unknown) return settleWrite(r, { rejectedMsg, conflictMsg });
    showToast('Sem confirmação do servidor para a inscrição — conferindo...', 'warning');
    const v = r.resolve ? await r.resolve() : { state: 'unresolved' };
    if (!isSessionCurrent(gen)) return 'stale-session';
    if (v.state === 'applied') {
        forgetInsertId(entry.id);
        showToast('Inscrição confirmada pelo servidor.', 'success');
        await reconcileSessions(null, 'info', { restore: false, gen });
        return 'confirmed';
    }
    if (v.state === 'partial') {
        showToast('A inscrição foi gravada, mas os jogadores não conferem com os enviados (ausentes, incompletos ou diferentes). Edite o grupo e salve de novo.', 'error');
        await reconcileSessions(null, 'info', { restore: false, gen });
        return 'partial';
    }
    // ETAPA 01b: a repetição idempotente provou que a inscrição NÃO está
    // gravada e não será mais (ex.: a quadra foi ocupada por outro computador).
    if (v.state === 'not-applied' || v.state === 'superseded') {
        forgetInsertId(entry.id);
        await reconcileSessions(conflictMsg || rejectedMsg || 'A inscrição não foi gravada — mostrando o estado do servidor.', 'warning', { gen });
        return 'not-applied';
    }
    rememberUnknownInsert(sig, entry.id);
    // STB-109/121: sessão vista, jogadores não verificados (leitura falhou) —
    // não é sucesso nem "não aparece": segue pendente e conferida em 2º plano.
    if (v.sessionFound) showToast('A inscrição chegou ao servidor, mas ainda não foi possível conferir os jogadores — conferindo em segundo plano.', 'warning');
    else showToast('A inscrição ainda não aparece no servidor (pode chegar com atraso). Se enviar o mesmo grupo de novo, ele não será duplicado.', 'warning');
    // Continua conferindo em 2º plano e avisa se ela chegar.
    _watchUnresolved(r, [], { confirmedMsg: 'Uma inscrição sem confirmação chegou ao servidor e já aparece na tela.', partialMsg: 'Uma inscrição sem confirmação chegou ao servidor com jogadores ausentes ou diferentes dos enviados — edite o grupo.', expiredMsg: 'Uma inscrição sem confirmação não apareceu no servidor. Se ainda for necessária, envie de novo.' }, gen);
    await reconcileSessions(null, 'info', { restore: false, gen });
    return 'unresolved';
}

async function processEntry(entry, sig) {
    const court = entry.court;
    const occupied = state.bookings.find(b => b.court === court);
    if(occupied || entry.repeat) {
        entry.queuePosition = state.waitlist.length;
        state.waitlist.push(entry);
        if(entry.repeat) showToast("Sócio já jogou hoje: Fim da fila.", "warning");
        else showToast("Quadra ocupada: Movido para a fila.", "info");
        saveLocal();
        const r = await dbInsertSessionR(entry, 'waitlist');
        await _settleInsert(r, entry, { sig, rejectedMsg: 'O servidor recusou a inscrição na fila — atualizando...' });
    } else {
        entry.startTime = new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
        if(entry.activity === "Bate-bola") {
            const [h, m] = entry.startTime.split(':').map(Number);
            const end = new Date(); end.setHours(h + 1, m);
            entry.endTime = end.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
        }
        state.bookings.push(entry);
        confetti({ particleCount: 150, spread: 70, origin: { y: 0.6 } });
        saveLocal();
        const r = await dbInsertSessionR(entry, 'court');
        // Recusa: outro dispositivo ocupou a mesma quadra uma fração de segundo
        // antes (sessions_court_active_unique). Sem resposta: o servidor diz se
        // a reserva existe — nunca "desfazer" uma reserva que pode estar gravada.
        await _settleInsert(r, entry, { sig, rejectedMsg: `A ${court} já foi ocupada por outro dispositivo — atualizando...` });
    }
}


// Fim de um arraste dentro da fila (onEnd da instância de #admin-waitlist).
// O ciclo de vida das instâncias SortableJS fica em js/bookings/dnd.js.
//
// Durante o arraste a sincronização continua atualizando `state.waitlist`
// (sem tocar no DOM da fila — ver render()). Por isso a ordem final NÃO pode
// ser simplesmente "os filhos do DOM": um grupo inscrito em outro computador
// durante o arraste não está no DOM e sumiria; um grupo que outro computador
// mandou para a quadra ainda está no DOM e voltaria para a fila. A ordem final
// é: a ordem do DOM para os grupos que ainda estão na fila + os grupos que
// chegaram durante o arraste, no fim, na ordem do servidor.
function handleWaitlistSortEnd(el, evt) {
    // Gesto cancelado (STB-126): nada é gravado; endDrag() redesenha a partir do estado.
    if (dndState.cancelled) return;
    const movedId = evt && evt.item ? evt.item.getAttribute('data-id') : null;
    const current = new Map(state.waitlist.map(w => [String(w.id), w]));
    if (movedId && !current.has(movedId)) {
        showToast('Este grupo saiu da fila em outro computador — a fila foi atualizada.', 'warning');
        return;
    }
    const seen = new Set();
    const ordered = [];
    Array.from(el.children).forEach(child => {
        const id = child.getAttribute('data-id');
        const w = id && current.get(id);
        if (w && !seen.has(id)) { seen.add(id); ordered.push(w); }
    });
    const arrived = state.waitlist.filter(w => !seen.has(String(w.id)));
    const startIds = dndState.startWaitlistIds || [];
    const left = startIds.filter(id => !current.has(id));
    const newOrder = ordered.concat(arrived);
    if (arrived.length || left.length) {
        showToast('A fila mudou em outro computador durante o arraste — a ordem foi ajustada.', 'info');
    }
    const changed = newOrder.some((w, i) => state.waitlist[i] !== w) || newOrder.length !== state.waitlist.length;
    if (!changed) return; // soltou no mesmo lugar: nada a gravar
    newOrder.forEach((w, i) => { w.queuePosition = i; });
    state.waitlist = newOrder;
    saveLocal();
    persistWaitlistOrder(newOrder);
}

// Grava a ordem da fila (STB-113). Sem upsert: cada linha recebe só
// queue_position por UPDATE condicional (status = 'waitlist') — ver
// dbReorderWaitlist. Uma reordenação nunca muda status nem recria/ressuscita
// grupos que outro computador promoveu, encerrou ou excluiu.
// Uma gravação por vez; enquanto ela está em voo, só a ordem MAIS RECENTE fica
// guardada (coalescência): 500 reordenações seguidas não viram 500 lotes, e
// uma ordem antiga nunca é gravada depois de uma mais nova.
// Desde o pedido até a gravação terminar, a ordem conta como mudança local
// pendente: leituras que voltarem nesse meio são descartadas (STB-118).
// ETAPA 01b: com a RPC ativa (RPC01B_ENABLED), uma transação por ordem
// (reorder_waitlist); sem ela, N transações (caminho da 01a.2).
const _reorderQ = { desired: null, running: false, tracked: false, promise: Promise.resolve(), stats: { requested: 0, batches: 0, rowWrites: 0, left: 0, unknown: 0, rejected: 0 } };
function persistWaitlistOrder(order) {
    const Q = _reorderQ;
    Q.stats.requested++;
    Q.desired = { ids: order.map(w => String(w.id)), gen: currentSessionGen() };
    if (!Q.tracked) { Q.tracked = true; _writeTracker.begin(); }
    if (!Q.running) Q.promise = _runReorderQueue();
    return Q.promise;
}
async function _runReorderQueue() {
    const Q = _reorderQ;
    Q.running = true;
    try {
        while (Q.desired) {
            const job = Q.desired; Q.desired = null;
            if (!isSessionCurrent(job.gen)) continue; // enfileirada antes do logout: descartada
            // Só grupos que AINDA estão na fila; os que chegaram depois vão
            // para o fim, na ordem do servidor (preserva inscrições externas).
            const inQueue = new Set(state.waitlist.map(w => String(w.id)));
            const ordered = job.ids.filter(id => inQueue.has(id));
            const seen = new Set(ordered);
            state.waitlist.forEach(w => { const k = String(w.id); if (!seen.has(k)) ordered.push(k); });
            const changes = [];
            ordered.forEach((id, i) => { if (getServerQueuePos(id) !== i) changes.push({ id, pos: i }); });
            if (!changes.length) continue;
            Q.stats.batches++;
            // ETAPA 01b: a ordem inteira numa transação (reorder_waitlist). Sem
            // a RPC, o caminho da 01a.2: um UPDATE condicional por linha mudada.
            let r = await dbReorderWaitlistRpc(ordered);
            if (r === null) { Q.stats.rowWrites += changes.length; r = await dbReorderWaitlist(changes); }
            else {
                Q.stats.rpcBatches = (Q.stats.rpcBatches || 0) + 1;
                // Inscrições de outro computador que esta tela ainda não tinha: o
                // servidor as pôs no fim; busca o estado para mostrá-las.
                if (r.arrived && r.arrived.some(id => !inQueue.has(id)) && isSessionCurrent(job.gen)) requestSync('sessions', { delay: 0 });
            }
            // A ordem pedida já foi gravada (ou recusada): deixa de ser
            // "mudança local pendente" ANTES de qualquer reconciliação. Se a
            // marca continuasse, a leitura da reconciliação seria descartada
            // como velha para sempre e esta fila nunca terminaria.
            if (!Q.desired && Q.tracked) { Q.tracked = false; _writeTracker.end(); }
            if (!isSessionCurrent(job.gen) || r.ok) continue;
            Q.stats.left += r.left.length; Q.stats.unknown += r.unknown.length; Q.stats.rejected += r.rejected.length;
            if (r.rejected.length) {
                await reconcileSessions('A nova ordem da fila foi recusada pelo servidor — mostrando a ordem do servidor.', 'warning', { gen: job.gen });
            } else if (r.left.length) {
                // Gravação parcial: as linhas que ainda estavam na fila foram
                // reposicionadas; a(s) que saiu(íram) não foi(ram) tocada(s).
                await reconcileSessions('Um grupo saiu da fila em outro computador durante a reordenação — a fila foi atualizada.', 'info', { restore: false, gen: job.gen });
            } else if (r.unknown.length) {
                showToast('Sem confirmação do servidor para a nova ordem da fila — conferindo...', 'warning');
                requestSync('sessions', { delay: 0 });
                // Abortar o HTTP não cancela a transação: confere de novo depois
                // da janela em que uma gravação atrasada ainda pode chegar.
                const g = job.gen;
                setTimeout(() => { if (isSessionCurrent(g)) requestSync('sessions', { delay: 0 }); }, WRITE_TIMEOUT_MS + 1000);
            }
        }
    } catch (err) {
        console.error('[fila] erro ao gravar a ordem:', err);
    } finally {
        Q.running = false;
        if (Q.tracked) { Q.tracked = false; _writeTracker.end(); }
    }
}
// Logout: reordenações ainda não iniciadas morrem aqui (a em voo, se houver,
// termina no servidor e é ignorada pela geração da sessão).
function resetWaitlistOrderQueue() {
    _reorderQ.desired = null;
}

// Soltar algo numa quadra (onAdd da zona da quadra): grupo vindo da fila ou
// jogo vindo de outra quadra (mover/trocar).
async function handleDropOnCourt(court, evt) {
    // STB-125: a identidade do gesto (id da sessão e ocupação das quadras) foi
    // capturada no início do arraste. Lida aqui de forma SÍNCRONA: onAdd roda
    // antes de onEnd/endDrag, que limpam esses campos.
    const gestureId = dndState.itemId;
    const occupantsAtStart = dndState.startCourtOccupants;
    if (dndState.cancelled) return;
    // Reauditoria C (STB-119/122): a operação pertence à sessão do app vigente
    // AGORA, antes do 1º await. Cada passo seguinte (e cada compensação) só
    // sai se essa mesma geração continuar atual; uma continuação vencida
    // termina sem avisos nem efeitos locais na sessão nova.
    const gen = currentSessionGen();
    const alive = () => isSessionCurrent(gen);
    const domId = evt.item.getAttribute('data-id'), courtFrom = evt.from.getAttribute('data-court');
    // Fila: o cartão tem data-id e ele precisa ser o MESMO do início do gesto.
    // Quadra: o cartão não tem data-id — vale o id capturado no início do
    // gesto. Sem gesto ativo (chamada programática) cai na reserva atual da
    // quadra de origem, que ainda passa pelas precondições no servidor.
    let id = domId;
    if (evt.from.id === 'admin-waitlist') {
        if (!domId || (gestureId && gestureId !== domId)) {
            showToast('O cartão arrastado não corresponde mais ao grupo selecionado — nada foi movido.', 'warning');
            return;
        }
    } else if (courtFrom) {
        if (domId && gestureId && domId !== gestureId) {
            showToast('O cartão arrastado não corresponde mais à reserva selecionada — nada foi movido.', 'warning');
            return;
        }
        if (!id) id = gestureId || (state.bookings.find(b => b.court === courtFrom) || {}).id || null;
        if (id) id = String(id);
    }
    // Quadra de destino mudou de ocupante durante o arraste (outro computador):
    // o usuário escolheu soltar ali vendo outra situação — cancela.
    if (occupantsAtStart) {
        const destNow = state.bookings.find(b => b.court === court);
        const destThen = occupantsAtStart.get(court) || null;
        if ((destNow ? String(destNow.id) : null) !== destThen) {
            showToast(`A ${court} mudou em outro computador durante o arraste — nada foi movido.`, 'warning');
            return;
        }
    }
    if (evt.from.id === 'admin-waitlist') {
        const waitIdx = state.waitlist.findIndex(w => String(w.id) === id);
        // Validações no momento do drop (a sincronização pode ter mudado o
        // estado durante o arraste). O render de endDrag() devolve o cartão.
        if (waitIdx === -1) {
            showToast('Este grupo não está mais na fila (alterado em outro computador).', 'warning');
            return;
        }
        if (state.bookings.some(b => b.court === court)) {
            showToast(`A ${court} está ocupada — solte o grupo numa quadra livre.`, 'warning');
            return;
        }
        const op = beginOp([id, 'court:' + court]);
        if (!op) return;
        try {
            const entry = state.waitlist.splice(waitIdx, 1)[0];
            entry.court = court;
            entry.registrationTime = new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
            entry.startTime = new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
            if(entry.activity === "Bate-bola") {
                const [h, m] = entry.startTime.split(':').map(Number);
                const end = new Date(); end.setHours(h + 1, m);
                entry.endTime = end.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
            }
            state.bookings.push(entry);
            saveLocal();
            render();
            const r = await dbPromoteToCourtR(entry.id, { court: entry.court, registrationTime: entry.registrationTime, startTime: entry.startTime, endTime: entry.endTime }, { gen });
            if (!alive()) return;
            if (!r.ok) {
                // Sem splice de volta (STB-111): estado confirmado + servidor.
                await settleWrite(r, _moveMsgs(court, entry, op));
                return;
            }
            okToast(r, `${entry.players[0]} movido para a ${court}`, "success");
        } finally { endOp(op); }
    } else if (courtFrom) {
        // STB-125: a reserva é resolvida pelo ID do cartão arrastado — nunca só
        // pela quadra de origem (se o Realtime trocou a reserva da quadra
        // durante o arraste, a quadra de origem aponta para OUTRO grupo).
        const bookingA = state.bookings.find(b => String(b.id) === id);
        if (!bookingA || bookingA.court !== courtFrom) {
            showToast('Esta reserva mudou em outro computador durante o arraste — nada foi movido.', 'warning');
            requestSync('sessions', { delay: 0 });
            return;
        }
        if (courtFrom === court) return;
        const bookingB = state.bookings.find(b => b.court === court);
        const op = beginOp([bookingA.id, bookingB && bookingB.id, 'court:' + courtFrom, 'court:' + court]);
        if (!op) return;
        try {
            bookingA.court = court;
            saveLocal();
            if (bookingB) {
                bookingB.court = courtFrom;
                render();
                // O índice único (uma sessão ativa por quadra) é checado linha a
                // linha, então trocar as duas num upsert só sempre falhava.
                // Em 3 passos: A sai da quadra (court_id nulo), B vai para a
                // quadra de A, A vai para a quadra de B.
                // Sem a RPC da 01b (caminho 01a.2): 3 transações, não uma.
                // Cada passo exige que a linha AINDA esteja onde esta tela a viu.
                // Todos os passos levam a geração da operação (opts.gen) e são
                // revalidados aqui após cada espera (reauditoria C).
                // LIMITE: um passo já enviado antes do logout pode deixar o
                // servidor em estado intermediário (ex.: A sem quadra) — por isso
                // a troca atômica abaixo, quando a RPC está ativa.
                const swapMsgs = {
                    op,
                    rejectedMsg: "Não foi possível trocar as quadras — atualizando...",
                    conflictMsg: "Uma das reservas mudou em outro computador — a troca não foi feita. Atualizando...",
                    unknownMsg: "Sem confirmação do servidor na troca de quadras — conferindo..."
                };
                // ETAPA 01b: troca atômica (swap_courts) — uma transação, sem
                // estado intermediário no servidor nem compensação.
                const rs = await dbSwapCourtsR(bookingA.id, courtFrom, bookingB.id, court, { gen });
                if (!alive()) return;
                if (rs !== null) {
                    if (!rs.ok) { await settleWrite(rs, { ...swapMsgs, confirmedMsg: `Jogos trocados entre ${courtFrom} e ${court} (confirmado pelo servidor).` }); return; }
                    okToast(rs, `Jogos trocados entre ${courtFrom} e ${court}`, "info");
                } else {
                    const crit = (status, where) => ({ expect: { status, court: where }, critical: true, gen });
                    const r1 = await dbUpdateSessionR(bookingA.id, { court: null }, null, crit('court', courtFrom));
                    if (!alive()) return;
                    const r2 = r1.ok ? await dbUpdateSessionR(bookingB.id, { court: courtFrom }, null, crit('court', court)) : null;
                    if (!alive()) return;
                    const r3 = r2 && r2.ok ? await dbUpdateSessionR(bookingA.id, { court }, null, crit('court', null)) : null;
                    if (!alive()) return;
                    const ok = !!(r3 && r3.ok);
                    if (!ok && r1.ok) {
                        // Falhou no meio: tenta devolver cada jogo à quadra de
                        // origem, para A não ficar sem quadra no banco.
                        if (r2 && r2.ok) {
                            await dbUpdateSessionR(bookingB.id, { court }, null, crit('court', courtFrom));
                            if (!alive()) return;
                        }
                        await dbUpdateSessionR(bookingA.id, { court: courtFrom }, null, crit('court', null));
                        if (!alive()) return;
                    }
                    if (!ok) {
                        await settleWrite(r3 || r2 || r1, swapMsgs);
                        return;
                    }
                    okToast(r3, `Jogos trocados entre ${courtFrom} e ${court}`, "info");
                }
            } else {
                render();
                const r = await dbUpdateSessionR(bookingA.id, { court }, null, { expect: { status: 'court', court: courtFrom }, critical: true, gen });
                if (!alive()) return;
                if (!r.ok) {
                    await settleWrite(r, _moveMsgs(court, bookingA, op));
                    return;
                }
                okToast(r, `Jogo movido para a ${court}`, "info");
            }
            if (alive()) render();
        } finally { endOp(op); }
    }
}


function startMatch(court) {
    const booking = state.bookings.find(b => b.court === court);
    if(booking) {
        booking.startTime = new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
        if(booking.activity === "Bate-bola") {
            const [h, m] = booking.startTime.split(':').map(Number);
            const end = new Date(); end.setHours(h + 1, m);
            booking.endTime = end.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
        }
        saveLocal();
        dbUpdateSessionR(booking.id, { startTime: booking.startTime, endTime: booking.endTime }, null, { expect: { status: 'court', court } })
            .then(r => r.ok ? okToast(r, "Partida iniciada!", "success") : settleWrite(r, {
                rejectedMsg: 'O início da partida não foi gravado — mostrando o estado do servidor.',
                conflictMsg: 'A reserva mudou em outro computador — o início da partida não foi gravado.'
            }));
        render();
    }
}

function removeFromWaitlist(id) {
    if(confirm("Deseja remover este grupo da fila de espera?")) {
        const idx = state.waitlist.findIndex(w => String(w.id) === String(id));
        if(idx !== -1) {
            const op = beginOp([state.waitlist[idx].id]);
            if (!op) return;
            const withdrawnEntry = state.waitlist.splice(idx, 1)[0];
            const withdrawnAt = new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
            const withdrawnDate = new Date().toLocaleDateString('pt-BR');
            state.withdrawals.push({ ...withdrawnEntry, withdrawnAt, withdrawnDate });
            saveLocal();
            // Precondição: o grupo AINDA está na fila (não foi promovido em
            // outro computador). "Removido" só depois da confirmação.
            dbUpdateSessionR(withdrawnEntry.id, { status: 'withdrawn', withdrawnAt, withdrawnDate }, null, { expect: { status: 'waitlist' }, critical: true })
                .then(r => r.ok ? okToast(r, "Grupo removido da fila!", "info") : settleWrite(r, {
                    op,
                    rejectedMsg: 'A remoção da fila não foi gravada — mostrando o estado do servidor.',
                    conflictMsg: 'O grupo não está mais na fila (alterado em outro computador) — nada foi removido.',
                    unknownMsg: 'Sem confirmação do servidor para a remoção — conferindo...',
                    confirmedMsg: 'Grupo removido da fila (confirmado pelo servidor).',
                    notAppliedMsg: 'A remoção não foi gravada (confirmado pelo servidor) — pode tentar de novo.'
                }))
                .finally(() => endOp(op));
            render();
        }
    }
}

// Apaga na NUVEM todas as sessões (quadras, fila, desistências e histórico) de
// todos os dispositivos. Antes bastava um OK num confirm() que falava em
// "dados locais", e o sucesso era anunciado sem esperar o banco.
async function clearAllData() {
    const typed = prompt(
        "ATENÇÃO: isto apaga na nuvem, para TODOS os dispositivos, todas as reservas, a fila, as desistências e o histórico. Não há como desfazer.\n\n" +
        "Faça um backup antes (Ajustes → Segurança → Criar Backup).\n\n" +
        "Para confirmar, digite APAGAR:"
    );
    if (typed === null) return;
    if (typed.trim().toUpperCase() !== 'APAGAR') {
        showToast("Confirmação incorreta — nada foi apagado.", "info");
        return;
    }
    const ok = await dbDeleteAllSessions();
    if (!ok) return; // _showSyncError já avisou; estado local intacto
    state.bookings = []; state.waitlist = []; state.history = []; state.withdrawals = [];
    saveLocal();
    render();
    showToast("Reservas, fila e histórico apagados.", "info");
}


async function revertHistoryEntry(historyId) {
    const idx = state.history.findIndex(h => String(h.id) === String(historyId));
    if (idx === -1) return showToast("Entrada não encontrada!", "error");

    const entry = state.history[idx];
    const targetCourt = entry.court;
    const courtOccupied = state.bookings.some(b => b.court === targetCourt);

    saveLocal();
    if (courtOccupied) {
        if (!confirm(`A ${targetCourt} está ocupada. Deseja mover para a fila de espera?`)) return;
        const op = beginOp([entry.id]);
        if (!op) return;
        state.history.splice(idx, 1);
        const { date, weekday, endTime, playDuration, waitDuration, encerradoPor, ...waitEntry } = entry;
        waitEntry.registrationTime = new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
        delete waitEntry.startTime;
        state.waitlist.unshift(waitEntry);
        state.waitlist.forEach((w, i) => { w.queuePosition = i; });
        showToast(`${entry.players[0]} movido para a fila!`, "info");
        closeUndoModal();
        render();
        try {
            // ETAPA 01b: volta para a frente da fila e renumera a fila na MESMA
            // transação (revert_session). Sem a RPC: caminho da 01a.2.
            const rr = await dbRevertSessionR(entry.id, 'waitlist', null, { registrationTime: waitEntry.registrationTime });
            if (rr !== null) {
                if (!rr.ok) await settleWrite(rr, { op, rejectedMsg: 'A reversão não foi gravada — mostrando o estado do servidor.', conflictMsg: 'Esta atividade foi alterada em outro computador — a reversão não foi feita.' });
                return;
            }
            const r = await dbUpdateSessionR(entry.id, { status: 'waitlist', registrationTime: waitEntry.registrationTime, startTime: null, queuePosition: 0 }, null, { expect: { status: 'history' }, critical: true });
            if (!r.ok) {
                await settleWrite(r, { op, rejectedMsg: 'A reversão não foi gravada — mostrando o estado do servidor.', conflictMsg: 'Esta atividade foi alterada em outro computador — a reversão não foi feita.' });
                return;
            }
            // Renumera o resto da fila pelo mesmo caminho seguro da reordenação
            // (UPDATE condicional; antes era um upsert com status 'waitlist').
            await persistWaitlistOrder(state.waitlist);
        } finally { endOp(op); }
        return;
    } else {
        // `courtOccupied` só reflete o que ESTE dispositivo sabia até agora —
        // se outro dispositivo ocupou a quadra entre essa checagem e a
        // gravação, o banco rejeita (sessions_court_active_unique) e a
        // restauração é desfeita voltando ao estado confirmado.
        const opGen = currentSessionGen();
        const op = beginOp([entry.id, 'court:' + targetCourt]);
        if (!op) return;
        try {
            state.history.splice(idx, 1);
            const { date, weekday, endTime, playDuration, waitDuration, encerradoPor, ...restoredBooking } = entry;
            state.bookings.push(restoredBooking);
            render();
            // ETAPA 01b: revert_session confere quadra livre e status 'history'
            // numa transação; sem a RPC, o UPDATE condicional da 01a.2.
            const rr = await dbRevertSessionR(entry.id, 'court', targetCourt, {}, { gen: opGen });
            const r = rr !== null ? rr : await dbUpdateSessionR(entry.id, { status: 'court', court: targetCourt }, null, { expect: { status: 'history' }, critical: true });
            if (!r.ok) {
                await settleWrite(r, {
                    ..._moveMsgs(targetCourt, restoredBooking, op),
                    conflictMsg: 'Esta atividade foi alterada em outro computador — a reversão não foi feita.',
                    unknownMsg: `Sem confirmação do servidor para a reversão — conferindo...`
                });
                closeUndoModal();
                render();
                return;
            }
        } finally { endOp(op); }
        if (!isSessionCurrent(opGen)) return; // sessão encerrada durante a gravação (STB-122)
        // Se era aula manual, remover de manuallyReleasedLessons para agenda voltar a controlar
        if (entry.type === 'lesson' || entry.activity === 'AULA') {
            state.manuallyReleasedLessons = state.manuallyReleasedLessons.filter(
                m => !(m.court === targetCourt && m.date === getTodayDate())
            );
            dbSaveSettings({ manuallyReleasedLessons: state.manuallyReleasedLessons });
        }
        showToast(`Atividade revertida para a ${targetCourt}!`, "success");
    }

    closeUndoModal();
    render();
}

/** Abre o modal de reversão listando atividades encerradas hoje (máx 15, mais recentes primeiro) 
 * @param {string} courtName - Opcional: filtrar por quadra específica
 */
function openUndoModal(courtName = null) {
    const todayDate = getTodayDate();
    let todayHistory = state.history.filter(h => h.date === todayDate);
    
    if (courtName) {
        todayHistory = todayHistory.filter(h => h.court === courtName);
    }

    todayHistory = todayHistory.slice().reverse().slice(0, 15);

    const list = document.getElementById('undo-list');
    if (!list) return;

    if (todayHistory.length === 0) {
        list.innerHTML = `<p class="text-center text-gray-500 py-8 font-bold">Nenhuma atividade encerrada hoje${courtName ? ' para ' + escapeHtml(courtName) : ''}.</p>`;
    } else {
        list.innerHTML = todayHistory.map(h => {
            const diffMs = new Date() - new Date(`${h.date.split('/').reverse().join('-')}T${h.endTime}`);
            const diffHours = diffMs / (1000 * 60 * 60);
            const warning = diffHours > 3 ? '<span class="text-[8px] text-red-400 font-black ml-2">⚠ Encerrado há >3h</span>' : '';
            
            return `
                <div class="glass-card p-4 rounded-2xl border border-white/10 flex justify-between items-center gap-4">
                    <div class="flex-1 min-w-0">
                        <p class="text-xs font-black text-white truncate">${escapeHtml((h.players || []).join(', '))} ${warning}</p>
                        <p class="text-[10px] text-gray-400 font-bold uppercase tracking-widest mt-0.5">${escapeHtml(h.court)} · ${escapeHtml(h.activity || 'JOGO')} · ${escapeHtml(h.startTime || '--:--')} → ${escapeHtml(h.endTime || '--:--')}</p>
                    </div>
                    <button onclick="revertHistoryEntry('${escapeJsAttr(h.id)}')" class="shrink-0 px-4 py-2 rounded-xl bg-amber-500/20 text-amber-400 border border-amber-500/30 font-black text-[9px] uppercase tracking-widest hover:bg-amber-500 hover:text-white transition-all">
                        <i class="fas fa-rotate-left mr-1"></i>Reverter
                    </button>
                </div>
            `;
        }).join('');
    }

    showModal('undo-modal');
}

/** Fecha o modal de reversão */
function closeUndoModal() {
    hideModal('undo-modal');
}

// ============================================================
// TAREFA G — Analytics e Exportações aprimoradas
// ============================================================

/**
 * Retorna o nome do período (Manhã/Tarde/Noite/--) de acordo com um horário HH:MM
 * @param {string} timeStr - Horário no formato HH:MM
 * @returns {string}
 */

let activeWaitlistEditId = null;

function openWaitlistEditModal(id) {
    const item = state.waitlist.find(w => String(w.id) === String(id));
    if (!item) return;
    activeWaitlistEditId = id;

    // Subtítulo
    const idx = state.waitlist.findIndex(w => String(w.id) === String(id));
    document.getElementById('waitlist-edit-subtitle').textContent = `Grupo ${idx + 1} · Inscrito às ${item.registrationTime}`;

    // Atividade
    document.getElementById('we-activity').value = item.activity || 'Dupla';

    // Horário de inscrição
    document.getElementById('we-registration-time').value = item.registrationTime || '';

    // Observação
    document.getElementById('we-observation').value = item.observation || '';

    // Renderizar linhas de jogadores
    renderWaitlistEditPlayerRows(item);

    // Mostrar modal
    showModal('waitlist-edit-modal');
    gsap.fromTo("#waitlist-edit-modal > div:last-child", { scale: 0.85, opacity: 0 }, { scale: 1, opacity: 1, duration: 0.4, ease: "back.out" });
}

function closeWaitlistEditModal() {
    gsap.to("#waitlist-edit-modal > div:last-child", { scale: 0.85, opacity: 0, duration: 0.3, onComplete: () => {
        hideModal('waitlist-edit-modal');
        activeWaitlistEditId = null;
    }});
}

function renderWaitlistEditPlayerRows(item) {
    const activity = document.getElementById('we-activity').value;
    let numPlayers = 4;
    if (activity === 'Simples' || activity === 'Ranking adulto' || activity === 'Ranking infantil') numPlayers = 2;
    else if (activity === 'Individual') numPlayers = 1;
    else if (activity === 'Bate-bola') numPlayers = 3;

    const container = document.getElementById('we-player-rows');
    container.innerHTML = '';
    for (let i = 0; i < numPlayers; i++) {
        const existingPlayer = item && item.players && item.players[i] ? item.players[i] : '';
        const existingTitle = item && item.titles && item.titles[i] ? item.titles[i] : '';
        container.innerHTML += `
            <div class="grid grid-cols-2 gap-3" id="we-row-${i}">
                <input type="text" id="we-title-${i}" placeholder="Título" value="${escapeHtml(existingTitle)}"
                    oninput="searchMember(${i}, this.value, 'we')"
                    class="input-glass p-3 rounded-xl text-sm font-bold">
                <select id="we-p-name-${i}" class="input-glass p-3 rounded-xl text-sm font-bold">
                    ${existingPlayer
                        ? `<option value="${escapeHtml(existingPlayer)}" selected>${escapeHtml(existingPlayer)}</option>`
                        : `<option value="">Nome...</option>`}
                </select>
            </div>`;
    }
}

function updateWaitlistEditPlayerRows() {
    const item = state.waitlist.find(w => String(w.id) === String(activeWaitlistEditId));
    renderWaitlistEditPlayerRows(item || {});
}

function saveWaitlistEdit() {
    const idx = state.waitlist.findIndex(w => String(w.id) === String(activeWaitlistEditId));
    if (idx === -1) return;

    const activity = document.getElementById('we-activity').value;
    const registrationTime = document.getElementById('we-registration-time').value;
    const observation = document.getElementById('we-observation').value.trim();

    // Coletar jogadores e títulos
    const players = [], titles = [];
    let numPlayers = 4;
    if (activity === 'Simples' || activity === 'Ranking adulto' || activity === 'Ranking infantil') numPlayers = 2;
    else if (activity === 'Individual') numPlayers = 1;
    else if (activity === 'Bate-bola') numPlayers = 3;

    for (let i = 0; i < numPlayers; i++) {
        const titleInput = document.getElementById(`we-title-${i}`);
        const nameSelect = document.getElementById(`we-p-name-${i}`);
        if (titleInput && nameSelect && titleInput.value && nameSelect.value) {
            titles.push(titleInput.value.trim());
            players.push(nameSelect.value);
        }
    }

    // Mesma validação da inscrição e da edição de quadra — antes a fila
    // aceitava, p.ex., uma Dupla com 1 jogador.
    const groupError = validateGroup(activity, players, titles);
    if (groupError) return showToast(groupError, "error");

    // Verificar regra de SEM PREFERÊNCIA (dupla)
    let repeat = false;
    if (activity === "Dupla") {
        for (let i = 0; i < titles.length; i++) {
            if (state.history.some(h => h.date === getTodayDate() && h.activity === "Dupla" && h.titles && h.titles.includes(titles[i]) && h.players && h.players.includes(players[i]))) {
                repeat = true;
                break;
            }
        }
    }

    // Atualizar entry
    state.waitlist[idx] = {
        ...state.waitlist[idx],
        activity,
        registrationTime: registrationTime || state.waitlist[idx].registrationTime,
        observation,
        players,
        titles,
        repeat
    };

    saveLocal();
    dbUpdateSessionR(state.waitlist[idx].id, { activity, registrationTime: state.waitlist[idx].registrationTime, observation, repeat }, { players, titles }, { expect: { status: 'waitlist' } })
        .then(r => r.ok ? okToast(r, "Grupo da fila atualizado!", "success") : settleWrite(r, {
            rejectedMsg: 'A edição do grupo não foi gravada — mostrando o estado do servidor.',
            conflictMsg: 'O grupo saiu da fila em outro computador — a edição não foi gravada.',
            unknownMsg: 'Sem confirmação do servidor para a edição — conferindo...'
        }));
    render();
    closeWaitlistEditModal();
}

// ============================================================
// GERENCIAMENTO DE SUB-ABAS DE HORÁRIOS DE AULAS
// ============================================================

/**
 * Alterna entre as sub-abas de horários (Editor / Visualizar Semana)
 */
