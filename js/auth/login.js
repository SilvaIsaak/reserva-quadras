// Login/logout e gestão de senha dos perfis esportes/diretora (Supabase Auth)
function selectUser(role) {
    selectedUserForLogin = role;
    if (role === 'publico') {
        // Sem login, entra direto
        loginAs(role);
        return;
    }
    // Mostra campo de senha
    document.getElementById('user-list').classList.add('hidden');
    document.getElementById('pin-area').classList.remove('hidden');
    document.getElementById('pin-label').textContent = `Senha para ${USER_ROLES[role].label}`;
    document.getElementById('pin-input').value = '';
    document.getElementById('pin-error').classList.add('hidden');
    setTimeout(() => document.getElementById('pin-input').focus(), 100);
}

async function confirmPin() {
    if (!supabaseClient) {
        showToast("Supabase não está configurado — veja SUPABASE_URL/SUPABASE_ANON_KEY no topo do arquivo.", "error");
        return;
    }
    const input = document.getElementById('pin-input').value;
    const role = selectedUserForLogin;
    const email = STAFF_EMAILS[role];
    const gen = currentSessionGen();
    const { error } = await supabaseClient.auth.signInWithPassword({ email, password: input });
    // STB-119: o usuário voltou, escolheu outro perfil ou outra sessão começou
    // enquanto a senha era conferida — esta continuação não vale mais.
    if (!isSessionCurrent(gen) || selectedUserForLogin !== role || currentUser) return;
    if (!error) {
        loginAs(role);
    } else {
        const err = document.getElementById('pin-error');
        err.classList.remove('hidden');
        document.getElementById('pin-input').value = '';
        document.getElementById('pin-input').focus();
    }
}

// Self-service para quando nenhuma máquina está logada (várias máquinas usam
// a mesma conta "esportes"/"diretora" simultaneamente — sem isso, uma senha
// perdida só podia ser recuperada por quem já estivesse logado em outro lugar).
async function requestPasswordReset() {
    if (!supabaseClient) {
        showToast("Supabase não está configurado — veja SUPABASE_URL/SUPABASE_ANON_KEY no topo do arquivo.", "error");
        return;
    }
    const role = selectedUserForLogin;
    const email = STAFF_EMAILS[role];
    if (!email) return;
    const { error } = await supabaseClient.auth.resetPasswordForEmail(email);
    showToast(error ? `Erro ao enviar e-mail: ${error.message}` : `E-mail de redefinição enviado para ${email}.`, error ? 'error' : 'success');
}

function backToUsers() {
    selectedUserForLogin = null;
    document.getElementById('pin-area').classList.add('hidden');
    document.getElementById('user-list').classList.remove('hidden');
}

// Perfil DESTA aba (sessionStorage: vale para a aba e sobrevive ao F5, mas não
// é visto por outras abas). Antes só existia `rq_pro_user` no localStorage,
// compartilhado: entrar como Público numa aba fazia o próximo F5 da aba do
// Esportes abrir como Público (STB-115). `rq_pro_user` continua existindo como
// padrão para abas NOVAS (ex.: a TV que reabre sozinha no perfil Público).
// O token de autenticação do Supabase não muda de lugar.
const TAB_PROFILE_KEY = 'rq_tab_user';
function getTabProfile() {
    try {
        const v = sessionStorage.getItem(TAB_PROFILE_KEY);
        return v && USER_ROLES[v] ? v : null;
    } catch (e) { return null; }
}
function setTabProfile(role) {
    try {
        if (role) sessionStorage.setItem(TAB_PROFILE_KEY, role);
        else sessionStorage.removeItem(TAB_PROFILE_KEY);
    } catch (e) {}
}

