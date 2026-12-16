# Integração Mercado Livre — plano de reconstrução (rascunho)

**Estado:** preparação em branch; não implantado; não executa refresh nem grava pedidos.

## Escopo imediato — empresa 104

- Empresa: código `104`, Bittar Neurociência.
- Conta compradora Mercado Livre: usuário `1496370419`.
- Período de validação inicial: 2026-10-01 00:00:00 até 2026-11-01 00:00:00, fuso America/Sao_Paulo; limite final exclusivo.
- A API correta é `GET /orders/search?buyer={BUYER_ID}`, não `seller=`.
- Aplicar os filtros `order.date_created.from` e `order.date_created.to`, paginação por `limit/offset` e filtro local final para manter o intervalo semiaberto.
- Existem oito `ml_order_id` para a empresa 104 nesse período. A chave de idempotência é `(empresa_id, ml_order_id)`, protegida pelo índice único `ux_compras_ml_order`.
- Os oito registros existentes permanecem inalterados e devem aparecer como `EXISTENTE` na prévia.
- A Edge Function atualmente ativa `ml-sync-orders-104` não teve seu fonte recuperado. O repositório não contém a implementação anterior. Este rascunho substitui a suposição de que ela possa ser chamada com segurança.

## Proteções obrigatórias

1. Autenticar usuário Supabase e exigir perfil administrador.
2. Validar que a empresa 104 está associada ao usuário Mercado Livre esperado.
3. Nunca retornar access token, refresh token, client secret, dados pessoais de comprador ou endereço na resposta/log.
4. Se `expires_at` estiver vencido, retornar `TOKEN_EXPIRED` e parar. Não tentar refresh implicitamente.
5. O refresh token é rotativo e de uso único. A renovação exige aprovação explícita, exclusão mútua por conta e persistência atômica do par novo access/refresh token.
6. A função de prévia só consulta Mercado Livre e Supabase. Não executa INSERT, UPDATE, DELETE, RPC de gravação, nem altera `integracoes_empresa`.
7. A função de importação/commit será uma etapa separada, após prévia revisada e autorização expressa.
8. Rejeitar intervalos inválidos e limitar duração/paginação para evitar chamadas excessivas.
9. A resposta de prévia deve separar novos, já existentes e registros fora do intervalo; não deve afirmar que um pedido será importado até validar o mapeamento de campos.
10. Não gravar automaticamente `nro_requisicao=0` sem confirmação da regra de negócio. A coluna é obrigatória no schema atual e isso precisa ser uma decisão explícita para a carga automática.

## Mapeamento preliminar dos campos

| Mercado Livre | compras_ml | Observação |
|---|---|---|
| `id` | `ml_order_id` | Identificador primário externo |
| `pack_id` | `ml_pack_id` | Pode ser nulo |
| `date_created` | `data_compra` | Timestamp original |
| `date_closed` | `ml_date_closed` | Quando disponível |
| `date_last_updated` | `ml_last_updated` | Quando disponível |
| `status` | `ml_status` | Não confundir com status de conferência interno |
| `status_detail` | `ml_status_detail` | Normalizar objeto/string conforme resposta real |
| `buyer.id` | `ml_buyer_id` | Deve coincidir com a conta conectada |
| `seller.id` | `ml_seller_id` | Vendedor da compra |
| `currency_id` | `ml_currency_id` | Esperado BRL, mas validar |
| `paid_amount` | `ml_paid_amount` | Valor efetivamente pago |
| `shipping.id` | `ml_shipping_id` | Pode ser nulo |
| `tags` | `ml_tags` | Confirmar formato/tipo no schema antes de persistir |
| `paid_amount` | `valor_operacao_cartao` | Apenas candidato; confirmar regra contábil antes do commit |

Campos internos como `nro_requisicao`, `nro_oc`, `cartao`, `status_conferencia`, `mercado_entregue` e status de ERP não devem ser inferidos de forma silenciosa. Precisam de defaults aprovados e/ou regra de negócio.

## Empresa 001 — arquitetura futura (não implementar nesta etapa)

Empresa existente no banco: código `001`, Instituto João Bittar. O usuário informou que haverá outra conta Mercado Livre, usada pela matriz e filiais.

O modelo atual `integracoes_ml_tokens` tem uma linha única por `empresa_id`. Isso não representa corretamente uma conta Mercado Livre compartilhada por várias empresas. Para 001, propor:

