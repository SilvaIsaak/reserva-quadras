(() => {
    const panel = document.getElementById('public-weather');
    const status = document.getElementById('public-weather-status');
    const list = document.getElementById('public-weather-days');
    const view = document.getElementById('public-view');
    const glance = document.getElementById('public-weather-glance');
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
    const weatherAppearances = {
        sun: 'sunny',
        'cloud-sun': 'partly-cloudy',
        cloud: 'cloudy',
        'cloud-showers-heavy': 'rainy',
        bolt: 'storm'
    };

    function element(tag, className, label = '') {
        const node = document.createElement(tag);
        node.className = className;
        node.textContent = label;
        return node;
    }

    function conditionLabel(code) {
        return conditions.get(code) ?? 'Condição indisponível';
    }

    function conditionSymbol(code) {
        if (code === 't') return 'bolt';
        if (rainCodes.has(code)) return 'cloud-showers-heavy';
        if (code === 'cl' || code === 'ps') return 'sun';
        if (code === 'pn') return 'cloud-sun';
        return conditions.has(code) ? 'cloud' : 'question-circle';
    }

    function conditionIcon(icon) {
        const node = element('i', `fas fa-${icon} weather-icon`);
        node.setAttribute('aria-hidden', 'true');
        return node;
    }

    function dayLabel(date) {
        return formatDay.format(new Date(date + 'T12:00:00Z'));
    }

    function renderForecast(days) {
        const [first, ...rest] = days;
        const date = first.date === today.format(new Date()) ? 'Hoje' : dayLabel(first.date);
        const symbol = conditionSymbol(first.condition);
        const condition = element('span', 'weather-feature__condition');
        condition.append(conditionIcon(symbol), element('span', '', conditionLabel(first.condition)));
        const temperature = element('strong', 'weather-feature__temperature', `${first.high}°`);
        temperature.setAttribute('aria-hidden', 'true');
        panel.dataset.sky = weatherAppearances[symbol] ?? 'default';
        glance.replaceChildren(
            element('span', 'weather-feature__date', date),
            temperature,
            element('span', 'weather-feature__range', `Máx. ${first.high}°C · Mín. ${first.low}°C`),
            condition
        );
        const rows = rest.map(day => {
            const row = element('li', 'weather-day');
            const dateCell = element('span', 'weather-day__date', dayLabel(day.date));
            dateCell.append(element('span', 'weather-sr-only', ` ${conditionLabel(day.condition)}`));
            const low = element('span', 'weather-day__low', `${day.low}°`);
            low.prepend(element('span', 'weather-sr-only', 'Mínima '));
            const high = element('span', 'weather-day__high', `${day.high}°`);
            high.prepend(element('span', 'weather-sr-only', 'Máxima '));
            const icon = conditionIcon(conditionSymbol(day.condition));
            icon.title = conditionLabel(day.condition);
            row.append(dateCell, icon, low, high);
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
        delete panel.dataset.sky;
        glance.textContent = 'Carregando previsão…';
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
