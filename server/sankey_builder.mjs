/**
 * Nature Portfolio 期刊级多层 LCA 桑基图引擎（零第三方依赖）
 * - 支持 2~4 层拓扑流向：原料/能耗投入 → 生命周期阶段/工序 → 碳排放总计或多项环境影响类别
 * - 视觉规范：183 mm 双栏 Nature 比例画布、平滑三次贝塞尔渐变半透明流带、无黑框圆角节点、
 *   Nature Editorial Muted 低饱和色板、纯外向防碰撞标签避让算法（带引导线与白色文字光晕）、
 *   负贡献/回收抵扣独立分色流向分支（#C76B6B）
 * - 物理守恒与口径护栏：同单位严格带宽比例守恒；跨单位特征化多指标绝不跨单位相加，自动切换为
 *   「单指标 100% 归一化占比流向」并显式注明
 * - 双轨交付：可编辑矢量 .svg + ~600 dpi 高清 .png + 183 mm 矢量 .pdf + Origin 兼容三列表 .csv
 */

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { findHeadlessBrowserExe } from "./report_builder.mjs";

export const NATURE_SANKEY_PALETTE = [
  "#3B6998", // Nature Slate Blue
  "#5289A7", // Steel Blue
  "#6BA587", // Sage Teal
  "#D99B52", // Warm Ochre
  "#8F7CA6", // Muted Lavender
  "#4E9A8E", // Deep Seafoam
  "#7C8FA6", // Cool Slate
  "#A68B6B", // Warm Taupe
];

export const SANKEY_CREDIT_COLOR = "#C76B6B"; // Muted Terracotta Coral for avoided burden
export const SANKEY_TOTAL_COLOR = "#1E293B";  // Editorial Dark Slate for total/sink node
export const SANKEY_MINOR_COLOR = "#94A3B8";  // Neutral grey for aggregated minor flows

