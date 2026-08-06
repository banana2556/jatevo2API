const UPSTREAM_URL = "https://jatevo.ai/api/playground/chat";
const PLAYGROUND_URL = "https://jatevo.ai/playground";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Max-Age": "86400",
};

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json; charset=utf-8",
      ...headers,
    },
  });
}

function apiError(message, status = 400, type = "invalid_request_error") {
  return json({ error: { message, type, code: status } }, status);
}

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function parsePlaygroundModels(sources) {
  const properties = new Set(sources.flatMap((source) =>
    [...source.matchAll(/\b[A-Za-z_$][\w$]*\.([A-Za-z_$][\w$]*)\.find\([A-Za-z_$][\w$]*=>[A-Za-z_$][\w$]*\.id===/g)]
      .map((match) => match[1])));

  for (const property of properties) {
    for (const source of sources) {
      const exported = new RegExp(`(?:[{,])${escapeRegExp(property)}:\\(\\)=>([A-Za-z_$][\\w$]*)`).exec(source);
      if (!exported) continue;

      // Match the array assigned to the exported variable, allowing inline objects and variable refs
      const arrayStart = new RegExp(`(?:\\blet\\s+|,)${escapeRegExp(exported[1])}=\\[`).exec(source);
      if (!arrayStart) continue;
      // Extract balanced bracket content
      const start = arrayStart.index + arrayStart[0].length;
      let depth = 1, end = start;
      while (end < source.length && depth > 0) {
        if (source[end] === "[") depth++;
        else if (source[end] === "]") depth--;
        end++;
      }
      if (depth !== 0) continue;
      const arrayContent = source.slice(start, end - 1);

      // Split array elements: either variable refs or inline {…} objects
      const models = [];
      const elementRe = /([A-Za-z_$][\w$]*)|\{([^{}]+)\}/g;
      for (const [, varName, inlineObj] of arrayContent.matchAll(elementRe)) {
        let objText = inlineObj;
        if (varName) {
          objText = new RegExp(`(?:\\blet\\s+|,)${escapeRegExp(varName)}=\\{([^{}]+)\\}`).exec(source)?.[1];
        }
        const id = objText?.match(/\bid:"((?:\\.|[^"\\])*)"/)?.[1];
        const name = objText?.match(/\bname:"((?:\\.|[^"\\])*)"/)?.[1];
        if (id && name) models.push({ id: JSON.parse(`"${id}"`), name: JSON.parse(`"${name}"`) });
      }

      if (models.length > 0) return models;
    }
  }
  throw new Error("Could not find the playground model list.");
}

async function fetchSource(url) {
  try {
    const r = await fetch(url, { headers: { Referer: PLAYGROUND_URL } });
    return r.ok ? r.text() : "";
  } catch { return ""; }
}

async function getPlaygroundModels() {
  const page = await fetch(PLAYGROUND_URL, { cache: "no-store", headers: { Accept: "text/html" } });
  if (!page.ok) throw new Error(`Playground HTTP ${page.status}`);

  const html = await page.text();
  const origin = new URL(PLAYGROUND_URL).origin;
  const chunkUrls = new Set();
  // 1) <script src="...chunks/..."> tags (original approach)
  for (const [, src] of html.matchAll(/<script[^>]+src="([^"]+\.js(?:\?[^"]*)?)"/g)) {
    try {
      const u = new URL(src, PLAYGROUND_URL);
      if (u.origin === origin && u.pathname.includes("/static/chunks/")) chunkUrls.add(u.href);
    } catch {}
  }
  // 2) RSC inline payloads: "static/chunks/xxx-hash.js" (lazy-loaded chunks)
  for (const [, path] of html.matchAll(/static\/chunks\/((?:[\w./-]+\/)?[\w.]+-[a-f0-9]{8,}\.js)/g)) {
    chunkUrls.add(`${origin}/_next/static/chunks/${path}`);
  }
  const scripts = [...chunkUrls].slice(0, 80);
  if (!scripts.length) throw new Error("Playground scripts were not found.");
  const sources = await Promise.all(scripts.map(fetchSource));

  return parsePlaygroundModels(sources);
}

function normalizeRequest(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("Request body must be a JSON object.");
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new Error("messages must be a non-empty array.");
  }

  const system = [];
  const messages = [];
  const suppliedSystemPrompt = body.systemPrompt ?? body.system_prompt;
  if (suppliedSystemPrompt !== undefined) {
    if (typeof suppliedSystemPrompt !== "string") {
      throw new Error("systemPrompt must be a string.");
    }
    if (suppliedSystemPrompt) system.push(suppliedSystemPrompt);
  }

  for (const message of body.messages) {
    if (!message || typeof message !== "object") {
      throw new Error("Each message must be an object.");
    }
    if (typeof message.content !== "string") {
      throw new Error("Only text message content is supported.");
    }
    if (message.role === "system" || message.role === "developer") {
      system.push(message.content);
    } else if (message.role === "user" || message.role === "assistant") {
      messages.push({ role: message.role, content: message.content });
    } else {
      throw new Error(`Unsupported message role: ${message.role ?? "missing"}.`);
    }
  }
  if (messages.length === 0) {
    throw new Error("At least one user or assistant message is required.");
  }

  const maxTokens = body.max_tokens ?? body.max_completion_tokens ?? body.maxTokens ?? 32768;
  if (!Number.isInteger(maxTokens) || maxTokens < 1) {
    throw new Error("max_tokens must be a positive integer.");
  }
  const temperature = body.temperature ?? 0.2;
  if (typeof temperature !== "number" || !Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
    throw new Error("temperature must be a number from 0 to 2.");
  }
  const model = body.model;
  if (typeof model !== "string" || !model) {
    throw new Error("model must be a non-empty string.");
  }

  return {
    upstream: {
      model,
      messages,
      systemPrompt: system.join("\n\n"),
      maxTokens,
      temperature,
    },
    stream: body.stream === true,
  };
}

