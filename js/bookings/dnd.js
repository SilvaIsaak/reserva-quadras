// Drag and Drop da fila de espera e das quadras (SortableJS) — ciclo de vida
// centralizado. Origem: docs/stability (STB-007, STB-008, STB-010, STB-011).
//
// Por que existe:
//  - renderAdmin() troca o innerHTML de #admin-grid a cada render (30 s, cada
//    evento Realtime de qualquer computador, troca de aba). As zonas das
//    quadras recebiam um `new Sortable` novo a cada vez e as instâncias antigas
//    nunca eram destruídas: ficavam presas aos nós soltos (lista interna do
//    SortableJS + listeners). Medido: 8 instâncias vazadas por render, heap de
//    21 → 149 MB e renderAdmin de 2 → 52 ms após 1.500 renders.
//  - #admin-waitlist é um elemento fixo: a instância dele é REAPROVEITADA.
//  - A rolagem automática escutava só mousemove/touchmove. No HTML5 DnD nativo
//    (desktop) o navegador não dispara mousemove durante o arraste — só
//    drag/dragover —, então a página nunca rolava sozinha no computador.
//
// Regras:
//  - Uma instância por elemento; initSortable() é idempotente.
//  - Com o Admin oculto não existe nenhuma instância.
//  - Listeners globais de arraste e o rAF de rolagem só existem durante um
//    arraste e são sempre liberados em endDrag(), inclusive após exceções
//    (try/finally) ou se o SortableJS não chegar a disparar onEnd (watchdog).
//  - STB-126: um gesto interrompido (aba oculta, saída do Admin, logout,
//    pointercancel no modo toque, inatividade) é CANCELADO por
//    cancelActiveDrag(): destrói a instância ativa pela API pública
//    (destroy() → _onDrop() sem evento → zera Sortable.active SEM disparar
//    onEnd/onAdd), libera a trava e redesenha a partir do estado. Antes o
//    watchdog só agia se Sortable.active já estivesse vazio — com a biblioteca
//    ainda "arrastando", a trava sobrevivia à saída do Admin e a fila/quadras
//    nunca mais eram reconstruídas. Um gesto cancelado nunca grava nada.
const dndState = {
    waitlist: null,            // instância reaproveitada de #admin-waitlist
    waitlistEl: null,
    courts: [],                // instâncias das zonas das quadras do render atual
    active: false,             // há um arraste em andamento
    kind: null,                // 'waitlist' | 'court'
    itemId: null,
    startedAt: 0,
    lastActivityAt: 0,
    native: true,              // DnD nativo (mouse) ou fallback (toque/ponteiro)
    cancelled: false,          // gesto cancelado: onEnd/onAdd atrasados não gravam nada
    startCourtOccupants: null, // quadra → id da reserva no início do arraste (STB-125)
    cancels: 0,
    startWaitlistIds: null,    // ids da fila no início do arraste (detecção de mudança concorrente)
    pendingRender: false,      // render() pedido durante o arraste
    syncsDuringDrag: 0,        // cargas do servidor aplicadas durante o arraste
    scrollDir: 0,
    scrollRaf: null,
    watchdog: null
};

const DND_SCROLL_MARGIN = 160;
const DND_SCROLL_STEP = 25;