function escXml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function csvEsc(v) {
  const s = String(v ?? "");
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * 将化学式与常用科学单位转换为 SVG <tspan> 上下标文本（已 XML 转义）
 */
export function formatSvgSciTspan(str) {
  const raw = String(str ?? "")
    .replace(/\bperson\s*yr\b/gi, "person·yr")
    .replace(/\bm2a\b/g, "m2·a");
  const tokenRe = /(\bCO2\b|\bO3\b|\bSO2\b|\bNOx\b|\bPM2\.5\b|\bCH4\b|\bN2O\b|\bm2\b|\bm3\b)/g;
  let out = "";
  let last = 0;
  let m;
  while ((m = tokenRe.exec(raw)) !== null) {
    if (m.index > last) out += escXml(raw.slice(last, m.index));
    const tok = m[0];
    if (tok === "CO2") out += 'CO<tspan dy="2.5" font-size="78%">2</tspan><tspan dy="-2.5">&#8203;</tspan>';
    else if (tok === "O3") out += 'O<tspan dy="2.5" font-size="78%">3</tspan><tspan dy="-2.5">&#8203;</tspan>';
    else if (tok === "SO2") out += 'SO<tspan dy="2.5" font-size="78%">2</tspan><tspan dy="-2.5">&#8203;</tspan>';
    else if (tok === "NOx") out += 'NO<tspan dy="2.5" font-size="78%">x</tspan><tspan dy="-2.5">&#8203;</tspan>';
    else if (tok === "PM2.5") out += 'PM<tspan dy="2.5" font-size="78%">2.5</tspan><tspan dy="-2.5">&#8203;</tspan>';
    else if (tok === "CH4") out += 'CH<tspan dy="2.5" font-size="78%">4</tspan><tspan dy="-2.5">&#8203;</tspan>';
    else if (tok === "N2O") out += 'N<tspan dy="2.5" font-size="78%">2</tspan><tspan dy="-2.5">O</tspan>';
    else if (tok === "m2") out += 'm<tspan dy="-3" font-size="78%">2</tspan><tspan dy="3">&#8203;</tspan>';
    else if (tok === "m3") out += 'm<tspan dy="-3" font-size="78%">3</tspan><tspan dy="3">&#8203;</tspan>';
    else out += escXml(tok);
    last = tokenRe.lastIndex;
  }
  if (last < raw.length) out += escXml(raw.slice(last));
  return out;
}

export function fmtSciVal(v) {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return "—";
  const n = Number(v);
  const a = Math.abs(n);
  if (a === 0) return "0";
  if (a >= 1000 || a < 0.005) return n.toExponential(2).replace("e+", "E").replace("e", "E");
  if (a >= 10) return n.toFixed(1);
  if (a >= 1) return n.toFixed(2);
  return n.toFixed(3);
}

/**
 * 根据 LCA 名称自动推断生命周期阶段归属（可被用户传入 stage_map 覆盖）
 */
export function inferLcaStageName(itemName, isCredit = false, stageMap = null) {
  if (stageMap && typeof stageMap === "object" && stageMap[itemName]) {
    return String(stageMap[itemName]);
  }
  if (isCredit) return "Avoided burden / Credit";
  const s = String(itemName || "").toLowerCase();
  if (/transport|lorry|truck|freight|ship|rail|vehicle|air|配送|运输|卡车/.test(s)) {
    return "Transport & distribution";
  }
  if (/electric|power|grid|heat|steam|natural gas|fuel|diesel|coal|firing|kiln|电|热|煤|气|能耗|烧成/.test(s)) {
    return "Energy & utilities";
  }
  if (/waste|landfill|incinerat|wastewater|treatment|recycle|disposal|废|处理|回用/.test(s)) {
    return "End-of-life & waste";
  }
  if (/water|lubricant|mold|release|solvent|package|水|包装|辅料|脱模/.test(s)) {
    return "Auxiliaries & water";
  }
  return "Raw material supply";
}

/**
 * 将多种调用入参统一规范化为标准多层 Sankey 图谱结构
 * 支持：
 * 1) 显式 links: [{ source, target, value, unit?, is_credit?, layer_from?, layer_to? }]
 * 2) 多类别矩阵: categories[] + series[]（可自动识别跨单位或同单位，生成 3 层「投入 -> 阶段 -> 影响类别」）
 * 3) 单类别/单指标列表: categories[] + values[]（生成 3 层「投入 -> 阶段 -> 总影响/净足迹」）
 */
export function normalizeSankeySpec(input = {}) {
  const title = String(input.title || "Life-Cycle Impact Contribution Flow").trim();
  const functionalUnit = String(input.functional_unit || "").trim();
  const methodName = String(input.method_name || "").trim();
  const defaultUnit = String(input.unit || input.y_units || "kg CO2 eq").trim();
  const stageMap = input.stage_map && typeof input.stage_map === "object" ? input.stage_map : null;
  const mergeMinorThreshold = Number.isFinite(Number(input.merge_minor_pct)) ? Number(input.merge_minor_pct) : 1.2;

  let rawLinks = [];
  let modeLabel = "conserved_flow"; // conserved_flow | category_share_3tier
  let tierTitles = Array.isArray(input.tier_titles) ? input.tier_titles.map(String) : null;
  let customNote = String(input.note || "").trim();

  if (Array.isArray(input.links) && input.links.length > 0) {
    rawLinks = input.links
      .map((l) => {
        const val = Number(l?.value);
        if (!l?.source || !l?.target || !Number.isFinite(val) || val === 0) return null;
        return {
          source: String(l.source).trim(),
          target: String(l.target).trim(),
          value: Math.abs(val),
          signed_value: val,
          is_credit: Boolean(l.is_credit) || val < 0,
          unit: String(l.unit || defaultUnit),
          layer_from: Number.isInteger(l.layer_from) ? l.layer_from : null,
          layer_to: Number.isInteger(l.layer_to) ? l.layer_to : null,
        };
      })
      .filter(Boolean);
  } else if (Array.isArray(input.categories) && Array.isArray(input.series) && input.series.length > 0) {
    // 多类别 × 多过程矩阵 -> 3 层全链路桑基：投入过程 -> 生命周期阶段 -> 精选重点影响类别
    const cats = input.categories.map((c) => String(c ?? "").trim());
    const catUnits = Array.isArray(input.category_units) ? input.category_units.map(String) : [];
    const distinctUnits = new Set(catUnits.filter(Boolean));
    const isNormalizedSingleUnit =
      distinctUnits.size <= 1 && /person|pt|mpt|mp|eco/i.test([...distinctUnits][0] || defaultUnit);

    // 默认精选最多 6 类最显著影响，避免 18 类标签挤爆右栏
    const topK = Math.min(cats.length, Number(input.top_categories) || 6);
    const catRows = cats.map((cat, idx) => {
      const serVals = input.series.map((s) => {
        const n = Number(s?.values?.[idx]);
        return Number.isFinite(n) ? n : 0;
      });
      const absSum = serVals.reduce((acc, x) => acc + Math.abs(x), 0);
      return {
        cat,
        unit: catUnits[idx] || (distinctUnits.size === 1 ? [...distinctUnits][0] : ""),
        serVals,
        absSum,
      };
    });

    const selectedCats = (isNormalizedSingleUnit
      ? [...catRows].sort((a, b) => b.absSum - a.absSum)
      : catRows
    ).slice(0, topK);

    if (cats.length > selectedCats.length) {
      customNote =
        customNote ||
        `Top ${selectedCats.length} of ${cats.length} midpoint categories shown for visual clarity; full matrix archived in CSV.`;
    }

    if (!isNormalizedSingleUnit) {
      // 跨单位特征化指标：每个指标等高（100%），各过程流向按在该指标内部占比计算，严格不跨单位相加
      modeLabel = "category_share_3tier";
      const stageSeriesMap = new Map(); // stage -> series -> sumPct
      const stageCatMap = new Map(); // stage -> cat -> pct

      for (const row of selectedCats) {
        const rowTotalAbs = Math.max(1e-18, row.serVals.reduce((a, b) => a + Math.abs(b), 0));
        row.serVals.forEach((v, si) => {
          if (v === 0) return;
          const sName = String(input.series[si]?.name || `Process ${si + 1}`);
          const isCred = v < 0;
          const stageName = inferLcaStageName(sName, isCred, stageMap);
          const pctShare = (Math.abs(v) / rowTotalAbs) * 100;

          if (!stageSeriesMap.has(sName)) stageSeriesMap.set(sName, { stage: stageName, val: 0, isCred });
          stageSeriesMap.get(sName).val += pctShare;

          const scKey = `${stageName}|||${row.cat}`;
          if (!stageCatMap.has(scKey)) stageCatMap.set(scKey, { stage: stageName, cat: row.cat, val: 0, isCred, unit: row.unit });
          stageCatMap.get(scKey).val += pctShare;
        });
      }

      for (const [sName, info] of stageSeriesMap.entries()) {
        rawLinks.push({
          source: sName,
          target: info.stage,
          value: info.val,
          signed_value: info.isCred ? -info.val : info.val,
          is_credit: info.isCred,
          unit: "% share-pt",
          layer_from: 0,
          layer_to: 1,
        });
      }
      for (const info of stageCatMap.values()) {
        rawLinks.push({
          source: info.stage,
          target: info.cat,
          value: info.val,
          signed_value: info.isCred ? -info.val : info.val,
          is_credit: info.isCred,
          unit: "%",
          layer_from: 1,
          layer_to: 2,
        });
      }
      tierTitles = tierTitles || ["Inputs & Processes", "Life-Cycle Stages", "Midpoint Categories (Share %)"];
    } else {
      // 同单位（如 person·yr / Pt）严格按物理当量守恒流向
      const unitStr = [...distinctUnits][0] || defaultUnit;
      const sToStage = new Map();
      const stageToCat = new Map();
      for (const row of selectedCats) {
        row.serVals.forEach((v, si) => {
          if (v === 0) return;
          const sName = String(input.series[si]?.name || `Process ${si + 1}`);
          const isCred = v < 0;
          const stageName = inferLcaStageName(sName, isCred, stageMap);
          const av = Math.abs(v);
          const k1 = `${sName}|||${stageName}`;
          if (!sToStage.has(k1)) sToStage.set(k1, { source: sName, target: stageName, value: 0, isCred });
          sToStage.get(k1).value += av;

          const k2 = `${stageName}|||${row.cat}`;
          if (!stageToCat.has(k2)) stageToCat.set(k2, { source: stageName, target: row.cat, value: 0, isCred });
          stageToCat.get(k2).value += av;
        });
      }
      for (const item of sToStage.values()) {
        rawLinks.push({
          source: item.source,
          target: item.target,
          value: item.value,
          signed_value: item.isCred ? -item.value : item.value,
          is_credit: item.isCred,
          unit: unitStr,
          layer_from: 0,
          layer_to: 1,
        });
      }
      for (const item of stageToCat.values()) {
        rawLinks.push({
          source: item.source,
          target: item.target,
          value: item.value,
          signed_value: item.isCred ? -item.value : item.value,
          is_credit: item.isCred,
          unit: unitStr,
          layer_from: 1,
          layer_to: 2,
        });
      }
      tierTitles = tierTitles || ["Inputs & Processes", "Life-Cycle Stages", `Normalized Impact (${unitStr})`];
    }
  } else if (Array.isArray(input.categories) && Array.isArray(input.values) && input.categories.length > 0) {
    // 单指标热点列表 -> 自动聚合为 3 层全链路桑基：投入明细 -> 生命周期阶段 -> 总负荷 (+ 回收抵扣分支)
    const cats = input.categories.map((c) => String(c ?? "").trim());
    const vals = input.values.map((v) => {
      const n = Number(v);
      return Number.isFinite(n) ? n : 0;
    });
    const grossSum = vals.filter((v) => v > 0).reduce((a, b) => a + b, 0);
    const items = cats
      .map((name, i) => ({ name, val: vals[i] ?? 0 }))
      .filter((x) => x.name && x.val !== 0);

    // 若条数 > 7，把占比极小的合并入 Other minor inputs（仅正值）
    const majorItems = [];
    let minorSum = 0;
    let minorCount = 0;
    for (const it of items) {
      const sharePct = grossSum > 0 ? (Math.abs(it.val) / grossSum) * 100 : 100;
      if (items.length > 7 && it.val > 0 && sharePct < mergeMinorThreshold) {
        minorSum += it.val;
        minorCount++;
      } else {
        majorItems.push(it);
      }
    }
    if (minorCount > 0 && minorSum > 0) {
      majorItems.push({ name: `Other minor inputs (${minorCount})`, val: minorSum });
    }

    const stageSums = new Map();
    const posTargetName = String(input.target_label || `${input.y_label || "Total Footprint"}`).trim();
    const credTargetName = String(input.credit_target_label || "Avoided credit (Recycling)").trim();

    for (const it of majorItems) {
      const isCred = it.val < 0;
      const stageName = inferLcaStageName(it.name, isCred, stageMap);
      rawLinks.push({
        source: it.name,
        target: stageName,
        value: Math.abs(it.val),
        signed_value: it.val,
        is_credit: isCred,
        unit: defaultUnit,
        layer_from: 0,
        layer_to: 1,
      });
      const sk = `${stageName}|||${isCred ? credTargetName : posTargetName}`;
      if (!stageSums.has(sk)) {
        stageSums.set(sk, {
          source: stageName,
          target: isCred ? credTargetName : posTargetName,
          value: 0,
          isCred,
        });
      }
      stageSums.get(sk).value += Math.abs(it.val);
    }
    for (const st of stageSums.values()) {
      rawLinks.push({
        source: st.source,
        target: st.target,
        value: st.value,
        signed_value: st.isCred ? -st.value : st.value,
        is_credit: st.isCred,
        unit: defaultUnit,
        layer_from: 1,
        layer_to: 2,
      });
    }
    tierTitles = tierTitles || ["Inputs & Processes", "Life-Cycle Stages", `Impact Sink (${defaultUnit})`];
  }

  if (rawLinks.length === 0) {
    throw new Error("缺少有效的桑基图流向数据（请传入 links，或 categories + values/series）。");
  }

  // 建立节点并计算拓扑层级
  const nodeMap = new Map();
  const ensureNode = (id) => {
    if (!nodeMap.has(id)) {
      nodeMap.set(id, {
        id,
        name: id,
        inLinks: [],
        outLinks: [],
        layer: null,
        isCredit: false,
      });
    }
    return nodeMap.get(id);
  };

  for (const l of rawLinks) {
    const s = ensureNode(l.source);
    const t = ensureNode(l.target);
    if (l.is_credit) {
      if (s.inLinks.length === 0) s.isCredit = true;
      t.isCredit = t.isCredit || /avoid|credit|recycl|抵扣|回收/i.test(t.name);
    }
    s.outLinks.push(l);
    t.inLinks.push(l);
  }

  // 计算拓扑层级（优先使用显式 layer_from/layer_to，否则最长路径分层）
  for (const l of rawLinks) {
    if (l.layer_from !== null) {
      const s = nodeMap.get(l.source);
      s.layer = s.layer === null ? l.layer_from : Math.max(s.layer, l.layer_from);
    }
    if (l.layer_to !== null) {
      const t = nodeMap.get(l.target);
      t.layer = t.layer === null ? l.layer_to : Math.max(t.layer, l.layer_to);
    }
  }
  const allNodes = [...nodeMap.values()];
  for (let pass = 0; pass < allNodes.length + 2; pass++) {
    let changed = false;
    for (const l of rawLinks) {
      const s = nodeMap.get(l.source);
      const t = nodeMap.get(l.target);
      if (s.layer === null) {
        s.layer = 0;
        changed = true;
      }
      const nextT = s.layer + 1;
      if (t.layer === null || t.layer < nextT) {
        t.layer = nextT;
        changed = true;
      }
    }
    if (!changed) break;
  }

  // 把纯汇节点统一对齐到最后一列（若有多余空列则压缩）
  const maxLayer = Math.max(...allNodes.map((n) => n.layer ?? 0));
  for (const n of allNodes) {
    if (n.outLinks.length === 0 && n.inLinks.length > 0 && n.layer < maxLayer) {
      n.layer = maxLayer;
    }
  }

  // 为每个节点计算总流量与百分比口径
  const layerTotals = new Map();
  for (const n of allNodes) {
    const inSum = n.inLinks.reduce((a, b) => a + b.value, 0);
    const outSum = n.outLinks.reduce((a, b) => a + b.value, 0);
    n.value = Math.max(inSum, outSum);
    n.hasCreditFlow = n.inLinks.some((l) => l.is_credit) || n.outLinks.some((l) => l.is_credit);
    n.allCreditFlow =
      (n.inLinks.length > 0 && n.inLinks.every((l) => l.is_credit)) ||
      (n.outLinks.length > 0 && n.outLinks.every((l) => l.is_credit));
    layerTotals.set(n.layer, (layerTotals.get(n.layer) || 0) + (n.allCreditFlow ? 0 : n.value));
  }

  const grossTotal = Math.max(1e-18, ...[...layerTotals.values()]);
  const creditTotal = allNodes
    .filter((n) => n.layer === 0 && n.allCreditFlow)
    .reduce((a, n) => a + n.value, 0);
  const netTotal = grossTotal - creditTotal;

  // 默认列标题
  const defaultLayerNames =
    maxLayer === 1
      ? ["Inputs & Processes", `Total Impact (${defaultUnit})`]
      : maxLayer === 2
      ? ["Inputs & Processes", "Life-Cycle Stages", `Impact Output (${defaultUnit})`]
      : Array.from({ length: maxLayer + 1 }, (_, i) => `Tier ${i + 1}`);

  return {
    title,
    functional_unit: functionalUnit,
    method_name: methodName,
    unit: defaultUnit,
    mode: modeLabel,
    note: customNote,
    tier_titles: tierTitles && tierTitles.length >= maxLayer + 1 ? tierTitles : defaultLayerNames,
    max_layer: maxLayer,
    gross_total: grossTotal,
    credit_total: creditTotal,
    net_total: netTotal,
    nodes: allNodes,
    links: rawLinks,
  };
}

/**
 * 在单一列内做防重叠垂直标签松弛（贪心双程推挤），彻底消除 Nature 级长文本碰撞
 */
function relaxLabelPositions(items, minGap, minY, maxY) {
  if (items.length <= 1) return items.map((it) => ({ ...it, labelY: Math.max(minY, Math.min(maxY, it.targetY)) }));
  const sorted = [...items]
    .map((it) => ({ ...it, labelY: Math.max(minY, Math.min(maxY, it.targetY)) }))
    .sort((a, b) => a.labelY - b.labelY);

  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].labelY - sorted[i - 1].labelY < minGap) {
      sorted[i].labelY = sorted[i - 1].labelY + minGap;
    }
  }
  const overBottom = sorted[sorted.length - 1].labelY - maxY;
  if (overBottom > 0) {
    sorted[sorted.length - 1].labelY -= overBottom;
    for (let i = sorted.length - 2; i >= 0; i--) {
      if (sorted[i + 1].labelY - sorted[i].labelY < minGap) {
        sorted[i].labelY = sorted[i + 1].labelY - minGap;
      }
    }
  }
  if (sorted[0].labelY < minY) {
    const shift = minY - sorted[0].labelY;
    sorted[0].labelY += shift;
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i].labelY - sorted[i - 1].labelY < minGap) {
        sorted[i].labelY = sorted[i - 1].labelY + minGap;
      }
    }
  }
  return sorted;
}

