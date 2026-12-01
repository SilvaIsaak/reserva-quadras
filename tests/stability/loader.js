// Monta o app real dentro do harness: copia o <body> e os estilos de
// /index.html, carrega as MESMAS bibliotecas — servidas a partir de cópias
// locais em tests/stability/vendor/ (STB-124: o harness não depende de CDN
// nenhum; dependência externa sem cópia local interrompe o carregamento) —
// menos o supabase-js, e os scripts do app na mesma ordem. Depois carrega os
// testes (só na página principal; um iframe ?child=1 é apenas um 2º cliente).
(async function () {
    const isChild = new URLSearchParams(location.search).has('child');
    const VENDOR = {
        'https://cdn.tailwindcss.com': '/tests/stability/vendor/tailwind-play.js',
        'https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/css/all.min.css': '/tests/stability/vendor/css/fontawesome-all.min.css',
        'https://cdn.jsdelivr.net/npm/canvas-confetti@1.6.0/dist/confetti.browser.min.js': '/tests/stability/vendor/confetti.browser.min.js',
        'https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js': '/tests/stability/vendor/three.min.js',
        'https://cdnjs.cloudflare.com/ajax/libs/gsap/3.12.2/gsap.min.js': '/tests/stability/vendor/gsap.min.js',
        'https://cdn.jsdelivr.net/npm/sortablejs@1.15.0/Sortable.min.js': '/tests/stability/vendor/Sortable.min.js'
    };
    const local = (url) => {
        if (!/^https?:/i.test(url)) return url;
        if (!VENDOR[url]) throw new Error('[loader] dependência externa sem cópia local (STB-124): ' + url);
        return VENDOR[url];
    };
    const loadScript = (src) => new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = src; s.async = false;
        s.onload = resolve; s.onerror = () => reject(new Error('falha ao carregar ' + src));
        document.body.appendChild(s);
    });

    // Origem de desenvolvimento (localhost): começa sem cache de execuções
    // anteriores para que o app não hidrate `state` com dados de outro teste.
    // O iframe filho compartilha o storage da página principal (mesma origem):
    // não pode apagá-lo.
    if (!isChild) { try { localStorage.clear(); sessionStorage.clear(); } catch (e) {} }

    // Contadores instalados antes do app: erros não tratados, listeners,
    // timers e requestAnimationFrame (STB-126/§12).
    window.__errors = [];
    window.addEventListener('error', (e) => window.__errors.push({ type: 'error', msg: String(e.message || e.error), stack: String((e.error && e.error.stack) || '').slice(0, 800) }));
    window.addEventListener('unhandledrejection', (e) => window.__errors.push({ type: 'unhandledrejection', msg: String(e.reason && (e.reason.stack || e.reason)) }));
    window.__listeners = { added: 0, removed: 0 };
    const addL = EventTarget.prototype.addEventListener, remL = EventTarget.prototype.removeEventListener;
    EventTarget.prototype.addEventListener = function () { window.__listeners.added++; return addL.apply(this, arguments); };
    EventTarget.prototype.removeEventListener = function () { window.__listeners.removed++; return remL.apply(this, arguments); };
    const timers = window.__timers = { intervals: new Set(), timeouts: 0, rafs: new Set() };
    const _si = window.setInterval, _ci = window.clearInterval, _raf = window.requestAnimationFrame, _caf = window.cancelAnimationFrame;
    window.setInterval = function () { const id = _si.apply(window, arguments); timers.intervals.add(id); return id; };
    window.clearInterval = function (id) { timers.intervals.delete(id); return _ci.call(window, id); };
    window.requestAnimationFrame = function (cb) { let id; id = _raf.call(window, (t) => { timers.rafs.delete(id); cb(t); }); timers.rafs.add(id); return id; };
    window.cancelAnimationFrame = function (id) { timers.rafs.delete(id); return _caf.call(window, id); };

    const html = await (await fetch('/index.html', { cache: 'no-store' })).text();
    const doc = new DOMParser().parseFromString(html, 'text/html');

    // Estilos: Tailwind + Font Awesome (cópias locais) + styles.css (caminho absoluto)
    doc.head.querySelectorAll('link[rel="stylesheet"], style').forEach(n => {
        const c = n.cloneNode(true);
        if (c.tagName === 'LINK') {
            const href = c.getAttribute('href');
            c.setAttribute('href', /^https?:/.test(href) ? local(href) : '/' + href);
        }
        document.head.appendChild(c);
    });

    const libSrcs = [...doc.head.querySelectorAll('script[src]')].map(s => s.getAttribute('src'))
        .filter(src => /^https?:/.test(src) && !/supabase-js/.test(src)) // nunca o cliente real
        .map(local);
    const appSrcs = [...doc.querySelectorAll('script[src]')].map(s => s.getAttribute('src'))
        .map(src => src.replace(/^\//, ''))
        .filter(src => src.startsWith('js/')).map(src => '/' + src);

    document.getElementById('harness-boot').remove();
    doc.body.querySelectorAll('script').forEach(s => s.remove());
    document.body.innerHTML = doc.body.innerHTML + document.body.innerHTML;
    [...doc.body.attributes].forEach(a => document.body.setAttribute(a.name, a.value));

    for (const src of libSrcs) await loadScript(src);

    // Conta instâncias SortableJS criadas/destruídas (mesma técnica da auditoria).
    const S = window.Sortable;
    window.__sc = { created: 0, destroyed: 0 };
    const origDestroy = S.prototype.destroy;
    S.prototype.destroy = function () { window.__sc.destroyed++; return origDestroy.apply(this, arguments); };
    const Wrapped = function (el, o) { window.__sc.created++; return new S(el, o); };
    Object.assign(Wrapped, S); Wrapped.get = S.get; Wrapped.prototype = S.prototype;
    Object.defineProperty(Wrapped, 'active', { get: () => S.active });
    Object.defineProperty(Wrapped, 'dragged', { get: () => S.dragged });
    window.Sortable = Wrapped;
    window.__SortableOriginal = S;

    for (const src of appSrcs) await loadScript(src);
    if (!isChild) {
        await loadScript('./tests.js');
        await loadScript('./tests-01a2.js');
    }
    window.__harnessReady = true;
})().catch(e => { window.__harnessError = String(e.stack || e); console.error(e); });