function _dndScrollStep() {
    if (dndState.scrollDir !== 0) {
        window.scrollBy(0, dndState.scrollDir * DND_SCROLL_STEP);
        dndState.scrollRaf = requestAnimationFrame(_dndScrollStep);
    } else {
        dndState.scrollRaf = null;
    }
}
function _dndStartScrolling(dir) {
    if (dndState.scrollDir === dir) return;
    dndState.scrollDir = dir;
    if (!dndState.scrollRaf) dndState.scrollRaf = requestAnimationFrame(_dndScrollStep);
}
function _dndStopScrolling() {
    dndState.scrollDir = 0;
    if (dndState.scrollRaf) { cancelAnimationFrame(dndState.scrollRaf); dndState.scrollRaf = null; }
}
// Um único handler para dragover (desktop, DnD nativo), touchmove (toque,
// modo fallback do SortableJS) e mousemove (fallback com mouse).
function _dndOnPointerMove(e) {
    dndState.lastActivityAt = Date.now();
    let y = null;
    if (e.touches && e.touches[0]) y = e.touches[0].clientY;
    else if (typeof e.clientY === 'number') y = e.clientY;
    // O Chrome dispara um último drag/dragover com coordenadas 0,0 ao soltar.
    if (y === null || (e.clientX === 0 && e.clientY === 0 && !e.touches)) return;
    const h = window.innerHeight;
    if (y < DND_SCROLL_MARGIN) _dndStartScrolling(-1);
    else if (y > h - DND_SCROLL_MARGIN) _dndStartScrolling(1);
    else _dndStopScrolling();
}
const _DND_MOVE_EVENTS = ['dragover', 'touchmove', 'mousemove'];
// 'drag' dispara continuamente no elemento de origem durante o DnD nativo,
// mesmo parado: serve só como sinal de vida do gesto.
function _dndOnDragTick() { dndState.lastActivityAt = Date.now(); }
// Interrupções do gesto. pointercancel/touchcancel só contam no modo
// fallback (toque): no DnD nativo do desktop o navegador SEMPRE dispara
// pointercancel quando o arraste começa — tratá-lo como cancelamento
// mataria todo arraste com mouse.
function _dndOnPointerCancel() { if (dndState.active && !dndState.native) cancelActiveDrag('pointercancel'); }
function _dndOnVisibility() { if (dndState.active && document.visibilityState === 'hidden') cancelActiveDrag('aba oculta'); }
function _dndOnPageHide() { if (dndState.active) cancelActiveDrag('pagehide'); }
let DND_IDLE_CANCEL_MS = 20000; // let: os testes reduzem o prazo

function beginDrag(kind, evt) {
    if (dndState.active) endDrag('reinicio');
    dndState.active = true;
    dndState.cancelled = false;
    dndState.kind = kind;
    // STB-125: identidade da sessão arrastada, capturada no INÍCIO do gesto.
    // Grupo da fila: data-id do cartão. Quadra: os cartões das quadras não têm
    // data-id (o markup do redesign não muda), então o id vem da reserva que
    // ocupava a quadra de origem quando o gesto começou.
    let itemId = evt && evt.item ? evt.item.getAttribute('data-id') : null;
    if (!itemId && kind === 'court' && evt && evt.from) {
        const fromCourt = evt.from.getAttribute('data-court');
        const b = state.bookings.find(x => x.court === fromCourt);
        itemId = b ? String(b.id) : null;
    }
    dndState.itemId = itemId;
    dndState.startedAt = Date.now();
    dndState.lastActivityAt = dndState.startedAt;
    const oe = evt && evt.originalEvent;
    dndState.native = !oe || oe.type === 'dragstart' || oe.type === 'drag';
    dndState.startWaitlistIds = state.waitlist.map(w => String(w.id));
    dndState.startCourtOccupants = new Map(state.bookings.map(b => [b.court, String(b.id)]));
    dndState.pendingRender = false;
    dndState.syncsDuringDrag = 0;
    document.body.classList.add('dragging-active');
    document.querySelectorAll('.court-drop-zone').forEach(z => z.classList.add('drag-over'));
    _DND_MOVE_EVENTS.forEach(t => window.addEventListener(t, _dndOnPointerMove, { passive: true }));
    window.addEventListener('drag', _dndOnDragTick, { passive: true });
    window.addEventListener('pointercancel', _dndOnPointerCancel, { passive: true });
    window.addEventListener('touchcancel', _dndOnPointerCancel, { passive: true });
    document.addEventListener('visibilitychange', _dndOnVisibility);
    window.addEventListener('pagehide', _dndOnPageHide);
    // Rede de segurança: se o SortableJS perder o fim do arraste (aba trocada,
    // elemento removido, exceção num handler), a trava não pode ficar presa.
    // Com a biblioteca ainda ativa (Sortable.active definido), o gesto é
    // cancelado pela API pública em vez de esperar para sempre.
    clearInterval(dndState.watchdog);
    dndState.watchdog = setInterval(() => {
        if (!dndState.active) return;
        if (!_dndAdminVisible()) { cancelActiveDrag('admin oculto'); return; }
        if (!Sortable.active && Date.now() - dndState.startedAt > 1500) { endDrag('watchdog'); return; }
        if (Date.now() - dndState.lastActivityAt > DND_IDLE_CANCEL_MS) cancelActiveDrag('inatividade');
    }, 1000);
}

