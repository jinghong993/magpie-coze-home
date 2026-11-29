import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { CozeError } from "./cli.mjs";

const CODE_ORIGIN = "https://code.coze.cn";
const WEB_ORIGIN = "https://www.coze.cn";
const PROJECT_API = "/v1/api/project";
const CHAT_MODE_ASK = 1;
const FRONTIER_AID = "1008033";
const TEMP_TITLE = "Magpie 临时推理";
const CLEANUP_DELAYS = [0, 150, 500, 1_000];

const devices = new Map();

function apiHeaders(access, accept = "application/json") {
  return {
    Authorization: "Bearer " + access,
    Accept: accept,
    "Content-Type": "application/json",
    Origin: WEB_ORIGIN,
    Referer: WEB_ORIGIN + "/",
  };
}

function responseData(payload) {
  if (payload?.code != null && Number(payload.code) !== 0) {
    const code = String(payload.code);
    const message = String(payload.msg || payload.message || "扣子接口请求失败。")
      .replace(/Bearer\s+\S+|(?:pat|sat|oauth|czu)_[\w.-]+/gi, "[已隐藏]")
      .slice(0, 300);
    const status = code === "700012006" || /login|auth|登录|认证/i.test(message) ? 401
      : /quota|credit|balance|积分|额度/i.test(message) ? 429 : 502;
    throw new CozeError(message, status);
  }
  return payload?.Data ?? payload?.data ?? payload;
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

async function requestJson(fetcher, url, init, what) {
  const response = await fetcher(url, { redirect: "error", ...init });
  const payload = await readJson(response);
  if (!response.ok) {
    const detail = payload?.msg ?? payload?.message ?? payload?.error?.message;
    throw new CozeError(
      typeof detail === "string" && detail
        ? detail.replace(/Bearer\s+\S+|(?:pat|sat|oauth|czu)_[\w.-]+/gi, "[已隐藏]").slice(0, 300)
        : `${what}失败（HTTP ${response.status}）。`,
      response.status === 401 || response.status === 403 ? 401
        : response.status === 429 ? 429 : 502,
    );
  }
  if (!payload || typeof payload !== "object") throw new CozeError(`${what}返回了无效数据。`, 502);
  return responseData(payload);
}

async function createConversation({ access, projectId, signal, fetcher }) {
  const row = await requestJson(
    fetcher,
    `${CODE_ORIGIN}${PROJECT_API}/${projectId}/conversation/create`,
    {
      method: "POST",
      headers: apiHeaders(access),
      body: JSON.stringify({ title: TEMP_TITLE, new_worktree: false }),
      signal,
    },
    "创建扣子临时推理会话",
  );
  const id = row?.id;
  if (typeof id !== "string" || !id) throw new CozeError("扣子没有返回临时推理会话 ID。", 502);
  return id;
}

async function configureConversation({ access, projectId, conversationId, model, signal, fetcher }) {
  await requestJson(
    fetcher,
    `${CODE_ORIGIN}${PROJECT_API}/${projectId}/conversation/${conversationId}/update_setting`,
    {
      method: "POST",
      headers: apiHeaders(access),
      body: JSON.stringify({
        mode: CHAT_MODE_ASK,
        model_setting: { model_name: model },
        agent_tools: { enable_image_gen: false, enable_web_search: false },
      }),
      signal,
    },
    "设置扣子临时推理模型",
  );
}

async function initializeSession({ access, projectId, conversationId, signal, fetcher }) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const row = await requestJson(
      fetcher,
      `${CODE_ORIGIN}${PROJECT_API}/${projectId}/chat/history?limit=10&conversation_id=${encodeURIComponent(conversationId)}`,
      { method: "GET", headers: apiHeaders(access), signal },
      "初始化扣子临时推理会话",
    );
    if (typeof row?.session_id === "string" && row.session_id) return row.session_id;
    if (attempt < 2) await delay(150 * (attempt + 1), undefined, { signal });
  }
  throw new CozeError("扣子没有返回临时推理会话上下文 ID。", 502);
}

async function frontierDevice(access, signal, fetcher) {
  const cached = devices.get(access);
  if (cached && cached.expires > Date.now()) return cached.id;
  const row = await requestJson(
    fetcher,
    `${WEB_ORIGIN}/api/coze_claw/resource/get_frontier_key?aid=${FRONTIER_AID}`,
    { method: "GET", headers: apiHeaders(access), signal },
    "读取扣子推理设备标识",
  );
  const id = String(row?.device_id ?? "");
  if (!/^\d+$/.test(id)) throw new CozeError("扣子没有返回有效的推理设备标识。", 502);
  devices.set(access, { id, expires: Date.now() + 5 * 60_000 });
  if (devices.size > 16) devices.delete(devices.keys().next().value);
  return id;
}

function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content) || !content.every(part =>
    part?.type === "text" && typeof part.text === "string"
  )) {
    throw new CozeError("扣子扩展模型通道目前只接受文本聊天内容。", 400);
  }
  return content.map(part => part.text).join("");
}

