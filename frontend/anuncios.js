/* =========================================================================
   Broo Anúncios — cartão de anúncio por cidade, para qualquer jogo.
   Sem dependências. Fala só com /ads/* (netlify/edge-functions/anuncios.ts).

   Uso no jogo:
     BrooAnuncios.configurar({ jogo: "myeggs" });
     BrooAnuncios.novaPartida();             // no "Jogar": conta a partida e já sorteia
     BrooAnuncios.mostrar(elementoDoCartao); // no fim da partida
     BrooAnuncios.intervalo(overlay, aoFechar) // 1x por partida, tela cheia (só com anunciante)

   Sem anunciante na cidade, mostra "Sua loja aqui" com link para /anuncie/.
   Se a rede falhar, o cartão simplesmente não aparece: o jogo nunca espera.
   ========================================================================= */
(function () {
  "use strict";

  var S = {
    jogo: "",
    base: "/ads",
    anuncie: "/anuncie/",
    nomeJogo: "",
    pedido: null,   // Promise da última partida
    ultimo: null,   // resposta da partida atual, quando já chegou
    vistos: {},     // exibição contada uma vez por partida
  };

  function pedir(contar) {
    var ctrl = typeof AbortController === "function" ? new AbortController() : null;
    var t = ctrl ? setTimeout(function () { ctrl.abort(); }, 5000) : 0;
    var url = S.base + "/anuncio?jogo=" + encodeURIComponent(S.jogo) + "&contar=" + (contar ? "1" : "0");
    return fetch(url, { cache: "no-store", signal: ctrl ? ctrl.signal : undefined })
      .then(function (r) { return r.ok ? r.json() : null; })
      .catch(function () { return null; })
      .then(function (j) { clearTimeout(t); return j; });
  }

  function el(tag, cls, texto) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (texto) e.textContent = texto;
    return e;
  }

  function contarVisto(id, chave) {
    if (!id || S.vistos[chave]) return;
    S.vistos[chave] = true;
    var url = S.base + "/visto?id=" + encodeURIComponent(id);
    try {
      if (navigator.sendBeacon && navigator.sendBeacon(url)) return;
    } catch (e) { /* segue para o fetch */ }
    fetch(url, { cache: "no-store", keepalive: true }).catch(function () {});
  }

  /*
   * Ramos com fundo ilustrado (galeria gerada uma vez: /anuncios/fundos/<ramo>-<n>.webp,
   * scripts/gerar_fundos.py). Sem a imagem, o fundo é o degradê do ramo com o emoji.
   */
  var RAMOS = [
    ["pizzaria", "Pizzaria", "🍕", "#FF8A6B", "#FFE3C2"],
    ["hamburgueria", "Hamburgueria", "🍔", "#FFB347", "#FFE9A8"],
    ["lanches", "Lanches e pastel", "🌭", "#FFC94D", "#FF8A6B"],
    ["padaria", "Padaria", "🥐", "#E8B98A", "#FFF0D9"],
    ["doceria", "Doces e bolos", "🧁", "#FFB3C8", "#C9F2E3"],
    ["acai", "Açaí e sorvete", "🍨", "#9B7BD8", "#E6DBFF"],
    ["restaurante", "Restaurante", "🍽️", "#8ED081", "#FFF3D6"],
    ["cafeteria", "Cafeteria", "☕", "#B98A6B", "#F7E6D4"],
    ["japones", "Japonês", "🍣", "#FF8C8C", "#FFF1EC"],
    ["churrasco", "Churrasco e espetinho", "🍖", "#FF9A5A", "#6E6A78"],
    ["mercado", "Mercado", "🛒", "#7BD389", "#FFE680"],
    ["hortifruti", "Hortifrúti", "🥦", "#8BD46E", "#FFC27A"],
    ["acougue", "Açougue", "🥩", "#E86A6A", "#FFEBDD"],
    ["pet", "Pet shop", "🐾", "#4FC6C0", "#FFE08A"],
    ["farmacia", "Farmácia", "🩹", "#7ED9B5", "#F2FFF9"],
    ["oficina", "Oficina", "🔧", "#6FA3D9", "#FFB36B"],
    ["lavajato", "Lava-jato", "🚗", "#7CC8F2", "#C9F5F0"],
    ["salao", "Salão e manicure", "💇", "#C9A8F0", "#F5D3C4"],
    ["barbearia", "Barbearia", "💈", "#5B6FB8", "#F08080"],
    ["academia", "Academia", "🏋️", "#FF9548", "#5E5A6B"],
    ["moda", "Roupas e calçados", "👕", "#FF8E9E", "#4D5B8C"],
    ["otica", "Ótica", "👓", "#8FB8F0", "#F5DFA0"],
    ["celular", "Celular e assistência", "📱", "#5C8DF5", "#B48CF5"],
    ["papelaria", "Papelaria", "✏️", "#FF6B6B", "#5BC0F5"],
    ["construcao", "Material de construção", "🧱", "#FFD34D", "#D9714E"],
    ["floricultura", "Floricultura", "💐", "#F7A8C0", "#9AD69A"],
    ["presentes", "Presentes e variedades", "🎁", "#5C7CF0", "#FFA65C"],
    ["outro", "Outro tipo de negócio", "⭐", "#FFD166", "#9CC9F5"],
  ];
  var VARIACOES = 2;
  var FUNDO_VALIDO = /^([a-z]{3,20})-([1-9])$/;

  function ramoDe(fundo) {
    var m = FUNDO_VALIDO.exec(String(fundo || ""));
    if (!m) return null;
    for (var i = 0; i < RAMOS.length; i++) if (RAMOS[i][0] === m[1]) return RAMOS[i];
    return null;
  }

  /** A arte do topo do cartão: a ilustração do ramo (ou o degradê com o emoji). */
  function arte(fundo, logoUrl, nome) {
    var r = ramoDe(fundo);
    if (!r) return null;
    var n = Number(FUNDO_VALIDO.exec(fundo)[2]);
    var box = el("span", "ad-arte");
    box.style.background = "linear-gradient(" + (n % 2 ? "135deg, " : "45deg, ") + r[3] + ", " + r[4] + ")";
    box.appendChild(el("span", "ad-emoji", r[2]));
    var img = el("img", "ad-fundo");
    img.alt = "";
    img.decoding = "async";
    img.onerror = function () { img.remove(); };
    img.src = "/anuncios/fundos/" + fundo + ".webp";
    box.appendChild(img);
    if (logoUrl) {
      var lg = el("img", "ad-logo");
      lg.src = logoUrl;
      lg.alt = nome || "";
      lg.width = 64; lg.height = 64;
      lg.decoding = "async";
      lg.onerror = function () { lg.remove(); };
      box.appendChild(lg);
    }
    return box;
  }

  /** Para onde o botão leva, e o texto dele. */
  var DESTINOS = {
    whatsapp: "Chamar no WhatsApp",
    instagram: "Ver no Instagram",
    facebook: "Ver no Facebook",
    site: "Visitar o site",
    mapa: "Como chegar"
  };
  function destinoDe(a) {
    if (DESTINOS[a.destino]) return a.destino;
    return a.whatsapp === false ? "site" : "whatsapp";
  }

  /** "Norte (Águas Claras)" -> "Águas Claras": o nome que as pessoas usam. */
  function bairroCurto(b) {
    var m = /\(([^)]+)\)\s*$/.exec(String(b || ""));
    return (m ? m[1] : String(b || "")).trim();
  }

  /**
   * Endereço curto, como as pessoas falam: "Brasília, Águas Claras" ou
   * "Rosário do Sul, Avenida Brasil". Toca e abre o Google Maps; ao lado,
   * o botão pequeno "Como chegar" (mesmo destino).
   */
  function enderecoCurto(a) {
    var lugar = a.endereco ? String(a.endereco).trim() : bairroCurto(a.bairro);
    var cidade = String(a.cidade || "").trim();
    if (!cidade && !lugar) return "";
    if (!lugar || lugar.toLowerCase() === cidade.toLowerCase()) return cidade;
    return cidade ? cidade + ", " + lugar : lugar;
  }
  function linhaMapa(a) {
    var curto = enderecoCurto(a);
    if (!curto) return null;
    var q = [a.endereco, bairroCurto(a.bairro), [a.cidade, a.uf].filter(Boolean).join(" - ")]
      .filter(Boolean).join(", ");
    var l = el("a", "ad-local");
    l.href = S.base + "/clique?id=" + encodeURIComponent(a.id) + "&ir=mapa&q=" + encodeURIComponent(q);
    l.target = "_blank";
    l.rel = "noopener sponsored";
    l.setAttribute("aria-label", "Ver no mapa: " + curto);
    var t = el("span", "ad-end");
    t.appendChild(el("span", "ad-pin", "📍"));
    t.appendChild(el("span", "ad-end-txt", curto));
    l.appendChild(t);
    l.appendChild(el("span", "ad-chegar", "Como chegar"));
    return l;
  }

  function linkPrincipal(a, cls) {
    var l = el("a", "ad-alvo" + (cls ? " " + cls : ""));
    l.href = S.base + "/clique?id=" + encodeURIComponent(a.id);
    l.target = "_blank";
    l.rel = "noopener sponsored"; // "sponsored" é a marcação de link pago para buscadores
    return l;
  }

  function cartaoAnuncio(a, cidade) {
    // o cartão tem dois toques: o anúncio (vai ao destino escolhido) e o endereço (vai ao mapa)
    var card = el("div", "ad-card");
    var topo = el("span", "ad-tag", a.local && cidade ? "Anúncio · perto de você" : "Anúncio");
    var cima = linkPrincipal(a, "ad-alvo--topo");

    var art = arte(a.fundo, a.imagem_url, a.anunciante);
    var t = el("span", "ad-txt");
    t.appendChild(el("span", "ad-loja", a.anunciante));
    t.appendChild(el("span", "ad-oferta", a.titulo));
    if (a.texto) t.appendChild(el("span", "ad-texto", a.texto));

    if (art) {
      card.classList.add("ad-card--arte");
      art.appendChild(topo);
      cima.appendChild(art);
      cima.appendChild(t);
    } else {
      cima.appendChild(topo);
      var corpo = el("span", "ad-body");
      if (a.imagem_url) {
        var img = el("img", "ad-img");
        img.src = a.imagem_url;
        img.alt = a.anunciante;
        img.width = 64; img.height = 64;
        img.loading = "lazy";
        img.decoding = "async";
        img.onerror = function () { img.remove(); };
        corpo.appendChild(img);
      }
      corpo.appendChild(t);
      cima.appendChild(corpo);
    }
    card.appendChild(cima);
    var mapa = linhaMapa(a);
    if (mapa) card.appendChild(mapa);
    return fimDoCartao(card, a);
  }

  function fimDoCartao(card, a) {
    var baixo = linkPrincipal(a, "ad-alvo--baixo");
    if (a.cupom) {
      var cupom = el("span", "ad-cupom");
      cupom.appendChild(el("small", "", "Cupom"));
      cupom.appendChild(el("strong", "", a.cupom));
      baixo.appendChild(cupom);
    }
    var d = destinoDe(a);
    baixo.appendChild(el("span", "ad-botao ad-botao--" + d, DESTINOS[d]));
    card.appendChild(baixo);
    return card;
  }

  function cartaoCasa(cidade) {
    var card = el("a", "ad-card ad-card--casa");
    card.href = S.anuncie;
    card.appendChild(el("span", "ad-tag", "Anuncie aqui"));
    var txt = el("span", "ad-txt");
    txt.appendChild(el("span", "ad-titulo", cidade ? "Sua loja aqui, em " + cidade : "Sua loja aqui"));
    txt.appendChild(el("span", "ad-texto",
      "Apareça para quem joga " + (S.nomeJogo || "este jogo") + " perto de você, com o seu cupom."));
    card.appendChild(txt);
    card.appendChild(el("span", "ad-botao", "Quero anunciar"));
    return card;
  }

  var partidaN = 0;

  /** Prévia do cartão (página de cadastro): não conta nada e o clique não sai da página. */
  function previa(a, cidade) {
    var card = cartaoAnuncio(Object.assign({ id: "previa", local: true }, a), cidade || "sua cidade");
    card.querySelectorAll("a").forEach(function (l) { l.removeAttribute("href"); l.removeAttribute("target"); });
    card.setAttribute("aria-label", "Prévia do anúncio");
    return card;
  }

  window.BrooAnuncios = {
    previa: previa,
    DESTINOS: DESTINOS,
    RAMOS: RAMOS.map(function (r) { return { id: r[0], nome: r[1], emoji: r[2] }; }),
    VARIACOES: VARIACOES,
    arte: arte,

    configurar: function (o) {
      o = o || {};
      if (o.jogo) S.jogo = String(o.jogo);
      if (o.base) S.base = String(o.base).replace(/\/+$/, "");
      if (o.anuncie) S.anuncie = String(o.anuncie);
      if (o.nomeJogo) S.nomeJogo = String(o.nomeJogo);
    },

    /** No "Jogar": conta a partida na cidade e já sorteia o anúncio do fim. */
    novaPartida: function () {
      if (!S.jogo) return null;
      partidaN++;
      var n = partidaN;
      S.ultimo = null;
      S.pedido = pedir(true);
      S.pedido.then(function (j) { if (n === partidaN) S.ultimo = j; });
      return S.pedido;
    },

    /**
     * Intervalo: o anúncio em tela cheia, com "Pular" depois de 3 segundos.
     * Só aparece com anunciante de verdade (o "Sua loja aqui" não interrompe
     * ninguém). Devolve true se mostrou; `aoFechar` roda quando a pessoa sai.
     */
    intervalo: function (alvo, aoFechar) {
      var j = S.ultimo;
      if (!alvo || !j || !j.anuncio || !j.anuncio.id) return false;
      var n = partidaN;
      alvo.innerHTML = "";
      var painel = el("div", "panel panel-intervalo");
      painel.appendChild(el("p", "intervalo-topo", j.anuncio.local && j.cidade ? "Anúncio perto de você" : "Anúncio"));
      painel.appendChild(cartaoAnuncio(j.anuncio, j.cidade || ""));
      var botao = el("button", "btn btn-pular", "Voltar ao jogo em 3");
      botao.type = "button";
      botao.disabled = true;
      painel.appendChild(botao);
      alvo.appendChild(painel);
      alvo.hidden = false;
      contarVisto(j.anuncio.id, n + ":i:" + j.anuncio.id);
      var falta = 3;
      var t = setInterval(function () {
        falta--;
        if (falta > 0) { botao.textContent = "Voltar ao jogo em " + falta; return; }
        clearInterval(t);
        botao.disabled = false;
        botao.textContent = "Voltar ao jogo";
        botao.focus();
      }, 1000);
      botao.addEventListener("click", function () {
        clearInterval(t);
        alvo.hidden = true;
        alvo.innerHTML = "";
        if (typeof aoFechar === "function") aoFechar();
      });
      return true;
    },

    /** No fim da partida: põe o cartão dentro de `alvo` (ou esconde, se não houver nada). */
    mostrar: function (alvo) {
      if (!alvo) return;
      var n = partidaN;
      alvo.hidden = true;
      alvo.innerHTML = "";
      var p = S.pedido || pedir(false);
      p.then(function (j) {
        if (n !== partidaN) return;               // já começou outra partida
        if (!j || j.ok === false && !j.anuncio) { alvo.hidden = true; return; }
        var cidade = j.cidade || "";
        alvo.innerHTML = "";
        if (j.anuncio && j.anuncio.id) {
          alvo.appendChild(cartaoAnuncio(j.anuncio, cidade));
          alvo.hidden = false;
          contarVisto(j.anuncio.id, n + ":" + j.anuncio.id);
        } else {
          alvo.appendChild(cartaoCasa(cidade));
          alvo.hidden = false;
        }
      });
    },
  };
})();
