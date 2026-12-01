// Adaptador de teste: expõe `supabaseClient.rpc(fn, args)` do app sobre uma
// conexão PostgreSQL REAL (papel authenticated + claim sub), chamando a
// função com argumentos NOMEADOS e tipos lidos do pg_proc — como o PostgREST
// faz. Assim os testes do cliente exercitam o contrato real (nomes de
// parâmetros, formato jsonb devolvido, códigos de erro).
//
// Emula do PostgREST: função ausente → { code: 'PGRST202' }; erro do Postgres
// → { code, message }; abortSignal() → AbortError/TimeoutError sem cancelar a
// transação no servidor (a consulta continua e pode confirmar depois).
// Falhas injetáveis (uma por chamada, em ordem): 'drop-response' (executa e
// perde a resposta → erro de rede sem código) e { type: 'hold', release }
// (a consulta só sai quando `release` resolver; o cliente pode desistir antes).
// `from()` NÃO é emulado: os testes que usam este adaptador neutralizam as
// leituras (stubSync) e só exercitam caminhos de RPC.
export function makePgRpcClient(pgClient) {
    const sigCache = new Map();
    const faults = [];
    const calls = [];
    async function signature(fn) {
        if (sigCache.has(fn)) return sigCache.get(fn);
        const r = await pgClient.query(`select p.proargnames as names, array(select format_type(t, null) from unnest(p.proargtypes) t) as types
            from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = $1`, [fn]);
        const sig = r.rows[0] || null;
        sigCache.set(fn, sig);
        return sig;
    }
    const netError = () => ({ message: 'TypeError: Failed to fetch', details: 'adaptador: resposta perdida', hint: '', code: '' });
    const abortError = (signal) => {
        const r = signal && signal.reason;
        const name = (r && r.name) || 'AbortError';
        return { name, message: `${name}: ${(r && r.message) || 'aborted'}`, details: '', hint: '', code: String((r && r.code) ?? '20') };
    };
    async function exec(fn, args) {
        const sig = await signature(fn);
        if (!sig) return { data: null, error: { code: 'PGRST202', message: `Could not find the function public.${fn} in the schema cache`, details: null, hint: null } };
        const names = sig.names || [];
        const parts = [], values = [];
        for (const [k, v] of Object.entries(args || {})) {
            const i = names.indexOf(k);
            if (i === -1) return { data: null, error: { code: 'PGRST202', message: `Could not find the function public.${fn}(${Object.keys(args).join(', ')})`, details: null, hint: null } };
            const type = sig.types[i];
            values.push(v === null || v === undefined ? null : (type === 'jsonb' || type === 'json') ? JSON.stringify(v) : v);
            parts.push(`${k} => $${values.length}::${type}`);
        }
        try {
            const r = await pgClient.query(`select public.${fn}(${parts.join(', ')}) as r`, values);
            return { data: r.rows[0].r, error: null };
        } catch (e) {
            return { data: null, error: { code: e.code, message: e.message, details: e.detail || null, hint: e.hint || null } };
        }
    }
    function rpc(fn, args) {
        let signal = null;
        const builder = {
            abortSignal(s) { signal = s || null; return builder; },
            then(resolve, reject) {
                const fault = faults.shift() || null;
                const call = { fn, args, fault: fault && (fault.type || fault), at: Date.now(), settled: null };
                calls.push(call);
                const server = (async () => {
                    if (fault && fault.type === 'hold') await fault.release;
                    const out = await exec(fn, args);
                    call.settled = out.error ? 'error:' + out.error.code : 'ok:' + (out.data && out.data.status);
                    if (fault === 'drop-response' || (fault && fault.type === 'drop-response')) return { data: null, error: netError() };
                    return out;
                })();
                call.server = server;
                const p = !signal ? server : new Promise(res => {
                    if (signal.aborted) return res({ data: null, error: abortError(signal) });
                    const onAbort = () => { call.abortedByClient = true; res({ data: null, error: abortError(signal) }); };
                    signal.addEventListener('abort', onAbort, { once: true });
                    server.then(r => { signal.removeEventListener('abort', onAbort); res(r); });
                });
                return p.then(resolve, reject);
            }
        };
        return builder;
    }
    return {
        rpc,
        from() { throw new Error('adaptador pg: from() não emulado (use stubSync)'); },
        __faults: faults, __calls: calls
    };
}