- `integracoes_ml_accounts`: uma linha por conta autorizada do Mercado Livre; guardar `ml_user_id`, credencial da aplicação por referência segura e tokens protegidos.
- `integracoes_ml_account_companies`: relacionamento N:N entre conta Mercado Livre e empresas; incluir vínculo matriz/filial, vigência, ativo e regra de atribuição.
- `compras_ml`: manter `empresa_id` como entidade legal que efetivamente realizou/recebeu a compra e adicionar referência à conta Mercado Livre que originou o pedido.
- Idempotência por `(ml_account_id, ml_order_id)` para impedir que a mesma ordem seja importada duas vezes em empresas diferentes.
- Separar autenticação da conta (uma vez) de distribuição contábil/fiscal do pedido (empresa matriz ou filial).
- A conta da empresa 001 será única para compras realizadas em nome da matriz e das filiais. A separação contábil/fiscal será feita por pedido, com base no endereço de entrega (especialmente a cidade da filial) e no CNPJ correspondente.
- Criar cadastro de roteamento por empresa: CNPJ(s) válidos, cidade/UF normalizadas, endereço/CEP opcional para desempate, vigência e prioridade. Não deixar regras de cidade soltas no código.
- Regra de atribuição: (1) identificar CNPJ do destinatário/faturamento no payload ou documento fiscal e cruzar com cadastro de CNPJs; (2) validar cidade/UF e, quando necessário, CEP/logradouro contra o cadastro da filial; (3) atribuir somente se os critérios forem consistentes. Divergência entre CNPJ e cidade, CNPJ ausente, ou mais de uma filial possível => fila de revisão manual.
- A cidade será critério de roteamento/validação, mas não deverá substituir o CNPJ quando o documento fiscal identificar claramente a pessoa jurídica compradora. A cidade sozinha pode ser ambígua.
- Não presumir que a API de pedidos sempre fornece CNPJ do destinatário. Antes de fechar o parser, inspecionar uma amostra real autorizada do payload e, se necessário, relacionar a ordem a nota/documento fiscal ou dados de envio obtidos por endpoint autorizado.
- Se o pedido não trouxer identificador confiável da filial, enviar para fila de classificação manual; não deduzir filial apenas pelo nome, cidade ou endereço parcial.
- Não compartilhar tokens entre 104 e 001. Cada conta terá credenciais, rotação, logs e estado de conexão independentes.

### Regra de atribuição definida pelo usuário para 001

A conta Mercado Livre será uma só, utilizada para compras da matriz e das filiais. Cada pedido deverá ser direcionado à empresa correta conforme o endereço de entrega (com atenção à cidade onde a filial está localizada) e o respectivo CNPJ.

**Ordem de validação técnica proposta:**
1. CNPJ do destinatário/comprador identificado no documento fiscal ou no campo confiável da operação.
2. Cidade e UF do endereço de entrega comparadas com o cadastro de filiais.
3. CEP/logradouro como validação adicional quando houver mais de uma unidade na mesma cidade.
4. Se CNPJ e endereço apontarem para empresas diferentes, ou se os dados forem insuficientes, o pedido fica pendente de classificação manual — nunca escolher automaticamente uma filial por aproximação.

A regra funcional (CNPJ + cidade/endereço) está definida. O mapeamento dos campos de origem ainda depende de inspecionar uma amostra real autorizada: não presumir que o endpoint de pedidos exponha o CNPJ em todos os casos. Se o dado estiver em nota fiscal ou outro recurso autorizado, integrar essa fonte antes de classificar automaticamente.

## Divergências identificadas entre repositório e produção

- O SQL histórico do repositório descreve `compras_ml.empresa_id` como bigint, mas o banco ativo usa UUID e a FK aponta para `empresas(id)`.
- O SQL histórico não contém vários campos ML presentes na produção.
- Portanto, migrations históricas não devem ser reaplicadas como se fossem o schema atual. A próxima migration precisa ser incremental, gerada a partir do schema ativo e revisada.
- O código atual de `ml-authorize-104` e `ml-callback` fixa o UUID da empresa 104 e variáveis `ML_104_*`. Não é reutilizável para múltiplas empresas/contas sem refatoração.
- `ml-status-104` informa conectado pela existência da linha de token, sem validar `expires_at`. A checagem precisa considerar expiração e estado real da credencial.

## Sequência de entrega

1. Revisar o código de prévia em branch e validar compilação/testes.
2. Aprovar separadamente o refresh da conta 104 (sem importar).
3. Executar prévia real para outubro/2026 e comparar os oito IDs conhecidos.
4. Revisar diferenças e o mapeamento contábil.
5. Aprovar separadamente a implantação e, depois, a gravação.
6. Só então iniciar a modelagem/migração da arquitetura multiempresa para 001.


### Auditoria cadastral da matriz e filiais — consulta somente leitura em 2026-12-15

