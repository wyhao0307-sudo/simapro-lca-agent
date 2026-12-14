/**
 * Agent 工具层 LCI JSON 自动容错与规范化器（零第三方依赖）
 * 仅在 Agent Tool-Calling 或显式 auto_repair=true 时启用，自动修复大模型常见的字段别名、
 * 目录错填（如把 "unit process" 填入 category_type）、非 ASCII 注释与未入库普通英文名，
 * 不掩盖科学数值错误（缺单位、非法分配比例、量纲不符等仍严格阻断）。
 */

import { VALID_CATEGORY_TYPES } from "../core/simapro_profiles.mjs";

const CATEGORY_REPAIR_MAP = new Map([
  ["unit process", "processing"],
  ["unit", "processing"],
  ["system", "processing"],
  ["system process", "processing"],
  ["manufacturing", "processing"],
  ["production", "processing"],
  ["process", "processing"],
  ["treatment", "processing"],
  ["construction", "processing"],
  ["service", "processing"],
  ["materials", "material"],
  ["chemical", "material"],
  ["chemicals", "material"],
  ["raw material", "material"],
  ["raw materials", "material"],
  ["electricity", "energy"],
  ["heat", "energy"],
  ["fuel", "energy"],
  ["fuels", "energy"],
  ["power", "energy"],
  ["transportation", "transport"],
  ["logistics", "transport"],
  ["shipping", "transport"],
  ["freight", "transport"],
  ["waste", "waste treatment"],
  ["disposal", "waste treatment"],
  ["recycling", "waste treatment"],
  ["incineration", "waste treatment"],
  ["landfill", "waste treatment"],
  ["wastewater", "waste treatment"],
  ["wastewater treatment", "waste treatment"],
]);

function looksLikeExternalLib(name) {
  const s = String(name || "");
  if (s.includes("{") && s.includes("}") && s.includes("|")) return true;
  if (/\/[A-Z0-9-]+\s+(Mass|Economic|Energy)\b/i.test(s)) return true;
  if (/System\s*-\s*Copied from\b/i.test(s)) return true;
  if (/\b(EU-27|RER|GLO|US|CN)\s+[US]\b/.test(s)) return true;
  return false;
}

function toAsciiClean(str, fallback = "") {
  const raw = String(str ?? "").trim();
  if (!raw) return "";
  const asciiOnly = raw.replace(/[^\x20-\x7E]+/g, " ").replace(/\s+/g, " ").trim();
  return asciiOnly || fallback;
}

function makeAsciiSlug(raw, fallback = "Process_1") {
  const cleaned = String(raw || "")
    .replace(/[^\x20-\x7E]+/g, "_")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned || fallback;
}

