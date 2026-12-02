import { randomBytes } from "node:crypto";
import { CozeError } from "./cli.mjs";

// MCP tool names carry a namespace and can be longer than a plain function
// name, so the check stays permissive.
const FUNCTION_NAME = /^[A-Za-z0-9_.:-]{1,128}$/;

function definitionOf(entry) {
  // The current OpenAI shape nests the definition under `function`; the legacy
  // `functions` array carries it at the top level.
  return entry?.function && typeof entry.function === "object" ? entry.function : entry;
}

function normalizeChoice(value, tools) {
  if (value == null) return "auto";
  if (typeof value === "string") {
    if (!["none", "auto", "required"].includes(value)) {
      throw new CozeError(`tool_choice 只支持 none、auto、required，收到 ${value}。`, 400);
    }
    return value;
  }
  if (typeof value === "object") {
    const name = value?.function?.name ?? value?.name;
    if (typeof name !== "string" || !name.trim()) {
      throw new CozeError("tool_choice 指定函数时缺少函数名。", 400);
    }
    if (!tools.some(tool => tool.function.name === name)) {
      throw new CozeError(`tool_choice 指定了未声明的函数 ${name}。`, 400);
    }
    return { type: "function", function: { name } };
  }
  throw new CozeError("tool_choice 格式无效。", 400);
}

/**
 * Read the tool declarations of one request in either the current OpenAI
 * shape (`tools`) or the legacy one (`functions`).
 * @param body - request body.
 * @returns the unified tool list, the tool choice, and whether tools apply.
 */
export function normalizeTools(body) {
  if (body?.tools != null && !Array.isArray(body.tools)) {
    throw new CozeError("tools 必须是数组。", 400);
  }
  if (body?.functions != null && !Array.isArray(body.functions)) {
    throw new CozeError("functions 必须是数组。", 400);
  }
  const source = Array.isArray(body?.tools)
    ? body.tools
    : Array.isArray(body?.functions)
      ? body.functions.map(entry => ({ type: "function", function: entry }))
      : [];
  const tools = [];
  const seen = new Set();
  for (const entry of source) {
    // A built-in tool such as `web_search` carries no function definition and
    // is not something the client can run, so it is skipped instead of
    // refused.
    if (entry?.type !== undefined && entry.type !== "function") continue;
    const definition = definitionOf(entry);
    const name = typeof definition?.name === "string" ? definition.name.trim() : "";
    if (!FUNCTION_NAME.test(name)) {
      throw new CozeError("工具定义缺少合法的函数名。", 400);
    }
    if (seen.has(name)) throw new CozeError(`工具名称重复：${name}。`, 400);
    seen.add(name);
    tools.push({
      type: "function",
      function: {
        name,
        ...(typeof definition.description === "string" && definition.description
          ? { description: definition.description } : {}),
        ...(definition.parameters && typeof definition.parameters === "object"
          ? { parameters: definition.parameters } : {}),
      },
    });
  }

  const choice = body?.tool_choice !== undefined
    ? body.tool_choice
    : body?.function_call !== undefined
      ? body.function_call
      : undefined;
  const toolChoice = normalizeChoice(choice, tools);
  const parallelToolCalls = body?.parallel_tool_calls === undefined
    ? true
    : body.parallel_tool_calls !== false;
  return { tools, toolChoice, parallelToolCalls, active: tools.length > 0 && toolChoice !== "none" };
}

/**
 * Build a per-request tag so a model reply cannot be confused with client code
 * and so a tag injected through the conversation cannot be predicted.
 * @param prefix - tag prefix.
 * @returns the tag name.
 */
export function createToolTag(prefix = "coze_tool_call") {
  return `${prefix}_${randomBytes(2).toString("hex")}`;
}

function describeTool(tool) {
  const lines = [`- ${tool.function.name}`];
  if (tool.function.description) lines.push(`  说明：${tool.function.description}`);
  if (tool.function.parameters) {
    lines.push(`  参数（JSON Schema）：${JSON.stringify(tool.function.parameters)}`);
  }
  return lines.join("\n");
}

/**
 * Build the system instructions that tell a model how to ask the client for a
 * tool call.
 * @param options - tools, tool choice, parallelism, and the reply tag.
 * @returns the instruction text.
 */
