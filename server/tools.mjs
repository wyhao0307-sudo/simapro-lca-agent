/**
 * 确定性工具封装层（直接调用 core/*.mjs，零第三方依赖）
 * 所有文件路径均严格限制在 workspaceDir 内，防止路径穿越。
 */

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseSimaProCsvHeaderProfile } from "../core/simapro_profiles.mjs";
import { normalizeLciJsonForAgent } from "./lci_normalizer.mjs";
import { auditLciAgainstLedger, readLedger, upsertLedgerItems } from "./ledger.mjs";
import { buildSimpleChartSnapshot, exportUnifiedOriginProject } from "./origin_exporter.mjs";
import { exportNatureSankeyPackage } from "./sankey_builder.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CORE_DIR = path.resolve(__dirname, "../core");
const EXAMPLES_DIR = path.join(CORE_DIR, "examples");

const SAFE_FILENAME_RE = /^[A-Za-z0-9._-]+$/;
const SAFE_RUN_ID_RE = /^[A-Za-z0-9_-]{6,36}$/;

const BUILTIN_EXAMPLES = {
  wastewater: {
    id: "wastewater",
    title: "单过程示例：市政污水处理厂 (1 m3)",
    file: "wastewater_lci_input.json",
    description: "包含电耗（含5%线损计算参数）、PAC、次氯酸钠、污泥焚烧与出水/废气直接排放。",
  },
  two_process_catalyst: {
    id: "two_process_catalyst",
    title: "双过程示例：改性催化剂制备 + 催化处理废水",
    file: "two_process_catalyst_lci.json",
    description: "演示上游制备过程产出 Modified catalyst 并直接连入下游废水处理过程。",
  },
};

export async function ensureWorkspace(workspaceDir) {
  const dirs = ["inputs", "outputs", "library"];
  for (const d of dirs) {
    await fs.mkdir(path.join(workspaceDir, d), { recursive: true });
  }
}

function assertSafeName(rawName, fallback = "simapro_model") {
  const base = path.basename(String(rawName || fallback).trim()).replace(/\.csv$/i, "");
  const cleaned = base.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  return cleaned || fallback;
}

export function resolveSafeOutputFile(workspaceDir, fileName) {
  const name = String(fileName || "").trim();
  if (!name || !SAFE_FILENAME_RE.test(name) || name.includes("..")) {
    throw new Error(`非法文件名 "${fileName}"，仅允许字母、数字、点、下划线与连字符。`);
  }
  const outputsDir = path.resolve(workspaceDir, "outputs");
  const target = path.resolve(outputsDir, name);
  if (!target.startsWith(outputsDir + path.sep)) {
    throw new Error("非法路径访问。");
  }
  return target;
}

export function resolveSafeRunFile(workspaceDir, runId, fileName) {
  const rid = String(runId || "").trim();
  const name = String(fileName || "").trim();
  if (!rid || !SAFE_RUN_ID_RE.test(rid) || rid.includes("..")) {
    throw new Error(`非法运行 ID "${runId}"。`);
  }
  if (!name || !SAFE_FILENAME_RE.test(name) || name.includes("..")) {
    throw new Error(`非法文件名 "${fileName}"。`);
  }
  const runsRoot = path.resolve(workspaceDir, "outputs", "runs", rid);
  const target = path.resolve(runsRoot, name);
  if (!target.startsWith(runsRoot + path.sep)) {
    throw new Error("非法路径访问。");
  }
  return target;
}

