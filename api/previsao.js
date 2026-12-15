const endpoint = 'https://servicos.cptec.inpe.br/XML/cidade/7dias/244/previsao.xml';
const localDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo' });

function readField(xml, tag) {
    return xml.match(new RegExp(`<${tag}>([^<]*)</${tag}>`, 'i'))?.[1].trim() ?? '';
}

function parseForecast(xml, today) {
    const entries = new Map();
    for (const [, block] of xml.matchAll(/<previsao>([\s\S]*?)<\/previsao>/gi)) {
        const date = readField(block, 'dia');
        const low = readField(block, 'minima');
        const high = readField(block, 'maxima');
        const condition = readField(block, 'tempo').toLowerCase();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < today) continue;
        if (!/^-?\d+$/.test(low) || !/^-?\d+$/.test(high) || Number(low) > Number(high)) continue;
        entries.set(date, { date, low: Number(low), high: Number(high), condition });
    }
    return [...entries.values()].sort((a, b) => a.date.localeCompare(b.date)).slice(0, 7);
}

module.exports = async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'GET') {
        res.setHeader('Allow', 'GET');
        return res.status(405).json({ error: 'Método não permitido.' });
    }
    try {
        const upstream = await fetch(endpoint, { signal: AbortSignal.timeout(5000) });
        if (!upstream.ok) throw new Error(`CPTEC HTTP ${upstream.status}`);
        const xml = new TextDecoder('iso-8859-1').decode(await upstream.arrayBuffer());
        const days = parseForecast(xml, localDate.format(new Date()));
        if (!days.length) throw new Error('CPTEC sem previsão vigente');
        res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=900, stale-while-revalidate=60');
        return res.status(200).json({ days });
    } catch (error) {
        console.warn('Falha ao consultar previsão do CPTEC', error.message);
        return res.status(502).json({ error: 'Previsão indisponível no momento.' });
    }
};
