/**
 * 多样品统一科研出图引擎（零第三方依赖）
 * 严格对齐 Word 样图（图 1 用户偏好的主图版式）：
 * - 白底 #FFFFFF、无衬线字体（Arial / Microsoft YaHei）、小写加粗分图字母 a/b/c/d；
 * - 有可靠工序层级时：生成「热点分支图 + 方案比较图 + 辅助指标独立坐标点图」组合图（同组严格共享带宽比例，负贡献用赭橙 #C77B57 单列，净值用菱形 ◆）；
 * - 只有总量时：生成清晰的横向条形图（不伪造分支层级）；
 * - 多影响指标时：每个指标使用独立坐标系小面板（绝不混用单位）。
 */

function escXml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function shortLabel(str, maxLen = 26) {
  const s = String(str || "").trim();
  if (s.length <= maxLen) return s;
  return s.slice(0, maxLen - 1) + "…";
}

function fmtNum(num) {
  if (num === null || num === undefined || !Number.isFinite(num)) return "缺失";
  const abs = Math.abs(num);
  if (abs === 0) return "0";
  if (abs >= 1000 || abs < 0.005) return num.toExponential(2);
  if (abs >= 10) return num.toFixed(1);
  return num.toFixed(2);
}

const STAGE_PALETTE = ["#759F90", "#5E8FA8", "#7A8EA8", "#91B5A9", "#4B738A"];
const NEG_COLOR = "#C77B57";

/**
 * 样图 1 风格：左侧 a/b 热点分支分面（共享带宽比例，负贡献单列）+ 右侧 c 正负堆叠与净值菱形 ◆ + d 辅助指标独立坐标点图
 */
