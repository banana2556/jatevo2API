import assert from "node:assert/strict";
import test from "node:test";
import worker, { parsePlaygroundModels } from "../src/index.js";

test("OpenAI-compatible non-stream and stream responses", async (t) => {
  const originalFetch = globalThis.fetch;
  let playgroundFetches = 0;
  t.after(() => { globalThis.fetch = originalFetch; });

  const chunks = [
    'data: {"id":"chatcmpl_test","object":"chat.completion.chunk","created":123,"model":"test-model","choices":[{"index":0,"delta":{"role":"assistant","content":"po"}}]}',
    'data: {"id":"chatcmpl_test","object":"chat.completion.chunk","created":123,"model":"test-model","choices":[{"index":0,"delta":{"content":"ng"}}]}',
    'data: {"id":"chatcmpl_test","object":"chat.completion.chunk","created":123,"model":"test-model","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
    "data: [DONE]",
    "",
  ].join("\n\n");

  globalThis.fetch = async (url, init) => {
    const href = String(url);
    if (href === "https://jatevo.ai/playground") {
      playgroundFetches += 1;
      return new Response('<script src="/_next/static/chunks/models.js"></script><script src="/_next/static/chunks/playground.js"></script>');
    }
    if (href.endsWith("/models.js")) {
      return new Response('x.d(n,{list:()=>C});let a={id:"alpha",name:"Alpha",logo:"x"},b={id:"beta",name:"Beta",logo:"x"},C=[a,b]');
    }
    if (href.endsWith("/playground.js")) {
      return new Response("const selected=y.list.find(m=>m.id===value)");
    }

    const sent = JSON.parse(init.body);
    assert.equal(sent.systemPrompt, "Answer briefly.");
    assert.deepEqual(sent.messages, [{ role: "user", content: "ping" }]);
    assert.equal(sent.maxTokens, 32);
    return new Response(chunks, { headers: { "Content-Type": "text/event-stream" } });
  };

  const models = await worker.fetch(new Request("https://worker.test/v1/models"));
  assert.equal(models.status, 200);
  assert.equal(models.headers.get("Cache-Control"), "no-store");
  const modelList = (await models.json()).data.map(({ id, name }) => ({ id, name }));
  assert.deepEqual(modelList, [
    { id: "alpha", name: "Alpha" },
    { id: "beta", name: "Beta" },
  ]);
  await worker.fetch(new Request("https://worker.test/v1/models"));
  assert.equal(playgroundFetches, 2);

  const missingModel = await worker.fetch(new Request("https://worker.test/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer secret" },
    body: JSON.stringify({ messages: [{ role: "user", content: "ping" }] }),
  }), { API_KEY: "secret" });
  assert.equal(missingModel.status, 400);

  const call = (stream) => worker.fetch(new Request("https://worker.test/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer secret" },
    body: JSON.stringify({
      model: "test-model",
      messages: [
        { role: "system", content: "Answer briefly." },
        { role: "user", content: "ping" },
      ],
      max_tokens: 32,
      stream,
    }),
  }), { API_KEY: "secret" });

  const nonStream = await call(false);
  assert.equal(nonStream.status, 200);
  assert.deepEqual(await nonStream.json(), {
    id: "chatcmpl_test",
    object: "chat.completion",
    created: 123,
    model: "test-model",
    choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
  });

  const stream = await call(true);
  assert.equal(stream.headers.get("Content-Type"), "text/event-stream");
  assert.equal(await stream.text(), chunks);
});

test("discovers models from RSC inline chunk references", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  // HTML has <script src> for webpack+playground, but model data is in a chunk
  // referenced only via inline RSC payload (self.__next_f.push)
  const html = [
    '<script src="/_next/static/chunks/webpack-abc.js"></script>',
    '<script src="/_next/static/chunks/playground.js"></script>',
    '<script>self.__next_f.push([1,"5:I[17807,[\\"6065\\",\\"static/chunks/6065-512c997223ffa9b8.js\\"]"])</script>',
  ].join("");
  const modelChunk = 'x.d(n,{models:()=>M});let g={id:"gpt-5",name:"GPT 5",logo:"x"},d={id:"deepseek",name:"DeepSeek",logo:"x"},M=[g,d]';
  const playgroundChunk = "const pick=y.models.find(m=>m.id===val)";

  globalThis.fetch = async (url) => {
    const href = String(url);
    if (href === "https://jatevo.ai/playground") return new Response(html);
    if (href.includes("webpack-abc.js")) return new Response("");
    if (href.includes("playground.js")) return new Response(playgroundChunk);
    if (href.includes("6065-512c997223ffa9b8.js")) return new Response(modelChunk);
    return new Response("", { status: 404 });
  };

  const res = await worker.fetch(new Request("https://worker.test/v1/models"));
  assert.equal(res.status, 200);
  const data = (await res.json()).data;
  assert.deepEqual(data.map(({ id, name }) => ({ id, name })), [
    { id: "gpt-5", name: "GPT 5" },
    { id: "deepseek", name: "DeepSeek" },
  ]);
});

test("parsePlaygroundModels handles inline objects mixed with variable refs", () => {
  const source = [
    'x.d(n,{dZ:()=>C});',
    'let t={id:"alpha",name:"Alpha",logo:"x"};',
    ',C=[{id:"inline-one",name:"Inline One",logo:"x"},t]',
  ].join("");
  const finder = "const s=y.dZ.find(m=>m.id===val)";
  const result = parsePlaygroundModels([source, finder]);
  assert.deepEqual(result, [
    { id: "inline-one", name: "Inline One" },
    { id: "alpha", name: "Alpha" },
  ]);
});
