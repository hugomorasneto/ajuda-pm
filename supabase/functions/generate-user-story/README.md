# generate-user-story (Supabase Edge Function)

## Contrato da Bancada

Instale a migração `20261212182854_story_generation_language.sql` e publique esta pasta completa antes do frontend. A operação autenticada aceita `schema_version: 2`, um `request_id` UUID, `output_language` igual a `pt-BR` ou `en` e `input` com o contexto, os requisitos e o ajuste. Use o exemplo em [bilingual.test.ts](bilingual.test.ts). O contrato plano v1 continua em português e preserva a identidade de tentativas anteriores.

Refinamentos usam o identificador e o `updated_at` exato da versão anterior. O servidor carrega a base autorizada e aceita ajustes de rascunho no título, na história e nos critérios de aceite. O idioma conhecido é obrigatório. Após timeout, repita o comando com o mesmo identificador. O histórico mostra a última edição autorizada, com a nota e o idioma registrados na geração.

Execute `pwsh -NoProfile -File scripts/test-free-quota-local.ps1` na raiz para testar SQL, Deno e PostgREST com Gemini simulado. Na reversão, restaure primeiro a interface anterior e mantenha a função compatível, a migração e os recibos de cota.

## Required environment variables

- `GEMINI_API_KEY`: API key for Google Gemini.
- `GEMINI_MODEL` define o modelo primário. O padrão da v2 é `gemini-3.1-flash-lite` e o da v1 é `gemini-flash-latest`. Uma configuração explícita do ambiente prevalece. A v2 solicita raciocínio médio apenas para `gemini-3.1-flash-lite`. Isso pode aumentar o tempo e o consumo de tokens. O esquema orienta o modelo a limitar os critérios aos fatos fornecidos. A pontuação estrutural não garante fidelidade semântica.
- `GEMINI_FALLBACK_MODELS` (optional): lista separada por vírgula para fallback.
  O contrato v2 só tenta outros modelos se houver alternativas configuradas.

## Local run

```bash
supabase functions serve generate-user-story
```

## Deploy

```bash
supabase functions deploy generate-user-story
```

## Auth behavior

- The function is intended for authenticated app users only.
- `verify_jwt` stays enabled in the repo config.
- Anonymous requests using only the public anon key must fail.
- For low-level local debugging only, you may temporarily serve with:

```bash
supabase functions serve generate-user-story --no-verify-jwt
```

## Set secrets

```bash
supabase secrets set GEMINI_API_KEY=YOUR_KEY
supabase secrets set GEMINI_MODEL=gemini-3.1-flash-lite
```
