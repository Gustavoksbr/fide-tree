# FIDE Tree ♞

Um "OpeningTree" para partidas **de tabuleiro valendo rating FIDE**: você digita o FIDE ID, o site procura os torneios do jogador no **chess-results.com**, baixa os PGNs que estiverem publicados e monta a árvore de aberturas.

Feito só com HTML, CSS e JavaScript, sem framework e sem build.

## Como rodar (local, 1 comando)

Precisa de Node 18 ou mais novo.

```bash
node proxy/server.mjs
# abra http://localhost:8787
```

O `server.mjs` serve o site **e** o proxy do chess-results na mesma porta. Não tem dependências para instalar. No Windows, dois cliques em `iniciar-servidor.bat` fazem o mesmo e já abrem o site.

## Publicar na Vercel

O repositório já vem pronto para a Vercel:

- os arquivos estáticos (`index.html`, `css/`, `js/`, `assets/`) são servidos direto;
- `api/[...route].js` expõe o proxy (`proxy/worker.js`) em `/api/*` como Vercel Function, com cache de 6 h na CDN;
- `vercel.json` dá até 300 s por requisição, porque torneios grandes do Lichess demoram.

Basta importar o repositório na Vercel, sem build command. Cada push na `main` publica de novo.

## Por que existe um proxy?

O navegador não consegue ler o chess-results.com diretamente:

1. O site não manda cabeçalhos CORS, então o `fetch` do navegador é bloqueado.
2. As buscas são formulários ASP.NET: precisam de `__VIEWSTATE`, `__EVENTVALIDATION` e cookie de sessão, e redirecionam para `s1/s2/s3.chess-results.com`.

O arquivo `proxy/worker.js` (JS puro) faz esse fluxo e devolve JSON com CORS liberado. Ele roda igual em dois lugares:

- **Node**: através do `proxy/server.mjs` (acima).
- **Cloudflare Workers** (grátis): para publicar o site em qualquer hospedagem estática (GitHub Pages, Netlify…).
  ```bash
  cd proxy
  npx wrangler deploy        # usa wrangler.toml
  ```
  Ou crie um Worker no painel da Cloudflare e cole o conteúdo de `worker.js`.
  Depois, na aba **Dados** do site, cole a URL do Worker (`https://fide-tree-proxy.SEU-USUARIO.workers.dev`).

## Fontes de partidas

| Fonte | O que traz | Como |
|---|---|---|
| **chess-results.com** | Torneios de qualquer tamanho, inclusive abertos regionais | Busca por FIDE ID e por nome, ficha do jogador e PGN de cada rodada |
| **Transmissões do Lichess** | Eventos transmitidos ao vivo (Candidatos, Olimpíada, campeonatos nacionais, muitos abertos fortes) | `/api/broadcast/search?q=sobrenome` acha os torneios candidatos (a página HTML `lichess.org/fide/{id}` fica atrás de um desafio da Cloudflare para servidores, então é só plano B). `/broadcast/{tourId}/players/{fideId}` confirma e lista as partidas. `/api/study/{round}/{game}.pgn` dá o PGN, com `WhiteFideId`/`BlackFideId` |
| **PGN por URL** | Qualquer arquivo .pgn público (site do organizador, federação, TWIC descompactado) | Aba **Dados** → "Importar PGN de uma URL" |
| **PGN manual** | Arquivo ou texto colado | Aba **Dados** |

- **Partidas repetidas** entre fontes (ex.: Olimpíada no chess-results e no Lichess) são unificadas. A comparação usa mês, sobrenomes e os 24 primeiros lances.
- **Eventos online** (Titled Tuesday, Esports World Cup, chess.com…) e **Freestyle/960** são pulados por padrão (opção "pular online"). Partidas com `[Variant]` diferente de standard ou com `[FEN]` inicial sempre ficam de fora, porque estragariam a árvore.
- **Fontes avaliadas e descartadas:**
  - `ratings.fide.com/view_games.phtml` hoje redireciona para a página inicial da FIDE, sem partidas;
  - chessgames.com, 365chess e o banco OTB do chess.com não têm API e proíbem raspagem;
  - o TWIC só publica arquivos .zip semanais (dá para usar o PGN descompactado pela importação por URL).

