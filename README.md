# jatevo2API

Jatevo Playground 的 OpenAI-compatible Cloudflare Worker。

## API

- `GET /v1/models`：每次請求即時取得 playground 模型
- `POST /v1/chat/completions`
- 支援 SSE、非串流、system/developer 訊息
- 僅支援文字

## 部署

```bash
npx wrangler@latest login
npx wrangler@latest secret put API_KEY
npm test
npm run deploy
```

`API_KEY` 可選；不設定即公開存取。

## 呼叫

```bash
curl https://<worker>/v1/models

curl https://<worker>/v1/chat/completions \
  -H "Authorization: Bearer <API_KEY>" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "<MODEL_ID>",
    "messages": [{"role": "user", "content": "你好"}],
    "stream": false
  }'
```

OpenAI Base URL：`https://<worker>/v1`

非 Jatevo 官方專案；上游可能改版或限流。