Foi verificada a tabela `public.empresas` no Supabase ativo, sem alteração de dados.

- A raiz de CNPJ informada/identificada para o grupo Instituto Pater / Instituto João Bittar é `21289889`.
- Foram encontrados 146 registros com essa raiz; todos têm 14 dígitos e passaram no cálculo dos dois dígitos verificadores do CNPJ.
- Há 144 CNPJs completos distintos. A repetição restante está associada a três cadastros da unidade Campo Grande com o mesmo CNPJ e mesma cidade; isso pode representar locais operacionais sob a mesma pessoa jurídica, e não três empresas fiscais distintas. O roteamento deve resolver primeiro por CNPJ e, se houver vários destinos físicos na mesma cidade, usar CEP/logradouro ou regra da unidade; não escolher arbitrariamente.
- Dois cadastros com essa raiz estão sem `cidade_uf`: código 012 (Instituto Pater) e código 153 (São Paulo-SP). Precisam de complemento cadastral antes de permitir roteamento automático baseado em cidade.
- A empresa 001 está cadastrada como matriz, em Uberlândia/MG, e seu CNPJ compartilha a raiz acima.
- A auditoria foi somente leitura: nenhum CNPJ, cidade, cadastro ou vínculo foi alterado.

**Regra de roteamento técnica:** comparar o CNPJ completo (14 dígitos) quando o documento fiscal fornecer o destinatário; conferir a cidade/UF do endereço de entrega contra o cadastro; para CNPJ repetido em vários endereços físicos, exigir CEP/logradouro ou regra de local de recebimento; para ausência/divergência, deixar em revisão manual. A raiz de 8 dígitos serve para identificar o grupo econômico, não para escolher a filial, pois todas as filiais compartilham a mesma raiz.


## Correções preparadas em branch — 2026-12-15

Branch de trabalho: `feat/ml-buying-sync-draft`. Nenhuma alteração foi implantada no Supabase e a branch `main` permanece intocada.

### 1. Preflight CORS da prévia

Arquivo: `supabase/functions/ml-sync-preview/index.ts`.

- O handler `OPTIONS` responde imediatamente com HTTP 204, sem autenticação, consultas ao banco ou chamadas externas.
- Foram ampliados os cabeçalhos permitidos para cobrir os cabeçalhos usuais do cliente Supabase JS, incluindo os metadados de plataforma/runtime.
- Adicionados `Access-Control-Max-Age` e `Vary`.
- Erros internos retornam código estável `PREVIEW_INTERNAL_ERROR`; logs não incluem cabeçalhos, tokens ou corpos externos.
- Esta alteração corrige o código da função de prévia no repositório; não corrige a função ativa `ml-sync-orders-104`, cujo código-fonte não foi recuperado.

### 2. Proteção da conta no callback OAuth

Arquivo criado: `supabase/functions/ml-callback/index.ts`.

- Antes de persistir credenciais, compara o `user_id` devolvido pela troca do authorization code com o comprador esperado da empresa 104 (`1496370419`).
- Se houver divergência, consome/invalida o estado OAuth, registra apenas IDs de conta (nunca tokens), retorna HTTP 409 e não grava nem substitui credenciais.
- A validação ocorre antes do upsert em `integracoes_ml_tokens`.
- A mensagem informa que a conta divergiu e que nenhum token foi salvo/substituído.

**Importante:** é uma versão revisada no GitHub, não publicada. O callback ativo no Supabase continua na versão 6 até autorização e deploy separados. A implementação ainda precisa de teste de concorrência/uso único do state e teste de integração controlado.

### 3. Erro genérico de sincronização no frontend

O código atualmente recuperado de `src/components/PurchasesPage.tsx` não contém chamada à Edge Function nem tratamento da mensagem `Failed to send a request to the Edge Function`; o integrador está explicitamente desativado em stand by. A busca de código também não localizou o chamador ativo. Por isso, não foi seguro alterar um ponto de interface presumido. Para concluir a correção da mensagem é necessário recuperar a versão do frontend que está efetivamente publicada ou localizar o componente/chamador correto. A correção deverá distinguir: falha de conexão/timeout, sessão expirada (401), falta de permissão (403), conta divergente (409), falha do Mercado Livre (502) e erro interno (500).

### 4. Validação e limites atuais

- Não houve deploy, refresh de token, nova autorização OAuth, INSERT/UPDATE/DELETE de pedidos ou alteração de dados de produção.
- A prévia continua sem implantação e não foi executada contra a API.
- Ainda falta executar build TypeScript/Deno e testes automatizados/controlados; portanto, os commits são correções preparadas, não validação de produção.
- A função ativa `ml-sync-orders-104` segue sem fonte recuperável via Supabase (metadado retornado com conteúdo vazio). Não substituir essa função sem obter seu código publicado ou uma exportação confiável.
- Escopo permanece restrito à empresa 104. Empresa 001 e filiais não foram iniciadas.