// opts.restored: veio de restoreSession() (F5/reabertura) — não muda o padrão
// do aparelho, senão o F5 da aba do Esportes passaria a abrir a TV como Esportes.
function loginAs(role, opts = {}) {
    // STB-119/122/123: uma sessão nova invalida tudo que ainda estiver em voo
    // da anterior (cargas, canal, polling, timers, navegação pendente).
    stopPublicPolling();
    stopRealtimeSync();
    const gen = bumpSessionGen();
    currentUser = role;
    setTabProfile(role);
    if (!opts.restored) storage.set('rq_pro_user', role); // padrão para abas novas deste aparelho
    const info = USER_ROLES[role];

    // Esconde tela de login
    const loginScreen = document.getElementById('login-screen');
    gsap.to(loginScreen, { opacity: 0, duration: 0.4, onComplete: () => loginScreen.style.display = 'none' });

    // Atualiza badge na nav
    const badge = document.getElementById('role-badge');
    const roleIcon = document.getElementById('role-icon');
    const roleLabel = document.getElementById('role-label');
    badge.className = `hidden sm:flex items-center gap-1.5 px-3 py-1.5 rounded-full border ${info.color}`;
    roleIcon.className = `${info.icon} text-xs`;
    roleLabel.textContent = info.label;

    // Mostra/oculta itens de nav por role
    applyRoleToNav(role);

    // Navega para a view correta
    const defaultView = info.views[0];
    setTimeout(() => { if (isSessionCurrent(gen) && currentUser === role) switchView(defaultView); }, 50);

    // publico só vê as views públicas redigidas (sem nome de sócio), via
    // polling; diretora/esportes autenticam e recebem sync completo em tempo real.
    if (role === 'publico') {
        // O aparelho pode ter cache de uma sessão de staff que expirou sem
        // logout — o Público não deve ficar com ele (nem no DOM oculto).
        clearStaffData();
        clearSessionScopedState();
        startPublicPolling();
    } else {
        // Bloqueia a tela até os dados reais do servidor chegarem — antes disso,
        // `state` pode ser só o cache local (rq_pro_*) deste dispositivo, possivelmente
        // desatualizado se outra máquina mexeu nas reservas nesse meio-tempo.
        showSyncGate();
        // STB-119: a continuação só abre o Realtime se ESTA sessão ainda for a
        // atual — antes, um logout durante a carga inicial deixava um canal
        // autenticado vivo com currentUser = null.
        loadStateFromSupabase().then((ok) => {
            if (!isSessionCurrent(gen) || currentUser !== role) return;
            hideSyncGate();
            startRealtimeSync();
            if (ok && role === 'esportes') recoverPendingOps();
        });
    }
}

function applyRoleToNav(role) {
    // Hide all role-specific nav links (top nav)
    document.querySelectorAll('[class*="nav-publico"], [class*="nav-diretora"], [class*="nav-esportes"]').forEach(el => {
        el.style.display = 'none';
    });
    // Show top nav links for this role
    document.querySelectorAll(`.nav-${role}`).forEach(el => {
        el.style.display = '';
    });

    // Bottom nav: ocultar botões que não pertencem a este perfil
    document.querySelectorAll('#mobile-bottom-nav .bottom-nav-btn').forEach(btn => {
        const views = (btn.getAttribute('data-views') || '').split(' ');
        const hasRole = views.includes(`nav-${role}`);
        btn.style.display = hasRole ? '' : 'none';
    });
}

// Em aparelho compartilhado (TV, recepção), quem entrar como Público não deve
// encontrar no localStorage nem no DOM oculto os sócios, o histórico e os
// nomes da fila que o RLS esconde do anon. O próximo login de staff recarrega
// tudo do Supabase.
function clearStaffData() {
    ['rq_pro_bookings', 'rq_pro_waitlist', 'rq_pro_withdrawals', 'rq_pro_history', 'rq_pro_members']
        .forEach(k => storage.remove(k));
    state.bookings = []; state.waitlist = []; state.withdrawals = []; state.history = []; state.members = {};
    ['set-members', 'set-members-admin'].forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; });
    ['admin-grid', 'admin-waitlist', 'members-list-container', 'undo-list'].forEach(id => { const el = document.getElementById(id); if (el) el.innerHTML = ''; });
}

function logout(reason) {
    // reason: só passado quando a sessão caiu sozinha (ver onAuthStateChange em
    // persistence.js) — nesse caso o Supabase já se deu por signOut, chamar de
    // novo é só garantia.
    // 1º: invalida as continuações da sessão que está terminando (STB-119/122).
    // Gravações já enviadas podem ainda ser aplicadas no servidor; só o efeito
    // delas nesta tela deixa de existir.
    bumpSessionGen();
    if (supabaseClient && currentUser && currentUser !== 'publico') supabaseClient.auth.signOut();
    stopPublicPolling();
    stopRealtimeSync();
    teardownAllSortables(); // nenhuma instância/listener de arraste sobrevive ao logout
    resetWaitlistOrderQueue(); // reordenações enfileiradas e não iniciadas morrem aqui
    clearSessionScopedState(); // retrato confirmado, travas, marcadores, mapas de sócios
    hideSyncGate();
    currentUser = null;
    selectedUserForLogin = null;
    storage.remove('rq_pro_user'); // Remover persistência do usuário
    setTabProfile(null);
    clearStaffData();
    // Esconde todas as views
    document.querySelectorAll('.view').forEach(v => v.classList.add('hidden'));
    // Mostra tela de login
    const loginScreen = document.getElementById('login-screen');
    loginScreen.style.display = 'flex';
    document.getElementById('pin-area').classList.add('hidden');
    document.getElementById('user-list').classList.remove('hidden');
    gsap.fromTo(loginScreen, { opacity: 0 }, { opacity: 1, duration: 0.4 });
    if (reason) showToast(reason, 'warning');
}