// Cancela o gesto em andamento (idempotente). Destrói a instância ativa pela
// API pública do SortableJS — destroy() chama _onDrop() SEM evento, que só
// desliga os listeners e zera Sortable.active, sem disparar onEnd/onAdd
// (conferido no código do SortableJS 1.15.0). O estado (state) não foi
// alterado pelo arraste, então endDrag() → render() devolve a tela ao estado
// atual; com o Admin visível as instâncias são recriadas pelo initSortable().
function cancelActiveDrag(reason) {
    if (!dndState.active) return false;
    dndState.cancelled = true;
    dndState.cancels++;
    try {
        const inst = Sortable.active;
        if (inst && typeof inst.destroy === 'function') {
            _destroyInstance(inst);
            if (inst === dndState.waitlist) { dndState.waitlist = null; dndState.waitlistEl = null; }
            dndState.courts = dndState.courts.filter(c => c !== inst);
        }
    } catch (e) { console.warn('[dnd] falha ao cancelar o arraste', e); }
    endDrag(reason || 'cancelado');
    return true;
}

// Idempotente. Sempre libera listeners, rAF, classes e a trava; depois aplica
// o render que ficou pendente durante o arraste (estado → DOM).
function endDrag(reason) {
    const wasActive = dndState.active;
    try {
        _DND_MOVE_EVENTS.forEach(t => window.removeEventListener(t, _dndOnPointerMove, { passive: true }));
        window.removeEventListener('drag', _dndOnDragTick, { passive: true });
        window.removeEventListener('pointercancel', _dndOnPointerCancel, { passive: true });
        window.removeEventListener('touchcancel', _dndOnPointerCancel, { passive: true });
        document.removeEventListener('visibilitychange', _dndOnVisibility);
        window.removeEventListener('pagehide', _dndOnPageHide);
        _dndStopScrolling();
        clearInterval(dndState.watchdog); dndState.watchdog = null;
        document.body.classList.remove('dragging-active');
        document.querySelectorAll('.court-drop-zone').forEach(z => z.classList.remove('drag-over'));
    } finally {
        dndState.active = false;
        dndState.kind = null;
        dndState.itemId = null;
        dndState.startWaitlistIds = null;
        dndState.startCourtOccupants = null;
        // Depois de um cancelamento nenhum onEnd/onAdd chega (instância destruída
        // sem evento); o próximo gesto começa limpo.
        dndState.cancelled = false;
        if (reason && reason !== 'drop' && reason !== 'reinicio' && wasActive) console.warn('[dnd] arraste encerrado por', reason);
        // Sempre re-renderiza ao final: o SortableJS mexeu no DOM (e pode ter
        // deixado um nó estranho numa lista); o estado é a fonte de verdade.
        if (wasActive) { dndState.pendingRender = false; render(); }
    }
}

function _dndAdminVisible() {
    if (currentUser !== 'esportes' || state.currentView !== 'admin') return false;
    const view = document.getElementById('admin-view');
    return !!view && !view.classList.contains('hidden');
}

function _destroyInstance(inst) {
    try { if (inst && inst.el) inst.destroy(); } catch (e) { console.warn('[dnd] falha ao destruir instância', e); }
}

// Chamado por renderAdmin() ANTES de trocar o innerHTML de #admin-grid, para
// que nenhuma instância fique presa a nós que vão sair do DOM.
function teardownCourtSortables() {
    dndState.courts.forEach(_destroyInstance);
    dndState.courts = [];
}