export function projectPrompt(messages) {
  const transcript = messages.map(message => {
    const role = message.role.toUpperCase();
    return `[${role}]\n${contentText(message.content)}`;
  }).join("\n\n");
  return [
    "这是一个由 Magpie 转发的纯文本模型推理请求，不是编程任务。",
    "请把下面的客户端对话记录作为完整上下文，直接回答最后一条 USER 消息。",
    "不要使用或调用任何工具，不要修改项目文件，也不要把任务继续交给其他代理。",
    "只输出 ASSISTANT 下一条回复本身，不要复述角色标签或这段说明。",
    "",
    "===== CLIENT CONVERSATION START =====",
    transcript,
    "===== CLIENT CONVERSATION END =====",
  ].join("\n");
}

function integerJson(payload, field, value) {
  if (!/^\d+$/.test(String(value))) throw new CozeError("扣子返回了无效的整数标识。", 502);
  const marker = `__MAGPIE_${field.toUpperCase()}_${randomUUID()}__`;
  const probe = { ...payload, [field]: marker };
  return JSON.stringify(probe).replace(JSON.stringify(marker), String(value));
}

async function sendMessage({
  access, projectId, conversationId, sessionId, prompt, deviceId, signal, fetcher,
}) {
  const marker = randomBytes(16).toString("base64url").slice(0, 21);
  const message = {
    content: {
      query: {
        prompt: [{ type: "text", content: { text: prompt } }],
      },
    },
    session_id: sessionId,
    type: "query",
    project_id: projectId,
    conversation_id: conversationId,
    context: { agent: { chat_mode: CHAT_MODE_ASK } },
    local_msg_id: marker,
  };
  const body = integerJson({ message, project_id: projectId }, "device_id", deviceId);
  const response = await fetcher(
    `${CODE_ORIGIN}${PROJECT_API}/${projectId}/chat/message/send`,
    {
      method: "POST",
      redirect: "error",
      headers: apiHeaders(access, "text/event-stream"),
      body,
      signal,
    },
  );
  if (!response.ok) {
    const payload = await readJson(response);
    return responseData(payload ?? {});
  }
  const type = response.headers.get("content-type") || "";
  if (!type.includes("text/event-stream")) {
    const payload = await readJson(response);
    if (payload) return responseData(payload);
    throw new CozeError("扣子扩展模型通道没有返回流式回复。", 502);
  }
  return response;
}

async function deleteConversation({ access, projectId, conversationId, fetcher }) {
  for (const wait of CLEANUP_DELAYS) {
    if (wait) await delay(wait);
    try {
      await requestJson(
        fetcher,
        `${CODE_ORIGIN}${PROJECT_API}/${projectId}/conversation/${conversationId}/delete`,
        {
          method: "POST",
          headers: apiHeaders(access),
          body: "{}",
          signal: AbortSignal.timeout(10_000),
        },
        "清理扣子临时推理会话",
      );
      return;
    } catch {
      // A later attempt uses a fresh timeout signal. Conversation creation is
      // already complete, so the caller's aborted signal must not block cleanup.
    }
  }
}

function safeError(error, status = 502) {
  if (error instanceof CozeError) return error;
  const message = String(error?.message || "");
  if (error?.name === "AbortError" || /aborted/i.test(message)) {
    return new CozeError("扣子扩展模型请求已取消。", 499);
  }
  if (error?.name === "TimeoutError" || /timeout/i.test(message)) {
    return new CozeError("等待扣子扩展模型回复超时。", 504);
  }
  return new CozeError("扣子扩展模型请求失败。", status);
}

function eventError(event) {
  const detail = event?.content?.error;
  if (!detail) return null;
  const code = String(detail.code ?? "");
  const message = String(detail.error_msg || detail.message || "扣子扩展模型请求失败。")
    .replace(/Bearer\s+\S+|(?:pat|sat|oauth|czu)_[\w.-]+/gi, "[已隐藏]")
    .slice(0, 300);
  const status = code === "700012006" || /login|auth|登录|认证/i.test(message) ? 401
    : /quota|credit|balance|积分|额度/i.test(message) ? 429 : 502;
  return new CozeError(message, status);
}