/**
 * 生成 Nature Sustainability / Nature Energy 期刊级平滑渐变贝塞尔矢量桑基 SVG
 */
export function buildNatureSankeySvg(rawInput = {}) {
  const spec = rawInput.nodes && rawInput.links ? rawInput : normalizeSankeySpec(rawInput);
  const { max_layer: maxLayer, nodes, links, tier_titles: tierTitles, mode, gross_total: grossTotal, credit_total: creditTotal, net_total: netTotal, unit } = spec;

  // 按层分桶
  const layers = Array.from({ length: maxLayer + 1 }, () => []);
  for (const n of nodes) layers[n.layer].push(n);

  // Layer 0 初始排序：正流按值降序，负/抵扣置底
  layers[0].sort((a, b) => {
    if (a.allCreditFlow !== b.allCreditFlow) return a.allCreditFlow ? 1 : -1;
    return b.value - a.value;
  });

  // 初始 y 赋值后执行 3 轮重心排序（Barycenter Heuristic）减少交叉
  for (let l = 1; l <= maxLayer; l++) {
    layers[l].sort((a, b) => {
      if (a.allCreditFlow !== b.allCreditFlow) return a.allCreditFlow ? 1 : -1;
      return b.value - a.value;
    });
  }
  for (let iter = 0; iter < 3; iter++) {
    const orderIdx = new Map();
    for (let l = 0; l <= maxLayer; l++) layers[l].forEach((n, idx) => orderIdx.set(n.id, idx));
    for (let l = 1; l <= maxLayer; l++) {
      layers[l].sort((a, b) => {
        if (a.allCreditFlow !== b.allCreditFlow) return a.allCreditFlow ? 1 : -1;
        const ba =
          a.inLinks.reduce((acc, lk) => acc + (orderIdx.get(lk.source) ?? 0) * lk.value, 0) /
          Math.max(1e-18, a.inLinks.reduce((acc, lk) => acc + lk.value, 0));
        const bb =
          b.inLinks.reduce((acc, lk) => acc + (orderIdx.get(lk.source) ?? 0) * lk.value, 0) /
          Math.max(1e-18, b.inLinks.reduce((acc, lk) => acc + lk.value, 0));
        return ba - bb;
      });
      layers[l].forEach((n, idx) => orderIdx.set(n.id, idx));
    }
    for (let l = maxLayer - 1; l >= 0; l--) {
      layers[l].sort((a, b) => {
        if (a.allCreditFlow !== b.allCreditFlow) return a.allCreditFlow ? 1 : -1;
        const ba =
          a.outLinks.reduce((acc, lk) => acc + (orderIdx.get(lk.target) ?? 0) * lk.value, 0) /
          Math.max(1e-18, a.outLinks.reduce((acc, lk) => acc + lk.value, 0));
        const bb =
          b.outLinks.reduce((acc, lk) => acc + (orderIdx.get(lk.target) ?? 0) * lk.value, 0) /
          Math.max(1e-18, b.outLinks.reduce((acc, lk) => acc + lk.value, 0));
        return ba - bb;
      });
      layers[l].forEach((n, idx) => orderIdx.set(n.id, idx));
    }
  }

  // 语义配色分配
  let pIdx = 0;
  for (let l = 0; l <= maxLayer; l++) {
    for (const n of layers[l]) {
      if (n.allCreditFlow || /avoid|credit|抵扣|回收/i.test(n.name)) {
        n.color = SANKEY_CREDIT_COLOR;
      } else if (/other minor|其余/i.test(n.name)) {
        n.color = SANKEY_MINOR_COLOR;
      } else if (l === maxLayer && layers[l].length === 1) {
        n.color = SANKEY_TOTAL_COLOR;
      } else {
        n.color = NATURE_SANKEY_PALETTE[pIdx % NATURE_SANKEY_PALETTE.length];
        pIdx++;
      }
    }
  }

  // 动态画布尺寸（183 mm 双栏宽比例）
  const W = 1160;
  const maxNodesInLayer = Math.max(...layers.map((arr) => arr.length));
  const topPad = 76;
  const hasFooter = creditTotal > 0 || Boolean(spec.note) || Boolean(spec.functional_unit);
  const bottomPad = hasFooter ? 68 : 34;
  const nodeGap = maxNodesInLayer >= 7 ? 18 : 24;
  const minDrawH = Math.max(360, maxNodesInLayer * 46);
  const H = topPad + minDrawH + bottomPad;

  const leftMargin = 278;
  const rightMargin = 296;
  const nodeWidth = 15;
  const plotW = W - leftMargin - rightMargin - nodeWidth;
  const colPositions = Array.from({ length: maxLayer + 1 }, (_, i) =>
    maxLayer === 0 ? leftMargin : leftMargin + (plotW * i) / maxLayer
  );

  // 为每一列独立按统一最大列总负荷比例计算高度，并留足间距
  const maxLayerSum = Math.max(
    1e-18,
    ...layers.map((arr) => arr.reduce((a, n) => a + n.value, 0))
  );
  const usableFlowH = minDrawH - Math.max(0, maxNodesInLayer - 1) * nodeGap;
  const pxPerUnit = usableFlowH / maxLayerSum;

  for (let l = 0; l <= maxLayer; l++) {
    const arr = layers[l];
    const colSum = arr.reduce((a, n) => a + n.value, 0);
    const totalHeights = arr.map((n) => Math.max(5, n.value * pxPerUnit));
    const stackH = totalHeights.reduce((a, b) => a + b, 0) + Math.max(0, arr.length - 1) * nodeGap;
    // 居中垂直对齐本列
    let curY = topPad + Math.max(0, (minDrawH - stackH) / 2);
    arr.forEach((n, idx) => {
      n.x = colPositions[l];
      n.y = curY;
      n.h = totalHeights[idx];
      n.w = nodeWidth;
      n.midY = n.y + n.h / 2;
      n.colRank = idx;
      n.colSum = colSum;
      curY += n.h + nodeGap;
    });
  }

  // 在每个节点内部按对端 Y 排序端口，彻底避免节点内流带交叉打结
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  for (const n of nodes) {
    n.outLinks.sort((a, b) => (nodeMap.get(a.target)?.midY ?? 0) - (nodeMap.get(b.target)?.midY ?? 0));
    n.inLinks.sort((a, b) => (nodeMap.get(a.source)?.midY ?? 0) - (nodeMap.get(b.source)?.midY ?? 0));

    let curOutY = n.y;
    const outScale = n.h / Math.max(1e-18, n.outLinks.reduce((a, b) => a + b.value, 0));
    for (const lk of n.outLinks) {
      const rh = Math.max(2.2, lk.value * outScale);
      lk.sy0 = curOutY;
      lk.sy1 = curOutY + rh;
      curOutY += rh;
    }

    let curInY = n.y;
    const inScale = n.h / Math.max(1e-18, n.inLinks.reduce((a, b) => a + b.value, 0));
    for (const lk of n.inLinks) {
      const rh = Math.max(2.2, lk.value * inScale);
      lk.ty0 = curInY;
      lk.ty1 = curInY + rh;
      curInY += rh;
    }
  }

  // 构建渐变 <defs> 与平滑三次贝塞尔流带
  const defs = [];
  const ribbonsSvg = [];
  links.forEach((lk, idx) => {
    const sNode = nodeMap.get(lk.source);
    const tNode = nodeMap.get(lk.target);
    const gid = `skg_${idx}`;
    const cSrc = lk.is_credit ? SANKEY_CREDIT_COLOR : sNode.color;
    const cDst = lk.is_credit ? SANKEY_CREDIT_COLOR : tNode.color;
    defs.push(
      `<linearGradient id="${gid}" gradientUnits="userSpaceOnUse" x1="${sNode.x + sNode.w}" y1="${(lk.sy0 + lk.sy1) / 2}" x2="${tNode.x}" y2="${(lk.ty0 + lk.ty1) / 2}">` +
        `<stop offset="0%" stop-color="${cSrc}" stop-opacity="${lk.is_credit ? "0.52" : "0.48"}"/>` +
        `<stop offset="100%" stop-color="${cDst}" stop-opacity="${lk.is_credit ? "0.44" : "0.40"}"/>` +
      `</linearGradient>`
    );

    const x0 = sNode.x + sNode.w;
    const x1 = tNode.x;
    const dx = Math.max(40, (x1 - x0) * 0.48);
    const dPath = [
      `M ${x0.toFixed(1)} ${lk.sy0.toFixed(1)}`,
      `C ${(x0 + dx).toFixed(1)} ${lk.sy0.toFixed(1)}, ${(x1 - dx).toFixed(1)} ${lk.ty0.toFixed(1)}, ${x1.toFixed(1)} ${lk.ty0.toFixed(1)}`,
      `L ${x1.toFixed(1)} ${lk.ty1.toFixed(1)}`,
      `C ${(x1 - dx).toFixed(1)} ${lk.ty1.toFixed(1)}, ${(x0 + dx).toFixed(1)} ${lk.sy1.toFixed(1)}, ${x0.toFixed(1)} ${lk.sy1.toFixed(1)}`,
      "Z",
    ].join(" ");
    ribbonsSvg.push(`<path d="${dPath}" fill="url(#${gid})" stroke="#ffffff" stroke-width="0.45"/>`);
  });

  // 顶部层级栏标题
  const headersSvg = [];
  for (let l = 0; l <= maxLayer; l++) {
    const cx = colPositions[l] + nodeWidth / 2;
    const rawTitle = tierTitles[l] || `Tier ${l + 1}`;
    const uMatch = rawTitle.match(/^(.*?)(\s*\([^)]+\)\s*)$/);
    const tLabelFmt = uMatch
      ? `${formatSvgSciTspan(uMatch[1].toUpperCase())}${formatSvgSciTspan(uMatch[2])}`
      : formatSvgSciTspan(rawTitle.toUpperCase());
    const anchor = l === 0 ? "end" : l === maxLayer ? "start" : "middle";
    const tx = l === 0 ? colPositions[l] + nodeWidth : l === maxLayer ? colPositions[l] : cx;
    const ruleX1 = l === 0 ? colPositions[l] - 110 : l === maxLayer ? colPositions[l] : cx - 64;
    const ruleX2 = l === 0 ? colPositions[l] + nodeWidth : l === maxLayer ? colPositions[l] + 125 : cx + 64;
    headersSvg.push(
      `<text x="${tx}" y="38" text-anchor="${anchor}" font-size="11.5" font-weight="bold" fill="#475569" letter-spacing="0.4">${tLabelFmt}</text>`
    );
    headersSvg.push(
      `<line x1="${ruleX1}" y1="46" x2="${ruleX2}" y2="46" stroke="#CBD5E1" stroke-width="1"/>`
    );
  }

  // 节点与防重叠学术标注
  const nodesSvg = [];
  const labelsSvg = [];

  for (let l = 0; l <= maxLayer; l++) {
    const arr = layers[l];
    arr.forEach((n) => {
      if (n.allCreditFlow) {
        nodesSvg.push(
          `<rect x="${n.x.toFixed(1)}" y="${n.y.toFixed(1)}" width="${n.w}" height="${n.h.toFixed(1)}" rx="2.5" fill="${n.color}" fill-opacity="0.88" stroke="#991B1B" stroke-width="0.8" stroke-dasharray="3 2"/>`
        );
      } else {
        nodesSvg.push(
          `<rect x="${n.x.toFixed(1)}" y="${n.y.toFixed(1)}" width="${n.w}" height="${n.h.toFixed(1)}" rx="2.5" fill="${n.color}"/>`
        );
      }
    });

    // 为该列计算标签防碰撞坐标
    const labelItems = arr.map((n) => {
      const shareBase = mode === "category_share_3tier" && l === maxLayer ? n.value : grossTotal;
      const pct = mode === "category_share_3tier"
        ? (l === maxLayer ? 100 : (n.value / Math.max(1e-18, n.colSum)) * 100)
        : (n.value / Math.max(1e-18, shareBase)) * 100;
      let metricLine = "";
      if (mode === "category_share_3tier") {
        metricLine = l === maxLayer ? `100% normalized share` : `${pct.toFixed(1)}% avg. share`;
      } else if (n.allCreditFlow) {
        metricLine = `-${fmtSciVal(n.value)} ${unit} (-${pct.toFixed(1)}% credit)`;
      } else {
        metricLine = `${fmtSciVal(n.value)} ${unit} (${pct.toFixed(1)}%)`;
      }
      return { node: n, targetY: n.midY, metricLine };
    });

    const relaxed = relaxLabelPositions(labelItems, 30, topPad + 8, H - bottomPad - 6);
    for (const item of relaxed) {
      const n = item.node;
      const ly = item.labelY;
      const isLeft = l === 0;
      const isRight = l === maxLayer;
      const anchor = isLeft ? "end" : "start";
      const lx = isLeft ? n.x - 10 : n.x + n.w + 10;

      // 若文字被松弛推离节点中心，绘制精致引导线
      if (Math.abs(ly - n.midY) > 5) {
        const pxStart = isLeft ? n.x - 2 : n.x + n.w + 2;
        const pxEnd = isLeft ? lx + 3 : lx - 3;
        labelsSvg.push(
          `<path d="M ${pxStart.toFixed(1)} ${n.midY.toFixed(1)} C ${(pxStart + pxEnd) / 2} ${n.midY.toFixed(1)}, ${(pxStart + pxEnd) / 2} ${ly.toFixed(1)}, ${pxEnd.toFixed(1)} ${ly.toFixed(1)}" fill="none" stroke="#94A3B8" stroke-width="0.75"/>`
        );
      }

      const haloStyle = !isLeft && !isRight
        ? ' paint-order="stroke" stroke="#ffffff" stroke-width="4" stroke-linejoin="round"'
        : "";

      labelsSvg.push(
        `<text x="${lx.toFixed(1)}" y="${(ly - 2.5).toFixed(1)}" text-anchor="${anchor}" font-size="12.5" font-weight="bold" fill="${n.allCreditFlow ? "#991B1B" : "#0F172A"}"${haloStyle}>${formatSvgSciTspan(n.name)}</text>`
      );
      labelsSvg.push(
        `<text x="${lx.toFixed(1)}" y="${(ly + 12.5).toFixed(1)}" text-anchor="${anchor}" font-size="11" fill="${n.allCreditFlow ? "#B91C1C" : "#475569"}"${haloStyle}>${formatSvgSciTspan(item.metricLine)}</text>`
      );
    }
  }

  // 底部学术元信息与净负荷汇总栏
  const footerSvg = [];
  if (hasFooter) {
    const fy = H - 22;
    const parts = [];
    if (spec.functional_unit) parts.push(`FU: ${spec.functional_unit}`);
    if (creditTotal > 0) {
      parts.push(`Gross +${fmtSciVal(grossTotal)} ${unit} | Avoided -${fmtSciVal(creditTotal)} ${unit} | Net ${fmtSciVal(netTotal)} ${unit}`);
    }
    if (spec.note) parts.push(spec.note);
    footerSvg.push(
      `<line x1="${leftMargin}" y1="${H - 42}" x2="${W - rightMargin}" y2="${H - 42}" stroke="#E2E8F0" stroke-width="0.8"/>`
    );
    footerSvg.push(
      `<text x="${leftMargin}" y="${fy}" font-size="10.5" fill="#64748B">${formatSvgSciTspan(parts.join("   ·   "))}</text>`
    );
  }

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" style="background:#ffffff;font-family:Arial,Helvetica,sans-serif">`,
    `<defs>${defs.join("")}</defs>`,
    `<rect x="0" y="0" width="${W}" height="${H}" fill="#ffffff"/>`,
    headersSvg.join(""),
    ribbonsSvg.join(""),
    nodesSvg.join(""),
    labelsSvg.join(""),
    footerSvg.join(""),
    `</svg>`,
  ].join("\n");

  return { svg, width: W, height: H, spec };
}