export function parseCompletion(raw, fallbackModel) {
  let id;
  let created;
  let model;
  let content = "";
  let finishReason = "stop";
  let sawChoice = false;

  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trimStart();
    if (!data || data === "[DONE]") continue;

    const event = JSON.parse(data);
    if (event.error) throw new Error(event.error.message ?? "Upstream stream returned an error.");
    const choice = event.choices?.[0];
    if (!choice) continue;

    sawChoice = true;
    id ??= event.id;
    created ??= event.created;
    model ??= event.model;
    if (typeof choice.delta?.content === "string") content += choice.delta.content;
    if (choice.finish_reason != null) finishReason = choice.finish_reason;
  }

  if (!sawChoice) throw new Error("Upstream returned no completion chunks.");
  return {
    id: id ?? `chatcmpl_${crypto.randomUUID().replaceAll("-", "")}`,
    object: "chat.completion",
    created: created ?? Math.floor(Date.now() / 1000),
    model: model ?? fallbackModel,
    choices: [{
      index: 0,
      message: { role: "assistant", content },
      finish_reason: finishReason,
    }],
  };
}

async function chatCompletions(request, env) {
  if (env.API_KEY && request.headers.get("Authorization") !== `Bearer ${env.API_KEY}`) {
    return apiError("Invalid API key.", 401, "authentication_error");
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return apiError("Request body must be valid JSON.");
  }

  let normalized;
  try {
    normalized = normalizeRequest(body);
  } catch (error) {
    return apiError(error.message);
  }

  let upstream;
  try {
    upstream = await fetch(UPSTREAM_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        Referer: `https://jatevo.ai/playground?model=${encodeURIComponent(normalized.upstream.model)}`,
      },
      body: JSON.stringify(normalized.upstream),
      signal: request.signal,
    });
  } catch (error) {
    return apiError(`Upstream request failed: ${error.message}`, 502, "upstream_error");
  }

  if (!upstream.ok) {
    const text = await upstream.text();
    let message = text || `Upstream HTTP ${upstream.status}`;
    try {
      const parsed = JSON.parse(text);
      message = parsed.detail ?? parsed.error?.message ?? message;
    } catch {}
    return apiError(String(message).slice(0, 1000), upstream.status, "upstream_error");
  }

  if (normalized.stream) {
    return new Response(upstream.body, {
      headers: {
        ...corsHeaders,
        "Content-Type": upstream.headers.get("Content-Type") ?? "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
      },
    });
  }

  try {
    return json(parseCompletion(await upstream.text(), normalized.upstream.model));
  } catch (error) {
    return apiError(`Invalid upstream response: ${error.message}`, 502, "upstream_error");
  }
}

export default {
  async fetch(request, env = {}) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });

    const path = new URL(request.url).pathname.replace(/\/+$/, "") || "/";
    if (path === "/") {
      return json({ name: "jatevo-2api", status: "ok", endpoints: ["/v1/models", "/v1/chat/completions"] });
    }
    if (path === "/v1/models" && request.method === "GET") {
      try {
        const models = await getPlaygroundModels();
        return json({
          object: "list",
          data: models.map(({ id, name }) => ({ id, name, object: "model", created: 0, owned_by: "jatevo" })),
        }, 200, { "Cache-Control": "no-store" });
      } catch (error) {
        return apiError(`Could not load models: ${error.message}`, 502, "upstream_error");
      }
    }
    if (path === "/v1/chat/completions") {
      if (request.method !== "POST") return apiError("Method not allowed.", 405);
      return chatCompletions(request, env);
    }
    return apiError("Not found.", 404);
  },
};
