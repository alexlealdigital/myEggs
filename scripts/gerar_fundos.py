"""
Broo Anúncios — gera a galeria de fundos dos anúncios por ramo, no OpenRouter.

Cada fundo é gerado UMA vez e usado por todos os anunciantes do mesmo ramo:
ninguém gera imagem na hora do cadastro, então anunciar não custa IA.

Uso (PowerShell, na pasta do myEggs):
    python scripts\\gerar_fundos.py custo      -> só mostra quantas faltam e o custo estimado
    python scripts\\gerar_fundos.py teste      -> gera 3 de amostra (pizzaria, pet, oficina)
    python scripts\\gerar_fundos.py            -> gera todas as que faltam
    python scripts\\gerar_fundos.py pizzaria   -> gera só as de um ramo
    python scripts\\gerar_fundos.py chave      -> confere a chave no OpenRouter (sem mostrar a chave)

Chave: variável de ambiente OPENROUTER_API_KEY do Windows (nunca é impressa).
Saída: privado/fundos/brutos/<ramo>-<n>.jpg (pasta fora do Git). O recorte e o
.webp que vão para o site ficam com o Claude do chat.
Só usa a biblioteca padrão do Python.
"""

import base64
import json
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

MODELO = "bytedance-seed/seedream-5-5"
URL = "https://openrouter.ai/api/v1/images"
CUSTO_ESTIMADO = 0.03  # US$ por imagem em 1K (o real sai no fim, pelo que o OpenRouter cobrar)
VARIACOES = 2

PASTA = Path(__file__).resolve().parent.parent / "privado" / "fundos" / "brutos"

ESTILO = (
    "STYLE: soft 3D clay illustration for a mobile game ad, matte clay texture, rounded chunky shapes, "
    "pastel but vivid colors, gentle studio lighting, soft shadows, clean and cheerful, high quality. "
    "COMPOSITION: wide 16:9 header image. The objects are grouped in the center and on the right side, "
    "large and easy to recognize even when small. The bottom-left corner is a calm, plain area of the background. "
    "Nothing important touches the edges. "
    "ABSOLUTELY NO text, no letters, no numbers, no logos, no brand names, no labels, no watermark, "
    "no people, no hands, no faces on objects, no frame, no border."
)

VARIACAO_2 = " Objects arranged differently from a typical layout, a different main object in front, slightly different background tone."

