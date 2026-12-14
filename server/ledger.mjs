/**
 * 研究清单台账与发布门槛审计（零第三方依赖）
 * 持久化保存用户提到的每一项原料、能源、水、脱模剂、废料、副产品、运输与估算口径，
 * 支持 flow_id 绑定、物理单位换算核对（如 10 kg vs 1 g 冲突拦截 / 10 kg vs 10000 g 等价通过）、
 * 排除理由缺失拦截与空台账审计状态。
 */

import fs from "node:fs/promises";
import path from "node:path";

const VALID_STATUSES = new Set([
  "unreviewed",
  "confirmed",
  "pending_clarification",
  "excluded_with_reason",
  "draft_assumed",
]);

const VALID_DIRECTIONS = new Set(["input", "output", "waste", "emission", "unknown"]);

const UNIT_CONVERSION_TABLE = {
  // 质量 -> kg
  mg: { dimension: "mass", canonical_unit: "kg", factor: 1e-6 },
  g: { dimension: "mass", canonical_unit: "kg", factor: 1e-3 },
  kg: { dimension: "mass", canonical_unit: "kg", factor: 1 },
  t: { dimension: "mass", canonical_unit: "kg", factor: 1000 },
  ton: { dimension: "mass", canonical_unit: "kg", factor: 1000 },
  tonne: { dimension: "mass", canonical_unit: "kg", factor: 1000 },
  tons: { dimension: "mass", canonical_unit: "kg", factor: 1000 },
  吨: { dimension: "mass", canonical_unit: "kg", factor: 1000 },
  斤: { dimension: "mass", canonical_unit: "kg", factor: 0.5 },
  lb: { dimension: "mass", canonical_unit: "kg", factor: 0.45359237 },
  lbs: { dimension: "mass", canonical_unit: "kg", factor: 0.45359237 },
  // 能量 -> MJ
  j: { dimension: "energy", canonical_unit: "MJ", factor: 1e-6 },
  kj: { dimension: "energy", canonical_unit: "MJ", factor: 1e-3 },
  mj: { dimension: "energy", canonical_unit: "MJ", factor: 1 },
  gj: { dimension: "energy", canonical_unit: "MJ", factor: 1000 },
  wh: { dimension: "energy", canonical_unit: "MJ", factor: 0.0036 },
  kwh: { dimension: "energy", canonical_unit: "MJ", factor: 3.6 },
  mwh: { dimension: "energy", canonical_unit: "MJ", factor: 3600 },
  // 体积 -> m3
  ml: { dimension: "volume", canonical_unit: "m3", factor: 1e-6 },
  l: { dimension: "volume", canonical_unit: "m3", factor: 1e-3 },
  liter: { dimension: "volume", canonical_unit: "m3", factor: 1e-3 },
  litre: { dimension: "volume", canonical_unit: "m3", factor: 1e-3 },
  m3: { dimension: "volume", canonical_unit: "m3", factor: 1 },
  "m³": { dimension: "volume", canonical_unit: "m3", factor: 1 },
  // 长度 -> m
  mm: { dimension: "length", canonical_unit: "m", factor: 1e-3 },
  cm: { dimension: "length", canonical_unit: "m", factor: 0.01 },
  m: { dimension: "length", canonical_unit: "m", factor: 1 },
  km: { dimension: "length", canonical_unit: "m", factor: 1000 },
  // 运输 -> tkm
  kgkm: { dimension: "transport", canonical_unit: "tkm", factor: 1e-3 },
  "kg*km": { dimension: "transport", canonical_unit: "tkm", factor: 1e-3 },
  "kg·km": { dimension: "transport", canonical_unit: "tkm", factor: 1e-3 },
  tkm: { dimension: "transport", canonical_unit: "tkm", factor: 1 },
  "t*km": { dimension: "transport", canonical_unit: "tkm", factor: 1 },
  "t·km": { dimension: "transport", canonical_unit: "tkm", factor: 1 },
  // 面积 -> m2
  cm2: { dimension: "area", canonical_unit: "m2", factor: 1e-4 },
  "cm²": { dimension: "area", canonical_unit: "m2", factor: 1e-4 },
  m2: { dimension: "area", canonical_unit: "m2", factor: 1 },
  "m²": { dimension: "area", canonical_unit: "m2", factor: 1 },
  // 计数 -> p
  p: { dimension: "count", canonical_unit: "p", factor: 1 },
  pc: { dimension: "count", canonical_unit: "p", factor: 1 },
  pcs: { dimension: "count", canonical_unit: "p", factor: 1 },
  piece: { dimension: "count", canonical_unit: "p", factor: 1 },
  pieces: { dimension: "count", canonical_unit: "p", factor: 1 },
  块: { dimension: "count", canonical_unit: "p", factor: 1 },
  个: { dimension: "count", canonical_unit: "p", factor: 1 },
  unit: { dimension: "count", canonical_unit: "p", factor: 1 },
};