export function buildHotspotComboSvg(comparisonResult, opts = {}) {
  const primaryName = comparisonResult.primary_indicator || "Climate change";
  const primaryUnit = comparisonResult.primary_unit || "kg CO2 eq";
  const isDemo = Boolean(comparisonResult.is_demo);
  const fu = opts.functional_unit || "1 functional unit";

  const breakdowns = (comparisonResult.stage_breakdown || []).slice(0, 3);
  const maxGross = Math.max(1e-9, ...breakdowns.map((b) => b.gross_load || 0));

  // 收集统一阶段颜色映射
  const stageColors = new Map();
  let stIdx = 0;
  for (const bd of breakdowns) {
    for (const it of bd.items || []) {
      if (it.value >= 0 && !stageColors.has(it.stage)) {
        stageColors.set(it.stage, STAGE_PALETTE[stIdx % STAGE_PALETTE.length]);
        stIdx++;
      }
    }
  }

  const W = 1040;
  const panelHeight = 205;
  const leftH = Math.max(460, 70 + breakdowns.length * panelHeight);
  const H = Math.max(540, leftH + 45);
  const letters = ["a", "b", "c", "d", "e"];

  let svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" style="background:#ffffff;font-family:Arial,'Microsoft YaHei',sans-serif">`;

  // 共享比例尺：最大正总负荷对应 106px 带宽
  const maxRibbonTotalPx = 106;
  const pxPerUnit = maxRibbonTotalPx / maxGross;

  // 左侧分支图（每个样品一个子面，严格共享 pxPerUnit）
  breakdowns.forEach((bd, bIdx) => {
    const topY = 26 + bIdx * panelHeight;
    const letter = letters[bIdx];
    svg += `<text x="24" y="${topY + 14}" font-size="14" font-weight="bold" fill="#0F172A">${letter}  ${escXml(
      shortLabel(bd.sample_name, 30)
    )}</text>`;
    svg += `<text x="24" y="${topY + 36}" font-size="11.5" font-weight="bold" fill="#1E293B">Gross load +${fmtNum(
      bd.gross_load
    )}</text>`;

    const posItems = (bd.items || []).filter((x) => x.value >= 0);
    const negItems = (bd.items || []).filter((x) => x.value < 0);

    // 按阶段分组
    const stages = [];
    const byStage = new Map();
    for (const it of posItems) {
      if (!byStage.has(it.stage)) {
        const obj = { stage: it.stage, items: [], sum: 0 };
        byStage.set(it.stage, obj);
        stages.push(obj);
      }
      const st = byStage.get(it.stage);
      st.items.push(it);
      st.sum += it.value;
    }

    const x0 = 40;
    const x1 = 215;
    const x2 = 385;
    let curY0 = topY + 50;
    let curY2 = topY + 46;
    const trunkGap = 6;
    const leafGap = 7;

    // 左侧总干竖条
    const totalBarH = Math.max(4, (bd.gross_load || 0) * pxPerUnit + Math.max(0, stages.length - 1) * trunkGap);
    svg += `<rect x="${x0 - 2}" y="${curY0.toFixed(1)}" width="3" height="${totalBarH.toFixed(1)}" fill="#111827"/>`;

    stages.forEach((st) => {
      const color = stageColors.get(st.stage) || STAGE_PALETTE[0];
      const stH = Math.max(3, st.sum * pxPerUnit);
      const midY0 = curY0 + stH / 2;

      // 计算该阶段叶子在 x2 的总高度以定位中继 x1
      const leafHeights = st.items.map((it) => Math.max(3, it.value * pxPerUnit));
      const leafTotalH = leafHeights.reduce((a, b) => a + b, 0) + Math.max(0, st.items.length - 1) * leafGap;
      const midY1 = curY2 + leafTotalH / 2;

      // 主干到阶段（Bezier ribbon）
      const cx1 = (x0 + x1) / 2;
      svg += `<path d="M ${x0} ${curY0.toFixed(1)} C ${cx1} ${curY0.toFixed(1)}, ${cx1} ${(
        midY1 -
        stH / 2
      ).toFixed(1)}, ${x1} ${(midY1 - stH / 2).toFixed(1)} L ${x1} ${(midY1 + stH / 2).toFixed(
        1
      )} C ${cx1} ${(midY1 + stH / 2).toFixed(1)}, ${cx1} ${(curY0 + stH).toFixed(1)}, ${x0} ${(
        curY0 + stH
      ).toFixed(1)} Z" fill="${color}" fill-opacity="0.88"/>`;

      svg += `<text x="${x1}" y="${(midY1 - stH / 2 - 6).toFixed(1)}" text-anchor="middle" font-size="10.5" fill="#1F2937">${escXml(
        shortLabel(st.stage, 22)
      )}</text>`;

      // 阶段到子过程叶子
      let y1Cursor = midY1 - stH / 2;
      let y2Cursor = curY2;
      st.items.forEach((it, idx) => {
        const lh = leafHeights[idx];
        const cx2 = (x1 + x2) / 2;
        svg += `<path d="M ${x1} ${y1Cursor.toFixed(1)} C ${cx2} ${y1Cursor.toFixed(1)}, ${cx2} ${y2Cursor.toFixed(
          1
        )}, ${x2} ${y2Cursor.toFixed(1)} L ${x2} ${(y2Cursor + lh).toFixed(1)} C ${cx2} ${(
          y2Cursor + lh
        ).toFixed(1)}, ${cx2} ${(y1Cursor + lh).toFixed(1)}, ${x1} ${(y1Cursor + lh).toFixed(
          1
        )} Z" fill="${color}" fill-opacity="0.92"/>`;

        const procShort = shortLabel(it.process.split(">").pop(), 24);
        svg += `<text x="${x2 + 8}" y="${(y2Cursor + lh / 2 + 3.5).toFixed(1)}" font-size="10.5" fill="#1F2937">${escXml(
          procShort
        )}  ${fmtNum(it.value)}</text>`;
        y1Cursor += lh;
        y2Cursor += lh + leafGap;
      });

      curY0 += stH + trunkGap;
      curY2 = y2Cursor + 4;
    });

    // 负贡献单独横条（位于细分割线下方）
    const divY = topY + panelHeight - 36;
    svg += `<line x1="40" y1="${divY}" x2="555" y2="${divY}" stroke="#CBD5E1" stroke-width="0.9"/>`;
    if (negItems.length > 0) {
      const negSum = negItems.reduce((a, x) => a + x.value, 0);
      const negH = Math.max(6, Math.min(18, Math.abs(negSum) * pxPerUnit));
      const negW = Math.min(345, Math.max(40, (Math.abs(negSum) / maxGross) * 345));
      svg += `<rect x="${x0}" y="${divY + 8}" width="345" height="9" fill="${NEG_COLOR}" rx="1"/>`;
      svg += `<text x="${x2 + 8}" y="${divY + 16}" font-size="10.5" fill="#1F2937">${escXml(
        shortLabel(negItems[0].process, 22)
      )}  ${fmtNum(negSum)}</text>`;
    } else {
      svg += `<text x="${x0}" y="${divY + 16}" font-size="10" fill="#64748B">无负贡献项 (0)</text>`;
    }
  });

  // 右侧 c: 同指标各方案阶段正负堆叠 + 净值菱形 ◆
  const rightX = 625;
  const plotW = 365;
  const cLetter = letters[breakdowns.length] || "c";
  svg += `<text x="${rightX - 45}" y="40" font-size="14" font-weight="bold" fill="#0F172A">${cLetter}  ${escXml(
    shortLabel(primaryName, 34)
  )} by scenario</text>`;

  const allValsC = [];
  for (const bd of breakdowns) {
    allValsC.push(bd.negative_total || 0, bd.gross_load || 0, bd.net_total ?? 0);
  }
  const minC = Math.min(0, ...allValsC) * 1.15;
  const maxC = Math.max(1e-6, ...allValsC) * 1.15;
  const spanC = maxC - minC || 1;
  const cToX = (v) => rightX + 60 + ((v - minC) / spanC) * (plotW - 60);
  const zeroXC = cToX(0);
  const cTop = 62;
  const cRowH = 54;
  const cPlotH = breakdowns.length * cRowH + 14;

  svg += `<line x1="${zeroXC.toFixed(1)}" y1="${cTop}" x2="${zeroXC.toFixed(1)}" y2="${
    cTop + cPlotH
  }" stroke="#0F172A" stroke-width="1"/>`;
  svg += `<line x1="${rightX + 60}" y1="${cTop + cPlotH}" x2="${rightX + plotW}" y2="${
    cTop + cPlotH
  }" stroke="#0F172A" stroke-width="1"/>`;

  for (let i = 0; i <= 4; i++) {
    const v = minC + (spanC * i) / 4;
    const px = cToX(v);
    svg += `<line x1="${px.toFixed(1)}" y1="${cTop + cPlotH}" x2="${px.toFixed(1)}" y2="${
      cTop + cPlotH + 4
    }" stroke="#0F172A" stroke-width="0.9"/>`;
    svg += `<text x="${px.toFixed(1)}" y="${cTop + cPlotH + 16}" text-anchor="middle" font-size="9.5" fill="#334155">${fmtNum(
      v
    )}</text>`;
  }
  svg += `<text x="${rightX + 60 + (plotW - 60) / 2}" y="${cTop + cPlotH + 34}" text-anchor="middle" font-size="10.5" fill="#0F172A">${escXml(
    `${primaryName} (${primaryUnit})`
  )}</text>`;

  breakdowns.forEach((bd, idx) => {
    const cy = cTop + 26 + idx * cRowH;
    svg += `<text x="${rightX + 52}" y="${cy + 4}" text-anchor="end" font-size="10" fill="#1F2937">${escXml(
      shortLabel(bd.sample_name, 16)
    )}</text>`;
    // 负向条
    if (bd.negative_total < 0) {
      const xNeg = cToX(bd.negative_total);
      svg += `<rect x="${xNeg.toFixed(1)}" y="${cy - 10}" width="${Math.max(1.5, zeroXC - xNeg).toFixed(
        1
      )}" height="20" fill="${NEG_COLOR}"/>`;
    }
    // 正向分阶段堆叠条
    let acc = 0;
    for (const [stName, col] of stageColors.entries()) {
      const stVal = (bd.items || [])
        .filter((it) => it.stage === stName && it.value >= 0)
        .reduce((a, x) => a + x.value, 0);
      if (stVal <= 0) continue;
      const xA = cToX(acc);
      const xB = cToX(acc + stVal);
      svg += `<rect x="${xA.toFixed(1)}" y="${cy - 10}" width="${Math.max(1, xB - xA).toFixed(
        1
      )}" height="20" fill="${col}"/>`;
      acc += stVal;
    }
    // 净值菱形 ◆
    if (bd.net_total !== null && Number.isFinite(bd.net_total)) {
      const nx = cToX(bd.net_total);
      svg += `<polygon points="${nx.toFixed(1)},${cy - 6} ${(nx + 6).toFixed(1)},${cy} ${nx.toFixed(1)},${
        cy + 6
      } ${(nx - 6).toFixed(1)},${cy}" fill="#1E293B"/>`;
      svg += `<text x="${nx.toFixed(1)}" y="${cy - 14}" text-anchor="middle" font-size="10" font-weight="bold" fill="#0F172A">${fmtNum(
        bd.net_total
      )}</text>`;
    }
  });

  // 图例
  let legX = rightX + 60;
  let legY = cTop + cPlotH + 52;
  for (const [stName, col] of stageColors.entries()) {
    svg += `<rect x="${legX}" y="${legY}" width="10" height="10" fill="${col}"/>`;
    svg += `<text x="${legX + 14}" y="${legY + 9}" font-size="9.5" fill="#1F2937">${escXml(shortLabel(stName, 16))}</text>`;
    legX += 118;
    if (legX > W - 110) {
      legX = rightX + 60;
      legY += 16;
    }
  }
  svg += `<rect x="${legX}" y="${legY}" width="10" height="10" fill="${NEG_COLOR}"/>`;
  svg += `<text x="${legX + 14}" y="${legY + 9}" font-size="9.5" fill="#1F2937">Negative / Offset</text>`;
  legX += 118;
  svg += `<polygon points="${legX + 5},${legY} ${legX + 10},${legY + 5} ${legX + 5},${legY + 10} ${legX},${
    legY + 5
  }" fill="#1E293B"/>`;
  svg += `<text x="${legX + 14}" y="${legY + 9}" font-size="9.5" fill="#1F2937">Net result</text>`;

  // 右下 d: 辅助指标独立坐标点图
  const auxTable =
    (comparisonResult.indicator_tables || []).find((t) => t.category !== primaryName) || null;
  if (auxTable) {
    const dLetter = letters[breakdowns.length + 1] || "d";
    const dTop = Math.max(legY + 42, 340);
    svg += `<text x="${rightX - 45}" y="${dTop}" font-size="14" font-weight="bold" fill="#0F172A">${dLetter}  ${escXml(
      shortLabel(auxTable.category, 34)
    )}</text>`;
    const valsD = auxTable.rows.filter((r) => r.value !== null).map((r) => r.value);
    const minD = Math.min(0, ...valsD);
    const maxD = Math.max(1e-9, ...valsD) * 1.18;
    const spanD = maxD - minD || 1;
    const dToX = (v) => rightX + 60 + ((v - minD) / spanD) * (plotW - 60);
    const dAxisY = dTop + 22 + auxTable.rows.length * 36;

    svg += `<line x1="${rightX + 60}" y1="${dAxisY}" x2="${rightX + plotW}" y2="${dAxisY}" stroke="#0F172A" stroke-width="1"/>`;
    for (let i = 0; i <= 4; i++) {
      const v = minD + (spanD * i) / 4;
      const px = dToX(v);
      svg += `<line x1="${px.toFixed(1)}" y1="${dAxisY}" x2="${px.toFixed(1)}" y2="${
        dAxisY + 4
      }" stroke="#0F172A" stroke-width="0.9"/>`;
      svg += `<text x="${px.toFixed(1)}" y="${dAxisY + 16}" text-anchor="middle" font-size="9.5" fill="#334155">${fmtNum(
        v
      )}</text>`;
    }
    svg += `<text x="${rightX + 60 + (plotW - 60) / 2}" y="${dAxisY + 34}" text-anchor="middle" font-size="10.5" fill="#0F172A">${escXml(
      `${auxTable.category} (${auxTable.unit})`
    )}</text>`;

    auxTable.rows.forEach((r, idx) => {
      const cy = dTop + 34 + idx * 36;
      svg += `<text x="${rightX + 52}" y="${cy + 4}" text-anchor="end" font-size="10" fill="#1F2937">${escXml(
        shortLabel(r.sample_name, 16)
      )}</text>`;
      if (r.value === null) {
        svg += `<text x="${rightX + 68}" y="${cy + 4}" font-size="10" fill="#B45309">缺失</text>`;
        return;
      }
      const px = dToX(r.value);
      const col = idx === 0 ? "#64748B" : "#3E7B8C";
      svg += `<circle cx="${px.toFixed(1)}" cy="${cy}" r="5" fill="${col}"/>`;
      svg += `<text x="${(px + 9).toFixed(1)}" y="${cy + 4}" font-size="10" fill="#0F172A">${fmtNum(
        r.value
      )}</text>`;
    });
  }

  // 底部统一图注
  svg += `<text x="24" y="${H - 22}" font-size="9.5" fill="#475569">Ribbon width shares identical scale across panels (${escXml(
    primaryUnit
  )}). ${isDemo ? "Illustrative data only" : "SimaPro export data"} • Functional unit: ${escXml(
    shortLabel(fu, 48)
  )}</text>`;
  svg += `</svg>`;
  return svg;
}