### 5. Reforço adicional do OAuth — uso único concorrente do state

Commit posterior: `6c6626ffe089dd62adae2e301d618e1a863daa86`.

O callback agora tenta reservar atomicamente o state OAuth com PATCH filtrado por `id` e `used_at=is.null`, exigindo exatamente uma linha retornada antes da troca do authorization code. Isso impede que duas chamadas concorrentes/replay do mesmo state avancem simultaneamente para a persistência de tokens. O verificador PKCE é mantido apenas em memória na requisição vencedora; no banco, o campo é limpo no momento da reserva. Se a troca falhar, o usuário precisa iniciar uma nova autorização.

### 6. Verificação adicional do frontend e logs — 2026-12-15

- A tela atual em `main` e na branch de trabalho `feat/ml-buying-sync-draft` mostra a integração automática em stand by e não contém chamada a `supabase.functions.invoke`.
- Uma branch histórica `fix/mercado-livre-executor-ui-20261007` contém uma tela anterior que invoca `ml-sync-orders-104` e exibe o erro genérico. Ela também inclui controles para empresa 001, portanto não deve ser transplantada integralmente para o escopo atual.
- Nos logs entre 17:00Z e 17:10Z, foi localizada uma leitura autenticada de perfil às 17:05:36Z (HTTP 200), sem registro de invocação da Edge Function nessa janela. Isso não prova que nunca houve invocação, apenas que não apareceu nessa janela consultada.
- Consequência: não há atualmente um chamador ativo no código da branch de trabalho para corrigir a mensagem de transporte. A UX correta deverá ser implementada no componente/branch realmente publicado, com o escopo estrito da empresa 104. Não reativar a chamada para a função de produção enquanto o código dessa função permanecer indisponível.

### 7. Validação técnica

O ambiente de trabalho desta sessão não contém Deno nem dependências locais do projeto, e não há workflow de CI/teste automatizado na árvore da branch. Portanto, não foi possível executar `deno check`, `npm run build` ou testes automatizados. A revisão realizada é estática; os commits ainda exigem build/testes antes de qualquer deploy.


### 8. Auditoria do callback ativo e endurecimento adicional — 2026-12-15

A fonte publicada de `ml-callback` foi recuperada diretamente do projeto Supabase `kornjrboaxlatrtodtkf`: versão ativa 6. Ela confirma que a versão em produção ainda não valida `token.user_id` contra o comprador esperado antes do upsert. A versão publicada permanece inalterada.

A versão revisada no branch `feat/ml-buying-sync-draft` recebeu validações adicionais:
- `expires_in` deve ser inteiro, finito e maior que zero;
- `offline_access` deve ser um escopo completo, separado por espaços, e não apenas uma substring;
- a verificação do comprador continua anterior à persistência;
- a reserva atômica do state continua exigindo exatamente uma linha atualizada.

Revisão estática pós-commit confirmou a presença dessas quatro proteções no arquivo do branch. A versão ativa no Supabase ainda não as contém. Não houve deploy.

O schema de produção foi consultado em modo somente leitura. `compras_ml` possui diversos campos NOT NULL além de `nro_requisicao` e `valor_operacao_cartao`, incluindo valores fiscais, frete, despesas, contadores e estados. Portanto, a prévia read-only não deve ser convertida diretamente em INSERT sem um mapeamento explícito e validado para todas as colunas obrigatórias e regras de negócio.

O token armazenado para a empresa 104 foi confirmado por metadados somente: `ml_user_id=1496370419`, com expiração registrada em 2026-12-15 22:42:35 UTC na consulta. Nenhum valor de token foi lido ou exposto.

**Bloqueios mantidos:** fonte de `ml-sync-orders-104` continua indisponível (arquivo vazio no retorno do Supabase); o frontend atual em `main` permanece em stand by e não chama a Edge Function; não há build/teste executado. Não fazer deploy, refresh de token, OAuth ou escrita de pedidos até resolver esses bloqueios e validar o comportamento completo.


### 9. Rastreamento da versão histórica do executor — 2026-12-15

Foi localizada a branch histórica `fix/mercado-livre-executor-ui-20261007` e auditado o commit `a44efcdf8b5a2bf4a3299887cce7611dc71fdf0f` (07/10/2026), cujo objetivo foi conectar o botão de importação ao executor seguro.