/**
 * 构建 Origin / Excel 兼容的三列表+多层明细分流 CSV（UTF-8 BOM）
 */
export function buildSankeyCsv(spec) {
  const lines = [
    "Layer_From,Layer_To,Source,Target,Value,Unit,Share_Gross_Pct,Flow_Polarity",
  ];
  const nodeMap = new Map(spec.nodes.map((n) => [n.id, n]));
  for (const lk of spec.links) {
    const s = nodeMap.get(lk.source);
    const t = nodeMap.get(lk.target);
    const pct = spec.gross_total > 0 ? (lk.value / spec.gross_total) * 100 : 0;
    lines.push(
      [
        (s?.layer ?? 0) + 1,
        (t?.layer ?? 1) + 1,
        csvEsc(lk.source),
        csvEsc(lk.target),
        lk.signed_value !== undefined ? lk.signed_value : lk.value,
        csvEsc(lk.unit || spec.unit),
        pct.toFixed(2),
        lk.is_credit ? "credit_negative" : "burden_positive",
      ].join(",")
    );
  }
  return "\uFEFF" + lines.join("\r\n");
}

function runEdgeArgs(browserExe, args, timeoutMs = 25000) {
  return new Promise((resolve) => {
    const child = spawn(browserExe, args, { windowsHide: true });
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      resolve({ ok: false, reason: "timeout" });
    }, timeoutMs);
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, reason: err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, code, stderr: stderr.slice(0, 240) });
    });
  });
}