## O que o teste com dados reais ensinou

- **Balanceamento do chess-results:** às vezes o POST do formulário volta como redirect para outro servidor (`S1`/`S2`/`S3`) e a busca se perde. O proxy refaz o fluxo no servidor indicado.
- **Layout real da busca de jogador:** as colunas são `Name | ID | FideID | Club/City | FED | Tournament | End-Date | Rk. | Rd.`, e o link para a ficha (`snr`) fica no nome do jogador. O parser lê pelo cabeçalho.
- **Torneios de teste:** jogadores famosos aparecem em centenas de torneios de teste de árbitros e organizadores ("Prueba", "Test Team…", seminários do Swiss-Manager) e com datas impossíveis. Esses são marcados com ⊘ e não são conferidos. Dá para conferir um a um, se quiser.
- **Lichess:**
  - o ritmo informado pela partida é "standard" quando o organizador não preenche o ritmo do torneio, então vale o ritmo do torneio;
  - eventos online são detectados pelo nome (`CCT_`, Division, Titled Tuesday…) e pelo `[Site "Chess.com"]`;
  - em transmissões antigas, nem todas as partidas estão ligadas ao FIDE ID, e a Grand Swiss 2023 do Hikaru, por exemplo, veio com só 1 partida.
- **Tempo:** a primeira busca de um jogador com centenas de torneios leva dezenas de minutos (pausa de 0,6 s entre requisições). Dá para parar no meio, porque o que foi conferido fica no cache. Depois é só clicar em **Conferir os não verificados**, na aba Torneios.
- **Rodar o servidor atrás de um proxy corporativo:** use `NODE_USE_ENV_PROXY=1 node proxy/server.mjs` (Node 22+).

## Como a busca funciona

1. **Dados do jogador**: nome, federação, título e ratings vêm da lista FIDE pela API pública do Lichess (`/api/fide/player/{id}`).
2. **Torneios por FIDE ID**: `SpielerSuche.aspx` (busca de jogador) com o campo *Fide-ID*.
3. **Torneios pelo nome**: muitos organizadores cadastram o jogador **sem FIDE ID** (campo em branco, rating 0). Esses torneios não aparecem na busca por ID. Por isso o site busca também pelo sobrenome e aceita só os resultados cujo nome bate com o seu (e descarta linhas com outro FIDE ID). Esses torneios aparecem com a marca **via nome**. Desmarque se for um homônimo.
4. **Busca rápida**: `PartieSuche.aspx` com o *FIDE-ID* e depois *Download as PGN-File*, que traz de uma vez as partidas ligadas ao seu ID.
5. **Conferência pela ficha do jogador** (`tnrX.aspx?art=9&snr=N`), torneio por torneio:
   - a ficha traz, para cada rodada, o adversário, **a cor e o resultado oficiais** e o link de PGN daquela partida (`PartieSuche.aspx?art=36&id=…`);
   - as partidas que faltam são baixadas uma a uma por esse link;
   - se o PGN discordar da ficha (por exemplo, o `[Result]` digitado errado pelo organizador), **vale a ficha**. A partida aparece marcada com ✎ e mostra o que o PGN dizia;
   - se o nº inicial não for conhecido, ele é achado pelo nome na lista de participantes;
   - em torneios antigos o chess-results esconde os links atrás de um botão ("shown after clicking the following button"), e o proxy aperta esse botão automaticamente;
   - se a ficha não tiver nenhum link, ainda tenta o banco de partidas pelo número do torneio + FIDE ID ou nome (tentativa e erro).
6. **Ritmo e rating**: a página de detalhes do torneio informa "Time control (Standard/Rapid/Blitz)" e "Rating calculation". Na aba **Torneios** dá para corrigir à mão.

O proxy faz as requisições uma de cada vez e guarda as respostas em cache (6 h). O navegador também guarda o que já foi conferido (IndexedDB).

> Se você já tinha usado a versão anterior, clique em **Atualizar do chess-results** (ou apague o cache na aba Dados) para refazer a busca com a conferência nova.

## Funcionalidades (no estilo do OpeningTree)

