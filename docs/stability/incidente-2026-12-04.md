# Incidente de encerramento antecipado: 4/12/2026

## Evidências e limites

- Às 09:10:30 de São Paulo (12:10:30 UTC), a API registrou nove PATCH com resposta 200 e a mesma sessão autenticada: sete condicionados ao estado em quadra e dois ao estado em fila. O backup preservou as alterações correspondentes: sete itens no histórico, dois nas desistências, todos com horário de encerramento marcado como 22:00.
- Os nove IDs permanecem no banco e os 24 participantes preservados no backup coincidem com os registros atuais por ID e conteúdo. Isso não demonstra que sejam todos os jogos que o operador sentiu falta. Não foram copiados nomes nem dados de sócios para o repositório.
- O backup privado tem 17 sessões e 24 registros de participantes. A proteção temporária no banco está ativa. As seis RPCs da etapa 01b que o PR #7 habilitaria ainda não constavam no banco consultado.
- O horário 22:00 combinado com o encerramento em lote é consistente com a rotina de fechamento global; a agenda fixa também usava o mesmo rótulo, mas registrava a hora corrente por aula. Os logs não contêm o relógio da aba nem a origem do offset. A causa da execução às 09:10 (relógio, horário sincronizado incorreto, versão em cache ou outro caminho) não foi provada. A versão exata publicada no Vercel também não foi confirmada.

## Falha de projeto reproduzida

Uma aba antiga podia usar `last_active_date` para carimbar todas as sessões em memória como se fossem de outro dia, inclusive antes da primeira leitura confirmada. No banco a atualização verificava somente ID e status. Uma edição concorrente que mantivesse o mesmo status não era detectada. O fallback de hora interpretava a hora civil de São Paulo conforme o fuso da máquina.

## Contenção candidata e reversão

Esta mudança limita o fechamento retroativo a registros já carregados do servidor, por data de criação no fuso de São Paulo, em dia anterior e com versão conhecida. O banco só aceita o PATCH se a criação e a versão lidas ainda coincidirem. A rotina não usa o marcador local de atividade para inferir a data. O fechamento global exige hora sincronizada recente, usa São Paulo explicitamente e não reage a mudanças posteriores do relógio do computador. Sem sincronização, o fechamento global automático é adiado. O fallback de relógio interpreta a resposta em UTC. O servidor ainda precisa assumir a responsabilidade final.

Se for necessário desfazer após uma implantação autorizada, reverter este PR e republicar o artefato anterior. Não alterar, remover ou reverter a proteção do banco nem o backup a partir deste PR. Nenhuma migração SQL acompanha esta contenção.

## Próximas entregas

1. Encerrar por operação de servidor com hora explícita de São Paulo e idempotência por data. Tratar atrasados como operação do servidor e isolar levas por quadra. Conferir o comportamento e as permissões sem remover a proteção de produção.
2. Auditar a agenda fixa e separar seu motivo de encerramento do fechamento global. Resolver aberturas e fechamentos concorrentes com versão e restrições do banco.
3. Validar as RPCs de operações manuais em ambiente isolado e auditar Realtime, polling, retomada e cache. Não mesclar o PR #7 até validar as migrações e a compatibilidade.
4. Criar trilha privada por alteração, retenção e recuperação pontual. Validar em projeto de teste e usar somente dados fictícios.
5. Executar testes de ponta a ponta em 2, 5 e 10 sessões, cobrindo o roteiro do incidente. As verificações do fechamento retroativo simulam 2, 5 e 10 clientes sobre a mesma linha, mas não equivalem ao teste completo em navegadores simultâneos.