export function runCoreScript(scriptName, args = []) {
  const scriptPath = path.join(CORE_DIR, scriptName);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    child.on("error", (err) => {
      resolve({ code: 1, stdout, stderr: `${stderr}\n${err.message}`.trim() });
    });
    child.on("close", (code) => {
      resolve({ code: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

export async function listExamples() {
  return Object.values(BUILTIN_EXAMPLES).map(({ id, title, description }) => ({
    id,
    title,
    description,
  }));
}

export async function loadExample(exampleId = "wastewater") {
  const info = BUILTIN_EXAMPLES[exampleId];
  if (!info) {
    throw new Error(
      `未找到内置案例 "${exampleId}"，可选值：${Object.keys(BUILTIN_EXAMPLES).join(", ")}`
    );
  }
  const raw = await fs.readFile(path.join(EXAMPLES_DIR, info.file), "utf8");
  return {
    id: info.id,
    title: info.title,
    data: JSON.parse(raw.replace(/^\uFEFF/, "")),
  };
}

function escapeCsvCell(val) {
  const s = String(val ?? "");
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export async function getLibraryStatus(workspaceDir) {
  await ensureWorkspace(workspaceDir);
  const indexPath = path.join(workspaceDir, "library", "library_index.json");
  try {
    const [raw, st] = await Promise.all([fs.readFile(indexPath, "utf8"), fs.stat(indexPath)]);
    const parsed = JSON.parse(raw);
    const count = Number.isFinite(parsed.count)
      ? parsed.count
      : Array.isArray(parsed.entries)
      ? parsed.entries.length
      : 0;
    return {
      ok: true,
      exists: true,
      count,
      index_id: parsed.index_id || null,
      updated_at: st.mtime.toISOString(),
    };
  } catch (err) {
    if (err.code === "ENOENT") {
      return { ok: true, exists: false, count: 0, index_id: null, updated_at: null };
    }
    throw err;
  }
}

export async function clearLibraryIndex(workspaceDir) {
  await ensureWorkspace(workspaceDir);
  const indexPath = path.join(workspaceDir, "library", "library_index.json");
  await fs.rm(indexPath, { force: true });
  return { ok: true, count: 0 };
}

export async function getSimaProProfile(workspaceDir) {
  await ensureWorkspace(workspaceDir);
  const profilePath = path.join(workspaceDir, "library", "simapro_profile.json");
  try {
    const raw = await fs.readFile(profilePath, "utf8");
    const parsed = JSON.parse(raw);
    return { ok: true, exists: true, profile: parsed };
  } catch (err) {
    if (err.code === "ENOENT") {
      return { ok: true, exists: false, profile: null };
    }
    throw err;
  }
}

export async function saveSimaProProfile(workspaceDir, rawCsvContent) {
  await ensureWorkspace(workspaceDir);
  const profile = parseSimaProCsvHeaderProfile(rawCsvContent);
  const profilePath = path.join(workspaceDir, "library", "simapro_profile.json");
  await fs.writeFile(profilePath, JSON.stringify(profile, null, 2), "utf8");
  return { ok: true, profile };
}

export async function clearSimaProProfile(workspaceDir) {
  await ensureWorkspace(workspaceDir);
  const profilePath = path.join(workspaceDir, "library", "simapro_profile.json");
  await fs.rm(profilePath, { force: true });
  return { ok: true, exists: false, profile: null };
}

export async function extractLibraryFromRawFile(
  workspaceDir,
  { rawPath, headerSnippet = "", isCsv = true, merge = true }
) {
  await ensureWorkspace(workspaceDir);
  const incomingPath = path.join(workspaceDir, "library", "_incoming_index.json");
  const indexPath = path.join(workspaceDir, "library", "library_index.json");

  const flag = isCsv ? "--from-csv" : "--from-list";
  const res = await runCoreScript("build_background_dict.mjs", [
    flag,
    rawPath,
    "--out",
    incomingPath,
  ]);

  if (res.code !== 0) {
    await fs.rm(incomingPath, { force: true });
    throw new Error(res.stderr || res.stdout || "提取背景库索引失败");
  }

  const incoming = JSON.parse(await fs.readFile(incomingPath, "utf8"));
  await fs.rm(incomingPath, { force: true });

  const incomingEntries = Array.isArray(incoming.entries) ? incoming.entries : [];
  let mergedEntries = incomingEntries;
  let added = incomingEntries.length;

  if (merge !== false) {
    try {
      const existingRaw = await fs.readFile(indexPath, "utf8");
      const existing = JSON.parse(existingRaw);
      const map = new Map();
      for (const item of existing.entries || []) {
        map.set(`${item.simapro_exact_name}||${item.unit}`, item);
      }
      added = 0;
      for (const item of incomingEntries) {
        const key = `${item.simapro_exact_name}||${item.unit}`;
        if (!map.has(key)) added++;
        map.set(key, item);
      }
      mergedEntries = [...map.values()];
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
  }

  const indexId = crypto
    .createHash("sha256")
    .update(JSON.stringify(mergedEntries))
    .digest("hex")
    .slice(0, 12);

  const finalPayload = {
    generated_at: new Date().toISOString(),
    index_id: indexId,
    source_type: incoming.source_type,
    count: mergedEntries.length,
    entries: mergedEntries,
  };
  await fs.writeFile(indexPath, JSON.stringify(finalPayload, null, 2), "utf8");

  let detectedProfile = null;
  if (isCsv) {
    try {
      const snippet =
        headerSnippet ||
        (await fs.readFile(rawPath, { encoding: "latin1" })).slice(0, 16384);
      const saved = await saveSimaProProfile(workspaceDir, snippet);
      detectedProfile = saved.profile;
    } catch {
      // ignore if partial csv lacks headers
    }
  }

  return {
    ok: true,
    index_id: indexId,
    count: mergedEntries.length,
    total: mergedEntries.length,
    added,
    extracted_batch: incomingEntries.length,
    source_type: incoming.source_type,
    detected_profile: detectedProfile,
    sample_entries: mergedEntries.slice(0, 10),
    log: res.stdout,
  };
}

export async function extractLibrary(
  workspaceDir,
  { content, sourceKind = "clipboard", merge = true }
) {
  await ensureWorkspace(workspaceDir);
  const text = String(content || "").trim();
  if (!text) {
    throw new Error("粘贴的 SimaPro 文本内容不能为空。");
  }

  const isCsv =
    sourceKind === "csv" ||
    (/^\{SimaPro\b/i.test(text) && text.includes("{CSV separator:"));
  const rawPath = path.join(
    workspaceDir,
    "library",
    isCsv ? "uploaded_library.csv" : "pasted_library.txt"
  );

  await fs.writeFile(rawPath, text, isCsv ? "latin1" : "utf8");
  return await extractLibraryFromRawFile(workspaceDir, {
    rawPath,
    headerSnippet: text.slice(0, 16384),
    isCsv,
    merge,
  });
}

export async function searchLibrary(
  workspaceDir,
  { query, geo = "CN", model = "", unit = "", top = 5 }
) {
  await ensureWorkspace(workspaceDir);
  const indexPath = path.join(workspaceDir, "library", "library_index.json");
  try {
    await fs.access(indexPath);
  } catch {
    throw new Error("尚未导入本机背景库索引，请先粘贴 SimaPro 过程文本并提取索引。");
  }

  const args = [
    "--index",
    indexPath,
    "--query",
    String(query || "").trim(),
    "--geo",
    String(geo || "CN"),
    "--top",
    String(top || 5),
    "--format",
    "json",
  ];
  if (model) args.push("--model", String(model));
  if (unit) args.push("--unit", String(unit));

  const res = await runCoreScript("search_background_dict.mjs", args);
  if (res.code !== 0) {
    throw new Error(res.stderr || res.stdout || "检索背景库失败");
  }
  return JSON.parse(res.stdout);
}

async function readDictMeta(workspaceDir) {
  const metaPath = path.join(workspaceDir, "library", "dict_meta.json");
  try {
    const raw = await fs.readFile(metaPath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

async function writeDictMeta(workspaceDir, metaObj) {
  const metaPath = path.join(workspaceDir, "library", "dict_meta.json");
  await fs.writeFile(metaPath, JSON.stringify(metaObj, null, 2), "utf8");
}

export async function readDictionary(workspaceDir) {
  await ensureWorkspace(workspaceDir);
  const dictPath = path.join(workspaceDir, "library", "background_dict.csv");
  const [libStatus, metaObj] = await Promise.all([
    getLibraryStatus(workspaceDir),
    readDictMeta(workspaceDir),
  ]);
  const currentIndexId = libStatus.exists ? libStatus.index_id : null;

  try {
    const raw = await fs.readFile(dictPath, "utf8");
    const lines = raw
      .replace(/^\uFEFF/, "")
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0);
    const entries = [];
    let staleCount = 0;
    for (let i = 1; i < lines.length; i++) {
      // simple RFC4180 split for 4 columns
      const cols = [];
      let cur = "";
      let q = false;
      for (let j = 0; j < lines[i].length; j++) {
        const ch = lines[i][j];
        if (q) {
          if (ch === '"' && lines[i][j + 1] === '"') {
            cur += '"';
            j++;
          } else if (ch === '"') {
            q = false;
          } else {
            cur += ch;
          }
        } else if (ch === '"') {
          q = true;
        } else if (ch === ",") {
          cols.push(cur);
          cur = "";
        } else {
          cur += ch;
        }
      }
      cols.push(cur);
      if (cols[0]) {
        const alias = cols[0] ?? "";
        const meta = metaObj[alias] || null;
        const stale = !currentIndexId || !meta || meta.index_id !== currentIndexId;
        if (stale) staleCount++;
        entries.push({
          alias_zh: alias,
          simapro_exact_name: cols[1] ?? "",
          unit: cols[2] ?? "",
          source_library: cols[3] ?? "",
          system_model: meta?.system_model || "",
          category: meta?.category || "",
          obsolete: Boolean(meta?.obsolete),
          unit_status: meta?.unit_status || (cols[2] ? "verified" : "pending_unit"),
          index_id: meta?.index_id || null,
          stale,
        });
      }
    }
    return {
      exists: true,
      count: entries.length,
      stale_count: staleCount,
      current_index_id: currentIndexId,
      entries,
    };
  } catch (err) {
    if (err.code === "ENOENT") {
      return {
        exists: false,
        count: 0,
        stale_count: 0,
        current_index_id: currentIndexId,
        entries: [],
      };
    }
    throw err;
  }
}

export async function addMapping(
  workspaceDir,
  {
    alias_zh,
    simapro_exact_name,
    unit,
    source_library = "本机 SimaPro 库",
    require_index_evidence = false,
  }
) {
  await ensureWorkspace(workspaceDir);
  const aliasClean = String(alias_zh || "").trim();
  const exact = String(simapro_exact_name || "").trim();
  let finalUnit = String(unit || "").trim();
  let finalLibrary = String(source_library || "本机 SimaPro 库").trim();
  let matchedEntry = null;
  let currentIndexId = null;

  const indexPath = path.join(workspaceDir, "library", "library_index.json");
  let parsedIndex = null;
  try {
    parsedIndex = JSON.parse(await fs.readFile(indexPath, "utf8"));
    currentIndexId = parsedIndex.index_id || null;
  } catch {
    parsedIndex = null;
  }

  if (require_index_evidence) {
    if (!parsedIndex) {
      throw new Error(
        "尚未导入本机背景库索引，禁止直接写入字典。请先调用 extract_simapro_library 并通过 search_background_library 核实。"
      );
    }
    const entries = Array.isArray(parsedIndex.entries) ? parsedIndex.entries : [];
    const nameMatches = entries.filter((e) => e.simapro_exact_name === exact);
    if (nameMatches.length === 0) {
      throw new Error(
        `过程名 "${exact}" 未在当前本机背景库索引中找到，已拦截写入以防止编造过程名。`
      );
    }
    matchedEntry = nameMatches.find((e) => e.unit === finalUnit);
    if (!matchedEntry) {
      const pendingUnitMatch = nameMatches.find((e) => !e.unit);
      if (pendingUnitMatch && finalUnit) {
        matchedEntry = pendingUnitMatch;
      } else {
        const allowedUnits = [...new Set(nameMatches.map((e) => e.unit || "(待核单位)"))].join(", ");
        throw new Error(
          `过程 "${exact}" 在本机索引中的参考单位为 "${allowedUnits}"，与传入单位 "${finalUnit}" 不一致，已拦截写入！`
        );
      }
    }
    // 服务端锁定权威来源与单位
    if (matchedEntry.unit) finalUnit = matchedEntry.unit;
    finalLibrary = matchedEntry.source_library || finalLibrary;
  } else if (parsedIndex) {
    const entries = Array.isArray(parsedIndex.entries) ? parsedIndex.entries : [];
    matchedEntry = entries.find((e) => e.simapro_exact_name === exact && (!e.unit || e.unit === finalUnit)) || null;
  }

  const dictPath = path.join(workspaceDir, "library", "background_dict.csv");
  const res = await runCoreScript("build_background_dict.mjs", [
    "--add-mapping",
    "--dict",
    dictPath,
    "--alias",
    aliasClean,
    "--exact",
    exact,
    "--unit",
    finalUnit,
    "--library",
    finalLibrary,
  ]);
  if (res.code !== 0) {
    throw new Error(res.stderr || res.stdout || "写入字典失败");
  }

  const isObsolete =
    Boolean(matchedEntry?.obsolete) ||
    /\bobsolete\b/i.test(matchedEntry?.category || "") ||
    /\bobsolete\b/i.test(exact);
  const unitStatus = matchedEntry?.unit ? "verified" : "pending_unit";

  const metaObj = await readDictMeta(workspaceDir);
  metaObj[aliasClean] = {
    alias_zh: aliasClean,
    simapro_exact_name: exact,
    unit: finalUnit,
    source_library: finalLibrary,
    system_model: matchedEntry?.system_model || "",
    category: matchedEntry?.category || "",
    obsolete: isObsolete,
    unit_status: unitStatus,
    index_id: matchedEntry ? currentIndexId : null,
    verified_at: new Date().toISOString(),
  };
  await writeDictMeta(workspaceDir, metaObj);

  const current = await readDictionary(workspaceDir);
  return {
    ok: true,
    message: res.stdout,
    obsolete: isObsolete,
    unit_status: unitStatus,
    warning: isObsolete
      ? "⚠️ 已写入字典，但该条目属于过期过程 (Obsolete)，建议优先寻找非过期替代并记录差异。"
      : unitStatus === "pending_unit"
      ? "⚠️ 该条目来自无单位列表，参考单位为人工补填，导入 SimaPro 前请核对 Products 行。"
      : "",
    dict_count: current.count,
    entries: current.entries,
  };
}

export async function deleteMapping(workspaceDir, aliasZh) {
  await ensureWorkspace(workspaceDir);
  const target = String(aliasZh || "").trim();
  if (!target) {
    throw new Error("待删除的中文别名不能为空。");
  }
  const dictPath = path.join(workspaceDir, "library", "background_dict.csv");
  const current = await readDictionary(workspaceDir);
  const remaining = current.entries.filter((e) => e.alias_zh.trim() !== target);
  const removed = current.entries.length - remaining.length;

  const lines = ["alias_zh,simapro_exact_name,unit,source_library"];
  for (const e of remaining) {
    lines.push(
      [
        escapeCsvCell(e.alias_zh),
        escapeCsvCell(e.simapro_exact_name),
        escapeCsvCell(e.unit),
        escapeCsvCell(e.source_library),
      ].join(",")
    );
  }
  await fs.writeFile(dictPath, lines.join("\r\n") + "\r\n", "utf8");

  const metaObj = await readDictMeta(workspaceDir);
  if (Object.prototype.hasOwnProperty.call(metaObj, target)) {
    delete metaObj[target];
    await writeDictMeta(workspaceDir, metaObj);
  }

  const updated = await readDictionary(workspaceDir);
  return {
    ok: true,
    removed,
    dict_count: updated.count,
    stale_count: updated.stale_count,
    entries: updated.entries,
  };
}

export async function generateAndValidate(
  workspaceDir,
  {
    lci_json = null,
    example_id = null,
    output_name = "",
    simapro_version = "",
    csv_format_version = "",
    decimal = "",
    delimiter = "",
    date_separator = "",
    short_date_format = "",
    use_dict = true,
    allow_stale_dict = false,
    unit_mismatch_mode = "block",
    auto_repair = false,
  }
) {
  await ensureWorkspace(workspaceDir);
  let payloadData = lci_json;
  if (!payloadData && example_id) {
    const loaded = await loadExample(example_id);
    payloadData = loaded.data;
  }
  if (!payloadData) {
    throw new Error("请提供结构化清单 lci_json 或指定 example_id。");
  }
  if (typeof payloadData === "string") {
    payloadData = JSON.parse(payloadData);
  }

  let repairNotes = [];
  if (auto_repair) {
    const normRes = normalizeLciJsonForAgent(payloadData);
    payloadData = normRes.normalized;
    repairNotes = normRes.repairs;
  }

  const profileInfo = await getSimaProProfile(workspaceDir);
  const calibrated = profileInfo.exists ? profileInfo.profile : null;
  const finalSimaProVer = String(simapro_version || calibrated?.simapro_version || "9.0.0.48");
  const finalCsvFmtVer = String(csv_format_version || calibrated?.csv_format_version || "8.0.5");
  const finalDecimal = (decimal || calibrated?.decimal || "dot") === "comma" ? "comma" : "dot";
  const finalDelimiter = (delimiter || calibrated?.delimiter || "semicolon") === "comma" ? "comma" : "semicolon";
  const finalDateSep = String(date_separator || calibrated?.date_separator || "-");
  const finalShortDate = String(short_date_format || calibrated?.short_date_format || "yyyy-MM-dd");

  const baseName = assertSafeName(output_name || `simapro_lca_${Date.now()}`);
  const runId = crypto.randomUUID().slice(0, 8);
  const runDir = path.join(workspaceDir, "inputs", `_run_${runId}`);
  await fs.mkdir(runDir, { recursive: true });

  const inputJsonPath = path.join(runDir, `${baseName}.json`);
  const stagingCsvPath = path.join(runDir, `${baseName}.csv`);
  const stagingChecklistPath = path.join(runDir, `${baseName}_mapping_checklist.md`);
  const csvFileName = `${baseName}.csv`;
  const checklistFileName = `${baseName}_mapping_checklist.md`;
  const outCsvPath = path.join(workspaceDir, "outputs", csvFileName);
  const outChecklistPath = path.join(workspaceDir, "outputs", checklistFileName);
  const immutableRunDir = path.join(workspaceDir, "outputs", "runs", runId);
  const immutableCsvPath = path.join(immutableRunDir, csvFileName);
  const immutableChecklistPath = path.join(immutableRunDir, checklistFileName);

  await fs.writeFile(inputJsonPath, JSON.stringify(payloadData, null, 2), "utf8");

  const safeUnitMode = ["warn", "convert", "block"].includes(unit_mismatch_mode)
    ? unit_mismatch_mode
    : "block";

  const genArgs = [
    "--input",
    inputJsonPath,
    "--out",
    stagingCsvPath,
    "--checklist",
    stagingChecklistPath,
    "--simapro-version",
    finalSimaProVer,
    "--csv-format-version",
    finalCsvFmtVer,
    "--unit-mismatch-mode",
    safeUnitMode,
    "--delimiter",
    finalDelimiter,
    "--decimal",
    finalDecimal,
    "--date-separator",
    finalDateSep,
    "--short-date-format",
    finalShortDate,
  ];

  let dictUsed = false;
  let staleDictCount = 0;
  let skippedStaleAliases = [];
  if (use_dict) {
    const dictInfo = await readDictionary(workspaceDir);
    if (dictInfo.exists && dictInfo.entries.length > 0) {
      const staleEntries = dictInfo.entries.filter((e) => e.stale);
      const activeEntries = dictInfo.entries.filter((e) => !e.stale);
      staleDictCount = staleEntries.length;

      let entriesForRun = [];
      if (allow_stale_dict === true) {
        entriesForRun = dictInfo.entries;
      } else {
        entriesForRun = activeEntries;
        skippedStaleAliases = staleEntries.map((e) => e.alias_zh);
      }

      if (entriesForRun.length > 0) {
        const frozenDictPath = path.join(runDir, "_frozen_dict.csv");
        const dictLines = ["alias_zh,simapro_exact_name,unit,source_library,stale"];
        for (const e of entriesForRun) {
          dictLines.push(
            [
              escapeCsvCell(e.alias_zh),
              escapeCsvCell(e.simapro_exact_name),
              escapeCsvCell(e.unit),
              escapeCsvCell(e.source_library),
              e.stale ? "true" : "false",
            ].join(",")
          );
        }
        await fs.writeFile(frozenDictPath, dictLines.join("\r\n") + "\r\n", "utf8");
        genArgs.push("--dict", frozenDictPath);
        dictUsed = true;
      }
    }
  }

  try {
    const genRes = await runCoreScript("generate_simapro_csv.mjs", genArgs);
    if (genRes.code !== 0) {
      return {
        ok: false,
        stage: "generate",
        run_id: runId,
        error: genRes.stderr || genRes.stdout || "生成 SimaPro CSV 失败",
      };
    }

    const valRes = await runCoreScript("validate_simapro_csv.mjs", ["--file", stagingCsvPath]);
    if (valRes.code !== 0) {
      return {
        ok: false,
        stage: "validate",
        run_id: runId,
        error: valRes.stderr || valRes.stdout || "离线校验未通过",
      };
    }

    const checklistRaw = await fs.readFile(stagingChecklistPath, "utf8");
    let checkedChecklist = checklistRaw.replace(
      "- [ ] **1. 离线通过（待校验脚本确认）**：已由脚本生成，需通过 `validate_simapro_csv.mjs` 结构、编码、公式、分配与引用校验",
      `- [x] **1. 离线通过**（Run \`${runId}\`）：已由生成与校验脚本共同验证结构、编码、公式、分配与引用`
    );
    if (skippedStaleAliases.length > 0) {
      checkedChecklist += `\n\n## 过期字典自动跳过说明\n\n以下 ${skippedStaleAliases.length} 项原字典映射因本机背景库索引已清空或变更，本次已自动跳过（退回 \`TODO_LINK__\` 占位符），请重新检索核实后再链接：\n- ${skippedStaleAliases.join("、")}\n`;
    }

    await fs.mkdir(immutableRunDir, { recursive: true });
    await fs.copyFile(stagingCsvPath, immutableCsvPath);
    await fs.writeFile(immutableChecklistPath, checkedChecklist, "utf8");
    await fs.copyFile(stagingCsvPath, outCsvPath);
    await fs.writeFile(outChecklistPath, checkedChecklist, "utf8");

    const warnings = genRes.stdout
      .split(/\r?\n/)
      .filter((l) => l.startsWith("   - "))
      .map((l) => l.slice(5).trim());
    if (skippedStaleAliases.length > 0) {
      warnings.unshift(
        `检测到 ${skippedStaleAliases.length} 项过期字典映射（${skippedStaleAliases.join(
          "、"
        )}），因原背景库索引已清空/变更已自动跳过并退回占位符（如需草稿沿用可勾选“允许沿用过期字典”）。`
      );
    }
    const unverifiedMatch = genRes.stdout.match(/UNVERIFIED_EXTERNAL_COUNT=(\d+)/);
    const unverifiedExternalCount = unverifiedMatch ? Number(unverifiedMatch[1]) : 0;
    const staleMatch = genRes.stdout.match(/STALE_MATCHED_COUNT=(\d+)/);
    const staleMatchedCount = staleMatch ? Number(staleMatch[1]) : 0;
    const directMatch = genRes.stdout.match(/DIRECT_EMISSION_COUNT=(\d+)/);
    const directEmissionCount = directMatch ? Number(directMatch[1]) : 0;
    const csvRaw = await fs.readFile(immutableCsvPath, "latin1");
    const placeholderMatches = csvRaw.match(/TODO_LINK__[A-Za-z0-9_]+/g) || [];
    const placeholderCount = new Set(placeholderMatches).size;
    const csvSha256 = crypto.createHash("sha256").update(csvRaw, "latin1").digest("hex");
    const csvSummary = summarizeCsvText(csvRaw);

    // 比对历史运行记录，避免生成完全相同的文件却让用户白白重导
    const history = await readRunHistory(workspaceDir);
    const prevRun = history.length > 0 ? history[history.length - 1] : null;
    const unchangedFromPrevious = Boolean(prevRun && prevRun.csv_sha256 === csvSha256);
    if (unchangedFromPrevious) {
      warnings.unshift(
        `内容未变化提醒：本次生成的 CSV 与上一版 Run #${prevRun.run_id} 字节完全一致（SHA-256: ${csvSha256.slice(
          0,
          10
        )}），无需重复导入 SimaPro。`
      );
    }

    // 研究清单台账完整性审计
    const ledgerData = await readLedger(workspaceDir);
    const ledgerAudit = auditLciAgainstLedger(payloadData, ledgerData.items);
    if (ledgerAudit.omitted_items.length > 0) {
      warnings.unshift(
        `研究台账遗漏提醒：台账中已有 ${ledgerAudit.omitted_items
          .map((x) => x.item_name)
          .join("、")} 共 ${ledgerAudit.omitted_items.length} 项未出现在当前 CSV 中，本次仅可作“演练草稿”。`
      );
    }
    if (ledgerAudit.conflicts?.length > 0) {
      for (const cf of ledgerAudit.conflicts) {
        warnings.unshift(`台账口径冲突：${cf.message}`);
      }
    }
    if (ledgerAudit.missing_exclusion_reasons?.length > 0) {
      for (const mr of ledgerAudit.missing_exclusion_reasons) {
        warnings.unshift(`台账排除理由缺失：${mr.message}`);
      }
    }

    // 字典命中明细审计
    const dictInfoForAudit = await readDictionary(workspaceDir);
    const dictAliasSet = new Set(
      (dictInfoForAudit.entries || []).filter((e) => !e.stale || allow_stale_dict).map((e) => e.alias_zh)
    );
    const dictMatchAudit = [];
    for (const p of payloadData.processes || []) {
      for (const secKey of ["materials_fuels", "electricity_heat", "waste_to_treatment"]) {
        for (const it of p[secKey] || []) {
          const zh = it.zh_name || it.name || it.simapro_name || "-";
          let reason = "placeholder_todo";
          if (it.simapro_name && String(it.simapro_name).startsWith("TODO_LINK__")) {
            reason = "explicit_todo_placeholder";
          } else if (it.simapro_name) {
            reason = "explicit_name_or_internal";
          } else if (use_dict && dictAliasSet.has(zh)) {
            reason = "matched_dict";
          } else if (use_dict && skippedStaleAliases.includes(zh)) {
            reason = "skipped_stale_dict";
          } else if (!use_dict) {
            reason = "dict_disabled";
          }
          dictMatchAudit.push({ zh_name: zh, section: secKey, match_status: reason });
        }
      }
    }

    const releaseStatus =
      placeholderCount === 0 &&
      unverifiedExternalCount === 0 &&
      staleMatchedCount === 0 &&
      ledgerAudit.omitted_items.length === 0 &&
      ledgerAudit.pending_items.length === 0 &&
      (ledgerAudit.conflicts?.length || 0) === 0 &&
      (ledgerAudit.missing_exclusion_reasons?.length || 0) === 0
        ? "ready_for_import_check"
        : "draft_drill_only";

    if (
      ledgerAudit.omitted_items.length > 0 ||
      (ledgerAudit.conflicts?.length || 0) > 0 ||
      (ledgerAudit.missing_exclusion_reasons?.length || 0) > 0
    ) {
      if (ledgerAudit.omitted_items.length > 0) {
        checkedChecklist += `\n\n## 研究台账遗漏与发布门控 (${releaseStatus})\n\n以下台账项尚未写入本次 CSV：\n${ledgerAudit.omitted_items
          .map((x) => `- **${x.item_name}**（状态：${x.status}）：${x.raw_note || "待补充"}`)
          .join("\n")}\n`;
      }
      if (ledgerAudit.conflicts?.length > 0) {
        checkedChecklist += `\n\n## 台账数量/单位/流向冲突 (${releaseStatus})\n\n${ledgerAudit.conflicts
          .map((c) => `- **${c.item_name}**：${c.message}`)
          .join("\n")}\n`;
      }
      if (ledgerAudit.missing_exclusion_reasons?.length > 0) {
        checkedChecklist += `\n\n## 排除项缺少书面理由 (${releaseStatus})\n\n${ledgerAudit.missing_exclusion_reasons
          .map((m) => `- **${m.item_name}**：${m.message}`)
          .join("\n")}\n`;
      }
      await fs.writeFile(immutableChecklistPath, checkedChecklist, "utf8");
      await fs.writeFile(outChecklistPath, checkedChecklist, "utf8");
    }

    await appendRunHistory(workspaceDir, {
      run_id: runId,
      csv_file: csvFileName,
      csv_sha256: csvSha256,
      release_status: releaseStatus,
      processes: csvSummary.processes,
      created_at: new Date().toISOString(),
    });

    return {
      ok: true,
      run_id: runId,
      validation_status: "offline_structure_passed",
      release_status: releaseStatus,
      csv_sha256: csvSha256,
      unchanged_from_previous: unchangedFromPrevious,
      previous_run_id: unchangedFromPrevious ? prevRun.run_id : null,
      csv_summary: csvSummary,
      dict_match_audit: dictMatchAudit,
      ledger_audit: ledgerAudit,
      dict_used: dictUsed,
      stale_dict_count: staleDictCount,
      skipped_stale_aliases: skippedStaleAliases,
      stale_matched_count: staleMatchedCount,
      csv_file: csvFileName,
      checklist_file: checklistFileName,
      csv_download_url: `/api/runs/${encodeURIComponent(runId)}/${encodeURIComponent(csvFileName)}`,
      checklist_download_url: `/api/runs/${encodeURIComponent(runId)}/${encodeURIComponent(
        checklistFileName
      )}`,
      warnings,
      repair_notes: repairNotes,
      profile_used: calibrated ? { simapro_version: finalSimaProVer, csv_format_version: finalCsvFmtVer, decimal: finalDecimal, delimiter: finalDelimiter } : null,
      synced_lci: payloadData,
      placeholder_count: placeholderCount,
      unverified_external_count: unverifiedExternalCount,
      direct_emission_count: directEmissionCount,
      csv_format_version: finalCsvFmtVer,
      unit_mismatch_mode: safeUnitMode,
      generate_log: genRes.stdout,
      validate_log: valRes.stdout,
      import_guide: {
        simapro_version: finalSimaProVer,
        steps: [
          "1. 打开 SimaPro 顶部菜单 File → Import → SimaPro CSV（中文开发版对应 文件 → 导入），选中刚下载的 CSV。",
          "2. 在导入弹窗逐项选好：Format 选 SimaPro CSV；Object link method 选第 3 项 (Try to link imported objects to existing objects first)；CSV separator 选 " +
            (finalDelimiter === "comma" ? "Comma" : "Semicolon") +
            "；取消勾选覆盖已有过程 (不勾选 Overwrite)，点 OK 导入。",
          "3. 导入后去左侧 Inventory → Processes（或按顶部放大镜搜索过程名）打开核对，确认原料列表无红色未连接项。",
          "4. 选中该过程后点顶部 Calculate → Analyze（或工具栏计算器/网络分析图标），在弹出窗口确认基准数量与选择评价方法（如 IPCC 2013 GWP 100a 或 ReCiPe 2016 Midpoint (H)），再点 Calculate。",
        ],
      },
    };
  } finally {
    await fs.rm(runDir, { recursive: true, force: true });
  }
}

export function summarizeCsvText(csvRaw) {
  const lines = String(csvRaw || "").split(/\r?\n/);
  const processes = [];
  let inProc = false;
  let expecting = null;
  let curSec = null;
  let curProc = null;

  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (expecting) {
      if (expecting === "Category type") curProc.category_type = t;
      if (expecting === "Type") curProc.type = t;
      if (expecting === "Process name") curProc.process_name = t;
      expecting = null;
      continue;
    }
    if (!t) continue;
    if (t === "Process") {
      inProc = true;
      curSec = null;
      curProc = { start_line: i + 1, process_name: "", category_type: "", type: "", products: [] };
      continue;
    }
    if (!inProc) continue;
    if (t === "End") {
      if (curProc) processes.push(curProc);
      inProc = false;
      curProc = null;
      curSec = null;
      continue;
    }
    if (["Category type", "Type", "Process name", "Status", "Geography", "Time period", "Process identifier", "Comment", "Allocation rules"].includes(t)) {
      curSec = null;
      expecting = t;
      continue;
    }
    if (["Products", "Waste treatment", "Materials/fuels", "Electricity/heat", "Waste to treatment"].includes(t)) {
      curSec = t;
      continue;
    }
    if ((curSec === "Products" || curSec === "Waste treatment") && curProc) {
      const cols = lines[i].split(/;|,/);
      curProc.products.push({
        line: i + 1,
        product_name: (cols[0] || "").trim(),
        unit: (cols[1] || "").trim(),
        amount: (cols[2] || "").trim(),
      });
    }
  }
  return {
    line_count: lines.length,
    process_count: processes.length,
    processes: processes.filter((p) => !p.process_name.startsWith("TODO_LINK__")),
  };
}

async function readRunHistory(workspaceDir) {
  const p = path.join(workspaceDir, "outputs", "run_history.json");
  try {
    const raw = await fs.readFile(p, "utf8");
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

async function appendRunHistory(workspaceDir, record) {
  const arr = await readRunHistory(workspaceDir);
  arr.push(record);
  const p = path.join(workspaceDir, "outputs", "run_history.json");
  await fs.writeFile(p, JSON.stringify(arr.slice(-30), null, 2), "utf8");
}

export async function inspectGeneratedRun(
  workspaceDir,
  { run_id = "", line_start = 1, line_end = 120, compare_run_id = "" } = {}
) {
  await ensureWorkspace(workspaceDir);
  const history = await readRunHistory(workspaceDir);
  let targetRunId = String(run_id || "").trim();
  if (!targetRunId && history.length > 0) {
    targetRunId = history[history.length - 1].run_id;
  }
  if (!targetRunId) {
    throw new Error("当前尚无已生成的运行记录，请先生成 CSV。");
  }
  const runDir = path.resolve(workspaceDir, "outputs", "runs", targetRunId);
  const files = await fs.readdir(runDir);
  const csvName = files.find((f) => f.endsWith(".csv"));
  if (!csvName) {
    throw new Error(`Run ${targetRunId} 中未找到 CSV 文件。`);
  }
  const csvPath = resolveSafeRunFile(workspaceDir, targetRunId, csvName);
  const csvRaw = await fs.readFile(csvPath, "latin1");
  const lines = csvRaw.split(/\r?\n/);
  const startIdx = Math.max(1, Number(line_start) || 1);
  const endIdx = Math.min(lines.length, Math.max(startIdx, Number(line_end) || startIdx + 100));
  const snippet = lines
    .slice(startIdx - 1, endIdx)
    .map((l, idx) => `${startIdx + idx}: ${l}`)
    .join("\n");
  const sha256 = crypto.createHash("sha256").update(csvRaw, "latin1").digest("hex");

  let diffInfo = null;
  if (compare_run_id) {
    const cmpDir = path.resolve(workspaceDir, "outputs", "runs", String(compare_run_id).trim());
    const cmpFiles = await fs.readdir(cmpDir);
    const cmpCsv = cmpFiles.find((f) => f.endsWith(".csv"));
    if (cmpCsv) {
      const cmpRaw = await fs.readFile(resolveSafeRunFile(workspaceDir, compare_run_id, cmpCsv), "latin1");
      const cmpSha = crypto.createHash("sha256").update(cmpRaw, "latin1").digest("hex");
      const cmpLines = cmpRaw.split(/\r?\n/);
      const changedLines = [];
      const maxL = Math.max(lines.length, cmpLines.length);
      for (let i = 0; i < maxL && changedLines.length < 20; i++) {
        if ((lines[i] || "") !== (cmpLines[i] || "")) {
          changedLines.push({ line: i + 1, prev: cmpLines[i] || "", curr: lines[i] || "" });
        }
      }
      diffInfo = {
        compare_run_id,
        identical: sha256 === cmpSha,
        changed_line_count: changedLines.length,
        changed_samples: changedLines,
      };
    }
  }

  return {
    ok: true,
    run_id: targetRunId,
    csv_file: csvName,
    csv_sha256: sha256,
    summary: summarizeCsvText(csvRaw),
    snippet_range: `${startIdx}-${endIdx}`,
    snippet,
    diff: diffInfo,
  };
}

export async function exportOutputToLocalDir(workspaceDir, { file_name, target_dir, run_id = "" }) {
  await ensureWorkspace(workspaceDir);
  const srcPath = run_id
    ? resolveSafeRunFile(workspaceDir, run_id, file_name)
    : resolveSafeOutputFile(workspaceDir, file_name);
  try {
    await fs.access(srcPath);
  } catch {
    throw new Error(`未找到已生成的输出文件 "${file_name}"。`);
  }

  const rawDir = String(target_dir || "").trim();
  if (!rawDir) {
    throw new Error("目标保存目录不能为空。");
  }
  const resolvedDir = path.resolve(rawDir);
  let st;
  try {
    st = await fs.stat(resolvedDir);
  } catch {
    throw new Error(`目标目录不存在：${resolvedDir}`);
  }
  if (!st.isDirectory()) {
    throw new Error(`目标路径不是目录：${resolvedDir}`);
  }

  const destPath = path.join(resolvedDir, path.basename(srcPath));
  await fs.copyFile(srcPath, destPath);
  return {
    ok: true,
    file_name: path.basename(srcPath),
    saved_path: destPath,
  };
}

export async function listOutputs(workspaceDir) {
  await ensureWorkspace(workspaceDir);
  const outDir = path.join(workspaceDir, "outputs");
  const items = await fs.readdir(outDir, { withFileTypes: true });
  const files = [];
  for (const it of items) {
    if (!it.isFile() || !SAFE_FILENAME_RE.test(it.name)) continue;
    const st = await fs.stat(path.join(outDir, it.name));
    files.push({
      name: it.name,
      size: st.size,
      updated_at: st.mtime.toISOString(),
      download_url: `/api/files/${encodeURIComponent(it.name)}`,
    });
  }
  files.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  return files;
}

export const TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "load_builtin_example",
      description:
        "加载内置环境工程 LCA 示例清单（单过程污水厂 wastewater 或双过程催化剂制备+水处理 two_process_catalyst），用于带初学者先练一遍或参考 JSON 字段结构。",
      parameters: {
        type: "object",
        properties: {
          example_id: {
            type: "string",
            enum: ["wastewater", "two_process_catalyst"],
            description: "示例 ID",
          },
        },
        required: ["example_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "extract_simapro_library",
      description:
        "当用户粘贴了从 SimaPro 界面按 Ctrl+C 复制的过程文本、Show as list 列表或导出的背景库 CSV 时，提取为本机背景库索引 library_index.json。",
      parameters: {
        type: "object",
        properties: {
          content: {
            type: "string",
            description: "用户提供的 SimaPro 剪贴板文本、TSV 列表或 CSV 内容",
          },
          source_kind: {
            type: "string",
            enum: ["clipboard", "csv"],
            description: "输入来源类型，默认 clipboard",
          },
        },
        required: ["content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_background_library",
      description:
        "从已提取的本机背景库索引中，按英文关键词、地理优先级和单位检索真实可用的过程候选。严禁凭记忆编造 ecoinvent 名称。",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "英文检索关键词，如 electricity medium voltage" },
          geo: { type: "string", description: "优先地理代码，如 CN、GLO、RER" },
          model: { type: "string", description: "优先系统模型，如 Cut-off, U 或 APOS, U" },
          unit: { type: "string", description: "期望单位，如 kWh、kg、m3" },
          top: { type: "integer", description: "返回条数，默认 5" },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "save_background_mapping",
      description:
        "当用户确认某个本机背景过程候选后，将“中文别名 -> SimaPro 精确全称 + 单位”写入本地字典 background_dict.csv，以便后续生成零占位符 CSV。",
      parameters: {
        type: "object",
        properties: {
          alias_zh: { type: "string", description: "中文别名，如 电力、二氯甲烷" },
          simapro_exact_name: {
            type: "string",
            description: "从 search_background_library 返回的精确英文全称",
          },
          unit: { type: "string", description: "参考单位，如 kWh、kg" },
          source_library: { type: "string", description: "来源库备注" },
        },
        required: ["alias_zh", "simapro_exact_name", "unit"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "generate_and_validate_csv",
      description:
        "将整理好的结构化 LCI JSON（或内置 example_id）转为严格纯 ASCII 的 SimaPro CSV 和中文映射核对单，并自动执行离线防炸校验。",
      parameters: {
        type: "object",
        properties: {
          lci_json: {
            type: "object",
            description:
              "结构化 LCI 对象。过程名/物质名/参数名/comment 须纯 ASCII；category_type 仅允许 6 个官方目录值（禁止填 unit process）；type 仅允许 Unit process 或 System；生物圈未指定 sub_compartment 留空字符串；运输写入 materials_fuels。",
            properties: {
              project: { type: "string", description: "项目名称" },
              functional_unit: { type: "string", description: "功能单位说明" },
              system_boundary: { type: "string", description: "系统边界说明" },
              processes: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    zh_name: { type: "string", description: "过程中文名" },
                    simapro_name: { type: "string", description: "纯 ASCII SimaPro 过程名" },
                    category_type: {
                      type: "string",
                      enum: ["material", "energy", "transport", "processing", "use", "waste treatment"],
                      description: "SimaPro 官方目录类型，严禁填 unit process",
                    },
                    type: {
                      type: "string",
                      enum: ["Unit process", "System"],
                      description: "过程类型，默认 Unit process",
                    },
                    geography: { type: "string", description: "地理代码，如 CN、GLO、RER" },
                    time_period: { type: "string", description: "年份，如 2024" },
                    allocation_rules: { type: "string", description: "纯 ASCII 分配规则说明" },
                    products: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          simapro_name: { type: "string" },
                          unit: { type: "string" },
                          amount: { type: ["number", "string"] },
                          allocation: { type: "string" },
                          waste_type: { type: "string" },
                          category: { type: "string" },
                        },
                        required: ["simapro_name", "unit", "amount"],
                      },
                    },
                    waste_treatment: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          simapro_name: { type: "string" },
                          unit: { type: "string" },
                          amount: { type: ["number", "string"] },
                          waste_type: { type: "string" },
                          category: { type: "string" },
                        },
                        required: ["simapro_name", "unit", "amount"],
                      },
                    },
                    materials_fuels: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          zh_name: { type: "string" },
                          simapro_name: { type: "string" },
                          ascii_slug: { type: "string" },
                          unit: { type: "string" },
                          amount: { type: ["number", "string"] },
                          search_hint: { type: "string" },
                          data_source: { type: "string" },
                          ref_type: { type: "string", enum: ["internal", "external"] },
                        },
                        required: ["zh_name", "unit", "amount"],
                      },
                    },
                    electricity_heat: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          zh_name: { type: "string" },
                          simapro_name: { type: "string" },
                          ascii_slug: { type: "string" },
                          unit: { type: "string" },
                          amount: { type: ["number", "string"] },
                          search_hint: { type: "string" },
                          data_source: { type: "string" },
                        },
                        required: ["zh_name", "unit", "amount"],
                      },
                    },
                    waste_to_treatment: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          zh_name: { type: "string" },
                          simapro_name: { type: "string" },
                          ascii_slug: { type: "string" },
                          unit: { type: "string" },
                          amount: { type: ["number", "string"] },
                          search_hint: { type: "string" },
                          data_source: { type: "string" },
                        },
                        required: ["zh_name", "unit", "amount"],
                      },
                    },
                    emissions_air: { type: "array", items: { type: "object" } },
                    emissions_water: { type: "array", items: { type: "object" } },
                    input_parameters: { type: "array", items: { type: "object" } },
                    calculated_parameters: { type: "array", items: { type: "object" } },
                  },
                  required: ["simapro_name", "category_type"],
                },
              },
            },
            required: ["project", "processes"],
          },
          example_id: {
            type: "string",
            enum: ["wastewater", "two_process_catalyst"],
            description: "若直接生成内置示例可传此字段代替 lci_json",
          },
          output_name: {
            type: "string",
            description: "输出文件前缀（仅限字母数字下划线连字符，如 my_wwtp_model）",
          },
          simapro_version: {
            type: "string",
            description: "目标 SimaPro 版本号，如 9.0.0.48 或 9.5.0.0",
          },
          csv_format_version: {
            type: "string",
            description: "CSV 文件头 Format version，默认 8.0.5（已于 9.0.0.48 实机验证）",
          },
          decimal: {
            type: "string",
            enum: ["dot", "comma"],
            description: "小数点格式，默认 dot",
          },
          unit_mismatch_mode: {
            type: "string",
            enum: ["block", "convert", "warn"],
            description: "同量纲单位不一致处理模式，默认 block",
          },
          use_dict: {
            type: "boolean",
            description: "是否自动应用本机有效字典链接，默认 true",
          },
          allow_stale_dict: {
            type: "boolean",
            description: "草稿模式下是否允许沿用已清空/变更索引的过期字典，默认 false（自动跳过过期项）",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "inspect_generated_run",
      description:
        "只读检视已生成 CSV 产物的实际行内容、过程名、产品名、SHA-256 哈希与两版运行差异。排查导入报错时必须优先调用此工具，禁止让用户反复开记事本复制原文。",
      parameters: {
        type: "object",
        properties: {
          run_id: { type: "string", description: "运行 ID（留空默认检查最新一次运行）" },
          line_start: { type: "integer", description: "起始行号，默认 1" },
          line_end: { type: "integer", description: "结束行号，默认 120" },
          compare_run_id: { type: "string", description: "可选：对比另一版 run_id 的行级差异" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "update_research_ledger",
      description:
        "将用户提到的研究清单项、口径冲突（如 12 kg vs 12 斤、两笔电表是否重叠）、暂估状态或书面排除理由持久化写入研究台账，防止多轮对话静默丢项。",
      parameters: {
        type: "object",
        properties: {
          items: {
            type: "array",
            items: {
              type: "object",
              properties: {
                flow_id: { type: "string", description: "唯一流标识，如 flow_glass_cullet" },
                item_name: { type: "string", description: "清单项名称，如 砂、水、脱模剂、废砖" },
                flow_role: { type: "string", description: "流角色，如 raw_material / energy / product / waste / emission" },
                direction: { type: "string", enum: ["input", "output", "waste", "emission", "unknown"] },
                source_ref: { type: "string", description: "原始记录位置或页码行号" },
                raw_note: { type: "string", description: "原文记录或冲突备注" },
                value: { type: ["number", "string", "null"] },
                unit: { type: "string" },
                basis: { type: "string", description: "核算基准，如 单批次 / 18块合格砖" },
                status: {
                  type: "string",
                  enum: ["unreviewed", "confirmed", "pending_clarification", "excluded_with_reason", "draft_assumed"],
                },
                exclusion_reason: { type: "string", description: "若 status 为 excluded_with_reason，填写书面排除理由" },
                source_type: { type: "string", description: "一手 / 二手 / 未标注" },
                acquisition: { type: "string", description: "实测 / 计算 / 估算 / 未标注" },
              },
              required: ["item_name", "status"],
            },
          },
        },
        required: ["items"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "export_formal_origin_figure",
      description:
        "从对话直接导出可编辑 Origin 工程 (.opju) 及可重建数据脚本（本机 Origin COM 可用时直接返回 .opju 下载链接；不可用时返回待生成工程重建包）。当用户需要科研图或 Origin 文件时必须调用本工具，禁止教用户手动在 Origin 软件里一步步画图。最简用法：直接传 title、categories、values、y_label、y_units、chart_type 即可自动生成 .opju。",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string", description: "图件或项目标题（如 Glass Tile GWP Contribution）" },
          functional_unit: { type: "string", description: "功能单位（如 1 kg Glass tile）" },
          method_name: { type: "string", description: "LCIA 评价方法（如 ReCiPe 2016 Midpoint (H)）" },
          categories: {
            type: "array",
            items: { type: "string" },
            description: "X/类别轴标签列表（请统一使用英文期刊标准命名，如 [\"Cement (7.5 kg)\", \"Electricity (3.4 kWh)\"] 或 ReCiPe 18 类）",
          },
          values: {
            type: "array",
            items: { type: ["number", "string", "null"] },
            description: "单系列数值列表（数字或 null，保留 0 与负值）",
          },
          series: {
            type: "array",
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                units: { type: "string" },
                values: { type: "array", items: { type: ["number", "string", "null"] } },
              },
            },
            description: "多系列矩阵（如 18 类环境影响堆叠图：传 [{name:\"Cement\", values:[...]}, {name:\"Electricity\", values:[...]}]）",
          },
          series_name: { type: "string", description: "数据系列名，默认 Contribution" },
          x_label: { type: "string", description: "分类轴标题（英文，如 Process stage / Impact category）" },
          y_label: { type: "string", description: "数值轴标题（英文，如 Climate change / Normalized impact）" },
          y_units: { type: "string", description: "数值单位（如 kg CO2 eq、person yr、%），脚本会自动转 Origin 科学上下标" },
          chart_type: {
            type: "string",
            enum: ["horizontal_bar", "stacked_100_bar", "log_horizontal_bar", "column"],
            description: "T1 热点贡献用 horizontal_bar；T2 全18类特征化用 stacked_100_bar(配 series)；T3 跨多数量级标准化用 log_horizontal_bar；T4 方案对比用 column",
          },
          figure_width: {
            type: "string",
            enum: ["single_90mm", "double_180mm"],
            description: "期刊栏宽：single_90mm (单栏90mm) 或 double_180mm (双栏180mm)",
          },
          value_labels: {
            type: "array",
            items: { type: "string" },
            description: "可选：柱端标注文字列表（未传时 horizontal_bar 自动生成 '数值 (占比%)'）",
          },
          sort_descending: {
            type: "boolean",
            description: "可选：horizontal_bar 是否按绝对值降序将最大项排到顶部（<=10类默认 true，18 类固定顺序传 false）",
          },
          caption: { type: "string", description: "图注说明" },
          chart_snapshot: {
            type: "object",
            description: "完整多工作表绘图数据快照（可选；若已传 categories+values 则无需填写）",
          },
          parsed_results: { type: "object", description: "已解析的 SimaPro 结果对象（若未传 chart_snapshot 可传此项）" },
          formal_only: { type: "boolean", description: "是否仅允许正式结论图（默认 false）" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "export_nature_sankey",
      description:
        "导出 Nature 期刊级 3 层渐变贝塞尔 LCA 桑基图（原料/能耗 -> 生命周期阶段 -> 碳排放总计或多项环境影响类别），同步输出可编辑矢量 .svg、~644 dpi .png、183 mm 矢量 .pdf 与 Origin 兼容三列表 .csv。支持单指标热点分流、18 类 ReCiPe 归一化/特征化多指标流向及负值回收抵扣分支。",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string", description: "图题（英文，如 3-Tier GWP Contribution Flow）" },
          functional_unit: { type: "string", description: "功能单位（英文，如 1 kg glass tile）" },
          method_name: { type: "string", description: "LCIA 评价方法名" },
          unit: { type: "string", description: "统一量化单位（如 kg CO2 eq、person yr）" },
          y_label: { type: "string", description: "汇节点指标名称（默认 Total Footprint）" },
          target_label: { type: "string", description: "单指标终极汇节点标签（如 Net GWP Footprint）" },
          categories: { type: "array", items: { type: "string" }, description: "分类/投入过程或环境影响类别名称数组" },
          values: { type: "array", items: { type: "number" }, description: "单指标模式下各投入过程对应的贡献数值数组（支持负值）" },
          series: {
            type: "array",
            description: "多指标矩阵模式下各工序/过程系列（{ name, values: [...] }），用于自动生成 3 层多指标流向",
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                values: { type: "array", items: { type: "number" } },
              },
              required: ["name", "values"],
            },
          },
          category_units: { type: "array", items: { type: "string" }, description: "多指标矩阵各影响类别的原始单位数组" },
          top_categories: { type: "integer", description: "多指标矩阵时展示的最显著影响类别数（默认 6）" },
          stage_map: { type: "object", description: "可选自定义过程->阶段映射表 { 过程名: 阶段名 }" },
          tier_titles: { type: "array", items: { type: "string" }, description: "可选各列标题（英文）" },
          links: {
            type: "array",
            description: "可选显式多层级边列表（{ source, target, value, unit?, is_credit? }）",
            items: {
              type: "object",
              properties: {
                source: { type: "string" },
                target: { type: "string" },
                value: { type: "number" },
                unit: { type: "string" },
                is_credit: { type: "boolean" },
              },
              required: ["source", "target", "value"],
            },
          },
          note: { type: "string", description: "可选底部补充口径说明" },
        },
      },
    },
  },
];

