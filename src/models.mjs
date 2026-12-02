import { CozeError, cozeFailure, redact, withCli } from "./cli.mjs";
import { readInferenceModels } from "./inference.mjs";

export const MODEL = "coze-home";
export const DEFAULT_MODEL = "doubao-seed-2-1-turbo-260628";

const projectCache = new Map();
const scopeCache = new Map();
export const modelRoutes = new Map();

// Creating a project can consume the account's own resources, so it never
// happens on its own. Set COZE_AUTO_CREATE_PROJECT=1 to allow it once.
const autoCreate = () => /^(1|true|yes)$/i.test(String(process.env.COZE_AUTO_CREATE_PROJECT || ""));

function failure(payload, status, fallback) {
  return cozeFailure({
    code: payload?.code ?? payload?.error?.code,
    message: redact(payload?.msg ?? payload?.message ?? payload?.error?.message),
    status,
    fallback,
  });
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function inputModalities(types) {
  const names = new Map([[1, "text"], [2, "image"], [3, "file"], [4, "audio"], [5, "video"]]);
  return [...new Set((Array.isArray(types) ? types : []).map(type => names.get(Number(type))).filter(Boolean))];
}

function modelChoice(row, route) {
  const parameters = new Set((row.config_param ?? []).map(item => item?.name).filter(Boolean));
  const capabilities = new Set((row.capability ?? []).map(item => String(item)));
  const projectInputs = ["text"];
  const integrationInputs = inputModalities(row.input_types);
  const inputs = route === "integration" && integrationInputs.length
    ? integrationInputs : projectInputs;
  const attachment = route === "integration" && inputs.some(type => type !== "text");
  const reasoning = route === "project"
    ? capabilities.has("推理能力")
    : parameters.has("thinking_type") || parameters.has("reasoning_effort")
      || capabilities.has("推理能力");
  const temperature = route === "integration"
    && (parameters.has("temperature") || parameters.size === 0);
  return {
    id: row.name || row.model_id,
    name: row.display_name || row.show_name || row.model_name || row.name || row.model_id,
    tool_call: true,
    attachment,
    reasoning,
    temperature,
    modalities: { input: inputs, output: ["text"] },
    capabilities: {
      temperature,
      reasoning,
      attachment,
      toolcall: true,
      input: Object.fromEntries(
        ["text", "image", "audio", "video", "pdf"].map(type => [
          type, inputs.includes(type) || (type === "pdf" && inputs.includes("file")),
        ]),
      ),
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    ...(row.model_desc ? { description: String(row.model_desc) } : {}),
    ...(row.remaining_quota_percent != null
      ? { quota_percent: Number(row.remaining_quota_percent) }
      : {}),
  };
}

function normalizeName(value) {
  return String(value || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

function rememberRoutes(rows) {
  for (const [id, route] of rows) modelRoutes.set(id, route);
}

function isCodingProject(row) {
  const type = String(row?.type ?? "").toLowerCase();
  const projectType = String(row?.project_type ?? "").toLowerCase();
  const projectTypeNumber = Number(row?.project_type);
  return [
    "agent", "workflow", "webapp", "app", "skill", "web", "miniprogram",
    "assistant", "general",
  ].includes(type) || [
    "agent", "workflow", "webapp", "app", "skill", "web", "miniprogram",
    "assistant", "general",
  ].includes(projectType) || (
    Number.isInteger(projectTypeNumber)
    && projectTypeNumber > 0
    && projectTypeNumber < 101
  );
}

export async function resolveProject(access, signal, { listProjects, cli = withCli } = {}) {
  const configured = String(process.env.COZE_PROJECT_ID || "").trim();
  if (configured) {
    if (!/^\d+$/.test(configured)) throw new CozeError("COZE_PROJECT_ID 需要是扣子编程项目 ID。", 400);
    return configured;
  }
  const cached = projectCache.get(access);
  if (cached?.expires > Date.now()) return cached.value;
  let id = await existingProject(access, signal, { listProjects, cli });
  if (!id && autoCreate()) id = await createdProject(access, signal, { cli });
  if (!id) {
    throw new CozeError(
      "扣子直连需要一个扣子编程项目作为模型授权范围。在扣子网页新建一个编程项目，"
      + "或在 Magpie 启动前设置 COZE_AUTO_CREATE_PROJECT=1 让插件代建，"
      + "也可以设置 COZE_PROJECT_ID 指定现有项目 ID。",
      409,
    );
  }
  projectCache.set(access, { value: id, expires: Date.now() + 5 * 60_000 });
  if (projectCache.size > 16) projectCache.delete(projectCache.keys().next().value);
  return id;
}

async function existingProject(access, signal, { listProjects, cli }) {
  const list = listProjects
    ? await listProjects(access, signal)
    : await cli(access, run => run([
      "code", "project", "list", "--size", "20", "--order-by", "0", "--order-type", "0",
    ], { signal }));
  const rows = Array.isArray(list)
    ? list
    : [list?.projects, list?.items, list?.project_list, list?.list].find(Array.isArray) ?? [];
  const valid = rows.filter(row =>
    /^\d+$/.test(String(row?.id ?? row?.project_id ?? ""))
  );
  // The CLI billing project and low-code Bots can appear in this list, but
  // neither exposes the Coze Coding model route used by this provider. Only a
  // row that does not declare its type at all may serve as the fallback,
  // because picking a known non-coding project makes Coze answer HTTP 400.
  const coding = valid.find(isCodingProject);
  if (coding) return String(coding.id ?? coding.project_id);
  const untyped = valid.find(row => !row?.type && row?.project_type === undefined);
  if (untyped) return String(untyped.id ?? untyped.project_id);
  return "";
}

async function createdProject(access, signal, { cli }) {
  const row = await cli(access, run => run([
    "code", "project", "create", "--message", "Magpie 模型推理", "--type", "general",
    "--chat-mode", "ask",
  ], { signal }));
  const id = String(row?.id ?? row?.project_id ?? row?.project?.id ?? "");
  if (!/^\d+$/.test(id)) throw new CozeError("扣子没有返回新建编程项目的 ID。", 502);
  return id;
}

export async function resolveProjectScope(
  access,
  projectId,
  signal,
  { fetcher = fetch } = {},
) {
  if (!/^\d+$/.test(String(projectId))) throw new CozeError("扣子项目 ID 无效。", 400);
  const cached = scopeCache.get(access);
  if (cached?.projectId === projectId && cached.expires > Date.now()) return cached.value;
  const response = await fetcher(
    "https://code.coze.cn/api/ideserver_api/project/get_vibe_project",
    {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: "Bearer " + access,
        Accept: "application/json",
        "Content-Type": "application/json",
        Origin: "https://www.coze.cn",
        Referer: "https://www.coze.cn/",
      },
      body: `{"project_id":${projectId}}`,
      signal,
    },
  );
  const payload = await readJson(response);
  if (!response.ok) throw failure(payload, response.status, "读取扣子项目信息失败。");
  if (!payload || Number(payload.code) !== 0) {
    throw failure(payload, 502, "扣子没有返回可识别的项目信息。");
  }
  const root = payload.data ?? payload.Data;
  const info = root?.project_info ?? root;
  const projectType = Number(info?.project_type);
  const spaceId = String(info?.space_id ?? "");
  if (!Number.isFinite(projectType) || !/^\d+$/.test(spaceId)) {
    throw new CozeError("扣子项目信息缺少项目类型或空间 ID。", 502);
  }
  const value = { projectId, projectType, spaceId };
  scopeCache.set(access, { projectId, value, expires: Date.now() + 5 * 60_000 });
  if (scopeCache.size > 16) scopeCache.delete(scopeCache.keys().next().value);
  return value;
}

export async function readProjectModels({
  access, projectId, projectType, spaceId, signal, fetcher = fetch,
}) {
  const response = await fetcher("https://code.coze.cn/v1/api/project/model_list", {
    method: "POST",
    redirect: "error",
    headers: {
      Authorization: "Bearer " + access,
      Accept: "application/json",
      "Content-Type": "application/json",
      Origin: "https://www.coze.cn",
      Referer: "https://www.coze.cn/",
    },
    body: JSON.stringify({
      project_id: projectId,
      project_type: projectType,
      space_id: spaceId,
      include_inaccessible_models: true,
    }),
    signal,
  });
  const payload = await readJson(response);
  if (!response.ok) throw failure(payload, response.status, "读取扣子项目模型目录失败。");
  if (!payload || Number(payload.code) !== 0) {
    throw failure(payload, 502, "扣子没有返回可识别的模型目录。");
  }
  const rows = payload.model_list ?? payload.data?.model_list;
  if (!Array.isArray(rows)) throw new CozeError("扣子返回的项目模型目录无法识别。", 502);
  return rows.filter(row =>
    typeof row?.name === "string"
    && row.name
    && row.is_available !== false
    && row.has_model_access !== false
    && row.is_pending_offline !== true
    && row.is_offline !== true
  );
}

export async function directModels(access, signal, options = {}) {
  const projectId = options.projectId ?? await resolveProject(access, signal, options);
  const scope = await resolveProjectScope(access, projectId, signal, options);
  const projectRows = await readProjectModels({
    access, signal, fetcher: options.fetcher, ...scope,
  });
  const choices = new Map();
  const routeRows = new Map();
  for (const row of projectRows) {
    const choice = modelChoice(row, "project");
    if (!choice.id) continue;
    choices.set(choice.id, { ...choice, providerID: MODEL });
    routeRows.set(choice.id, "project");
  }

  // Keep the older Integration models as low-overhead direct chat routes. They
  // are merged by visible name so the current Doubao 2.1 family is not listed
  // twice; the other older Doubao models remain available when offered.
  try {
    const integrationRows = await readInferenceModels({
      access, projectId, signal, fetcher: options.fetcher,
    });
    const visible = new Set([...choices.values()].map(choice => normalizeName(choice.name)));
    for (const row of integrationRows) {
      if (!row?.model_id || row.is_offline) continue;
      const choice = modelChoice(row, "integration");
      const key = normalizeName(choice.name);
      if (!choice.id || visible.has(key)) continue;
      visible.add(key);
      choices.set(choice.id, { ...choice, providerID: MODEL });
      routeRows.set(choice.id, "integration");
    }
  } catch (error) {
    if (error?.status === 401) throw error;
  }
  modelRoutes.clear();
  rememberRoutes(routeRows);
  return choices;
}

export function routeOfModel(id) {
  return modelRoutes.get(id)
    ?? (/^doubao-seed-2-[0-9]-.+\d{6}$/.test(id) ? "integration" : "project");
}
