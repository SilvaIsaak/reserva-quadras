// Sequência de inicialização — roda por último, depois que tudo mais já foi definido
syncInternetTime();
setInterval(syncInternetTime, 10 * 60 * 1000);

setInterval(() => {
    const now = getAccurateNow();
    const clock = _clockEl();
    if(clock) clock.innerText = now.toLocaleTimeString('pt-BR');
    const dateEl = document.getElementById('public-date');
    const weekdayEl = document.getElementById('public-weekday');
    if(dateEl) dateEl.innerText = now.toLocaleDateString('pt-BR');
    if(weekdayEl) weekdayEl.innerText = now.toLocaleDateString('pt-BR', { weekday: 'long' });
    if(state.settings.theme === 'auto') applyTheme();
}, 1000);

// Executar verificações pesadas com menos frequência (a cada 30 segundos)
setInterval(() => {
    closeStaleActivities(); // cobre a virada da meia-noite com a página aberta
    applyFixedSchedules();
    closeAllActivities();
    render();
}, 30000);

// initSupabase() precisa rodar antes de qualquer chamada que possa gravar no
// banco (closeStaleActivities/applyFixedSchedules podem abrir/fechar aulas
// automáticas) — senão supabaseClient ainda é null nessa primeira passada.
initSupabase();
closeStaleActivities();
applyFixedSchedules();
restoreSession();

// O Realtime pode perder eventos enquanto o navegador está suspenso ou a
// rede volta. Ao retomar, sincroniza antes de marcar a nuvem como conectada.
// O polling de segurança pede só as sessões e usa o agendador existente:
// não troca snapshots durante gravação local nem mistura gerações de login.
function refreshStaffAfterPause(fullOnReturn = false) {
    if (!currentUser || currentUser === 'publico' || !navigator.onLine || document.hidden) return;
    const parts = !hasLoadedOnce ? 'full' : fullOnReturn ? ['courts','settings'] : 'sessions';
    return requestSync(parts, { delay: 0 });
}

window.addEventListener('online', () => {
    if (currentUser === 'publico') loadPublicState();
    else if (currentUser) refreshStaffAfterPause(true);
    else setConnectionState(true);
});
window.addEventListener('offline', () => setConnectionState(false));
document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refreshStaffAfterPause(true);
});
setInterval(refreshStaffAfterPause, 45000);
setConnectionState(navigator.onLine);

window.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
        const modals = [{ id: 'booking-modal', btn: 'booking-submit-btn' }, { id: 'admin-modal', btn: 'admin-free-btn' }, { id: 'edit-modal', btn: 'edit-save-btn' }];
        for (const m of modals) {
            const el = document.getElementById(m.id);
            if (el && !el.classList.contains('hidden')) {
                if (m.id === 'admin-modal' && document.activeElement.id === 'admin-observation') return;
                const btn = document.getElementById(m.btn);
                if (btn) { btn.click(); e.preventDefault(); }
                break;
            }
        }
    }
    if (e.key === 'Escape') {
        closeBookingModal(); closeAdminModal(); closeEditModal(); closeMemberModal(); closeMoveModal();
        // Antes Esc não fechava estes quatro. Só fecha o que está aberto (os
        // closers zeram estado de edição e animam o painel).
        const isOpen = (id) => { const el = document.getElementById(id); return el && !el.classList.contains('hidden'); };
        if (isOpen('waitlist-edit-modal')) closeWaitlistEditModal();
        if (isOpen('undo-modal')) closeUndoModal();
        if (isOpen('release-lesson-modal')) closeReleaseLessonModal();
        if (isOpen('password-modal')) closePasswordModal();
    }
});

// Outras abas do MESMO navegador gravam o cache local (rq_pro_*). Antes, este
// listener substituía o estado INTEIRO desta aba pelo cache a cada gravação de
// outra aba — e abrir o perfil Público em outra aba (que apaga o cache de
// staff) zerava a fila, as quadras e o histórico do Admin aberto aqui
// (STB-108, reproduzido). Os dados operacionais de cada aba vêm do servidor
// (tempo real/polling), nunca de outra aba. Só a preferência visual do
// aparelho (tema e modo desempenho) é compartilhada entre abas.
window.addEventListener('storage', (e) => {
    if (e.key !== 'rq_pro_settings' || !e.newValue) return;
    let incoming = null;
    try { incoming = JSON.parse(e.newValue); } catch (_) { return; }
    if (!incoming || typeof incoming !== 'object') return;
    let changed = false;
    if (incoming.theme && incoming.theme !== state.settings.theme) { state.settings.theme = incoming.theme; changed = true; }
    if (typeof incoming.performanceMode === 'boolean' && incoming.performanceMode !== state.settings.performanceMode) {
        state.settings.performanceMode = incoming.performanceMode; changed = true;
    }
    if (changed) { applyTheme(); render(); }
});

// Voltou a internet: o tempo real pode ter perdido eventos no intervalo —
// reconcilia tudo que ele cobre (staff) ou recarrega o painel (Público).
window.addEventListener('online', () => {
    if (currentUser === 'publico') loadPublicState();
    else if (currentUser) requestSync(['courts', 'sessions', 'members', 'settings'], { delay: 500 });
});

