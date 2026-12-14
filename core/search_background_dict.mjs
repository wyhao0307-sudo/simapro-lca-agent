#!/usr/bin/env node
/**
 * 本机 SimaPro 背景库智能检索工具（零第三方依赖）
 * 从 build_background_dict.mjs 生成的 library_index.json 中，
 * 按关键词、地理优先级 (指定地理 > CN-CSG/CN-SGCC/CN > GLO > RER > RoW)、
 * 系统模型与单位匹配度综合打分，返回 Top N 真实候选，杜绝 AI 凭记忆编造。
 */

import fs from "node:fs/promises";
import { parseArgs } from "node:util";

function printUsage() {
  console.error(
    [
      "用法:",
      "  node search_background_dict.mjs --index <library_index.json> --query <关键词> [选项]",
      "",
      "选项:",
      "  --geo <code|list>     优先地理（如 CN 或 CN-CSG）",
      "  --model <model>       优先系统模型（如 Cut-off, U / APOS, U）",
      "  --unit <unit>         期望单位（如 kWh / kg / m3）",
      "  --top <n>             返回条数（默认：5）",
      "  --format <md|json>    输出格式（默认：md）",
    ].join("\n")
  );
}

function geoScore(entryGeo, preferredGeo) {
  const g = (entryGeo || "").toUpperCase();
  if (!g) return 0;
  if (preferredGeo) {
    const p = preferredGeo.toUpperCase();
    if (g === p) return 40;
    if (g.startsWith(`${p}-`)) return 35;
  }
  if (g === "CN-CSG" || g === "CN-SGCC") return 28;
  if (g === "CN") return 25;
  if (g === "GLO") return 18;
  if (g === "RER" || g === "RAS") return 12;
  if (g === "ROW") return 5;
  return 8;
}

const UNIT_DIMENSIONS = new Map([
  ["mg", "mass"], ["g", "mass"], ["kg", "mass"], ["t", "mass"],
  ["J", "energy"], ["kJ", "energy"], ["MJ", "energy"], ["GJ", "energy"],
  ["Wh", "energy"], ["kWh", "energy"], ["MWh", "energy"],
  ["mL", "volume"], ["L", "volume"], ["l", "volume"], ["m3", "volume"],
  ["kgkm", "transport"], ["tkm", "transport"],
  ["cm2", "area"], ["m2", "area"], ["ha", "area"], ["km2", "area"],
  ["mm", "length"], ["cm", "length"], ["m", "length"], ["km", "length"],
  ["p", "count"], ["item", "count"], ["unit", "count"],
]);

function modelMatches(entry, requestedModel) {
  const mLower = requestedModel.toLowerCase().trim();
  const sysModel = (entry.system_model || "").toLowerCase();
  const nameLower = (entry.simapro_exact_name || "").toLowerCase();
  const libLower = (entry.source_library || "").toLowerCase();

  // 若指定了 U / S 聚合形式，必须严格匹配对应的 U 或 S，防止 Cut-off, U 漏放 Cut-off, S
  const usMatch = mLower.match(/(?:,\s*|\b)(u|s)\s*$/i);
  if (usMatch) {
    const reqForm = usMatch[1].toLowerCase();
    const otherForm = reqForm === "u" ? "s" : "u";
    const hasReqForm =
      new RegExp(`(?:,\\s*|\\|[^|]*,\\s*|\\b)${reqForm}\\b`, "i").test(sysModel) ||
      new RegExp(`\\|\\s*[^|]*,\\s*${reqForm}\\s*$`, "i").test(nameLower) ||
      new RegExp(`\\b${reqForm}\\s*$`, "i").test(nameLower);
    const hasOtherForm =
      new RegExp(`(?:,\\s*|\\b)${otherForm}\\s*$`, "i").test(sysModel) ||
      new RegExp(`,\\s*${otherForm}\\s*$`, "i").test(nameLower);
    if (hasOtherForm && !hasReqForm) return false;
    if (sysModel && !hasReqForm) return false;
  }

  if (sysModel && sysModel.includes(mLower)) return true;
  if (nameLower.includes(mLower)) return true;
  if (libLower.includes(mLower)) return true;
  const baseToken = mLower.replace(/,\s*[us]$/i, "").trim();
  if (baseToken && (sysModel.includes(baseToken) || nameLower.includes(baseToken))) return true;
  return false;
}

function classifyGeoMatch(entryGeo, preferredGeo) {
  const g = String(entryGeo || "").trim().toUpperCase();
  const p = String(preferredGeo || "").trim().toUpperCase();
  if (!g) return "unspecified";
  if (!p) return "exact";
  if (g === p) return "exact";
  if (g.startsWith(`${p}-`)) return "sub_region";
  return "proxy_diff";
}

function checkUnitFilter(entryUnit, requestedUnit) {
  const req = requestedUnit.trim();
  const ent = String(entryUnit || "").trim();
  if (!ent) {
    return { pass: true, unitMatch: "pending_unit" };
  }
  if (ent === req || ent.toLowerCase() === req.toLowerCase()) {
    return { pass: true, unitMatch: "exact" };
  }
  const dReq = UNIT_DIMENSIONS.get(req);
  const dEnt = UNIT_DIMENSIONS.get(ent);
  if (dReq && dEnt) {
    if (dReq === dEnt) return { pass: true, unitMatch: "same_dim_convertible" };
    return { pass: false, unitMatch: "incompatible" };
  }
  return { pass: false, unitMatch: "unknown_mismatch" };
}