O diff confirma que a interface:
- restringia a execução automática ao código de empresa `104`;
- obtinha a sessão Supabase e enviava o bearer token à função `ml-sync-orders-104`;
- consultava uma janela de 30 dias;
- esperava resposta com `ok`, `found`, `inserted`, `updated` e `errors`;
- exibia diretamente `error.message` no aviso da tela, razão pela qual erros de transporte do SDK podiam aparecer como mensagem técnica genérica.

A árvore completa do commit histórico `a44efcdf` foi inspecionada. Ela contém a implementação frontend, mas **não contém** `supabase/functions/ml-sync-orders-104` nem outro código de executor Edge Function. Logo, o histórico recuperado explica o contrato esperado pelo botão, mas não recupera a lógica de backend nem suas regras de gravação. A fonte ativa da função continua sem conteúdo retornado pela API de gestão Supabase.

Não foi transplantada a tela histórica: ela possui fluxos de múltiplas empresas e sua integração automática está associada a uma estrutura de UI anterior. Não foi alterado frontend nesta etapa.

**Próxima dependência objetiva:** obter o código-fonte original do executor a partir de um backup/exportação do projeto Supabase, artefato de deploy ou cópia local confiável. Sem esse fonte, não é seguro reconstruir o contrato de escrita apenas a partir do retorno esperado pelo frontend.


### 10. Diagnóstico conclusivo do preflight da função ativa — 2026-12-15

- Consulta somente leitura aos logs unificados do projeto Supabase no intervalo de 2026-12-14 17:37 UTC a 2026-12-15 17:37 UTC encontrou seis invocações de `/functions/v1/ml-sync-orders-104`.
- As seis foram `OPTIONS`; não apareceu nenhuma chamada `POST` à função no intervalo.
- Todas terminaram com HTTP `546` e `WORKER_RESOURCE_LIMIT`.
- Tempos observados: aproximadamente 102 a 150,6 segundos; as duas tentativas mais recentes duraram cerca de 150 segundos.
- Os logs de runtime associam as tentativas ao motivo de encerramento `WallClockTime`. O runtime inicializou e encerrou a execução, mas não registrou mensagens de aplicação entre boot e shutdown.
- Os atributos consultados não trouxeram os valores de `Origin` nem dos cabeçalhos de preflight; não é possível concluir quais valores o navegador enviou.

**Conclusão técnica:** a falha observada acontece antes do `POST` de sincronização. O preflight `OPTIONS` chega ao runtime da Edge Function e fica bloqueado até o limite de tempo. Isso não é comportamento normal de preflight CORS e aponta prioritariamente para o caminho `OPTIONS`/inicialização do handler da função ativa. Não há evidência nesses registros de chamada à API do Mercado Livre durante essas tentativas.

Como referência, as fontes publicadas de `ml-status-104` (v2) e `ml-authorize-104` (v6) foram recuperadas. Ambas retornam imediatamente uma resposta simples para `OPTIONS`, antes de autenticação, leitura do corpo, acesso ao banco ou chamadas externas. Esse é o padrão mínimo a aplicar no executor, preservando os cabeçalhos CORS necessários ao frontend.

**Limitação e próximo passo:** `get_edge_function` continua retornando `index.ts` vazio especificamente para `ml-sync-orders-104` (v8), embora os metadados e o hash da fonte estejam disponíveis. As branches e árvores históricas inspecionadas não contêm o código do executor; não há artefatos do GitHub Actions no repositório. Portanto, não editar/substituir a função ativa às cegas. Recuperar o fonte original (backup/exportação/cópia local confiável), corrigir o tratamento `OPTIONS` com retorno imediato e então validar separadamente o `POST` em ambiente controlado.

Nenhuma função foi implantada, nenhum token foi renovado e nenhum pedido foi gravado nesta investigação.

### 11. Rechecagem dos logs e busca ampliada do fonte — 2026-12-15 17:59 UTC

Nova consulta somente leitura aos logs function_edge_logs, no intervalo de 2026-12-15 00:00 UTC a 17:59 UTC, filtrada pelo ID da função ativa:

- Foram encontrados cinco eventos.
- Todos foram requisições OPTIONS, todas com HTTP 546 e WORKER_RESOURCE_LIMIT.
- A primeira ocorrência desse recorte foi às 12:36:00 UTC e a última às 16:55:58 UTC.
- A duração média reportada foi de aproximadamente 140.651 ms.
- Não apareceu POST nem outro método nesse recorte. Isso confirma que as tentativas observadas continuam parando no preflight; não prova ausência de tentativas fora da janela consultada.