export function normalizePhysicalQuantity(value, unit) {
  const num = typeof value === "number" ? value : Number(String(value ?? "").trim());
  const rawUnit = String(unit ?? "").trim();
  const unitKey = rawUnit.toLowerCase().replace(/\s+/g, "");
  const conv = UNIT_CONVERSION_TABLE[unitKey] || null;
  if (!Number.isFinite(num)) {
    return { ok: false, reason: "non_numeric", dimension: conv?.dimension || "unknown", raw_value: value, raw_unit: rawUnit };
  }
  if (!conv) {
    return { ok: false, reason: "unknown_unit", dimension: "unknown", raw_value: num, raw_unit: rawUnit };
  }
  return {
    ok: true,
    dimension: conv.dimension,
    canonical_unit: conv.canonical_unit,
    canonical_value: num * conv.factor,
    raw_value: num,
    raw_unit: rawUnit,
  };
}

async function ensureDir(workspaceDir) {
  await fs.mkdir(path.join(workspaceDir, "library"), { recursive: true });
}

export async function readLedger(workspaceDir) {
  await ensureDir(workspaceDir);
  const p = path.join(workspaceDir, "library", "research_ledger.json");
  try {
    const raw = await fs.readFile(p, "utf8");
    const parsed = JSON.parse(raw);
    const items = Array.isArray(parsed.items) ? parsed.items : [];
    return { ok: true, count: items.length, updated_at: parsed.updated_at || null, items };
  } catch (err) {
    if (err.code === "ENOENT") {
      return { ok: true, count: 0, updated_at: null, items: [] };
    }
    throw err;
  }
}

export async function clearLedger(workspaceDir) {
  await ensureDir(workspaceDir);
  const p = path.join(workspaceDir, "library", "research_ledger.json");
  await fs.rm(p, { force: true });
  return { ok: true, count: 0, items: [] };
}

export async function upsertLedgerItems(workspaceDir, incomingItems = []) {
  const current = await readLedger(workspaceDir);
  const map = new Map();
  const flowIdToKey = new Map();
  for (const it of current.items) {
    if (it && it.item_name) {
      const k = it.item_name.trim();
      map.set(k, it);
      if (it.flow_id) flowIdToKey.set(String(it.flow_id).trim(), k);
    }
  }

  for (const raw of Array.isArray(incomingItems) ? incomingItems : []) {
    if (!raw || !raw.item_name || !String(raw.item_name).trim()) continue;
    const itemName = String(raw.item_name).trim();
    const rawFlowId = raw.flow_id !== undefined ? String(raw.flow_id).trim() : "";
    const existingKey = (rawFlowId && flowIdToKey.get(rawFlowId)) || itemName;
    const prev = map.get(existingKey) || map.get(itemName) || {};
    const status = VALID_STATUSES.has(raw.status) ? raw.status : prev.status || "pending_clarification";
    const direction = VALID_DIRECTIONS.has(raw.direction) ? raw.direction : prev.direction || "unknown";
    const flowId = rawFlowId || prev.flow_id || `flow_${map.size + 1}`;
    const entry = {
      id: prev.id || `L_${map.size + 1}`,
      flow_id: flowId,
      item_name: itemName,
      flow_role: raw.flow_role !== undefined ? String(raw.flow_role) : prev.flow_role || "",
      direction,
      source_ref: raw.source_ref !== undefined ? String(raw.source_ref) : prev.source_ref || "",
      raw_note: raw.raw_note !== undefined ? String(raw.raw_note) : prev.raw_note || "",
      value: raw.value !== undefined ? raw.value : prev.value ?? null,
      unit: raw.unit !== undefined ? String(raw.unit) : prev.unit || "",
      basis: raw.basis !== undefined ? String(raw.basis) : prev.basis || "",
      status,
      exclusion_reason:
        raw.exclusion_reason !== undefined
          ? String(raw.exclusion_reason)
          : prev.exclusion_reason || "",
      source_type: raw.source_type || prev.source_type || "未标注",
      acquisition: raw.acquisition || prev.acquisition || "未标注",
      updated_at: new Date().toISOString(),
    };
    if (existingKey !== itemName) map.delete(existingKey);
    map.set(itemName, entry);
    flowIdToKey.set(flowId, itemName);
  }

  const items = [...map.values()];
  const payload = { updated_at: new Date().toISOString(), count: items.length, items };
  const p = path.join(workspaceDir, "library", "research_ledger.json");
  await fs.writeFile(p, JSON.stringify(payload, null, 2), "utf8");
  return { ok: true, count: items.length, items };
}

