(() => {
    const panel = document.getElementById('public-weather');
    const status = document.getElementById('public-weather-status');
    const list = document.getElementById('public-weather-days');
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
    let loading = false;
    let loadedAt = 0;

    async function load() {
        if (loading || Date.now() - loadedAt < 15 * 60 * 1000) return;
        loading = true;
        retry.hidden = true;
        list.replaceChildren();
        status.textContent = 'Carregando previsão…';
        try {
            const response = await fetch('/api/previsao', { signal: AbortSignal.timeout(8000) });
            if (!response.ok) throw new Error('Previsão indisponível');
            const { days } = await response.json();
            if (!Array.isArray(days) || !days.length) throw new Error('Previsão vazia');
            const rows = days.map(({ date, condition, low, high }) => {
                const row = document.createElement('li');
                row.className = 'flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-2';
                const label = document.createElement('span');
                label.textContent = `${formatDay.format(new Date(date + 'T00:00:00Z'))} · ${conditions.get(condition) ?? 'Condição indisponível'}`;
                const temperatures = document.createElement('strong');
                temperatures.textContent = `Mín. ${low}°C · Máx. ${high}°C`;
                row.append(label, temperatures);
                return row;
            });
            list.replaceChildren(...rows);
            status.textContent = days.length < 7 ? `O CPTEC retornou ${days.length} dia(s) de previsão.` : '';
            loadedAt = Date.now();
        } catch {
            status.textContent = 'Previsão indisponível no momento.';
            retry.hidden = false;
        } finally {
            loading = false;
        }
    }

    panel.addEventListener('toggle', () => { if (panel.open) load(); });
    retry.addEventListener('click', load);
    if (panel.open) load();
})();