/**
 * 统一导出 Nature 级高级桑基图产物包（.svg + 600 dpi .png + 183mm 矢量 .pdf + .csv）
 */
export async function exportNatureSankeyPackage({ workspaceDir, input = {} } = {}) {
  const spec = normalizeSankeySpec(input);
  const { svg, width, height } = buildNatureSankeySvg(spec);
  const csvContent = buildSankeyCsv(spec);

  const outDir = path.join(workspaceDir, "outputs");
  await fs.mkdir(outDir, { recursive: true });

  const id = crypto
    .createHash("sha256")
    .update(JSON.stringify({ title: spec.title, links: spec.links, unit: spec.unit }))
    .digest("hex")
    .slice(0, 10);

  const svgFile = `lca_sankey_${id}.svg`;
  const pngFile = `lca_sankey_${id}.png`;
  const pdfFile = `lca_sankey_${id}.pdf`;
  const csvFile = `lca_sankey_data_${id}.csv`;
  const htmlFile = `_sankey_render_${id}.html`;

  const svgPath = path.join(outDir, svgFile);
  const pngPath = path.join(outDir, pngFile);
  const pdfPath = path.join(outDir, pdfFile);
  const csvPath = path.join(outDir, csvFile);
  const htmlPath = path.join(outDir, htmlFile);

  await fs.writeFile(svgPath, svg, "utf8");
  await fs.writeFile(csvPath, csvContent, "utf8");

  // 按 Nature 183 mm 双栏宽计算精确毫米高度并生成渲染包装页
  const widthMm = 183;
  const heightMm = Math.round(((widthMm * height) / width) * 10) / 10;
  const renderHtml = `<!doctype html>
<html><head><meta charset="utf-8">
<style>
@page { size: ${widthMm}mm ${heightMm}mm; margin: 0; }
html, body { margin: 0; padding: 0; width: ${width}px; height: ${height}px; background: #ffffff; overflow: hidden; }
svg { display: block; width: 100%; height: 100%; }
</style></head><body>${svg}</body></html>`;

  await fs.writeFile(htmlPath, renderHtml, "utf8");

  let hasPng = false;
  let hasPdf = false;
  let browserName = null;
  const browserExe = await findHeadlessBrowserExe();
  if (browserExe) {
    browserName = path.basename(browserExe);
    const fileUrl = new URL(`file:///${path.resolve(htmlPath).replace(/\\/g, "/")}`).href;
    // 1160px * 4 = 4640px 宽（在 183mm / 7.20in 上相当于 ~644 dpi）
    await runEdgeArgs(browserExe, [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--hide-scrollbars",
      `--window-size=${width},${height}`,
      "--force-device-scale-factor=4",
      `--screenshot=${path.resolve(pngPath)}`,
      fileUrl,
    ]);
    await runEdgeArgs(browserExe, [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--no-pdf-header-footer",
      `--print-to-pdf=${path.resolve(pdfPath)}`,
      fileUrl,
    ]);
    try {
      hasPng = (await fs.stat(pngPath)).size > 200;
    } catch {}
    try {
      hasPdf = (await fs.stat(pdfPath)).size > 200;
    } catch {}
  }

  await fs.rm(htmlPath, { force: true }).catch(() => {});

  return {
    ok: true,
    sankey_id: id,
    title: spec.title,
    mode: spec.mode,
    layers_count: spec.max_layer + 1,
    nodes_count: spec.nodes.length,
    links_count: spec.links.length,
    gross_total: spec.gross_total,
    credit_total: spec.credit_total,
    net_total: spec.net_total,
    unit: spec.unit,
    render_engine: browserName ? `Vector SVG + ${browserName} (~644 dpi PNG & 183mm PDF)` : "Pure Vector SVG",
    svg_file: svgFile,
    svg_download_url: `/api/files/${encodeURIComponent(svgFile)}`,
    ...(hasPng ? { png_file: pngFile, png_download_url: `/api/files/${encodeURIComponent(pngFile)}` } : {}),
    ...(hasPdf ? { pdf_file: pdfFile, pdf_download_url: `/api/files/${encodeURIComponent(pdfFile)}` } : {}),
    csv_file: csvFile,
    csv_download_url: `/api/files/${encodeURIComponent(csvFile)}`,
  };
}