function collectLciFlows(lciData) {
  const flows = [];
  const sectionMeta = [
    { key: "products", direction: "output", flow_role: "product" },
    { key: "waste_treatment", direction: "output", flow_role: "waste_treatment" },
    { key: "materials_fuels", direction: "input", flow_role: "material_fuel" },
    { key: "electricity_heat", direction: "input", flow_role: "energy" },
    { key: "waste_to_treatment", direction: "waste", flow_role: "waste" },
    { key: "resources", direction: "input", flow_role: "resource" },
    { key: "emissions_air", direction: "emission", flow_role: "emission" },
    { key: "emissions_water", direction: "emission", flow_role: "emission" },
    { key: "emissions_soil", direction: "emission", flow_role: "emission" },
  ];

  for (const p of lciData?.processes || []) {
    for (const sec of sectionMeta) {
      for (const it of p[sec.key] || []) {
        const names = [it.zh_name, it.simapro_name, it.search_hint]
          .filter(Boolean)
          .map((s) => String(s).trim().toLowerCase());
        flows.push({
          process_name: p.simapro_name || p.zh_name || "",
          section: sec.key,
          direction: sec.direction,
          flow_role: sec.flow_role,
          flow_id: it.flow_id ? String(it.flow_id).trim() : "",
          names,
          display_name: it.zh_name || it.simapro_name || it.search_hint || "-",
          amount: it.amount,
          unit: String(it.unit || "").trim(),
        });
      }
    }
  }
  return flows;
}

/**
 * 比对 LCI JSON 与研究清单台账，识别遗漏项、待确认项、书面排除缺理由项、以及数量/单位/流向冲突
 */