A busca do código foi ampliada para as onze branches atualmente listadas no repositório. O caminho convencional supabase/functions/ml-sync-orders-104/index.ts não existe em nenhuma delas; também não foi encontrado supabase/functions/ml-sync-orders/index.ts nas seis branches históricas adicionais verificadas. A recuperação via Supabase continua retornando o arquivo index.ts vazio para a versão ativa 8.

**Estado após a rechecagem:** o bloqueio do executor permanece. A correção segura continua dependendo do fonte original ou de uma cópia confiável. Não criar um substituto por suposição, não implantar, não renovar tokens e não gravar pedidos. A branch main continua sem alterações.
### 12. Auditoria dos logs de runtime e busca global complementar — 2026-12-15

Foi feita uma consulta adicional aos logs `function_logs` do dia 2026-12-15, em modo somente leitura. Para a função `ml-sync-orders-104`, os eventos correlacionados mostram inicializações rápidas do runtime (boot reportado em aproximadamente 17–25 ms) seguidas de encerramentos (`shutdown`), sem mensagem de aplicação do executor. Isso é compatível com o padrão já observado de execução que não conclui o preflight; os logs, isoladamente, não revelam qual instrução do código está bloqueando.

Também foi realizada busca global no GitHub conectado pelo identificador exato `ml-sync-orders-104` e por combinações de termos de integração. Não foi encontrado código correspondente ao executor deste repositório. Resultados de outros repositórios/projetos foram descartados por não haver evidência de vínculo com este sistema.

**Limite de conclusão:** não foi recuperado o fonte original, nem identificado um backup/artefato confiável. A hipótese operacional continua sendo travamento no caminho de inicialização/OPTIONS da versão ativa 8, mas a linha exata responsável só poderá ser determinada com o código publicado ou logs internos mais detalhados.

**Segurança e escopo:** não houve leitura de valores de tokens, renovação, nova autorização, implantação ou gravação de pedidos. A investigação continua limitada à empresa 104; `main` permanece inalterada.

### 13. Rechecagem das fontes em nuvem e situação do Vercel — 2026-12-15

Nova conferência somente leitura:

- GitHub: a branch `feat/ml-buying-sync-draft` continua existente. Os arquivos `supabase/functions/ml-sync-preview/index.ts` e `supabase/functions/ml-callback/index.ts` foram recuperados do próprio branch; são código de preparação e continuam não implantados.
- Supabase: `ml-sync-orders-104` permanece ACTIVE, versão 8, com `verify_jwt=true`. O metadado expõe `source_sha256=985db298f6e00b1f532f98d54c9e6052d03b6c0e63d822b97c484f5b64164678`, mas a leitura da função continua retornando `files: [{ name: "index.ts", content: "" }]`. O projeto não lista branches de desenvolvimento Supabase neste momento.
- O hash de fonte e o estado ACTIVE confirmam que existe uma versão implantada registrada, mas não permitem reconstruir o conteúdo TypeScript. Não tentar decodificar ou substituir a função com base apenas no hash.
- Vercel: a integração Vercel ainda aparece como não instalada/conectada no ambiente de ferramentas desta conversa. Por isso, não foi possível consultar projetos, deployments, domínios ou associar o endereço de teste `controle-financeiro-compras-9vho.vercel.app` a um commit/branch. O endereço continua sendo tratado como URL de teste informada pelo usuário, sem afirmar qual código está publicado.
- A busca por `vercel.json` e `supabase/config.toml` na raiz da branch não encontrou esses arquivos nos caminhos consultados; isso, por si só, não identifica a configuração de deploy nem substitui a inspeção do projeto Vercel.

**Próxima etapa de recuperação:** conectar a integração Vercel já sugerida para esta conta e consultar o deployment associado ao domínio de teste. Em paralelo, a fonte do executor deve ser recuperada do histórico/artefato de deploy do Supabase, se disponível no painel/conta, ou de uma cópia confiável. Até lá, manter a função ativa intacta.

Nenhum deploy, refresh de token, OAuth, escrita em pedidos ou alteração de `main` foi realizado nesta rechecagem.


### 14. Auditoria adicional de histórico, artefatos e estado do projeto — 2026-12-15 18:25 UTC

Foi ampliada a busca para fontes de nuvem e histórico do próprio repositório:

