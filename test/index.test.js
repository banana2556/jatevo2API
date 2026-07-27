import assert from "node:assert/strict";
import test from "node:test";
import worker from "../src/index.js";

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
  assert.deepEqual((await models.json()).data.map(({ id, name }) => ({ id, name })), [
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