export async function executeTool(name, args = {}, workspaceDir) {
  switch (name) {
    case "load_builtin_example":
      return await loadExample(args.example_id);
    case "extract_simapro_library":
      return await extractLibrary(workspaceDir, {
        content: args.content,
        sourceKind: args.source_kind || "clipboard",
      });
    case "search_background_library":
      return await searchLibrary(workspaceDir, args);
    case "save_background_mapping":
      return await addMapping(workspaceDir, { ...args, require_index_evidence: true });
    case "generate_and_validate_csv":
      return await generateAndValidate(workspaceDir, { auto_repair: true, ...args });
    case "inspect_generated_run":
      return await inspectGeneratedRun(workspaceDir, args);
    case "update_research_ledger":
      return await upsertLedgerItems(workspaceDir, args.items || []);
    case "export_formal_origin_figure": {
      const hasSimple =
        Array.isArray(args.categories) &&
        args.categories.length > 0 &&
        (Array.isArray(args.values) || (Array.isArray(args.series) && args.series.length > 0));
      const effectiveSnapshot =
        args.chart_snapshot ||
        (hasSimple
          ? buildSimpleChartSnapshot({
              title: args.title || "LCA_Origin_Figure",
              functional_unit: args.functional_unit || "",
              method_name: args.method_name || "",
              categories: args.categories,
              values: args.values || [],
              series: args.series || null,
              series_name: args.series_name || "Contribution",
              x_label: args.x_label || "Category",
              y_label: args.y_label || args.series_name || "Value",
              y_units: args.y_units || args.y_unit || "",
              chart_type: args.chart_type || "horizontal_bar",
              figure_width: args.figure_width || "",
              value_labels: args.value_labels || null,
              sort_descending: args.sort_descending !== undefined ? Boolean(args.sort_descending) : null,
              caption: args.caption || "",
            })
          : null);
      return await exportUnifiedOriginProject({
        workspaceDir,
        source_entry: "chat",
        meta: {
          title: args.title || "",
          functional_unit: args.functional_unit || "",
          method_name: args.method_name || "",
        },
        chart_snapshot: effectiveSnapshot,
        parsed_results: args.parsed_results || null,
        formal_only: Boolean(args.formal_only),
        origin_mode: args.origin_mode || "",
      });
    }
    case "export_nature_sankey":
      return await exportNatureSankeyPackage({ workspaceDir, input: args || {} });
    default:
      throw new Error(`未知工具: ${name}`);
  }
}
