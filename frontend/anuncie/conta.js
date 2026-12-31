/*
 * Conta do anunciante (padrão de login dos apps Broo: e-mail + senha, sem link mágico).
 * O Supabase Auth guarda a senha; este arquivo nunca a grava nem a registra.
 * A URL e a chave publicável vêm de /ads/config (variáveis do Netlify).
 *
 * window.BrooConta:
 *   entrar(email, senha)   -> "ok" | mensagem de erro
 *   sair()
 *   esqueci(email)         -> mensagem neutra (nunca diz se a conta existe)
 *   novaSenha(senha)       -> null (deu certo) | mensagem de erro
 *   minhaConta()           -> dados do painel | null (sem sessão)
 *   sessao()               -> sessão atual | null
 *   aoRecuperar(fn)        -> chama fn quando o link de "Esqueci minha senha" abre a página
 *   olhos(raiz)            -> liga os botões de mostrar/esconder senha e o aviso de Caps Lock
 */
(function () {
  "use strict";

  var MSG = {
    incorreto: "E-mail ou senha incorretos.",
    limite: "Muitas tentativas. Espere alguns minutos.",
    semConexao: "Sem conexão. Tente de novo.",
    falha: "Não foi possível concluir agora. Tente de novo em instantes.",
    linkEnviado: "Se o e-mail estiver cadastrado, chega um link em instantes."
  };
  var EMAIL_VALIDO = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+$/;

  var clientePromessa = null;
  function cliente() {
    if (clientePromessa) return clientePromessa;
    clientePromessa = fetch("/ads/config", { cache: "no-store" })
      .then(function (r) { return r.json(); })
      .then(function (c) {
        if (!c || !c.url || !c.chave || !window.supabase) throw new Error("config");
        return window.supabase.createClient(c.url, c.chave, {
          auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, storageKey: "myeggs-anunciante" }
        });
      });
    clientePromessa.catch(function () { clientePromessa = null; });
    return clientePromessa;
  }

  function semConexao(e) {
    return (typeof navigator !== "undefined" && navigator.onLine === false) ||
      (e && (e.name === "AuthRetryableFetchError" || e.status === 0));
  }
  function ehLimite(e) {
    return e && (e.status === 429 || e.code === "over_request_rate_limit" || /rate limit/i.test(e.message || ""));
  }

  function entrar(emailBruto, senha) {
    var email = String(emailBruto || "").trim().toLowerCase();
    if (!EMAIL_VALIDO.test(email) || !senha) return Promise.resolve(MSG.incorreto);
    return cliente().then(function (sb) {
      return sb.auth.signInWithPassword({ email: email, password: senha });
    }).then(function (r) {
      if (!r.error) return "ok";
      if (ehLimite(r.error)) return MSG.limite;
      if (semConexao(r.error)) return MSG.semConexao;
      if (r.error.status === 400 || r.error.code === "invalid_credentials") return MSG.incorreto;
      return MSG.falha;
    }).catch(function () { return semConexao() ? MSG.semConexao : MSG.falha; });
  }

  function sair() {
    return cliente().then(function (sb) { return sb.auth.signOut({ scope: "local" }); }).catch(function () {});
  }

  function esqueci(emailBruto) {
    var email = String(emailBruto || "").trim().toLowerCase();
    return cliente().then(function (sb) {
      return sb.auth.resetPasswordForEmail(email, { redirectTo: location.origin + "/anuncie/painel/nova-senha/" });
    }).then(function (r) {
      if (r && r.error && ehLimite(r.error)) return MSG.limite;
      if (r && r.error && semConexao(r.error)) return MSG.semConexao;
      return MSG.linkEnviado; // qualquer outra resposta fica neutra
    }).catch(function () { return semConexao() ? MSG.semConexao : MSG.falha; });
  }

  function novaSenha(senha) {
    if (!senha || senha.length < 8) return Promise.resolve("Use pelo menos 8 caracteres.");
    return cliente().then(function (sb) {
      return sb.auth.updateUser({ password: senha });
    }).then(function (r) {
      if (!r.error) return null;
      if (r.error.code === "same_password") return "A senha nova precisa ser diferente da atual.";
      if (r.error.code === "weak_password") return "Essa senha é fraca. Use letras e números, com pelo menos 8 caracteres.";
      if (r.error.status === 401 || r.error.code === "session_not_found" || r.error.code === "bad_jwt") return "Esse link expirou. Peça outro.";
      if (ehLimite(r.error)) return MSG.limite;
      return MSG.falha;
    }).catch(function () { return semConexao() ? MSG.semConexao : MSG.falha; });
  }

  function sessao() {
    return cliente().then(function (sb) { return sb.auth.getSession(); })
      .then(function (r) { return (r && r.data && r.data.session) || null; })
      .catch(function () { return null; });
  }

  function minhaConta() {
    return cliente().then(function (sb) {
      return sb.rpc("ads_minha_conta").then(function (r) {
        if (r.error) throw r.error;
        return r.data;
      });
    });
  }

  function aoRecuperar(fn) {
    cliente().then(function (sb) {
      sb.auth.onAuthStateChange(function (evento) { if (evento === "PASSWORD_RECOVERY") fn(); });
    }).catch(function () {});
  }

  /** Botões de olho (data-olho="id-do-campo") e aviso de Caps Lock (#caps). */
  function olhos(raiz) {
    (raiz || document).querySelectorAll("[data-olho]").forEach(function (b) {
      var campo = document.getElementById(b.getAttribute("data-olho"));
      if (!campo) return;
      b.addEventListener("mousedown", function (e) { e.preventDefault(); }); // não tira o foco do campo
      b.addEventListener("click", function () {
        var mostrar = campo.type === "password";
        campo.type = mostrar ? "text" : "password";
        b.setAttribute("aria-pressed", mostrar ? "true" : "false");
        b.setAttribute("aria-label", mostrar ? "Esconder senha" : "Mostrar senha");
      });
      var caps = document.getElementById("caps");
      if (caps) {
        campo.addEventListener("keyup", function (e) {
          if (e.getModifierState) caps.hidden = !e.getModifierState("CapsLock");
        });
        campo.addEventListener("blur", function () { caps.hidden = true; });
      }
    });
  }

  window.BrooConta = {
    MSG: MSG,
    EMAIL_VALIDO: EMAIL_VALIDO,
    entrar: entrar,
    sair: sair,
    esqueci: esqueci,
    novaSenha: novaSenha,
    sessao: sessao,
    minhaConta: minhaConta,
    aoRecuperar: aoRecuperar,
    olhos: olhos
  };
})();