- Tabuleiro com clique e arrastar, setas dos lances mais jogados (a cor indica o desempenho) e destaque do lance hover.
- **Lances**: para cada lance na posição atual mostra o número de jogos, a barra V/E/D, a porcentagem de pontos, a média dos adversários e a data do último jogo. Dá para ordenar por qualquer coluna.
- **Partidas**: lista as partidas que passaram pela posição. Ao clicar, a partida carrega no tabuleiro, com link para analisar no Lichess e para baixar o PGN.
- **Relatório**: pontuação, performance aproximada, gráfico do Elo registrado nas partidas, resultados por cor, por ritmo e por ano, aberturas mais jogadas e adversários frequentes.
- **Torneios**: mostra quais torneios têm PGN, permite re-tentar, escolher quais torneios entram no filtro e corrigir o ritmo.
- **Filtros**: cor, ritmo (clássico, rápido ou blitz), período, faixa de Elo do adversário, profundidade e "só rating FIDE".
- **Dados**: importar PGN de outras fontes (arquivo ou colado), exportar PGN filtrado e apagar o cache.
- Nome da abertura (ECO) em cada posição. A base é a lichess-org/chess-openings, CC0.
- O link `http://localhost:8787/#2112450` abre direto o jogador com esse FIDE ID.

## Pesquisa: o que já existe e de onde veio o fluxo

- **[chess-fetch](https://github.com/Alexanderortizcuellar/chess-fetch)** (Rust, CLI): busca torneios, jogadores e partidas no chess-results e baixa os PGNs. Os nomes dos campos do formulário (`ctl00$P1$Txt_FideID`, `cb_SuchenPartie`, `cb_DownLoadPGN`…) e o fluxo em duas etapas, busca e depois download, vieram daqui.
- **[KulAndy/chess-scrappers](https://github.com/KulAndy/chess-scrappers)** (Python): baixa PGNs do chess-results via `PartieSuche.aspx` usando `txt_dbkey` (número do torneio). Tem também uma versão com Selenium que percorre jogadores pelo FIDE ID.
- **[chessResults](https://cran.r-project.org/package=chessResults)** (pacote R): lê informações de torneio, emparceiramentos e classificação, mas não baixa PGN.
- **[OpeningTree](https://github.com/openingtree/openingtree)** (React, open source): a referência da interface. Ele baixa PGN de qualquer fonte, aplica filtros e monta a árvore com estatísticas. Aqui a ideia é a mesma, mas a fonte é o chess-results e as partidas são de tabuleiro.

Até onde eu encontrei, nenhum desses junta as duas coisas, isto é, FIDE ID → chess-results → árvore de aberturas no navegador.

## Limitações honestas

- Só aparecem partidas que o organizador publicou no chess-results. Muitos torneios (talvez a maioria dos menores) não publicam PGN.
- O chess-results pode mudar o HTML ou limitar requisições. O proxy lê os nomes dos campos do próprio formulário (não usa nomes fixos), o que ajuda, mas pode precisar de ajuste.
- A cor do jogador em cada partida é identificada pelo nome (e pela tag FideId, quando existe). Se aparecer "sem cor identificada", preencha **Seu nome no PGN** na aba Dados.
- Torneios muito antigos (`archive.chess-results.com`) podem não estar no banco de partidas.
- Use com moderação e respeite os [termos do chess-results](https://chess-results.com/Impressum.aspx?lan=1).

## Estrutura

```
index.html          página (o sprite das peças está embutido)
css/style.css
js/app.js           estado, filtros, abas, busca, conferência pela ficha
js/board.js         tabuleiro (clique, arrastar, setas)
js/tree.js          construção da árvore de aberturas
js/pgn.js           parser de PGN e identificação do nome
js/api.js           proxy, API FIDE do Lichess, IndexedDB
js/vendor/chess.js  chess.js (BSD-2)
assets/openings.json  FEN → nome da abertura (lichess chess-openings, CC0)
proxy/worker.js     proxy (Cloudflare Worker / módulo Node): chess-results, Lichess, PGN por URL
proxy/server.mjs    servidor local: site + proxy
api/[...route].js   o mesmo proxy como Vercel Function
iniciar-servidor.bat  atalho para Windows: sobe o servidor e abre o site
```