/**
 * 仅有总量时：横向条形图（按同一排序并标注缺失/绝对差）
 */
export function buildTotalComparisonSvg(comparisonResult, opts = {}) {
  const primaryName = comparisonResult.primary_indicator || "Global warming";
  const tbl =
    (comparisonResult.indicator_tables || []).find((t) => t.category === primaryName) ||
    comparisonResult.indicator_tables?.[0];
  const rows = tbl?.rows || [];
  const unit = tbl?.unit || comparisonResult.primary_unit || "-";
  const isDemo = Boolean(comparisonResult.is_demo);

  const W = 900;
  const H = Math.max(300, 120 + rows.length * 42);
  const padL = 210;
  const padR = 140;
  const padT = 62;
  const padB = 46;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const valid = rows.filter((r) => r.value !== null).map((r) => r.value);
  const minV = Math.min(0, ...valid);
  const maxV = Math.max(1e-9, ...valid);
  const span = maxV - minV || 1;
  const xToPx = (v) => padL + ((v - minV) / span) * plotW;
  const zeroX = xToPx(0);
  const step = plotH / Math.max(1, rows.length);
  const barH = Math.min(22, step * 0.58);

  let svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" style="background:#ffffff;font-family:Arial,'Microsoft YaHei',sans-serif">`;
  svg += `<text x="24" y="28" font-size="14" font-weight="bold" fill="#0F172A">a  Multi-Sample Comparison: ${escXml(
    shortLabel(primaryName, 40)
  )}</text>`;
  svg += `<text x="24" y="45" font-size="10.5" fill="#475569">Totals-only bar chart (no process hierarchy available)${
    isDemo ? " • Illustrative data" : ""
  }</text>`;

  for (let i = 0; i <= 4; i++) {
    const v = minV + (span * i) / 4;
    const px = xToPx(v);
    svg += `<line x1="${px.toFixed(1)}" y1="${padT}" x2="${px.toFixed(1)}" y2="${
      padT + plotH
    }" stroke="#E5E7EB" stroke-width="0.8" stroke-dasharray="3,3"/>`;
    svg += `<text x="${px.toFixed(1)}" y="${padT + plotH + 16}" text-anchor="middle" font-size="9.5" fill="#475569">${fmtNum(
      v
    )}</text>`;
  }
  svg += `<line x1="${zeroX.toFixed(1)}" y1="${padT}" x2="${zeroX.toFixed(1)}" y2="${
    padT + plotH
  }" stroke="#0F172A" stroke-width="1.2"/>`;
  svg += `<line x1="${padL}" y1="${padT + plotH}" x2="${padL + plotW}" y2="${
    padT + plotH
  }" stroke="#0F172A" stroke-width="1.2"/>`;
  svg += `<text x="${padL + plotW / 2}" y="${H - 10}" text-anchor="middle" font-size="10.5" font-weight="bold" fill="#0F172A">${escXml(
    `${primaryName} (${unit})`
  )}</text>`;

  rows.forEach((r, idx) => {
    const cy = padT + step * (idx + 0.5);
    svg += `<text x="${padL - 10}" y="${cy + 4}" text-anchor="end" font-size="10.5" fill="#1F2937">${escXml(
      shortLabel(r.sample_name, 26)
    )}</text>`;
    if (r.value === null) {
      svg += `<text x="${zeroX + 8}" y="${cy + 4}" font-size="10" fill="#B45309">缺失 (未报告)</text>`;
      return;
    }
    const xEnd = xToPx(r.value);
    const xStart = Math.min(zeroX, xEnd);
    const w = r.value === 0 ? 2 : Math.max(2, Math.abs(xEnd - zeroX));
    const fill = r.value < 0 ? NEG_COLOR : r.is_baseline ? "#3C5488" : "#5E8FA8";
    svg += `<rect x="${xStart.toFixed(1)}" y="${(cy - barH / 2).toFixed(1)}" width="${w.toFixed(
      1
    )}" height="${barH.toFixed(1)}" fill="${fill}" rx="2"/>`;
    const pctText =
      r.relative_diff_pct !== null && !r.is_baseline
        ? ` (${r.relative_diff_pct >= 0 ? "+" : ""}${r.relative_diff_pct.toFixed(1)}%)`
        : "";
    svg += `<text x="${(r.value >= 0 ? xEnd + 6 : padL + plotW + 6).toFixed(1)}" y="${cy + 4}" font-size="10" fill="#0F172A">${fmtNum(
      r.value
    )}${pctText}</text>`;
  });
  svg += `</svg>`;
  return svg;
}