function scoreEntry(entry, tokens, opts) {
  const nameLower = entry.simapro_exact_name.toLowerCase();
  const libLower = (entry.source_library || "").toLowerCase();
  let hits = 0;
  for (const tk of tokens) {
    if (nameLower.includes(tk) || libLower.includes(tk)) {
      hits++;
    }
  }
  if (hits === 0) return -1;

  let score = (hits / tokens.length) * 100;
  if (nameLower.includes("market for")) score += 8;
  score += geoScore(entry.geography, opts.geo);

  if (opts.unit) {
    if (entry.unit === opts.unit) score += 20;
    else if (entry.unit.toLowerCase() === opts.unit.toLowerCase()) score += 15;
  }

    if (opts.model) {
    const mLower = opts.model.toLowerCase();
    if (
      (entry.system_model && entry.system_model.toLowerCase().includes(mLower)) ||
      nameLower.includes(mLower) ||
      libLower.includes(mLower)
    ) {
      score += 25;
    }
  }
  const isObs =
    entry.obsolete === true ||
    /\bobsolete\b/i.test(entry.category || "") ||
    /\bobsolete\b/i.test(entry.simapro_exact_name || "");
  if (isObs) {
    score -= 35;
  }
  return Math.max(1, score);
}

async function main() {
  const { values } = parseArgs({
    options: {
      index: { type: "string" },
      query: { type: "string" },
      geo: { type: "string", default: "CN" },
      model: { type: "string", default: "" },
      unit: { type: "string", default: "" },
      top: { type: "string", default: "5" },
      format: { type: "string", default: "md" },
    },
    strict: true,
  });

  if (!values.index || !values.query) {
    printUsage();
    process.exit(1);
  }

  const raw = await fs.readFile(values.index, "utf8");
  const data = JSON.parse(raw.replace(/^\uFEFF/, ""));
  const entries = Array.isArray(data.entries) ? data.entries : [];

  const tokens = values.query
    .toLowerCase()
    .split(/[\s,;|/]+/)
    .map((t) => t.trim())
    .filter(Boolean);

  if (tokens.length === 0) {
    throw new Error("--query 不能为空。");
  }

  const topN = Math.max(1, parseInt(values.top, 10) || 5);
  const scored = [];
  let filteredOutByModel = 0;
  let filteredOutByUnit = 0;
  for (const entry of entries) {
    const sc = scoreEntry(entry, tokens, {
      geo: values.geo,
      model: values.model,
      unit: values.unit,
    });
    if (sc <= 0) continue;

    if (values.model && !modelMatches(entry, values.model)) {
      filteredOutByModel++;
      continue;
    }

    let unitMatch = "not_specified";
    if (values.unit) {
      const uChk = checkUnitFilter(entry.unit, values.unit);
      if (!uChk.pass) {
        filteredOutByUnit++;
        continue;
      }
      unitMatch = uChk.unitMatch;
    }

    const isObs =
      entry.obsolete === true ||
      /\bobsolete\b/i.test(entry.category || "") ||
      /\bobsolete\b/i.test(entry.simapro_exact_name || "");
    const uStatus = entry.unit_status || (entry.unit ? "verified" : "pending_unit");

    scored.push({
      ...entry,
      obsolete: isObs,
      unit_status: uStatus,
      unit_match: uStatus === "pending_unit" ? "pending_unit" : unitMatch,
      geo_match: classifyGeoMatch(entry.geography, values.geo),
      warning: isObs
        ? "⚠️ 过期过程 (Obsolete)，建议优先选用非过期替代并记录差异"
        : uStatus === "pending_unit"
        ? "缺参考单位，请复制该过程的 Products 行核对单位"
        : "",
      score: Number(sc.toFixed(2)),
    });
  }

  scored.sort((a, b) => b.score - a.score || a.simapro_exact_name.length - b.simapro_exact_name.length);
  const results = scored.slice(0, topN).map((r, idx) => ({
    candidate_id: `C${idx + 1}`,
    ...r,
  }));

  if (values.format === "json") {
    console.log(
      JSON.stringify(
        {
          query: values.query,
          total_hits: scored.length,
          filtered_out_by_model: filteredOutByModel,
          filtered_out_by_unit: filteredOutByUnit,
          results,
        },
        null,
        2
      )
    );
    return;
  }

  console.log(`### 本机背景库检索结果（关键词：\`${values.query}\`，共命中 ${scored.length} 条，展示前 ${results.length} 条）\n`);
  if (filteredOutByModel > 0 || filteredOutByUnit > 0) {
    console.log(
      `> 硬过滤统计：已剔除 ${filteredOutByModel} 条系统模型不符条目、${filteredOutByUnit} 条单位不可换算条目。\n`
    );
  }
  if (results.length === 0) {
    console.log("未在本机索引中找到符合系统模型与单位约束的匹配项。建议核对系统模型（Cut-off/APOS）、单位换算或扩大关键词重试。");
    return;
  }

  console.log("| 序号 | SimaPro 精确名称 (`simapro_exact_name`) | 单位 | 地理 | 模型 | 来源库 |");
  console.log("| :---: | :--- | :--- | :--- | :--- | :--- |");
  results.forEach((r, idx) => {
    console.log(
      `| ${idx + 1} | \`${r.simapro_exact_name}\` | ${r.unit} | ${r.geography || "-"} | ${r.system_model || "-"} | ${r.source_library || "-"} |`
    );
  });
}

main().catch((err) => {
  console.error(`❌ 背景库检索失败: ${err.message}`);
  process.exit(1);
});