# ramo: (fundo, objetos). Os mesmos ids estão em frontend/anuncios.js (RAMOS).
RAMOS = {
    "pizzaria": ("warm tomato red and cream", "a whole pizza with melted cheese, a pizza slice being lifted, a pizza box, basil leaves, a small tomato"),
    "hamburgueria": ("mustard yellow and warm orange", "a tall juicy burger, french fries in a paper cone, a milkshake cup with straw, a small sauce bowl"),
    "lanches": ("sunny yellow and red", "a hot dog, golden fried pastel (Brazilian pastry), a coxinha, a soda cup with straw, a napkin"),
    "padaria": ("warm beige and soft brown", "a basket of French bread rolls, a croissant, a cheese bread (pão de queijo), a coffee cup, a baguette"),
    "doceria": ("soft pink and mint", "a layered cake slice, cupcakes, brigadeiros in paper cups, macarons, sprinkles"),
    "acai": ("deep purple and lilac", "an açaí bowl with banana, granola and strawberries, an ice cream cone, a popsicle, small berries"),
    "restaurante": ("fresh green and warm cream", "a plate of rice, beans, steak and salad (Brazilian lunch plate), a lunch box (marmita), fork and knife, a glass of juice"),
    "cafeteria": ("coffee brown and cream", "a latte cup with latte art, a coffee bean pile, a slice of cake, a croissant, a small coffee pot"),
    "japones": ("soft red and white", "a sushi platter with salmon nigiri and maki rolls, chopsticks, a soy sauce dish, a temaki cone"),
    "churrasco": ("ember orange and charcoal grey", "grilled meat skewers (espetinho), a small grill with glowing coals, grilled sausages, a bowl of farofa, a vinaigrette bowl"),
    "mercado": ("bright green and yellow", "a shopping cart full of groceries, a shopping basket, milk carton, bread, fruits, cans and boxes without labels"),
    "hortifruti": ("leaf green and orange", "a crate of fresh vegetables and fruits: tomatoes, lettuce, carrots, bananas, oranges, a watermelon slice"),
    "acougue": ("deep red and cream", "fresh cuts of raw beef steak on a wooden board, a sausage link, a butcher cleaver, a sprig of rosemary"),
    "pet": ("teal and warm yellow", "a food bowl with kibble, a bone toy, a ball, a small pet bed, paw prints, a leash"),
    "farmacia": ("clean mint green and white", "a green cross sign shape, a first aid kit, skincare bottles, a toothbrush and toothpaste tube without labels, bandages"),
    "oficina": ("steel blue and orange", "a wrench, a car tire, a socket set, a jack, an oil can without labels, a small cartoon car on a lift"),
    "lavajato": ("sky blue and aqua", "a shiny clean car with soap foam and bubbles, a bucket, a sponge, a spray nozzle with water splash"),
    "salao": ("lilac and rose gold", "a hair dryer, a round brush, scissors, nail polish bottles, a hand mirror, flowers"),
    "barbearia": ("navy blue and warm red", "a barber pole, a straight razor, scissors and comb, a shaving brush, a vintage barber chair"),
    "academia": ("energetic orange and dark grey", "dumbbells, a kettlebell, a water bottle, a jump rope, a yoga mat rolled up, sneakers"),
    "moda": ("coral pink and navy", "a shopping bag, a hanger with a t-shirt, sunglasses, a sneaker, a small handbag, a folded jeans"),
    "otica": ("soft blue and gold", "several stylish eyeglasses and sunglasses, an eyeglass case, a cleaning cloth, a small mirror"),
    "celular": ("electric blue and purple", "a smartphone with a blank screen, a phone case, earbuds, a charger cable, a small screwdriver, a power bank"),
    "papelaria": ("bright primary colors", "colored pencils in a cup, a notebook, a backpack, scissors, a ruler, sticky notes without text, a glue stick"),
    "construcao": ("safety yellow and brick red", "a stack of bricks, a paint bucket with roller, a hammer, a trowel, a hard hat, a tape measure"),
    "floricultura": ("blush pink and leaf green", "a colorful bouquet of roses and sunflowers, potted plants, a watering can, a small succulent"),
    "presentes": ("royal blue and orange", "gift boxes with ribbons, a shopping bag, a decorative candle, a small vase, stars and confetti"),
    "outro": ("warm yellow and soft blue", "a storefront awning, a shopping bag, a gift box, stars, a discount tag shape without text, confetti"),
}

TESTE = ["pizzaria-1", "pet-1", "oficina-1"]


def prompt(ramo: str, n: int) -> str:
    fundo, objetos = RAMOS[ramo]
    p = f"Cheerful header illustration for a local {ramo} business ad: {objetos}, on a soft {fundo} background."
    if n == 2:
        p += VARIACAO_2
    return p + " " + ESTILO


def todas():
    return [f"{r}-{n}" for r in RAMOS for n in range(1, VARIACOES + 1)]


def ler_chave() -> str:
    # tira espaços e aspas que às vezes vêm junto quando a variável é criada no Windows
    chave = os.environ.get("OPENROUTER_API_KEY", "").strip().strip('"').strip("'").strip()
    if not chave:
        raise SystemExit("Falta a variável OPENROUTER_API_KEY. Feche e abra o PowerShell depois de criá-la.")
    return chave