/**
 * 多影响指标独立坐标小面板（每个指标使用自身坐标和单位，绝不混用单位）
 */
export function buildMultiIndicatorPanelsSvg(comparisonResult, opts = {}) {
  const allTables = comparisonResult.indicator_tables || [];
  const activeTables = allTables.filter((t) => (t.rows || []).some((r) => r.value !== null && r.value !== 0));
  const tables = (activeTables.length >= 2 ? activeTables : allTables).slice(0, 4);
  const cols = 2;
  const rowsCount = Math.max(1, Math.ceil(tables.length / cols));
  const cellW = 460;
  const cellH = 220;
  const W = cols * cellW + 40;
  const H = rowsCount * cellH + 55;
  const letters = ["a", "b", "c", "d"];

  let svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" style="background:#ffffff;font-family:Arial,'Microsoft YaHei',sans-serif">`;
  svg += `<text x="24" y="24" font-size="13.5" font-weight="bold" fill="#0F172A">Multi-Indicator Independent-Scale Comparison (No Cross-Category Unit Mixing)</text>`;

  tables.forEach((tbl, tIdx) => {
    const colIdx = tIdx % cols;
    const rowIdx = Math.floor(tIdx / cols);
    const ox = 24 + colIdx * cellW;
    const oy = 42 + rowIdx * cellH;
    const plotL = ox + 135;
    const plotW = cellW - 210;
    const plotT = oy + 28;
    const plotH = cellH - 74;

    svg += `<text x="${ox}" y="${oy + 14}" font-size="12" font-weight="bold" fill="#0F172A">${letters[tIdx]}  ${escXml(
      shortLabel(tbl.category, 32)
    )}</text>`;
    const valid = tbl.rows.filter((r) => r.value !== null).map((r) => r.value);
    const minV = Math.min(0, ...valid);
    const maxV = Math.max(1e-9, ...valid) * 1.15;
    const span = maxV - minV || 1;
    const xToPx = (v) => plotL + ((v - minV) / span) * plotW;
    const zeroX = xToPx(0);
    const step = plotH / Math.max(1, tbl.rows.length);

    svg += `<line x1="${zeroX.toFixed(1)}" y1="${plotT}" x2="${zeroX.toFixed(1)}" y2="${
      plotT + plotH
    }" stroke="#0F172A" stroke-width="0.9"/>`;
    svg += `<line x1="${plotL}" y1="${plotT + plotH}" x2="${plotL + plotW}" y2="${
      plotT + plotH
    }" stroke="#0F172A" stroke-width="0.9"/>`;
    svg += `<text x="${plotL + plotW / 2}" y="${plotT + plotH + 24}" text-anchor="middle" font-size="9.5" fill="#475569">${escXml(
      tbl.unit
    )}</text>`;

    tbl.rows.forEach((r, idx) => {
      const cy = plotT + step * (idx + 0.5);
      svg += `<text x="${plotL - 8}" y="${cy + 3.5}" text-anchor="end" font-size="9.5" fill="#1F2937">${escXml(
        shortLabel(r.sample_name, 16)
      )}</text>`;
      if (r.value === null) {
        svg += `<text x="${zeroX + 6}" y="${cy + 3.5}" font-size="9" fill="#B45309">缺失</text>`;
        return;
      }
      const xEnd = xToPx(r.value);
      const xStart = Math.min(zeroX, xEnd);
      const w = r.value === 0 ? 1.5 : Math.max(1.5, Math.abs(xEnd - zeroX));
      svg += `<rect x="${xStart.toFixed(1)}" y="${cy - 6}" width="${w.toFixed(1)}" height="12" fill="${
        r.value < 0 ? NEG_COLOR : idx === 0 ? "#3C5488" : "#5E8FA8"
      }"/>`;
      svg += `<text x="${(r.value >= 0 ? xEnd + 5 : plotL + plotW + 5).toFixed(1)}" y="${
        cy + 3.5
      }" font-size="9.5" fill="#0F172A">${fmtNum(r.value)}</text>`;
    });
  });

  svg += `</svg>`;
  return svg;
}