export function toolInstructions({ tools, toolChoice, parallelToolCalls, tag }) {
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  const rules = [
    "你可以直接回答用户，也可以请求调用客户端提供的工具。",
    parallelToolCalls
      ? "调用工具时，输出一个或多个标签，每个标签内是合法的 JSON 对象，例如："
      : "调用工具时，只输出一个标签，标签内是合法的 JSON 对象，例如：",
    `${open}{"name":"工具名","arguments":{"参数名":"参数值"}}${close}`,
    "标签内不要使用 Markdown 代码块，不要在标签前后添加解释文字。",
    "输出工具调用后立即停止，不要编造工具的执行结果。",
  ];
  if (toolChoice === "required") {
    rules.push("本轮必须至少输出一个工具调用标签，不要直接回答用户。");
  } else if (toolChoice === "auto") {
    rules.push("需要工具时输出工具调用标签，否则直接回答用户。");
  } else if (typeof toolChoice === "object" && toolChoice?.function?.name) {
    rules.push(`本轮必须调用工具 ${toolChoice.function.name}。`);
  }
  if (!parallelToolCalls) {
    rules.push("本轮最多输出一个工具调用标签。");
  }
  rules.push("不要调用扣子平台自带的工具，也不要修改扣子编程项目中的文件。");
  return ["可用工具：", ...tools.map(describeTool), "", "输出规则：", ...rules.map(rule => `- ${rule}`)].join("\n");
}

// Length of the longest suffix of `buffer` that could still become `marker`.
function partialMarker(buffer, marker) {
  const limit = Math.min(buffer.length, marker.length - 1);
  for (let length = limit; length > 0; length -= 1) {
    if (buffer.endsWith(marker.slice(0, length))) return length;
  }
  return 0;
}

function stripFence(text) {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(trimmed);
  return fenced ? fenced[1] : trimmed;
}

function parseArguments(value) {
  if (value === undefined || value === null) return "{}";
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return "{}";
    try { JSON.parse(trimmed); } catch { return undefined; }
    return trimmed;
  }
  if (typeof value === "object") return JSON.stringify(value);
  return undefined;
}

/**
 * Create the incremental parser that turns tagged model output into ordinary
 * text plus OpenAI tool calls.
 * @param options - tag, allowed tool names, forced tool name, parallelism, id maker.
 * @returns an object with `push` and `flush`.
 */
export function createToolCallParser({
  tag,
  allowedNames = [],
  forcedName = "",
  parallelToolCalls = true,
  makeId = () => `call_${randomBytes(12).toString("hex")}`,
}) {
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  // One buffer holds whatever has not been consumed yet, so a marker split
  // across chunks is still recognised.
  let buffer = "";
  let inTag = false;
  let index = 0;
  let emitted = 0;

  const parseCall = (raw) => {
    let payload;
    try { payload = JSON.parse(stripFence(raw)); } catch { return null; }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
    const name = typeof payload.name === "string" ? payload.name.trim() : "";
    if (!name) return null;
    if (allowedNames.length && !allowedNames.includes(name)) return null;
    if (forcedName && name !== forcedName) return null;
    const args = parseArguments(payload.arguments);
    if (args === undefined) return null;
    return { index, id: makeId(), type: "function", function: { name, arguments: args } };
  };

  return {
    /** How many tool calls were produced so far. */
    get toolCalls() {
      return emitted;
    },
    /**
     * Feed the next chunk of model output.
     * @param text - the chunk.
     * @returns text and tool-call events in order.
     */
    push(text) {
      if (typeof text !== "string" || !text) return [];
      buffer += text;
      const events = [];
      for (;;) {
        if (!inTag) {
          const start = buffer.indexOf(open);
          if (start === -1) {
            const keep = partialMarker(buffer, open);
            const head = keep ? buffer.slice(0, buffer.length - keep) : buffer;
            if (head) events.push({ type: "text", text: head });
            buffer = keep ? buffer.slice(buffer.length - keep) : "";
            return events;
          }
          if (start > 0) events.push({ type: "text", text: buffer.slice(0, start) });
          buffer = buffer.slice(start + open.length);
          inTag = true;
          continue;
        }
        const end = buffer.indexOf(close);
        if (end === -1) {
          // The tag is still open; keep everything until it closes.
          if (buffer.length > 1_048_576) {
            events.push({ type: "text", text: `${open}${buffer}` });
            buffer = "";
            inTag = false;
          }
          return events;
        }
        const raw = buffer.slice(0, end);
        buffer = buffer.slice(end + close.length);
        inTag = false;
        const call = parseCall(raw);
        if (call && (parallelToolCalls || emitted === 0)) {
          index += 1;
          emitted += 1;
          events.push({ type: "tool_call", call });
        } else if (call) {
          // Parallelism is off, so a second call is dropped instead of being
          // handed to the client as a second invocation.
          continue;
        } else {
          events.push({ type: "text", text: `${open}${raw}${close}` });
        }
      }
    },
    /**
     * Emit whatever is left when the model stops.
     * @returns the remaining events.
     */
    flush() {
      const events = [];
      if (buffer) {
        events.push({ type: "text", text: inTag ? `${open}${buffer}` : buffer });
        buffer = "";
      }
      inTag = false;
      return events;
    },
  };
}
