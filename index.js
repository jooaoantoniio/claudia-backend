require("dotenv").config();

const crypto = require("crypto");
const express = require("express");
const { createClient } = require("@supabase/supabase-js");

const { SUPABASE_URL, SUPABASE_KEY } = process.env;
if (!SUPABASE_URL || !SUPABASE_KEY) {
  console.error("Defina SUPABASE_URL e SUPABASE_KEY no arquivo .env (veja .env.example).");
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

const app = express();
const PORTA = process.env.PORT || 3000;

app.use(express.json());

app.get("/health", (req, res) => {
  res.status(200).json({ servico: "financas-claudia", versao: "1.0.0" });
});

app.post("/lancamentos", async (req, res) => {
  const { user_id, conta_id, categoria_id, tipo, valor, data_lancamento, descricao } = req.body || {};

  // user_id é o UUID do usuário no Supabase Auth (coluna obrigatória).
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (typeof user_id !== "string" || !uuidRegex.test(user_id)) {
    return res.status(400).json({ erro: "user_id_invalido" });
  }

  // Aceita só número ou texto numérico (ex.: "89.05"); recusa booleano, array, objeto etc.
  const tipoAceito = typeof valor === "number" || (typeof valor === "string" && valor.trim() !== "");
  const valorNumerico = tipoAceito ? Number(valor) : NaN;

  if (!Number.isFinite(valorNumerico) || valorNumerico <= 0) {
    return res.status(400).json({ erro: "valor_invalido" });
  }

  if (tipo !== "entrada" && tipo !== "saida") {
    return res.status(400).json({ erro: "tipo_invalido" });
  }

  try {
    const { data, error } = await supabase
      .from("lancamentos")
      .insert({
        user_id,
        conta_id,
        categoria_id,
        tipo,
        valor: valorNumerico,
        data_lancamento,
        descricao,
      })
      .select("lancamento_id")
      .single();

    if (error) {
      console.error("Erro do Supabase ao inserir lançamento:", error);
      return res.status(500).json({ erro: error.message });
    }

    res.status(201).json({ lancamento_id: data.lancamento_id });
  } catch (err) {
    console.error("Falha ao falar com o Supabase:", err);
    res.status(500).json({ erro: err.message });
  }
});

// Compara o segredo em tempo constante; segredo não configurado recusa tudo.
function segredoValido(recebido) {
  const esperado = process.env.TALLY_SECRET;
  if (!esperado || typeof recebido !== "string") return false;
  const a = Buffer.from(recebido);
  const b = Buffer.from(esperado);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// "1.250,80" -> 1250.8 ; "89,9" -> 89.9 ; "300" -> 300. Retorna NaN se o formato for outro.
function converterValorBR(texto) {
  if (typeof texto !== "string") return NaN;
  const limpo = texto.trim();
  if (!/^(\d{1,3}(\.\d{3})+|\d+)(,\d{1,2})?$/.test(limpo)) return NaN;
  return Number(limpo.replace(/\./g, "").replace(",", "."));
}

// "05/05/2025" -> "2025-05-05". Retorna null se não for uma data real.
function converterDataBR(texto) {
  if (typeof texto !== "string") return null;
  const m = texto.trim().match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (!m) return null;
  const [, dia, mes, ano] = m;
  const d = new Date(Date.UTC(Number(ano), Number(mes) - 1, Number(dia)));
  if (d.getUTCFullYear() !== Number(ano) || d.getUTCMonth() !== Number(mes) - 1 || d.getUTCDate() !== Number(dia)) {
    return null;
  }
  return `${ano}-${mes}-${dia}`;
}

app.post("/webhooks/tally", async (req, res) => {
  // 1) Autenticação antes de qualquer acesso ao banco.
  if (!segredoValido(req.get("x-tally-secret"))) {
    return res.status(401).json({ erro: "nao_autorizado" });
  }

  const dados = (req.body && req.body.data) || {};
  const campos = dados.fields || {};
  const submissionId = dados.submissionId;

  if (typeof submissionId !== "string" || submissionId.trim() === "") {
    return res.status(400).json({ erro: "submissao_invalida" });
  }

  // 2) Conversões do formato brasileiro.
  const valor = converterValorBR(campos.valor);
  if (!Number.isFinite(valor) || valor <= 0) {
    return res.status(400).json({ erro: "valor_invalido" });
  }

  const dataLancamento = converterDataBR(campos.data);
  if (!dataLancamento) {
    return res.status(400).json({ erro: "data_invalida" });
  }

  try {
    // 3 e 4) Upsert atômico no índice único de submissao_tally.
    // Com ignoreDuplicates, o conflito vira "ON CONFLICT DO NOTHING":
    // nada é gravado e o select devolve lista vazia.
    const { data, error } = await supabase
      .from("lancamentos")
      .upsert(
        {
          tipo: "saida",
          valor,
          data_lancamento: dataLancamento,
          descricao: typeof campos.descricao === "string" ? campos.descricao : null,
          submissao_tally: submissionId,
        },
        { onConflict: "submissao_tally", ignoreDuplicates: true }
      )
      .select("lancamento_id");

    if (error) {
      console.error("Erro do Supabase no webhook do Tally:", error);
      return res.status(500).json({ erro: error.message });
    }

    // 5) Lista vazia = submissionId já existia.
    res.status(201).json({ duplicado: data.length === 0 });
  } catch (err) {
    console.error("Falha ao falar com o Supabase:", err);
    res.status(500).json({ erro: err.message });
  }
});

// JSON malformado no corpo: responde no mesmo formato da API em vez da página de erro do Express.
app.use((err, req, res, next) => {
  if (err.type === "entity.parse.failed") {
    return res.status(400).json({ erro: "valor_invalido" });
  }
  next(err);
});

app.listen(PORTA, () => {
  console.log(`financas-claudia ouvindo na porta ${PORTA}`);
});
