(() => {
    const panel = document.getElementById('public-weather');
    const status = document.getElementById('public-weather-status');
    const list = document.getElementById('public-weather-days');
    const view = document.getElementById('public-view');
    const glance = document.getElementById('public-weather-glance');
    const feature = document.getElementById('public-weather-feature');
    const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo' });
    const retry = document.getElementById('public-weather-retry');
    const formatDay = new Intl.DateTimeFormat('pt-BR', {
        weekday: 'short', day: '2-digit', month: '2-digit', timeZone: 'UTC'
    });
    const conditions = new Map([
        ['cl', 'Céu claro'], ['ps', 'Predomínio de sol'], ['pn', 'Parcialmente nublado'],
        ['n', 'Nublado'], ['np', 'Nublado com pancadas de chuva'],
        ['c', 'Chuva'], ['ci', 'Chuvas isoladas'], ['pc', 'Pancadas de chuva'],
        ['ch', 'Chuvoso'], ['t', 'Tempestade'], ['e', 'Encoberto'], ['in', 'Instável'],
        ['cm', 'Chuva pela manhã'], ['ct', 'Chuva à tarde'], ['cn', 'Chuva à noite']
    ]);
    const rainCodes = new Set(['np', 'c', 'ci', 'pc', 'ch', 'cm', 'ct', 'cn']);

    function element(tag, className, label = '') {
        const node = document.createElement(tag);
        node.className = className;
        node.textContent = label;
        return node;
    }

    function conditionLabel(code) {
        return conditions.get(code) ?? 'Condição indisponível';
    }

    function conditionIcon(code) {
        let icon = 'question-circle';
        if (code === 't') icon = 'bolt';
        else if (rainCodes.has(code)) icon = 'cloud-showers-heavy';
        else if (code === 'cl' || code === 'ps') icon = 'sun';
        else if (code === 'pn') icon = 'cloud-sun';
        else if (conditions.has(code)) icon = 'cloud';

        const node = element('i', `fas fa-${icon} weather-icon`);
        node.setAttribute('aria-hidden', 'true');
        return node;
    }

    function dayLabel(date) {
        return formatDay.format(new Date(date + 'T12:00:00Z'));
    }

    function renderForecast(days) {
        const [first, ...rest] = days;
        const floor = Math.min(...days.map(day => day.low));
        const ceiling = Math.max(...days.map(day => day.high));
        const span = Math.max(1, ceiling - floor);
        const top = element('div', 'weather-feature');
        const main = element('div', 'weather-feature__main');
        const date = first.date === today.format(new Date()) ? 'Hoje' : dayLabel(first.date);
        glance.replaceChildren(
            conditionIcon(first.condition),
            element('span', '', `${date} · Máx. ${first.high}°C · ${conditionLabel(first.condition)}`)
        );
        main.append(
            element('span', 'weather-feature__date', date),
            element('strong', 'weather-feature__temperature', `${first.high}°`),
            element('span', 'weather-feature__range', `Máx. ${first.high}°C · Mín. ${first.low}°C`)
        );
        const condition = element('div', 'weather-feature__condition');
        condition.append(conditionIcon(first.condition), element('span', '', conditionLabel(first.condition)));
        top.append(main, condition);
        feature.replaceChildren(top);

        const rows = rest.map(day => {
            const row = element('li', 'weather-day');
            const dateCell = element('span', 'weather-day__date', dayLabel(day.date));
            dateCell.append(element('span', 'weather-sr-only', ` ${conditionLabel(day.condition)}`));
            const track = element('span', 'weather-track');
            track.setAttribute('aria-hidden', 'true');
            const fill = element('span', 'weather-track__fill');
            fill.style.insetInlineStart = `${(day.low - floor) / span * 100}%`;
            fill.style.width = `${(day.high - day.low) / span * 100}%`;
            track.append(fill);
            const low = element('span', 'weather-day__low', `${day.low}°`);
            low.prepend(element('span', 'weather-sr-only', 'Mínima '));
            const high = element('span', 'weather-day__high', `${day.high}°`);
            high.prepend(element('span', 'weather-sr-only', 'Máxima '));
            const icon = conditionIcon(day.condition);
            icon.title = conditionLabel(day.condition);
            row.append(dateCell, icon, low, track, high);
            return row;
        });
        list.replaceChildren(...rows);
    }

    let loading = false;
    let loadedAt = 0;

    async function load() {
        if (loading || Date.now() - loadedAt < 15 * 60 * 1000) return;
        loading = true;
        retry.hidden = true;
        glance.textContent = 'Carregando…';
        feature.replaceChildren();
        list.replaceChildren();
        status.textContent = 'Carregando previsão…';
        try {
            const response = await fetch('/api/previsao', { signal: AbortSignal.timeout(8000) });
            if (!response.ok) throw new Error('Previsão indisponível');
            const { days } = await response.json();
            if (!Array.isArray(days) || !days.length) throw new Error('Previsão vazia');
            renderForecast(days);
            status.textContent = days.length < 7 ? `O CPTEC retornou ${days.length} dia(s) de previsão.` : '';
            loadedAt = Date.now();
        } catch {
            status.textContent = 'Previsão indisponível no momento.';
            glance.textContent = 'Previsão indisponível';
            retry.hidden = false;
        } finally {
            loading = false;
        }
    }

    panel.addEventListener('toggle', () => { if (panel.open) load(); });
    retry.addEventListener('click', load);
    function loadWhenVisible() {
        if (!view.classList.contains('hidden')) load();
    }
    new MutationObserver(loadWhenVisible).observe(view, { attributes: true, attributeFilter: ['class'] });
    loadWhenVisible();
})();