/**
 * 根据可比结果与证据类型选择图型，并输出与 Origin 共享的统一数据快照
 */
export function buildMultiSampleFiguresAndSnapshot(comparisonResult, opts = {}) {
  const ev = comparisonResult.chart_evidence || {};
  const isBlocked = comparisonResult.audit?.overall_status === "blocked";
  const isDemo = Boolean(comparisonResult.is_demo);
  const fu = opts.functional_unit || "1 functional unit";

  const figures = [];
  if (!isBlocked) {
    if (ev.has_reliable_hierarchy) {
      figures.push({
        id: "ms_hotspot_combo",
        file_name: "fig_multisample_hotspot_combo.svg",
        title: "主图：多样品热点贡献分支与方案比较组合图",
        caption: `多样品 ${comparisonResult.primary_indicator} (${comparisonResult.primary_unit}) 热点分支与方案对比组合图（同组共享带宽比例，负贡献单独分列）。`,
        chart_type: "hotspot_combo",
        evidence_tier: isDemo ? "demo_illustrative" : "simapro_multisample_hierarchy",
        publication_ready: !isDemo,
        is_exploratory_preview: false,
        origin_page_name: "MS_HotspotCombo",
        origin_sheet_name: "Summary",
        svg: buildHotspotComboSvg(comparisonResult, { functional_unit: fu }),
      });
    } else {
      figures.push({
        id: "ms_totals_bar",
        file_name: "fig_multisample_totals_bar.svg",
        title: "主图：多样品指标总量横向比较图",
        caption: `多样品 ${comparisonResult.primary_indicator} (${comparisonResult.primary_unit}) 总量对比图（仅含可追溯总量结果）。`,
        chart_type: "totals_bar",
        evidence_tier: isDemo ? "demo_illustrative" : "simapro_multisample_totals",
        publication_ready: !isDemo,
        is_exploratory_preview: false,
        origin_page_name: "MS_TotalsCompare",
        origin_sheet_name: "Summary",
        svg: buildTotalComparisonSvg(comparisonResult, { functional_unit: fu }),
      });
    }

    if (ev.has_multi_indicator_panels) {
      figures.push({
        id: "ms_multi_indicator",
        file_name: "fig_multisample_indicators.svg",
        title: "附图：多环境影响指标独立坐标对比面板",
        caption: "各通过口径检查的环境影响指标采用独立坐标与单位展示，保持样品顺序一致。",
        chart_type: "multi_indicator_panels",
        evidence_tier: isDemo ? "demo_illustrative" : "simapro_multisample_panels",
        publication_ready: !isDemo,
        is_exploratory_preview: false,
        origin_page_name: "MS_MultiIndicator",
        origin_sheet_name: "Summary",
        svg: buildMultiIndicatorPanelsSvg(comparisonResult, { functional_unit: fu }),
      });
    }
  }

  // 生成统一 Origin 数据工作表
  const summaryTables = comparisonResult.indicator_tables || [];
  const primaryTbl =
    summaryTables.find((t) => t.category === comparisonResult.primary_indicator) || summaryTables[0];
  const sampleNames = (primaryTbl?.rows || []).map((r) => r.sample_name);
  const summaryColumns = [
    { name: "A", long_name: "Sample / Scenario", units: "", type: "X", values: sampleNames },
  ];
  summaryTables.forEach((tbl, idx) => {
    const colLetter = String.fromCharCode(66 + idx);
    summaryColumns.push({
      name: colLetter,
      long_name: tbl.category,
      units: tbl.unit,
      type: "Y",
      values: tbl.rows.map((r) => r.value),
    });
  });

  const worksheets = [
    {
      name: "Summary",
      long_name: "Multi-Sample Summary",
      columns: summaryColumns,
    },
  ];

  // 若有工序层级，增加 BaselineLinks 工作表
  const linkRows = [];
  for (const bd of comparisonResult.stage_breakdown || []) {
    for (const it of bd.items || []) {
      linkRows.push({
        Sample: bd.sample_name,
        Stage: it.stage,
        Process: it.process,
        Contribution: it.value,
      });
    }
  }
  if (linkRows.length > 0) {
    worksheets.push({
      name: "BaselineLinks",
      long_name: "Stage & Process Links",
      columns: [
        { name: "A", long_name: "Sample", units: "", type: "Text", values: linkRows.map((r) => r.Sample) },
        { name: "B", long_name: "Stage", units: "", type: "Text", values: linkRows.map((r) => r.Stage) },
        { name: "C", long_name: "Process", units: "", type: "X", values: linkRows.map((r) => r.Process) },
        { name: "D", long_name: comparisonResult.primary_indicator, units: comparisonResult.primary_unit, type: "Y", values: linkRows.map((r) => r.Contribution) },
      ],
    });
  }

  const unifiedSnapshot = {
    source_entry: "multi_sample",
    data_provenance: comparisonResult.data_provenance,
    is_demo: isDemo,
    title: opts.title || `多样品 LCA 对比分析 (${comparisonResult.primary_indicator})`,
    functional_unit: fu,
    primary_indicator: comparisonResult.primary_indicator,
    primary_unit: comparisonResult.primary_unit,
    has_exploratory_excluded: false,
    worksheets,
    graphs: figures.map((f, i) => ({
      page_name: f.origin_page_name,
      sheet_name: "Summary",
      title: f.title,
      caption: f.caption,
      chart_type: f.chart_type,
      x_col: "A",
      y_cols: i === 0 ? ["B"] : summaryColumns.slice(1).map((c) => c.name),
    })),
  };

  const csvEsc = (v) => {
    const s = String(v ?? "");
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const csvLines = ["# Multi-Sample Comparison Data"];
  summaryTables.forEach((tbl) => {
    csvLines.push(`# Indicator: ${tbl.category} (${tbl.unit})`);
    csvLines.push("Sample,Value,Unit,Abs_Diff,Rel_Diff_Pct");
    for (const r of tbl.rows) {
      csvLines.push(
        [
          csvEsc(r.sample_name),
          r.value === null ? "" : r.value,
          csvEsc(tbl.unit),
          r.abs_diff === null ? "" : r.abs_diff,
          r.relative_diff_pct === null ? "" : r.relative_diff_pct.toFixed(2),
        ].join(",")
      );
    }
    csvLines.push("");
  });

  return {
    figures,
    unified_chart_snapshot: unifiedSnapshot,
    plotting_csv: "\uFEFF" + csvLines.join("\r\n"),
    plotting_json: JSON.stringify(unifiedSnapshot, null, 2),
  };
}