- GitHub Actions: a API retornou zero execuções de workflow e zero artefatos disponíveis. A pasta `.github/workflows` não existe na branch consultada.
- Histórico por caminho: a consulta de commits para `supabase/functions/ml-sync-orders-104/index.ts` retornou lista vazia. Não há registro de commit desse caminho no histórico acessível do repositório.
- Releases: a consulta retornou zero releases publicados.
- Branches GitHub: foram listadas 11 branches; a branch de trabalho segue separada da `main`.
- Diretório `supabase/functions` na branch de trabalho: contém somente `ml-callback` e `ml-sync-preview`; não contém o executor original.
- Supabase: projeto `conciliacao-conta-simples` está `ACTIVE_HEALTHY`; não há branches de desenvolvimento Supabase. A função `ml-sync-orders-104` segue ACTIVE v8, `verify_jwt=true`, com hash de fonte registrado, mas o conteúdo retornado de `index.ts` continua vazio.
- Logs: consulta adicional entre 17:30 e 18:25 UTC não retornou novos eventos correlacionados à função. Isso significa apenas que não houve evento correspondente nesse recorte, não que a função tenha sido corrigida ou chamada com sucesso.
- Vercel: a consulta ao diretório de integrações informa que o plugin Vercel está disponível, porém `installed=false`. A sugestão anterior permanece registrada; não foi repetida. Sem a conexão, não há acesso aos deployments privados do projeto para relacionar o domínio ao commit publicado.

**Conclusão desta rodada:** os caminhos GitHub Actions, histórico Git por caminho, releases e branches Supabase não forneceram uma cópia do executor. O bloqueio continua sendo a fonte original da função ativa e a identificação verificável do deployment Vercel. Não há justificativa técnica para substituir o executor às cegas.

Nenhuma alteração no banco, função publicada, token, pedido, deployment ou branch `main` foi realizada. A documentação foi atualizada apenas nesta branch de trabalho.

### 10. Auditoria das rotinas de lançamento e schema ativo — 2026-12-15

Consulta somente leitura ao schema de produção e às definições das RPCs criar_lancamento_compra e atualizar_lancamento_compra.

**Schema ativo de compras_ml:**
- Campos obrigatórios sem default confirmados: empresa_id (UUID), nro_requisicao (integer), data_compra (timestamptz) e valor_operacao_cartao (numeric).
- Os demais campos NOT NULL consultados possuem defaults ativos, incluindo valor_nf_total, frete, desconto, despesas, IPI, status_conferencia, status_erp, cartao, status_entrega, contadores e flags.
- Campos ML disponíveis incluem ml_order_id, ml_pack_id, ml_status, ml_status_detail, ml_buying_mode, ml_currency_id, ml_buyer_id, ml_seller_id, ml_shipping_id, ml_tags, ml_paid_amount, ml_date_closed, ml_last_updated, ml_resumo_financeiro, ml_coupon_amount, ml_discount_amount e ml_coupon_id.

**Comportamento crítico das RPCs:**
- A RPC criar_lancamento_compra faz upsert lógico por (empresa_id, ml_order_id): se encontrar o pedido, atualiza campos operacionais do lançamento existente; se não encontrar, insere.
- A rotina exige nro_requisicao, data_compra, valor_operacao_cartao e empresa. Ela não é uma simples rotina neutra de ingestão de dados ML.
- Quando p_cartao=true, a RPC tenta associar automaticamente uma linha da tabela transacoes à compra por empresa, dia e valor aproximado. Quando p_cartao=false, pode remover associação anterior da transação vinculada à compra.
- A rotina também define/atualiza campos operacionais como status ERP, cartão, OC, observação e dados de auditoria. Portanto, chamá-la automaticamente sem decisão de negócio pode alterar conciliação financeira e lançamentos existentes.
- Foram encontradas várias sobrecargas históricas/ativas de criar_lancamento_compra e atualizar_lancamento_compra; a assinatura e os argumentos exatos precisam ser fixados antes de qualquer chamada.

**Decisão técnica:** não usar essas RPCs como mecanismo automático de sincronização ML até que as regras de nro_requisicao, valor_operacao_cartao, cartao, associação com transacoes e atualização de registros existentes sejam aprovadas. O executor deverá separar ingestão técnica de pedido ML de conciliação/lançamento financeiro, preservando os registros existentes. Não executar gravações nesta etapa.

**Vercel:** em 2026-12-15, o diretório de integrações desta sessão ainda informa o conector Vercel como não instalado, embora o usuário tenha informado que liberou a conexão. A URL pública de teste previamente informada não pôde ser inspecionada pelo navegador disponível. Não presumir qual commit está publicado nem iniciar deploy pela Vercel sem acesso confirmado ao projeto/deployment.

### 15. Auditoria complementar de produção e endurecimento da prévia — 2026-12-16