function teardownAllSortables() {
    // Gesto em andamento é cancelado ANTES (nada é gravado por ele).
    if (dndState.active) dndState.cancelled = true;
    teardownCourtSortables();
    if (dndState.waitlist) { _destroyInstance(dndState.waitlist); dndState.waitlist = null; dndState.waitlistEl = null; }
    if (dndState.active) endDrag('teardown');
}

function _commonSortableOptions() {
    return { group: 'shared', animation: 150, ghostClass: 'drag-ghost', chosenClass: 'drag-chosen', scroll: false, forceAutoScroll: false };
}

function initSortable() {
    if (!_dndAdminVisible()) { teardownAllSortables(); return; }

    // Fila: elemento fixo → reaproveita a instância enquanto for o mesmo nó.
    const el = document.getElementById('admin-waitlist');
    if (el) {
        const reusable = dndState.waitlist && dndState.waitlistEl === el && el.isConnected && Sortable.get(el) === dndState.waitlist;
        if (!reusable) {
            if (dndState.waitlist) _destroyInstance(dndState.waitlist);
            const stray = Sortable.get(el); // instância criada fora do gerenciador
            if (stray) _destroyInstance(stray);
            dndState.waitlist = new Sortable(el, {
                ..._commonSortableOptions(), delay: 0,
                onStart: (evt) => beginDrag('waitlist', evt),
                onEnd: (evt) => {
                    try {
                        if (evt.to === el && evt.from === el) handleWaitlistSortEnd(el, evt);
                    } catch (err) {
                        console.error('[dnd] erro ao reordenar a fila:', err);
                        showToast('Não foi possível reordenar a fila — atualizando.', 'error');
                    } finally {
                        endDrag('drop');
                    }
                }
            });
            dndState.waitlistEl = el;
        }
    }

    // Quadras: os nós são recriados a cada renderAdmin → instâncias novas, mas
    // as anteriores já foram destruídas em teardownCourtSortables().
    teardownCourtSortables();
    document.querySelectorAll('#admin-grid .court-drop-zone').forEach(zone => {
        if (Sortable.get(zone)) _destroyInstance(Sortable.get(zone));
        const court = zone.getAttribute('data-court');
        dndState.courts.push(new Sortable(zone, {
            ..._commonSortableOptions(),
            onStart: (evt) => beginDrag('court', evt),
            onEnd: () => endDrag('drop'),
            onAdd: (evt) => handleDropOnCourt(court, evt)
        }));
    });
}

// Gesto em preparação: o SortableJS já registrou o elemento (Sortable.dragged,
// propriedade estática pública) mas ainda não disparou onStart.
function dndGesturePending() {
    return !dndState.active && typeof Sortable !== 'undefined' && !!Sortable.dragged;
}
let _deferredAdminTimer = null, _deferredSince = 0;
const DND_PENDING_GESTURE_MAX_MS = 3000;
function deferAdminRenderWhileGesturePending() {
    dndState.pendingRender = true;
    if (!_deferredSince) _deferredSince = Date.now();
    if (_deferredAdminTimer) return;
    _deferredAdminTimer = setTimeout(() => {
        _deferredAdminTimer = null;
        if (dndState.active) { _deferredSince = 0; return; } // virou arraste: endDrag() renderiza
        if (dndGesturePending() && Date.now() - _deferredSince < DND_PENDING_GESTURE_MAX_MS) { deferAdminRenderWhileGesturePending(); return; }
        if (dndGesturePending()) {
            // Gesto preparado e abandonado sem fim (não deveria acontecer): cancela
            // pela API pública destruindo a instância dona do elemento.
            try { const inst = Sortable.get(Sortable.dragged.parentNode); if (inst) _destroyInstance(inst); } catch (e) {}
            console.warn('[dnd] gesto em preparação abandonado — cancelado');
        }
        _deferredSince = 0;
        dndState.pendingRender = false;
        render();
    }, 100);
}

function dndStats() {
    return { waitlist: dndState.waitlist ? 1 : 0, courts: dndState.courts.length, active: dndState.active, cancels: dndState.cancels, scrollRaf: !!dndState.scrollRaf, watchdog: !!dndState.watchdog };
}