export function auditLciAgainstLedger(lciData, ledgerItems = []) {
  if (!Array.isArray(ledgerItems) || ledgerItems.length === 0) {
    return {
      has_ledger: false,
      ledger_review_status: "empty_unreviewed",
      omitted_items: [],
      pending_items: [],
      excluded_items: [],
      conflicts: [],
      missing_exclusion_reasons: [],
      unit_equivalents_verified: [],
      confirmed_count: 0,
    };
  }

  const lciFlows = collectLciFlows(lciData);
  const omittedItems = [];
  const pendingItems = [];
  const excludedItems = [];
  const conflicts = [];
  const missingExclusionReasons = [];
  const unitEquivalentsVerified = [];
  let confirmedCount = 0;

  for (const entry of ledgerItems) {
    if (entry.status === "confirmed") confirmedCount++;
    if (
      entry.status === "unreviewed" ||
      entry.status === "pending_clarification" ||
      entry.status === "draft_assumed"
    ) {
      pendingItems.push({
        item_name: entry.item_name,
        flow_id: entry.flow_id || null,
        status: entry.status,
        raw_note: entry.raw_note,
      });
    }

    if (entry.status === "excluded_with_reason") {
      const reason = String(entry.exclusion_reason || "").trim();
      if (!reason) {
        const msg = `排除项「${entry.item_name}」缺少书面排除理由，已列为待核`;
        missingExclusionReasons.push({
          item_name: entry.item_name,
          flow_id: entry.flow_id || null,
          message: msg,
        });
        pendingItems.push({
          item_name: entry.item_name,
          flow_id: entry.flow_id || null,
          status: "excluded_missing_reason",
          raw_note: msg,
        });
      }
      excludedItems.push({
        item_name: entry.item_name,
        flow_id: entry.flow_id || null,
        exclusion_reason: reason || "未填排除理由（待核）",
      });
      continue;
    }

    const needle = String(entry.item_name || "").trim().toLowerCase();
    const fid = String(entry.flow_id || "").trim();
    const matched =
      (fid ? lciFlows.find((f) => f.flow_id && f.flow_id === fid) : null) ||
      lciFlows.find((f) => needle && f.names.some((n) => n.includes(needle) || needle.includes(n))) ||
      null;

    if (!matched) {
      omittedItems.push({
        item_name: entry.item_name,
        flow_id: entry.flow_id || null,
        status: entry.status,
        raw_note: entry.raw_note,
      });
      continue;
    }

    // 流向冲突检查
    if (entry.direction && entry.direction !== "unknown" && matched.direction !== entry.direction) {
      const cMsg = `「${entry.item_name}」流向冲突：台账为 ${entry.direction}，但清单位于 ${matched.section} (${matched.direction})`;
      conflicts.push({
        kind: "direction_conflict",
        item_name: entry.item_name,
        flow_id: entry.flow_id || null,
        ledger_direction: entry.direction,
        lci_direction: matched.direction,
        message: cMsg,
      });
      pendingItems.push({
        item_name: entry.item_name,
        flow_id: entry.flow_id || null,
        status: "conflict",
        raw_note: cMsg,
      });
    }

    // 数量与单位换算一致性检查
    const hasLedgerVal = entry.value !== null && entry.value !== undefined && String(entry.value).trim() !== "";
    const hasLedgerUnit = Boolean(String(entry.unit || "").trim());
    if (hasLedgerUnit && !matched.unit) {
      const cMsg = `「${entry.item_name}」缺少单位：台账记录单位为 ${entry.unit}，但清单单位为空`;
      conflicts.push({
        kind: "missing_unit",
        item_name: entry.item_name,
        flow_id: entry.flow_id || null,
        ledger_unit: entry.unit,
        lci_unit: matched.unit,
        message: cMsg,
      });
      pendingItems.push({
        item_name: entry.item_name,
        flow_id: entry.flow_id || null,
        status: "conflict",
        raw_note: cMsg,
      });
    } else if (hasLedgerVal && hasLedgerUnit && matched.unit) {
      const ledNorm = normalizePhysicalQuantity(entry.value, entry.unit);
      const lciNorm = normalizePhysicalQuantity(matched.amount, matched.unit);
      if (ledNorm.ok && lciNorm.ok) {
        if (ledNorm.dimension !== lciNorm.dimension) {
          const cMsg = `「${entry.item_name}」量纲冲突：台账 ${entry.value} ${entry.unit} (${ledNorm.dimension}) 与清单 ${matched.amount} ${matched.unit} (${lciNorm.dimension}) 不可换算`;
          conflicts.push({
            kind: "dimension_mismatch",
            item_name: entry.item_name,
            flow_id: entry.flow_id || null,
            ledger_raw: `${entry.value} ${entry.unit}`,
            lci_raw: `${matched.amount} ${matched.unit}`,
            message: cMsg,
          });
          pendingItems.push({
            item_name: entry.item_name,
            flow_id: entry.flow_id || null,
            status: "conflict",
            raw_note: cMsg,
          });
        } else {
          const base = Math.max(1e-12, Math.abs(ledNorm.canonical_value));
          const relDiff = Math.abs(lciNorm.canonical_value - ledNorm.canonical_value) / base;
          if (relDiff > 0.01) {
            const cMsg = `「${entry.item_name}」数量/单位换算冲突：台账为 ${entry.value} ${entry.unit} (折合 ${ledNorm.canonical_value} ${ledNorm.canonical_unit})，但清单录入 ${matched.amount} ${matched.unit} (折合 ${lciNorm.canonical_value} ${lciNorm.canonical_unit})，须退回待确认`;
            conflicts.push({
              kind: "quantity_unit_conflict",
              item_name: entry.item_name,
              flow_id: entry.flow_id || null,
              ledger_raw: `${entry.value} ${entry.unit}`,
              lci_raw: `${matched.amount} ${matched.unit}`,
              ledger_canonical: `${ledNorm.canonical_value} ${ledNorm.canonical_unit}`,
              lci_canonical: `${lciNorm.canonical_value} ${lciNorm.canonical_unit}`,
              message: cMsg,
            });
            pendingItems.push({
              item_name: entry.item_name,
              flow_id: entry.flow_id || null,
              status: "conflict",
              raw_note: cMsg,
            });
          } else if (String(entry.unit).trim().toLowerCase() !== matched.unit.toLowerCase()) {
            unitEquivalentsVerified.push({
              item_name: entry.item_name,
              flow_id: entry.flow_id || null,
              ledger_raw: `${entry.value} ${entry.unit}`,
              lci_raw: `${matched.amount} ${matched.unit}`,
              canonical: `${ledNorm.canonical_value} ${ledNorm.canonical_unit}`,
            });
          }
        }
      }
    }
  }

  const hasIssues =
    omittedItems.length > 0 ||
    pendingItems.length > 0 ||
    conflicts.length > 0 ||
    missingExclusionReasons.length > 0;

  return {
    has_ledger: true,
    ledger_review_status: hasIssues ? "has_issues" : "verified",
    omitted_items: omittedItems,
    pending_items: pendingItems,
    excluded_items: excludedItems,
    conflicts,
    missing_exclusion_reasons: missingExclusionReasons,
    unit_equivalents_verified: unitEquivalentsVerified,
    confirmed_count: confirmedCount,
  };
}