async function* projectEvents(body) {
  if (!body) throw new CozeError("扣子扩展模型没有返回可读取的流。", 502);
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const raw = line.slice(5).trim();
        if (!raw || raw === "[DONE]") continue;
        try {
          yield JSON.parse(raw);
        } catch {
          throw new CozeError("扣子扩展模型返回了无效的流式事件。", 502);
        }
      }
    }
    buffer += decoder.decode();
    for (const line of buffer.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      const raw = line.slice(5).trim();
      if (!raw || raw === "[DONE]") continue;
      try {
        yield JSON.parse(raw);
      } catch {
        throw new CozeError("扣子扩展模型返回了无效的流式事件。", 502);
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function usageOf(event) {
  const cost = event?.content?.message_end?.token_cost;
  if (!cost) return undefined;
  return {
    prompt_tokens: Number(cost.input_tokens) || 0,
    completion_tokens: Number(cost.output_tokens) || 0,
    total_tokens: Number(cost.total_tokens) || 0,
  };
}

function chunk({ id, created, model, delta, finishReason = null, usage }) {
  return "data: " + JSON.stringify({
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(usage ? { usage } : {}),
  }) + "\n\n";
}

function openStream(upstream, { model, cleanup, signal }) {
  const id = "chatcmpl-" + randomUUID().replaceAll("-", "");
  const created = Math.floor(Date.now() / 1000);
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const reader = upstream.body.getReader();
  let cleanupPromise;

  const finish = () => {
    cleanupPromise ??= (async () => {
      try { await reader.cancel(); } catch {}
      await cleanup();
    })();
    return cleanupPromise;
  };

  signal?.addEventListener("abort", () => { void finish(); }, { once: true });
  const body = new ReadableStream({
    async start(controller) {
      let buffer = "";
      let emittedFinish = false;
      try {
        controller.enqueue(encoder.encode(chunk({
          id, created, model, delta: { role: "assistant", content: "" },
        })));
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            if (!line.startsWith("data:")) continue;
            const raw = line.slice(5).trim();
            if (!raw) continue;
            let event;
            try { event = JSON.parse(raw); } catch {
              throw new CozeError("扣子扩展模型返回了无效的流式事件。", 502);
            }
            const error = eventError(event);
            if (error) throw error;
            if (event.type === "thinking" && event.content?.thinking) {
              controller.enqueue(encoder.encode(chunk({
                id, created, model,
                delta: { reasoning_content: String(event.content.thinking) },
              })));
            }
            if (event.type === "answer" && event.content?.answer) {
              controller.enqueue(encoder.encode(chunk({
                id, created, model,
                delta: { content: String(event.content.answer) },
              })));
            }
            if (event.type === "message_end") {
              emittedFinish = true;
              controller.enqueue(encoder.encode(chunk({
                id, created, model, delta: {}, finishReason: "stop", usage: usageOf(event),
              })));
            }
          }
        }
        buffer += decoder.decode();
        if (!emittedFinish) {
          throw new CozeError("扣子扩展模型在回复完成前断开了连接。", 502);
        }
        // Delete the temporary project conversation before telling Magpie the
        // stream is complete. Magpie can otherwise finish the client request
        // as soon as it sees [DONE] while this cleanup is still in flight.
        await finish();
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      } catch (cause) {
        const error = safeError(cause);
        await finish();
        try {
          controller.enqueue(encoder.encode("data: " + JSON.stringify({
            error: { message: error.message, type: "upstream_error", code: error.status },
          }) + "\n\n"));
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        } catch {
          // The client may already have canceled the response.
        }
      } finally {
        await finish();
      }
    },
    async cancel() {
      await finish();
    },
  });
  return new Response(body, {
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
  });
}

async function collectReply(upstream, model) {
  let content = "";
  let reasoning = "";
  let usage;
  let ended = false;
  for await (const event of projectEvents(upstream.body)) {
    const error = eventError(event);
    if (error) throw error;
    if (event.type === "thinking" && event.content?.thinking) {
      reasoning += String(event.content.thinking);
    }
    if (event.type === "answer" && event.content?.answer) {
      content += String(event.content.answer);
    }
    if (event.type === "message_end") {
      ended = true;
      usage = usageOf(event) ?? usage;
    }
  }
  if (!ended) throw new CozeError("扣子扩展模型在回复完成前断开了连接。", 502);
  if (!content && !reasoning) throw new CozeError("扣子扩展模型未返回文本。", 502);
  const message = { role: "assistant", content };
  if (reasoning) message.reasoning_content = reasoning;
  return {
    id: "chatcmpl-" + randomUUID().replaceAll("-", ""),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: "stop" }],
    ...(usage ? { usage } : {}),
  };
}

export async function projectReply({
  access,
  projectId,
  model,
  messages,
  stream = false,
  signal,
  fetcher = fetch,
}) {
  const prompt = projectPrompt(messages);
  let conversationId;
  let cleanupStarted = false;
  const cleanup = async () => {
    if (!conversationId || cleanupStarted) return;
    cleanupStarted = true;
    await deleteConversation({ access, projectId, conversationId, fetcher });
  };
  try {
    conversationId = await createConversation({ access, projectId, signal, fetcher });
    await configureConversation({
      access, projectId, conversationId, model, signal, fetcher,
    });
    const sessionId = await initializeSession({
      access, projectId, conversationId, signal, fetcher,
    });
    const deviceId = await frontierDevice(access, signal, fetcher);
    const upstream = await sendMessage({
      access,
      projectId,
      conversationId,
      sessionId,
      prompt,
      deviceId,
      signal,
      fetcher,
    });
    if (!(upstream instanceof Response)) return upstream;

    if (stream) {
      return openStream(upstream, { model, cleanup, signal });
    }
    try {
      const reply = await collectReply(upstream, model);
      return Response.json(reply);
    } finally {
      await cleanup();
    }
  } catch (cause) {
    await cleanup();
    throw safeError(cause);
  }
}