def conferir_chave(chave: str) -> None:
    print(f"Chave lida: começa com sk-or-? {'sim' if chave.startswith('sk-or-') else 'NÃO'} · {len(chave)} caracteres")
    pedido = urllib.request.Request("https://openrouter.ai/api/v1/key", headers={"Authorization": "Bearer " + chave})
    try:
        with urllib.request.urlopen(pedido, timeout=30) as r:
            d = json.loads(r.read()).get("data") or {}
        resto = d.get("limit_remaining")
        print("OpenRouter aceitou a chave.",
              f"Nome: {d.get('label') or '-'} · gasto: US$ {float(d.get('usage') or 0):.2f}",
              f"· limite restante: US$ {float(resto):.2f}" if resto is not None else "· sem limite definido")
    except urllib.error.HTTPError as e:
        raise SystemExit(f"OpenRouter recusou a chave ({e.code}). Crie uma nova em openrouter.ai/settings/keys "
                         "e grave de novo na variável OPENROUTER_API_KEY (sem aspas).")


def gerar(chave: str, ident: str) -> float:
    ramo, n = ident.rsplit("-", 1)
    corpo = json.dumps({
        "model": MODELO,
        "prompt": prompt(ramo, int(n)),
        "aspect_ratio": "16:9",
        "resolution": "1K",
        "output_format": "jpeg",
        "n": 1,
    }).encode()
    pedido = urllib.request.Request(URL, data=corpo, method="POST", headers={
        "Authorization": "Bearer " + chave,
        "Content-Type": "application/json",
        "HTTP-Referer": "https://myeggsgame.netlify.app",
        "X-Title": "myEggs - fundos de anuncio",
    })
    for tentativa in range(3):
        try:
            with urllib.request.urlopen(pedido, timeout=240) as r:
                j = json.loads(r.read())
            item = (j.get("data") or [{}])[0]
            if item.get("b64_json"):
                dados = base64.b64decode(item["b64_json"])
            elif item.get("url"):
                with urllib.request.urlopen(item["url"], timeout=120) as r2:
                    dados = r2.read()
            else:
                raise RuntimeError("resposta sem imagem")
            (PASTA / f"{ident}.jpg").write_bytes(dados)
            return float((j.get("usage") or {}).get("cost") or 0)
        except urllib.error.HTTPError as e:
            msg = e.read()[:300].decode("utf-8", "replace")
            if e.code in (401, 402, 403):
                raise SystemExit(f"OpenRouter recusou ({e.code}): {msg}")
            print(f"   erro {e.code}, tentando de novo... {msg}")
        except Exception as e:  # rede, timeout
            print(f"   falhou ({e}), tentando de novo...")
        time.sleep(4 * (tentativa + 1))
    print(f"   desisti de {ident}; rode de novo depois (ele pula as que já existem)")
    return 0.0


def main():
    arg = sys.argv[1] if len(sys.argv) > 1 else ""
    if arg == "chave":
        conferir_chave(ler_chave())
        return
    PASTA.mkdir(parents=True, exist_ok=True)
    if arg == "teste":
        lista = TESTE
    elif arg in RAMOS:
        lista = [f"{arg}-{n}" for n in range(1, VARIACOES + 1)]
    elif arg in ("", "custo"):
        lista = todas()
    else:
        raise SystemExit("Use: chave | custo | teste | <ramo> | (nada para todas). Ramos: " + ", ".join(RAMOS))

    faltam = [i for i in lista if not (PASTA / f"{i}.jpg").exists()]
    print(f"{len(faltam)} imagem(ns) para gerar, custo estimado US$ {len(faltam) * CUSTO_ESTIMADO:.2f}")
    if arg == "custo" or not faltam:
        return
    chave = ler_chave()
    conferir_chave(chave)

    total = 0.0
    for k, ident in enumerate(faltam, 1):
        print(f"[{k}/{len(faltam)}] {ident}")
        total += gerar(chave, ident)
    prontas = sorted(p.name for p in PASTA.glob("*.jpg"))
    print(f"Pronto. Custo cobrado: US$ {total:.2f}. {len(prontas)} fundo(s) em {PASTA}")


if __name__ == "__main__":
    main()
