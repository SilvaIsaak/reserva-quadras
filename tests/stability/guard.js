// Barreira de rede do harness de estabilidade (STB-124) — NEGAÇÃO POR PADRÃO.
// Carregado ANTES de qualquer outro script. Só a própria origem local do
// harness (location.origin) é permitida; qualquer outro destino — conhecido
// ou não, Supabase ou domínio fictício — é recusado e registrado.
//
// Esta é a camada DE PÁGINA. A camada autoritativa é a do navegador, aplicada
// pelo runner (tests/stability/run-suite.mjs): interceptação CDP de TODA
// requisição (Fetch, também scripts/CSS/imagens/redirecionamentos), resolução
// de DNS desligada para qualquer host e proxy morto para o que escapar
// (inclui WebSocket por IP). Esta camada existe para registrar a tentativa no
// próprio teste e para proteger quem abrir o harness à mão.
(function () {
    const ORIGIN = location.origin;
    const log = window.__netLog = { blocked: [], allowedLocal: 0, protections: [] };
    window.__blockedRequests = log.blocked; // compatibilidade com a suíte anterior
    const urlOf = (input) => {
        try {
            if (typeof input === 'string') return input;
            if (input instanceof URL) return input.href;
            if (typeof Request !== 'undefined' && input instanceof Request) return input.url;
            if (input && typeof input.url === 'string') return input.url;
            return String(input);
        } catch (e) { return String(input); }
    };
    const allowed = (raw) => {
        try {
            const u = new URL(urlOf(raw), location.href);
            if (u.protocol === 'data:' || u.protocol === 'blob:' || u.protocol === 'about:') return true;
            return u.origin === ORIGIN;
        } catch (e) { return false; }
    };
    const record = (kind, raw) => {
        const url = urlOf(raw);
        log.blocked.push({ kind, url, at: new Date().toISOString() });
        return new TypeError(`[guard] ${kind} bloqueado no harness (negação por padrão): ${url}`);
    };

    const origFetch = window.fetch.bind(window);
    window.fetch = function (input, init) {
        if (!allowed(input)) return Promise.reject(record('fetch', input));
        log.allowedLocal++;
        return origFetch(input, init);
    };
    log.protections.push('fetch');

    const origOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url) {
        if (!allowed(url)) throw record('xhr', url);
        return origOpen.apply(this, arguments);
    };
    log.protections.push('xhr');

    const OrigWS = window.WebSocket;
    const GuardedWS = function (url, protocols) {
        // O harness não usa WebSocket nenhum (o Realtime é simulado).
        throw record('websocket', url);
    };
    GuardedWS.prototype = OrigWS.prototype;
    ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED'].forEach(k => { GuardedWS[k] = OrigWS[k]; });
    window.WebSocket = GuardedWS;
    log.protections.push('websocket');

    if (window.EventSource) {
        const OrigES = window.EventSource;
        window.EventSource = function (url, cfg) { if (!allowed(url)) throw record('eventsource', url); return new OrigES(url, cfg); };
        window.EventSource.prototype = OrigES.prototype;
        log.protections.push('eventsource');
    }
    if (navigator.sendBeacon) {
        const origBeacon = navigator.sendBeacon.bind(navigator);
        navigator.sendBeacon = function (url, data) { if (!allowed(url)) { record('beacon', url); return false; } return origBeacon(url, data); };
        log.protections.push('beacon');
    }
    if (navigator.serviceWorker && navigator.serviceWorker.register) {
        navigator.serviceWorker.register = function (url) { return Promise.reject(record('serviceworker', url)); };
        log.protections.push('serviceworker');
    }
    ['Worker', 'SharedWorker'].forEach(name => {
        const Orig = window[name];
        if (!Orig) return;
        window[name] = function (url, o) { if (!allowed(url)) throw record(name.toLowerCase(), url); return new Orig(url, o); };
        window[name].prototype = Orig.prototype;
        log.protections.push(name.toLowerCase());
    });
    const origWinOpen = window.open;
    window.open = function (url) { if (url && !allowed(url)) { record('window.open', url); return null; } return origWinOpen.apply(window, arguments); };
    log.protections.push('window.open');

    // Recursos carregados por elementos (script/link/img/iframe): a interceptação
    // CDP é quem bloqueia; aqui só registramos a tentativa vista pelo DOM.
    try {
        new MutationObserver(muts => {
            for (const m of muts) for (const n of m.addedNodes) {
                if (!n || n.nodeType !== 1) continue;
                const src = n.getAttribute && (n.getAttribute('src') || (n.tagName === 'LINK' ? n.getAttribute('href') : null));
                if (src && !allowed(src)) record('elemento:' + n.tagName.toLowerCase(), src);
            }
        }).observe(document.documentElement, { childList: true, subtree: true });
        log.protections.push('dom-observer');
    } catch (e) {}

    window.__guardActive = true;
})();