export function normalizeLciJsonForAgent(rawJson) {
  if (!rawJson || typeof rawJson !== "object" || Array.isArray(rawJson)) {
    throw new Error("lci_json 必须是一个包含 processes 数组的对象。");
  }

  const repairs = [];
  const src = JSON.parse(JSON.stringify(rawJson));
  const out = {};

  out.project = src.project || src.project_name || src.title || src.name || "LCA_Project";
  if (!src.project && (src.project_name || src.title || src.name)) {
    repairs.push("顶层项目名字段已自动归一为 project");
  }
  if (src.functional_unit) out.functional_unit = String(src.functional_unit);
  if (src.system_boundary) out.system_boundary = String(src.system_boundary);
  if (src.assumptions) out.assumptions = src.assumptions;
  if (src.metadata) out.metadata = src.metadata;

  const noteParts = [];
  if (src.notes) noteParts.push(String(src.notes));
  const knownTopKeys = new Set([
    "project",
    "project_name",
    "title",
    "name",
    "processes",
    "metadata",
    "notes",
    "functional_unit",
    "system_boundary",
    "assumptions",
  ]);
  for (const k of Object.keys(src)) {
    if (!knownTopKeys.has(k)) {
      noteParts.push(`${k}: ${typeof src[k] === "string" ? src[k] : JSON.stringify(src[k])}`);
      repairs.push(`顶层未知字段 "${k}" 已归并入 notes`);
    }
  }
  if (noteParts.length > 0) out.notes = noteParts.join("; ");

  const rawProcs = Array.isArray(src.processes) ? src.processes : [];
  if (rawProcs.length === 0) {
    throw new Error("lci_json.processes 不能为空数组。");
  }

  const internalProductNames = new Set();
  const mappedProcs = rawProcs.map((p, idx) => {
    const proc = p && typeof p === "object" ? { ...p } : {};
    const zhName = proc.zh_name || proc.chinese_name || proc.label || proc.name || `过程_${idx + 1}`;
    let simaproName =
      proc.simapro_name || proc.process_name || proc.english_name || makeAsciiSlug(zhName, `Process_${idx + 1}`);
    simaproName = toAsciiClean(simaproName, makeAsciiSlug(simaproName, `Process_${idx + 1}`));

    let rawCat = String(proc.category_type || proc.category || "processing").trim();
    const catLower = rawCat.toLowerCase();
    let rawType = String(proc.type || proc.process_type || "").trim();

    if (!VALID_CATEGORY_TYPES.has(catLower)) {
      if ((catLower === "unit process" || catLower === "system" || catLower === "system process") && !rawType) {
        rawType = catLower.includes("system") ? "System" : "Unit process";
      }
      const fixedCat = CATEGORY_REPAIR_MAP.get(catLower) || "processing";
      repairs.push(
        `过程[${idx + 1}] category_type "${rawCat}" 非 SimaPro 标准目录，已自动纠偏为 "${fixedCat}"`
      );
      rawCat = fixedCat;
    } else {
      rawCat = catLower;
    }

    if (!rawType) {
      rawType = "Unit process";
    } else {
      const tLow = rawType.toLowerCase();
      if (tLow === "unit" || tLow === "unit process") rawType = "Unit process";
      else if (tLow === "system" || tLow === "system process") rawType = "System";
      else {
        repairs.push(`过程[${idx + 1}] type "${rawType}" 已规范为 "Unit process"`);
        rawType = "Unit process";
      }
    }

    let procId = "";
    if (proc.process_identifier) {
      const cleanedId = String(proc.process_identifier).replace(/[^A-Za-z0-9]/g, "");
      if (cleanedId !== String(proc.process_identifier)) {
        repairs.push(`过程[${idx + 1}] process_identifier 已移除非法符号`);
      }
      procId = cleanedId;
    }

    const normProc = {
      zh_name: String(zhName),
      simapro_name: simaproName,
      category_type: rawCat,
      ...(procId ? { process_identifier: procId } : {}),
      type: rawType,
      status: toAsciiClean(proc.status || "To be reviewed", "To be reviewed"),
      geography: toAsciiClean(proc.geography || "CN", "CN"),
      time_period: toAsciiClean(proc.time_period || "2024", "2024"),
    };

    if (proc.allocation_rules) {
      const cleanAlloc = toAsciiClean(proc.allocation_rules, "Allocation rule recorded in checklist");
      if (cleanAlloc !== String(proc.allocation_rules).trim()) {
        repairs.push(`过程[${idx + 1}] allocation_rules 中的非 ASCII 字符已自动清洗`);
      }
      normProc.allocation_rules = cleanAlloc;
    }
    if (proc.comment) {
      const cleanComment = toAsciiClean(proc.comment, "Generated by SimaPro LCA Agent");
      if (cleanComment !== String(proc.comment).trim()) {
        repairs.push(`过程[${idx + 1}] comment 中的中文/全角字符已自动清洗为纯 ASCII`);
      }
      normProc.comment = cleanComment;
    }

    // 产出列表
    const isWaste = rawCat === "waste treatment";
    const rawOuts = isWaste
      ? proc.waste_treatment || proc.products || []
      : proc.products || [];
    const normOuts = (Array.isArray(rawOuts) ? rawOuts : []).map((o, oIdx) => {
      const item = o && typeof o === "object" ? { ...o } : {};
      const outName = toAsciiClean(
        item.simapro_name || item.name || `${simaproName}_output_${oIdx + 1}`,
        `${simaproName}_output_${oIdx + 1}`
      );
      internalProductNames.add(outName);
      const res = {
        simapro_name: outName,
        unit: toAsciiClean(item.unit, ""),
        amount: item.amount,
        ...(item.allocation !== undefined ? { allocation: toAsciiClean(item.allocation, "100%") } : {}),
        ...(item.waste_type ? { waste_type: toAsciiClean(item.waste_type, "not defined") } : {}),
        ...(item.category ? { category: toAsciiClean(item.category, "Others") } : {}),
        ...(item.comment ? { comment: toAsciiClean(item.comment, "") } : {}),
      };
      return res;
    });
    if (isWaste) normProc.waste_treatment = normOuts;
    else normProc.products = normOuts;

    // 技术圈输入列表归一
    const matList = [
      ...(Array.isArray(proc.materials_fuels) ? proc.materials_fuels : []),
      ...(Array.isArray(proc.materials) ? proc.materials : []),
      ...(Array.isArray(proc.inputs) ? proc.inputs : []),
      ...(Array.isArray(proc.raw_materials) ? proc.raw_materials : []),
      ...(Array.isArray(proc.transport) ? proc.transport : []),
    ];
    if (
      proc.materials ||
      proc.inputs ||
      proc.raw_materials ||
      proc.transport
    ) {
      repairs.push(`过程[${idx + 1}] 别名数组 (materials/inputs/transport) 已自动合并入 materials_fuels`);
    }
    const elecList = [
      ...(Array.isArray(proc.electricity_heat) ? proc.electricity_heat : []),
      ...(Array.isArray(proc.electricity) ? proc.electricity : []),
      ...(Array.isArray(proc.energy) ? proc.energy : []),
    ];
    const wasteInList = [
      ...(Array.isArray(proc.waste_to_treatment) ? proc.waste_to_treatment : []),
      ...(Array.isArray(proc.waste) ? proc.waste : []),
      ...(Array.isArray(proc.waste_inputs) ? proc.waste_inputs : []),
    ];

    normProc._raw_tech = {
      materials_fuels: matList,
      electricity_heat: elecList,
      waste_to_treatment: wasteInList,
    };

    const normalizeBio = (arr) =>
      (Array.isArray(arr) ? arr : []).map((b) => {
        const subRaw = String(b.sub_compartment ?? "").trim();
        const sub = subRaw.toLowerCase() === "unspecified" ? "" : toAsciiClean(subRaw, "");
        return {
          simapro_name: toAsciiClean(b.simapro_name || b.name || "", ""),
          sub_compartment: sub,
          unit: toAsciiClean(b.unit, ""),
          amount: b.amount,
          ...(b.uncertainty_type ? { uncertainty_type: toAsciiClean(b.uncertainty_type, "Undefined") } : {}),
          ...(b.param1 !== undefined ? { param1: b.param1 } : {}),
          ...(b.param2 !== undefined ? { param2: b.param2 } : {}),
          ...(b.param3 !== undefined ? { param3: b.param3 } : {}),
          ...(b.data_source ? { data_source: String(b.data_source) } : {}),
          ...(b.comment ? { comment: toAsciiClean(b.comment, "") } : {}),
        };
      });

    const air = [...(proc.emissions_air || []), ...(proc.air_emissions || [])];
    const water = [...(proc.emissions_water || []), ...(proc.water_emissions || [])];
    const soil = [...(proc.emissions_soil || []), ...(proc.soil_emissions || [])];
    if (Array.isArray(proc.resources) && proc.resources.length) normProc.resources = normalizeBio(proc.resources);
    if (air.length) normProc.emissions_air = normalizeBio(air);
    if (water.length) normProc.emissions_water = normalizeBio(water);
    if (soil.length) normProc.emissions_soil = normalizeBio(soil);
    if (Array.isArray(proc.final_waste_flows) && proc.final_waste_flows.length) {
      normProc.final_waste_flows = normalizeBio(proc.final_waste_flows);
    }

    if (Array.isArray(proc.input_parameters) && proc.input_parameters.length) {
      normProc.input_parameters = proc.input_parameters.map((ip) => ({
        name: makeAsciiSlug(ip.name || "param", "param"),
        value: ip.value,
        ...(ip.uncertainty_type ? { uncertainty_type: toAsciiClean(ip.uncertainty_type, "Undefined") } : {}),
        ...(ip.param1 !== undefined ? { param1: ip.param1 } : {}),
        ...(ip.param2 !== undefined ? { param2: ip.param2 } : {}),
        ...(ip.param3 !== undefined ? { param3: ip.param3 } : {}),
        ...(ip.hidden ? { hidden: toAsciiClean(ip.hidden, "No") } : {}),
        ...(ip.zh_desc ? { zh_desc: String(ip.zh_desc) } : {}),
        ...(ip.comment ? { comment: toAsciiClean(ip.comment, "") } : {}),
      }));
    }
    if (Array.isArray(proc.calculated_parameters) && proc.calculated_parameters.length) {
      normProc.calculated_parameters = proc.calculated_parameters.map((cp) => ({
        name: makeAsciiSlug(cp.name || "calc_param", "calc_param"),
        expression: toAsciiClean(cp.expression, ""),
        ...(cp.zh_desc ? { zh_desc: String(cp.zh_desc) } : {}),
        ...(cp.comment ? { comment: toAsciiClean(cp.comment, "") } : {}),
      }));
    }
    return normProc;
  });

  // 第二遍：清理技术圈输入项，确保未核验的普通英文名平稳退化为占位符而不是抛异常
  for (let idx = 0; idx < mappedProcs.length; idx++) {
    const p = mappedProcs[idx];
    const rawTech = p._raw_tech;
    delete p._raw_tech;

    for (const secKey of ["materials_fuels", "electricity_heat", "waste_to_treatment"]) {
      const list = rawTech[secKey] || [];
      if (list.length === 0) continue;
      p[secKey] = list.map((it, iIdx) => {
        const item = it && typeof it === "object" ? { ...it } : {};
        const zhName = String(item.zh_name || item.name || item.simapro_name || `项_${iIdx + 1}`).trim();
        let spName = item.simapro_name ? toAsciiClean(item.simapro_name, "") : "";
        let searchHint = item.search_hint ? String(item.search_hint) : "";

        if (
          spName &&
          !spName.startsWith("TODO_LINK__") &&
          !internalProductNames.has(spName) &&
          !looksLikeExternalLib(spName) &&
          item.ref_type !== "external" &&
          item.ref_type !== "internal"
        ) {
          repairs.push(
            `过程[${idx + 1}] "${zhName}" 的 simapro_name ("${spName}") 未带背景库全称特征，已自动转为 TODO_LINK__ 占位符并保留搜索提示`
          );
          searchHint = searchHint || spName;
          spName = "";
        }

        return {
          zh_name: zhName,
          ...(spName ? { simapro_name: spName } : {}),
          ...(item.ascii_slug ? { ascii_slug: makeAsciiSlug(item.ascii_slug, `item_${iIdx + 1}`) } : {}),
          unit: toAsciiClean(item.unit, ""),
          amount: item.amount,
          ...(searchHint ? { search_hint: searchHint } : {}),
          ...(item.ref_type ? { ref_type: item.ref_type } : {}),
          ...(item.internal_ref !== undefined ? { internal_ref: Boolean(item.internal_ref) } : {}),
          ...(item.uncertainty_type ? { uncertainty_type: toAsciiClean(item.uncertainty_type, "Undefined") } : {}),
          ...(item.param1 !== undefined ? { param1: item.param1 } : {}),
          ...(item.param2 !== undefined ? { param2: item.param2 } : {}),
          ...(item.param3 !== undefined ? { param3: item.param3 } : {}),
          ...(item.data_source ? { data_source: String(item.data_source) } : {}),
          ...(item.comment ? { comment: toAsciiClean(item.comment, "") } : {}),
        };
      });
    }
  }

  out.processes = mappedProcs;
  return { normalized: out, repairs };
}