function openPasswordModal(role) {
    if (currentUser !== 'esportes') return; // só esportes pode
    if (role !== currentUser) {
        // Não é possível definir a senha de outra conta a partir do navegador
        // (isso exigiria a service_role key no cliente — nunca faça isso).
        // Em vez disso, envia um e-mail de redefinição para a conta.
        if (confirm(`Enviar e-mail de redefinição de senha para ${USER_ROLES[role].label} (${STAFF_EMAILS[role]})?`)) {
            supabaseClient.auth.resetPasswordForEmail(STAFF_EMAILS[role]).then(({ error }) => {
                showToast(error ? `Erro ao enviar e-mail: ${error.message}` : 'E-mail de redefinição enviado!', error ? 'error' : 'success');
            });
        }
        return;
    }
    pwdTargetUser = role;
    const info = USER_ROLES[role];
    document.getElementById('pwd-modal-title').textContent = `Senha — ${info.label}`;
    document.getElementById('pwd-modal-subtitle').textContent = `Alterar sua senha de acesso (perfil ${info.label})`;
    document.getElementById('pwd-new').value = '';
    document.getElementById('pwd-confirm').value = '';
    document.getElementById('pwd-match-msg').classList.add('hidden');
    document.getElementById('pwd-save-btn').disabled = true;
    document.getElementById('pwd-save-btn').classList.add('opacity-40');
    const modal = document.getElementById('password-modal');
    showModal('password-modal');
    gsap.fromTo(modal.querySelector('.modal-theme-fix'), { scale: 0.85, opacity: 0 }, { scale: 1, opacity: 1, duration: 0.35, ease: 'back.out' });
    setTimeout(() => document.getElementById('pwd-new').focus(), 150);
}

function closePasswordModal() {
    hideModal('password-modal');
    pwdTargetUser = null;
}

function togglePwdVisibility(inputId, btn) {
    const input = document.getElementById(inputId);
    const icon = btn.querySelector('i');
    if (input.type === 'password') {
        input.type = 'text';
        icon.className = 'fas fa-eye-slash text-sm';
    } else {
        input.type = 'password';
        icon.className = 'fas fa-eye text-sm';
    }
}

function checkPwdMatch() {
    const newPwd = document.getElementById('pwd-new').value;
    const confirm = document.getElementById('pwd-confirm').value;
    const msg = document.getElementById('pwd-match-msg');
    const btn = document.getElementById('pwd-save-btn');

    if (newPwd.length < 4) {
        msg.textContent = 'Mínimo de 4 caracteres.';
        msg.className = 'text-xs font-bold text-amber-400';
        msg.classList.remove('hidden');
        btn.disabled = true;
        btn.classList.add('opacity-40');
        return;
    }
    if (confirm.length === 0) {
        msg.classList.add('hidden');
        btn.disabled = true;
        btn.classList.add('opacity-40');
        return;
    }
    if (newPwd === confirm) {
        msg.textContent = '✓ Senhas coincidem';
        msg.className = 'text-xs font-bold text-emerald-400';
        msg.classList.remove('hidden');
        btn.disabled = false;
        btn.classList.remove('opacity-40');
    } else {
        msg.textContent = '✗ Senhas não coincidem';
        msg.className = 'text-xs font-bold text-red-400';
        msg.classList.remove('hidden');
        btn.disabled = true;
        btn.classList.add('opacity-40');
    }
}

async function savePassword() {
    const newPwd = document.getElementById('pwd-new').value;
    const confirmPwd = document.getElementById('pwd-confirm').value;
    if (!pwdTargetUser) return;
    if (newPwd.length < 4 || newPwd !== confirmPwd) {
        showToast('Verifique a senha: mínimo de 4 caracteres e confirmação igual.', 'warning');
        return;
    }

    const { error } = await supabaseClient.auth.updateUser({ password: newPwd });
    if (error) {
        showToast(`Erro ao atualizar senha: ${error.message}`, 'error');
        return;
    }

    // Guardar o rótulo antes: closePasswordModal() zera pwdTargetUser e o
    // toast lançava TypeError logo depois de a senha já ter sido trocada.
    const label = USER_ROLES[pwdTargetUser].label;
    closePasswordModal();
    showToast(`Senha do perfil ${label} atualizada!`, 'success');
}