**Schema, constraints e integridade:**
- O projeto Supabase segue ACTIVE_HEALTHY e a função ml-sync-orders-104 segue ACTIVE v8 com verify_jwt=true; o arquivo de origem retornado pelo endpoint de leitura continua vazio.
- A tabela compras_ml possui PK em id e índice único parcial ux_compras_ml_order em (empresa_id, ml_order_id) quando ml_order_id não é nulo. O índice é adequado para idempotência por empresa/pedido, mas não substitui o tratamento de conflito na rotina de gravação.
- Constraints de negócio limitam nro_requisicao e nro_oc a inteiros não negativos até 9.999.999, valor_operacao_cartao não negativo e status_conferencia a AGUARDANDO, AGUARDANDO_NF, CONCILIADO, DIVERGENCIA, ESTORNADO, ENTREGUE ou PENDENCIA.
- A empresa 104 permanece com oito registros em compras_ml, todos com ml_order_id; a janela histórica registrada no plano continua sendo 01/10/2026 até 01/11/2026.

**Efeitos colaterais identificados:**
- compras_ml possui gatilhos de auditoria, atualização de updated_at, recálculo da conferência e sincronização de lançamentos de NF quando valor_operacao_cartao é inserido/alterado.
- O recálculo usa valor_operacao_cartao contra o total de notas, atualiza valor_nf_total, status_conferencia e observações, replica observações nas notas e atualiza campos fiscais em transacoes associadas.
- Portanto, preencher valor_operacao_cartao com paid_amount durante uma ingestão técnica pode disparar mudanças contábeis e fiscais. Esse campo não pode ser tratado como simples espelho do payload ML sem aprovação explícita da regra.
- As RPCs criar_lancamento_compra e atualizar_lancamento_compra são SECURITY DEFINER, têm múltiplas sobrecargas e podem também associar/desassociar transacoes. Não serão chamadas pelo sincronizador técnico.

**Credencial da empresa 104:**
- Consulta de metadados (sem ler ou revelar access_token/refresh_token) confirma ml_user_id=1496370419 e expires_at=2026-12-15 22:42:35.682 UTC. Na data desta auditoria, o token está expirado.
- Não houve refresh nem OAuth. A integração não pode consultar pedidos reais até que uma nova autorização seja iniciada e concluída com a conta compradora correta; o callback publicado ainda não recebeu o endurecimento que está no branch.
- Há states OAuth antigos expirados e states recentes usados; nenhum state foi alterado nesta consulta.

**Mercado Livre API:**
- A documentação oficial consultada confirma GET /orders/search?buyer={BUYER_ID}, filtros order.date_created.from/to, paginação limit/offset e o uso de buyer para consultar compras da conta.
- A documentação informa que os filtros de data podem descartar minutos/segundos na seleção. Por isso, a prévia mantém o filtro local final do intervalo semiaberto [from,to), além dos filtros enviados à API.
- A prévia recebeu proteção adicional: rejeita a resposta inteira se algum pedido retornado não pertencer ao buyer 1496370419, ou se algum registro vier sem id/data_created válidos. Assim, registros inconsistentes não são silenciosamente classificados nem apresentados como elegíveis.
- Essa mudança está somente na branch e não foi implantada ou executada contra a API real.

**Vercel e estado do frontend:**
- Em 2026-12-16, a busca de integrações retornou Vercel com installed=false e não existem ferramentas Vercel disponíveis nesta sessão. A liberação informada pelo usuário não se refletiu no estado de conexão acessível ao agente; não foi possível listar projeto, domínio, deployment ou commit.
- A URL pública anteriormente informada também não pôde ser aberta pela ferramenta de navegação. Não associar a URL a um deployment ou commit por inferência.
- A branch de trabalho continua sem um chamador de produção comprovado. O frontend publicado ainda precisa ser identificado para corrigir o tratamento de erro e apontar para o contrato certo do executor.

**Bloqueios para concluir a sincronização gravável:**
1. Token expirado; falta nova autorização OAuth com confirmação da conta 1496370419. Não iniciar sem autorização explícita.
2. Não há regra aprovada para nro_requisicao nem para valor_operacao_cartao. Não usar zero nem assumir paid_amount, pois esse campo dispara rotinas de conciliação e NF.
3. A fonte original da função ativa ml-sync-orders-104 continua indisponível; não substituir a função ativa por código presumido.
4. Vercel ainda não está acessível nesta sessão e o frontend efetivamente publicado não foi identificado.
5. O código em branch ainda não passou por deno check/build/testes nem por teste integrado.

**Decisão desta rodada:** a prévia foi endurecida no GitHub, mas não houve deploy, alteração de schema, alteração de dados de compras, refresh, OAuth, importação ou mudança na main. A função de produção permanece intacta. A implantação do executor só deve ocorrer depois de resolver os bloqueios acima e validar o comportamento completo.
