// Configurações gerais do clube (nome, cor, quadras, performance)
function updateSettingsSilent() {
    try {
        // Suporte a ambos os IDs (settings e admin)
        const membersEl = document.getElementById('set-members') || document.getElementById('set-members-admin');
        let input = membersEl ? membersEl.value.trim() : '';
        if(input) {
            let parsed;
            try { parsed = JSON.parse(input); } catch(e) { parsed = JSON.parse(input.replace(/'/g, '"')); }
            if(typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) state.members = parsed;
        }
        saveLocal();
    } catch(e) {}
}

/** Sincroniza o textarea duplicado da aba Admin com o state */
function syncMembersFromAdmin() {
    const adminEl = document.getElementById('set-members-admin');
    const settingsEl = document.getElementById('set-members');
    if (adminEl && settingsEl) settingsEl.value = adminEl.value;
    updateSettingsSilent();
}

// Botão "Atualizar Base" (Admin e Ajustes → Sócios): grava só os títulos que
// mudaram. Antes a base inteira era apagada e regravada — e isso também
// acontecia a cada alteração de nome, cor ou quadras em Ajustes → Geral.
async function saveMembersBase() {
    const membersEl = document.getElementById('set-members');
    const input = membersEl ? membersEl.value.trim() : '';
    let parsed;
    try {
        try {
            parsed = JSON.parse(input);
        } catch(e) {
            parsed = JSON.parse(input.replace(/'/g, '"'));
        }
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error("Invalid JSON");
    } catch(e) {
        showToast("Erro no formato da Base de Dados! Use JSON válido.", "error");
        return;
    }

    // "Antes" = retrato do banco na última carga (o oninput do textarea do
    // Admin já altera state.members a cada tecla, então ele não serve).
    state.members = parsed;
    saveLocal();
    const ok = await dbSyncMembersDiff(membersAsLoaded, parsed);
    if (ok) showToast("Base de sócios salva!", "success");
    // Recarrega do banco: atualiza o retrato e desfaz o que não foi gravado.
    await loadStateIncremental('members');
    render();
}

async function updateSettings() {
    const nameInput = document.getElementById('set-club-name');
    const courtsInput = document.getElementById('set-courts');

    let newCourts = null;
    if (courtsInput) {
        newCourts = courtsInput.value.split(',').map(c => c.trim()).filter(c => c !== "");
        if (newCourts.length === 0) {
            showToast("Informe ao menos uma quadra.", "error");
            courtsInput.value = state.courts.join(', ');
            return;
        }
        const seen = new Set();
        const dup = newCourts.find(c => { const k = c.toLowerCase(); if (seen.has(k)) return true; seen.add(k); return false; });
        if (dup) {
            showToast(`A quadra "${dup}" aparece mais de uma vez.`, "error");
            return;
        }
    }

    if (nameInput) state.settings.clubName = nameInput.value;
    if (newCourts) state.courts = newCourts;
    // Paleta Clay Court fixa: a cor salva (primaryColor) não é mais editada
    // nem aplicada em --primary — antes ela recoloria só parte da interface
    // (foco, ícones, navegação inferior) até a próxima recarga. O valor que
    // veio do banco segue intacto e é regravado igual em dbSaveSettings.

    // Update Brand Name UI
    const brandEl = document.getElementById('brand-name');
    if (brandEl) {
        const name = state.settings.clubName;
        if (name.toLowerCase().includes('reservaquadras')) {
             brandEl.innerHTML = `Reserva<span class="text-indigo-400">Quadras</span>`;
        } else {
             brandEl.innerText = name;
        }
    }

    saveLocal();
    // Aguardar os saves e só anunciar sucesso se todos confirmarem.
    // A base de sócios NÃO é gravada aqui (ver saveMembersBase).
    const results = await Promise.all([
        dbSaveSettings({ clubName: state.settings.clubName, primaryColor: state.settings.primaryColor }),
        newCourts ? dbSyncCourts(state.courts) : Promise.resolve(true)
    ]);
    if (results.every(Boolean)) {
        showToast("Configurações salvas com sucesso!", "success");
    } else if (newCourts) {
        // Ex.: quadra removida/renomeada que tem histórico (FK) — volta para a
        // lista do banco em vez de deixar o aparelho com quadras que não existem.
        await loadStateFromSupabase();
    }
    render();
}


// "Modo desempenho" depende do hardware de cada aparelho (TV, PC antigo),
// então fica só no localStorage — antes era gravado em club_settings e ligar
// numa máquina ligava em todas.
function togglePerformanceMode() {
    state.settings.performanceMode = document.getElementById('set-performance').checked;
    saveLocal();
    showToast(state.settings.performanceMode ? "Modo Performance Ativado! Recarregue se necessário." : "Modo Visual Ativado!", "info");

    const canvas = document.getElementById('tennis-canvas');
    const glass = document.getElementById('glass-overlay');

    if (state.settings.performanceMode) {
        document.body.classList.add('performance-mode');
        if (canvas) canvas.style.display = 'none';
        if (glass) glass.style.display = 'none';
    } else {
        document.body.classList.remove('performance-mode');
        if (state.currentView === 'public') {
            if (canvas) canvas.style.display = 'block';
            if (glass) glass.style.display = 'block';
        }
    }
    render();
}
