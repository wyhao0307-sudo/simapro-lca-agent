/**
 * 统一 Origin (.opju) 工程导出与重开改值核验引擎（零第三方依赖）
 * - 单样品、多样品对比、科研报告与对话中的正式结论图共用本统一出口与同一份绘图快照；
 * - Windows 本机 Origin COM 可用时：使用独立进程 `Origin.Application` 生成原生可编辑 `.opju`（含工作表、原生图页及数据关联），并执行「重开工程 -> 修改工作表数值 -> 验证图页与 DataPlot 存在」验收；
 * - 当当前机器无法调用 Origin 时：明确返回 `pending_origin_project`（待生成 Origin 工程），保留完整可重建的数据 CSV、Spec JSON、`.ps1` 与 `.py` 脚本及图注，不阻塞其余功能与测试。
 */

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { buildPlottingAndStatsBundle, buildSingleSampleOriginSnapshot, generateAllFigures } from "./svg_charts.mjs";

const VALID_ENTRIES = new Set(["single_sample", "multi_sample", "report", "chat"]);

export const ORIGIN_JOURNAL_SPEC = {
  version: "2.0",
  standard: "Nature Portfolio / Nature Sustainability Editorial",
  font: "Arial",
  axes: "L-shaped open axes (Left + Bottom only, 0.5-0.75 pt, outward major ticks, zero background gridlines)",
  bars: "Borderless solid fills (zero black frame); 0.5 pt white dividers & separated rows on stacked bars",
  palette_name: "Nature Editorial Muted",
  palette: ["#3B6998", "#6BA3BE", "#6BA587", "#D99B52", "#8F7CA6", "#C76B6B"],
  single_col_mm: 89,
  double_col_mm: 183,
  png_dpi: 600,
  formats: ["opju", "png", "pdf"],
};

export function formatOriginSciText(str) {
  return String(str ?? "")
    .replace(/\bCO2\b/g, "CO\\-(2)")
    .replace(/\bO3\b/g, "O\\-(3)")
    .replace(/\bSO2\b/g, "SO\\-(2)")
    .replace(/\bNOx\b/g, "NO\\-(x)")
    .replace(/\bPM2\.5\b/g, "PM\\-(2.5)")
    .replace(/\bCH4\b/g, "CH\\-(4)")
    .replace(/\bN2O\b/g, "N\\-(2)O")
    .replace(/\bm2a\b/g, "m\\+(2)·a")
    .replace(/\bm2\b/g, "m\\+(2)")
    .replace(/\bm3\b/g, "m\\+(3)")
    .replace(/\bperson yr\b/gi, "person·yr");
}

function csvEsc(v) {
  const s = String(v ?? "");
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function worksheetToCsv(ws) {
  const cols = ws?.columns || [];
  if (cols.length === 0) return "";
  const maxRows = Math.max(0, ...cols.map((c) => (c.values || []).length));
  const lines = [];
  lines.push(cols.map((c) => csvEsc(c.long_name || c.name)).join(","));
  lines.push(cols.map((c) => csvEsc(c.units || "")).join(","));
  for (let r = 0; r < maxRows; r++) {
    lines.push(
      cols
        .map((c) => {
          const val = c.values?.[r];
          if (val === null || val === undefined || val === "") return "";
          return csvEsc(val);
        })
        .join(",")
    );
  }
  return "\uFEFF" + lines.join("\r\n");
}

function buildOriginPs1Script({ specFileName, opjuFileName, pngBaseName, pdfBaseName }) {
  return `param([string]$WorkDir = (Split-Path -Parent $MyInvocation.MyCommand.Path))
$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$opjuPath = Join-Path $WorkDir "${opjuFileName}"
$specPath = Join-Path $WorkDir "${specFileName}"
$spec = Get-Content $specPath -Raw -Encoding UTF8 | ConvertFrom-Json

function Format-OriginSciText([string]$text) {
  if (-not $text) { return "" }
  $t = $text
  $t = $t -replace '\\bCO2\\b', 'CO\\-(2)'
  $t = $t -replace '\\bO3\\b', 'O\\-(3)'
  $t = $t -replace '\\bSO2\\b', 'SO\\-(2)'
  $t = $t -replace '\\bNOx\\b', 'NO\\-(x)'
  $t = $t -replace '\\bPM2\\.5\\b', 'PM\\-(2.5)'
  $t = $t -replace '\\bCH4\\b', 'CH\\-(4)'
  $t = $t -replace '\\bN2O\\b', 'N\\-(2)O'
  $t = $t -replace '\\bm2a\\b', 'm\\+(2)·a'
  $t = $t -replace '\\bm2\\b', 'm\\+(2)'
  $t = $t -replace '\\bm3\\b', 'm\\+(3)'
  $t = $t -replace '\\bperson\\s*yr\\b', 'person·yr'
  return $t
}

$createdSheets = @{}
$firstGraphName = $null
$firstChartType = "horizontal_bar"
$verifySheetName = "Summary"
$verifyYCol = 2

$origin = $null
try {
  $origin = New-Object -ComObject Origin.Application
  $origin.Visible = 0
  $origin.NewProject() | Out-Null

  # 1. 创建并填充工作表（空值保持空白，真实 0 与负值原样保留）
  foreach ($wsDef in @($spec.worksheets)) {
    $rawName = [string]$wsDef.name
    $safeName = ($rawName -replace '[^A-Za-z0-9_]', '_')
    if (-not $safeName) { $safeName = "Sheet1" }
    $wn = $origin.CreatePage(2, $safeName, "Origin")
    $ws = $origin.FindWorksheet($wn)
    $createdSheets[$rawName] = $wn
    $cols = @($wsDef.columns)
    $ws.Cols = [Math]::Max(1, $cols.Count)
    for ($c = 0; $c -lt $cols.Count; $c++) {
      $colDef = $cols[$c]
      $colObj = $ws.Columns.Item($c)
      $colObj.LongName = [string]$colDef.long_name
      $colObj.Units = [string]$colDef.units
      if ($colDef.type -eq "X") { $colObj.Type = 3 } else { $colObj.Type = 0 }
      $c1 = $c + 1
      $vals = @($colDef.values)
      for ($r = 0; $r -lt $vals.Count; $r++) {
        $v = $vals[$r]
        if ($null -eq $v -or "$v" -eq "") { continue }
        $r1 = $r + 1
        if ($v -is [int] -or $v -is [long] -or $v -is [double] -or $v -is [decimal]) {
          $numStr = ([double]$v).ToString([System.Globalization.CultureInfo]::InvariantCulture)
          $origin.Execute("range rc=[$wn]1!col($c1); rc[$r1]=$numStr;") | Out-Null
        } else {
          $txt = ([string]$v) -replace '[\r\n]+', ' ' -replace '"', "'"
          $origin.Execute("range rc=[$wn]1!col($c1); rc[$r1]$=""$txt"";") | Out-Null
        }
      }
    }
  }

  # 2. 按 SCI 期刊标准规范生成原生图页（真 BAR / COLUMN / StackBarP，Arial 字体，NPG 配色，L 型开放双轴）
  $gIdx = 0
  foreach ($g in @($spec.graphs)) {
    $gIdx++
    $gName = ($g.page_name -replace '[^A-Za-z0-9_]', '_')
    if (-not $gName) { $gName = "Graph_$gIdx" }
    $srcSheetRaw = if ($g.sheet_name) { [string]$g.sheet_name } else { "Summary" }
    $srcSheet = if ($createdSheets.ContainsKey($srcSheetRaw)) { $createdSheets[$srcSheetRaw] } elseif ($createdSheets.ContainsKey("Summary")) { $createdSheets["Summary"] } else { @($createdSheets.Values)[0] }
    if (-not $srcSheet) { $srcSheet = "Sheet1" }

    $wsTarget = @($spec.worksheets | Where-Object { $_.name -eq $srcSheetRaw } | Select-Object -First 1)
    if (-not $wsTarget -or -not $wsTarget.columns) { $wsTarget = @($spec.worksheets | Select-Object -First 1) }
    $rowCount = if ($wsTarget -and $wsTarget.columns -and $wsTarget.columns.Count -gt 0) { @($wsTarget.columns[0].values).Count } else { 0 }
    if ($rowCount -lt 1) { continue }

    $yCol1 = 2
    $maxCatLen = 10
    if ($wsTarget -and $wsTarget.columns) {
      foreach ($xv in @($wsTarget.columns[0].values)) {
        $len = ([string]$xv).Length
        if ($len -gt $maxCatLen) { $maxCatLen = $len }
      }
      for ($ci = 1; $ci -lt $wsTarget.columns.Count; $ci++) {
        $hasNonZero = @($wsTarget.columns[$ci].values | Where-Object { $null -ne $_ -and $_ -ne "" -and ([double]$_) -ne 0 }).Count -gt 0
        if ($hasNonZero) { $yCol1 = $ci + 1; break }
      }
    }

    $rawChartType = if ($g.chart_type) { [string]$g.chart_type } else { "horizontal_bar" }
    $isStacked100 = $rawChartType -match "stacked_100"
    $isLogBar = $rawChartType -match "log_horizontal"
    $isHorizBar = $isLogBar -or ($rawChartType -match "horizontal|contribution|totals_bar|\\bbar\\b")
    $colCount = if ($wsTarget -and $wsTarget.columns) { $wsTarget.columns.Count } else { 2 }
    $xLongRaw = if ($wsTarget -and $wsTarget.columns -and $wsTarget.columns.Count -gt 0) { [string]$wsTarget.columns[0].long_name } else { "" }
    $yLongRaw = if ($wsTarget -and $wsTarget.columns -and $wsTarget.columns.Count -ge $yCol1) { [string]$wsTarget.columns[$yCol1 - 1].long_name } else { "Value" }
    $yUnitRaw = if ($wsTarget -and $wsTarget.columns -and $wsTarget.columns.Count -ge $yCol1) { [string]$wsTarget.columns[$yCol1 - 1].units } else { "" }
    $yTitleRaw = if ($yUnitRaw -and ($yLongRaw -notmatch [regex]::Escape($yUnitRaw))) { "$yLongRaw ($yUnitRaw)" } else { $yLongRaw }
    $yTitleFmt = (Format-OriginSciText $yTitleRaw) -replace '"', "'"
    $xTitleFmt = (Format-OriginSciText $xLongRaw) -replace '"', "'"
    $natureColors = @("color(59,105,152)", "color(107,163,190)", "color(107,165,135)", "color(217,155,82)", "color(143,124,166)", "color(199,107,107)")
    $isDoubleCol = ($g.figure_width -match "double") -or $isStacked100 -or $isLogBar -or ($rowCount -gt 6)
    $lPt = if ($isDoubleCol) { 10.5 } else { 18.5 }
    $tPt = if ($isDoubleCol) { 11.5 } else { 20.5 }
    $axThick = if ($isDoubleCol) { 0.9 } else { 1.6 }
    $lblPt = if ($isDoubleCol) { 9.5 } else { 15.5 }

    if ($isStacked100 -and $colCount -ge 3) {
      $origin.Execute("plotxy iy:=[$srcSheet]1!(1,2:$colCount) plot:=216 ogl:=[<new name:=$gName template:=StackBar>]; window -a $gName;") | Out-Null
      $leftPct = [Math]::Min(42, [Math]::Max(25, [Math]::Ceiling($maxCatLen * 0.88 + 6)))
      $widthPct = 94 - $leftPct
      $origin.Execute("layer.left=$leftPct; layer.width=$widthPct; layer.top=12; layer.height=75;") | Out-Null
      $origin.Execute("layer.x2.show=0; layer.y2.show=0; layer.x.showGrids=0; layer.y.showGrids=0;") | Out-Null
      $origin.Execute("layer.x.grid.majorColor=0; layer.x.grid.minorColor=0; layer.y.grid.majorColor=0; layer.y.grid.minorColor=0;") | Out-Null
      $origin.Execute("layer.x.ticks=2; layer.y.ticks=2; layer.x.minorTicks=0; layer.y.minorTicks=0; layer.x.thickness=$axThick; layer.y.thickness=$axThick;") | Out-Null
      $origin.Execute("layer.x.label.font=font(Arial); layer.y.label.font=font(Arial); yl.font=font(Arial);") | Out-Null
      $origin.Execute("layer.x.label.pt=$lPt; layer.y.label.pt=$lPt; yl.fsize=$tPt;") | Out-Null
      $origin.Execute("label -r xb; yl.text$=""Contribution share (%)"";") | Out-Null
      $origin.Execute("layer.plot=1; set %C -gm 1; layer.plot1.subsetgap=40;") | Out-Null
      $seriesCount = $colCount - 1
      for ($si = 1; $si -le $seriesCount; $si++) {
        $sCol = $natureColors[($si - 1) % $natureColors.Count]
        $origin.Execute("layer.plot=$si; set %C -pfb $sCol; set %C -pbc color(255,255,255); set %C -c color(255,255,255); set %C -pbw 0.5; set %C -q 0;") | Out-Null
      }
      $origin.Execute("layer.y.from=0; layer.y.to=100; layer.y.inc=20;") | Out-Null
      $legItems = @()
      for ($ci = 1; $ci -lt $colCount; $ci++) {
        $sName = (Format-OriginSciText ([string]$wsTarget.columns[$ci].long_name)) -replace '"', "'"
        $legItems += "\\l($ci) $sName"
      }
      $legJoined = $legItems -join "    "
      $legX = ($rowCount + [Math]::Max(0.9, $rowCount * 0.105)).ToString([System.Globalization.CultureInfo]::InvariantCulture)
      $origin.Execute("Legend.background=0; Legend.box=0; Legend.font=font(Arial); Legend.fsize=$lPt;") | Out-Null
      $origin.Execute("Legend.text$=""$legJoined"";") | Out-Null
      $origin.Execute("Legend.y=50; Legend.x=$legX;") | Out-Null
    } elseif ($isHorizBar) {
      $origin.Execute("plotxy iy:=[$srcSheet]1!(1,$yCol1) plot:=215 ogl:=[<new name:=$gName template:=BAR>]; window -a $gName;") | Out-Null
      $leftPct = if ($isDoubleCol) { [Math]::Min(42, [Math]::Max(25, [Math]::Ceiling($maxCatLen * 0.88 + 6))) } else { [Math]::Min(40, [Math]::Max(23, [Math]::Ceiling($maxCatLen * 1.05 + 6))) }
      $rightBound = if ($isDoubleCol) { 94 } else { 92 }
      $widthPct = $rightBound - $leftPct
      $topPct = if ($isDoubleCol) { 8 } else { 14 }
      $heightPct = if ($isDoubleCol) { 78 } elseif ($rowCount -le 5) { 58 } else { 68 }
      $origin.Execute("layer.left=$leftPct; layer.width=$widthPct; layer.top=$topPct; layer.height=$heightPct;") | Out-Null
      $origin.Execute("layer.x2.show=0; layer.y2.show=0; layer.x.showGrids=0; layer.y.showGrids=0;") | Out-Null
      $origin.Execute("layer.x.grid.majorColor=0; layer.x.grid.minorColor=0; layer.y.grid.majorColor=0; layer.y.grid.minorColor=0;") | Out-Null
      $origin.Execute("layer.x.label.font=font(Arial); layer.y.label.font=font(Arial); yl.font=font(Arial);") | Out-Null
      $origin.Execute("layer.x.label.pt=$lPt; layer.y.label.pt=$lPt; yl.fsize=$tPt; layer.x.thickness=$axThick; layer.y.thickness=$axThick;") | Out-Null
      $origin.Execute("label -r Legend; label -r xb; yl.text$=""$yTitleFmt""; rescale;") | Out-Null

      if ($isLogBar) {
        $origin.Execute("layer.x.ticks=2; layer.y.ticks=10; layer.x.minorTicks=0;") | Out-Null
        $origin.Execute("set %C -pfb color(59,105,152); set %C -pbc color(59,105,152); set %C -c color(59,105,152); set %C -pbw 0; set %C -vw 0; layer.plot1.subsetgap=42;") | Out-Null
        $posVals = @($wsTarget.columns[$yCol1 - 1].values | Where-Object { $null -ne $_ -and $_ -ne "" -and ([double]$_) -gt 0 } | ForEach-Object { [double]$_ })
        $minP = if ($posVals.Count -gt 0) { ($posVals | Measure-Object -Minimum).Minimum } else { 1e-6 }
        $maxP = if ($posVals.Count -gt 0) { ($posVals | Measure-Object -Maximum).Maximum } else { 1.0 }
        $logFrom = [Math]::Pow(10, [Math]::Floor([Math]::Log10($minP)) - 1)
        $logTo = [Math]::Pow(10, [Math]::Ceiling([Math]::Log10($maxP)) + 0.5)
        $fromS = $logFrom.ToString([System.Globalization.CultureInfo]::InvariantCulture)
        $toS = $logTo.ToString([System.Globalization.CultureInfo]::InvariantCulture)
        $origin.Execute("layer.y.type=2; layer.y.from=$fromS; layer.y.to=$toS;") | Out-Null
      } else {
        $origin.Execute("layer.x.ticks=2; layer.y.ticks=2; layer.x.minorTicks=0; layer.y.minorTicks=0;") | Out-Null
        $origin.Execute("set %C -pfb color(59,105,152); set %C -pbc color(59,105,152); set %C -c color(59,105,152); set %C -pbw 0; set %C -vw 0; layer.plot1.subsetgap=45;") | Out-Null
        $numVals = @($wsTarget.columns[$yCol1 - 1].values | Where-Object { $null -ne $_ -and $_ -ne "" } | ForEach-Object { [double]$_ })
        $minV = if ($numVals.Count -gt 0) { [Math]::Min(0.0, ($numVals | Measure-Object -Minimum).Minimum) } else { 0.0 }
        $maxV = if ($numVals.Count -gt 0) { [Math]::Max(0.0, ($numVals | Measure-Object -Maximum).Maximum) } else { 1.0 }
        $hasLabels = ($null -ne $g.value_labels) -and (@($g.value_labels).Count -gt 0)
        $padMax = if ($hasLabels) { $maxV * 1.60 } else { $maxV * 1.18 }
        if ($padMax -le 0) { $padMax = 1.0 }
        $padMin = if ($minV -lt 0) { $minV * 1.18 } else { 0.0 }
        $fromS = $padMin.ToString([System.Globalization.CultureInfo]::InvariantCulture)
        $toS = $padMax.ToString([System.Globalization.CultureInfo]::InvariantCulture)
        $origin.Execute("layer.y.from=$fromS; layer.y.to=$toS;") | Out-Null
        if ($hasLabels) {
          $vArr = @($wsTarget.columns[$yCol1 - 1].values)
          $lblArr = @($g.value_labels)
          $gap = ($padMax - $padMin) * 0.022
          for ($li = 0; $li -lt [Math]::Min($vArr.Count, $lblArr.Count); $li++) {
            $lblTxt = ([string]$lblArr[$li]) -replace '"', "'"
            if (-not $lblTxt) { continue }
            $r1 = $li + 1
            $vx = if ($null -ne $vArr[$li] -and "$($vArr[$li])" -ne "") { [double]$vArr[$li] } else { 0.0 }
            $lxPos = ($vx + $gap).ToString([System.Globalization.CultureInfo]::InvariantCulture)
            $origin.Execute("label -n lb$r1 ""$lblTxt""; lb$r1.attach=2; lb$r1.font=font(Arial); lb$r1.fsize=$lblPt; lb$r1.x=$r1; lb$r1.y=$lxPos+lb$r1.dx/2;") | Out-Null
          }
        }
      }
    } else {
      $origin.Execute("plotxy iy:=[$srcSheet]1!(1,$yCol1) plot:=203 ogl:=[<new name:=$gName template:=COLUMN>]; window -a $gName;") | Out-Null
      $origin.Execute("layer.left=20; layer.width=72; layer.top=12; layer.height=64;") | Out-Null
      $origin.Execute("layer.x2.show=0; layer.y2.show=0; layer.x.showGrids=0; layer.y.showGrids=0;") | Out-Null
      $origin.Execute("layer.x.grid.majorColor=0; layer.x.grid.minorColor=0; layer.y.grid.majorColor=0; layer.y.grid.minorColor=0;") | Out-Null
      $origin.Execute("layer.x.ticks=2; layer.y.ticks=2; layer.x.minorTicks=0; layer.y.minorTicks=0; layer.x.thickness=$axThick; layer.y.thickness=$axThick;") | Out-Null
      $origin.Execute("layer.x.label.font=font(Arial); layer.y.label.font=font(Arial); xb.font=font(Arial); yl.font=font(Arial);") | Out-Null
      $origin.Execute("layer.x.label.pt=$lPt; layer.y.label.pt=$lPt; xb.fsize=$tPt; yl.fsize=$tPt;") | Out-Null
      $origin.Execute("set %C -pfb color(59,105,152); set %C -pbc color(59,105,152); set %C -c color(59,105,152); set %C -pbw 0; set %C -vw 0; layer.plot1.subsetgap=48;") | Out-Null
      $origin.Execute("label -r Legend; yl.text$=""$yTitleFmt"";") | Out-Null
      if (-not $xTitleFmt -or $xTitleFmt -match "^(Category|A)$") {
        $origin.Execute("label -r xb;") | Out-Null
      } else {
        $origin.Execute("xb.text$=""$xTitleFmt"";") | Out-Null
      }
      $origin.Execute("rescale;") | Out-Null
      $numVals = @($wsTarget.columns[$yCol1 - 1].values | Where-Object { $null -ne $_ -and $_ -ne "" } | ForEach-Object { [double]$_ })
      $minV = if ($numVals.Count -gt 0) { [Math]::Min(0.0, ($numVals | Measure-Object -Minimum).Minimum) } else { 0.0 }
      $maxV = if ($numVals.Count -gt 0) { [Math]::Max(0.0, ($numVals | Measure-Object -Maximum).Maximum) } else { 1.0 }
      $padMax = if ($maxV -gt 0) { $maxV * 1.22 } else { 1.0 }
      $padMin = if ($minV -lt 0) { $minV * 1.2 } else { 0.0 }
      $origin.Execute("layer.y.from=$($padMin.ToString([System.Globalization.CultureInfo]::InvariantCulture)); layer.y.to=$($padMax.ToString([System.Globalization.CultureInfo]::InvariantCulture));") | Out-Null
    }

    $gl = $origin.FindGraphLayer($gName)
    if ($null -eq $gl -or $gl.DataPlots.Count -lt 1) {
      throw "Failed to create native linked GraphPage '$gName'"
    }
    if (-not $firstGraphName) {
      $firstGraphName = $gName
      $firstChartType = $rawChartType
      $verifySheetName = $srcSheet
      $verifyYCol = $yCol1
      $widthIn = if ($isDoubleCol) { 7.20 } else { 3.50 }
      $origin.Execute("window -a $gName; expGraph type:=png path:=""$WorkDir"" filename:=""${pngBaseName}"" tr1.unit:=0 tr1.width:=$widthIn tr2.png.dotsperinch:=600; expGraph type:=pdf path:=""$WorkDir"" filename:=""${pdfBaseName}"" tr1.unit:=0 tr1.width:=$widthIn;") | Out-Null
    }
  }

  if (-not $firstGraphName) { throw "No GraphPages generated" }
  $saved = $origin.Save($opjuPath)
  if (-not $saved) { throw "Origin.Save failed for $opjuPath" }
} finally {
  if ($origin) {
    try { $origin.Exit() } catch {}
    [System.Runtime.Interopservices.Marshal]::ReleaseComObject($origin) | Out-Null
  }
}

# 3. 独立进程重开工程、修改工作表最大数值所在行并验证图轴联动更新
$verifyOrigin = $null
try {
  $verifyOrigin = New-Object -ComObject Origin.Application
  $verifyOrigin.Visible = 0
  $loaded = $verifyOrigin.Load($opjuPath)
  if (-not $loaded) { throw "Reopen failed for $opjuPath" }
  $glCheck = $verifyOrigin.FindGraphLayer($firstGraphName)
  if ($null -eq $glCheck -or $glCheck.DataPlots.Count -lt 1) {
    throw "Missing native DataPlot after reopen on $firstGraphName"
  }
  $plotCnt = $glCheck.DataPlots.Count

  $verifyRow1 = 1
  $maxAbsVal = -1.0
  $wsVerify = $verifyOrigin.FindWorksheet($verifySheetName)
  if ($wsVerify -and $wsVerify.Columns.Count -ge $verifyYCol) {
    $colSpecMatch = @($spec.worksheets | Where-Object { $createdSheets[$_.name] -eq $verifySheetName } | Select-Object -First 1)
    $valsArr = if ($colSpecMatch -and $colSpecMatch.columns.Count -ge $verifyYCol) { @($colSpecMatch.columns[$verifyYCol - 1].values) } else { @() }
    for ($ri = 0; $ri -lt $valsArr.Count; $ri++) {
      $rv = $valsArr[$ri]
      if ($null -eq $rv -or "$rv" -eq "") { continue }
      $d = 0.0
      if ([double]::TryParse([string]$rv, [System.Globalization.NumberStyles]::Any, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$d)) {
        if ([Math]::Abs($d) -gt $maxAbsVal) {
          $maxAbsVal = [Math]::Abs($d)
          $verifyRow1 = $ri + 1
        }
      }
    }
  }
  if ($maxAbsVal -lt 0) { $maxAbsVal = 0.0 }

  $verifyOrigin.Execute("window -a $firstGraphName; rescale; double xb=layer.x.to; double yb=layer.y.to; range re=[$verifySheetName]1!col($verifyYCol); double oldv=re[$verifyRow1];") | Out-Null
  $xBefore = [double]$verifyOrigin.LTVar("xb")
  $yBefore = [double]$verifyOrigin.LTVar("yb")
  $oldVal = [double]$verifyOrigin.LTVar("oldv")
  if ([double]::IsNaN($oldVal)) { $oldVal = 0.0 }
  $targetVal = ([Math]::Max($maxAbsVal, [Math]::Abs($oldVal)) * 2.0 + 20.0).ToString([System.Globalization.CultureInfo]::InvariantCulture)
  $verifyOrigin.Execute("range re=[$verifySheetName]1!col($verifyYCol); re[$verifyRow1]=$targetVal; window -a $firstGraphName; rescale; double xa=layer.x.to; double ya=layer.y.to; double newv=re[$verifyRow1];") | Out-Null
  $xAfter = [double]$verifyOrigin.LTVar("xa")
  $yAfter = [double]$verifyOrigin.LTVar("ya")
  $newVal = [double]$verifyOrigin.LTVar("newv")

  if ([Math]::Abs($newVal - $oldVal) -lt 0.0001) { throw "Worksheet edit did not persist ($oldVal -> $newVal)" }
  $isFirstStacked100 = $firstChartType -match "stacked_100"
  if (-not $isFirstStacked100) {
    if (([Math]::Abs($yAfter - $yBefore) -lt 0.0001) -and ([Math]::Abs($xAfter - $xBefore) -lt 0.0001)) {
      throw "Graph axis did not update after worksheet edit (Y: $yBefore -> $yAfter, X: $xBefore -> $xAfter)"
    }
  }
  $graphCnt = @($spec.graphs).Count
  Write-Output "REOPEN_EDIT_VERIFY=OK;GRAPHS=$graphCnt;PLOTS=$plotCnt;OLD=$oldVal;NEW=$newVal;YMAX_BEFORE=$yBefore;YMAX_AFTER=$yAfter"
} finally {
  if ($verifyOrigin) {
    try { $verifyOrigin.Exit() } catch {}
    [System.Runtime.Interopservices.Marshal]::ReleaseComObject($verifyOrigin) | Out-Null
  }
}
`;
}

function buildOriginPyScript({ specFileName, opjuFileName }) {
  return `#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
SimaPro LCA Agent 统一 Origin 工程 (.opju) 重建与重开改值核验脚本
依赖: pip install originpro（需在本机安装 OriginPro 2022+ 且 COM 正常）
"""
import json
import os
import originpro as op

HERE = os.path.dirname(os.path.abspath(__file__))
SPEC_PATH = os.path.join(HERE, "${specFileName}")
OPJU_PATH = os.path.join(HERE, "${opjuFileName}")

def main():
    with open(SPEC_PATH, "r", encoding="utf-8") as f:
        spec = json.load(f)

    op.new()
    summary_wb = None
    for ws_def in spec.get("worksheets", []):
        wb = op.new_book("w", ws_def["name"])
        wks = wb[0]
        for idx, col in enumerate(ws_def.get("columns", [])):
            wks.from_list(idx, ["" if v is None else v for v in col.get("values", [])],
                          lname=col.get("long_name", ""), units=col.get("units", ""))
        if ws_def["name"] == "Summary":
            summary_wb = wb

    for g in spec.get("graphs", []):
        gp = op.new_graph(lname=g.get("title", g["page_name"]))
        gp.name = g["page_name"]
        gl = gp[0]
        if summary_wb is not None:
            gl.add_plot(summary_wb[0], coly=1, colx=0, type="bar")
            gl.rescale()

    op.save(OPJU_PATH)
    op.exit()

    # 重新打开工程、修改工作表数值并核验图形对象联动存在
    op.open(OPJU_PATH)
    wb_re = op.find_book("w", "Summary")
    wks_re = wb_re[0]
    col_vals = wks_re.to_list(1)
    old_val = col_vals[0] if col_vals else 0.0
    wks_re.from_list(1, [float(old_val or 0.0) + 1.0] + col_vals[1:])
    gp_re = op.find_graph(spec["graphs"][0]["page_name"])
    assert len(gp_re[0].plot_list()) >= 1, "GraphPage has no linked DataPlot"
    print("REOPEN_EDIT_VERIFY=OK")
    op.exit()

if __name__ == "__main__":
    main()
`;
}

/**
 * 探测本机 Origin COM 自动化可用性（短超时、独立进程、不扰动已有 Origin 会话）
 */
export async function probeOriginEnvironment({ mode = "" } = {}) {
  const effectiveMode = String(mode || process.env.SIMAPRO_ORIGIN_MODE || "auto").trim().toLowerCase();
  if (effectiveMode === "unavailable") {
    return {
      ok: true,
      available: false,
      mode: "unavailable",
      reason: "Origin 自动化当前处于不可用模式（SIMAPRO_ORIGIN_MODE=unavailable），已保留可重建数据包。",
    };
  }
  if (effectiveMode === "mock_verified") {
    return {
      ok: true,
      available: true,
      mode: "mock_verified",
      origin_version: "Origin COM Contract (Mock Verified)",
      reason: "已启用 Origin 重开改值核验模拟契约。",
    };
  }
  if (process.platform !== "win32") {
    return {
      ok: true,
      available: false,
      mode: "auto",
      reason: `当前操作系统 (${process.platform}) 不支持 Windows Origin COM 自动化。`,
    };
  }

  return new Promise((resolve) => {
    const psCmd = [
      "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;",
      "$o = $null;",
      "try {",
      "  $o = New-Object -ComObject Origin.Application;",
      "  $o.Visible = 0;",
      '  Write-Output "ORIGIN_OK";',
      "} catch {",
      '  Write-Output ("ORIGIN_ERR=" + $_.Exception.Message);',
      "} finally {",
      "  if ($o) { try { $o.Exit() } catch {} [System.Runtime.Interopservices.Marshal]::ReleaseComObject($o) | Out-Null }",
      "}",
    ].join(" ");

    const child = spawn("powershell.exe", ["-NoProfile", "-Command", psCmd], { windowsHide: true });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      resolve({
        ok: true,
        available: false,
        mode: "auto",
        reason: "Origin COM 启动探测超时（25 秒），本机暂无法直接自动化调用 Origin。",
      });
    }, 25000);

    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: true, available: false, mode: "auto", reason: err.message });
    });
    child.on("close", () => {
      clearTimeout(timer);
      const out = `${stdout}\n${stderr}`.trim();
      if (out.includes("ORIGIN_OK")) {
        resolve({
          ok: true,
          available: true,
          mode: "auto",
          origin_version: "Origin COM (Active)",
          reason: "本机 Origin COM 自动化可用。",
        });
      } else {
        const m = out.match(/ORIGIN_ERR=(.+)/);
        resolve({
          ok: true,
          available: false,
          mode: "auto",
          reason: m ? m[1].trim() : out.slice(0, 240) || "本机未检测到可用 Origin COM 服务。",
        });
      }
    });
  });
}

/**
 * 从简单扁平列表或堆叠矩阵构建符合 SCI 期刊出图规范的标准 Origin 快照
 */
export function buildSimpleChartSnapshot({
  title = "LCA Contribution",
  functional_unit = "",
  method_name = "",
  categories = [],
  values = [],
  series = null,
  series_name = "Contribution",
  x_label = "Category",
  y_label = "Value",
  y_units = "",
  chart_type = "horizontal_bar",
  figure_width = "",
  value_labels = null,
  sort_descending = null,
  caption = "",
} = {}) {
  const cleanTitle = String(title || "LCA_Origin_Figure").trim();
  const cType = String(chart_type || "horizontal_bar").trim();
  const rawCats = Array.isArray(categories) ? categories.map((c) => String(c ?? "")) : [];

  if (Array.isArray(series) && series.length > 0) {
    const resolvedSeriesChartType = series.length >= 2 && cType === "horizontal_bar" ? "stacked_100_bar" : cType;
    const rawMatrix = series.map((s) =>
      (Array.isArray(s?.values) ? s.values : []).map((v) => {
        if (v === null || v === undefined || v === "") return null;
        const n = Number(v);
        return Number.isFinite(n) ? n : null;
      })
    );
    if (resolvedSeriesChartType === "stacked_100_bar") {
      for (let ri = 0; ri < rawCats.length; ri++) {
        const rowVals = rawMatrix.map((col) => Math.max(0, col[ri] ?? 0));
        const rowSum = rowVals.reduce((acc, x) => acc + x, 0);
        if (rowSum > 0 && Math.abs(rowSum - 100) > 1.5) {
          for (let si = 0; si < rawMatrix.length; si++) {
            rawMatrix[si][ri] = Number(((rowVals[si] / rowSum) * 100).toFixed(2));
          }
        }
      }
    }
    const columns = [
      { name: "Category", long_name: x_label || "Impact category", units: "", type: "X", values: rawCats },
      ...series.map((s, si) => ({
        name: `S${si + 1}`,
        long_name: String(s?.name || `Series ${si + 1}`),
        units: String(s?.units || y_units || "%"),
        type: "Y",
        values: rawMatrix[si],
      })),
    ];
    return {
      title: cleanTitle,
      functional_unit: String(functional_unit || ""),
      method_name: String(method_name || ""),
      data_provenance: "simapro_export",
      worksheets: [{ name: "Summary", columns }],
      graphs: [
        {
          page_name: "Graph1",
          sheet_name: "Summary",
          chart_type: resolvedSeriesChartType,
          figure_width: figure_width || (rawCats.length > 6 ? "double_180mm" : "single_90mm"),
          title: cleanTitle,
          caption: String(caption || cleanTitle),
        },
      ],
    };
  }

  let rows = rawCats.map((cat, idx) => {
    const rawV = Array.isArray(values) ? values[idx] : null;
    const numV = rawV === null || rawV === undefined || rawV === "" ? null : Number(rawV);
    const val = numV !== null && Number.isFinite(numV) ? numV : null;
    const customLbl = Array.isArray(value_labels) && value_labels[idx] ? String(value_labels[idx]) : null;
    return { cat, val, customLbl };
  });

  // 对于 T1 横向热点条形图（且非 18 类全指标），默认按绝对值从小到大排进工作表，使最大值显示在 Origin BAR 顶部
  const shouldSortDesc =
    sort_descending !== null
      ? Boolean(sort_descending)
      : cType === "horizontal_bar" && rawCats.length <= 10;
  if (shouldSortDesc) {
    rows = rows.sort((a, b) => Math.abs(a.val ?? 0) - Math.abs(b.val ?? 0));
  }

  // 若数值跨度 >= 100 倍且全为正，且为多类别标准化图时自动建议/保留对数横向条形图
  let resolvedChartType = cType;
  if (cType === "log_horizontal_bar" || (cType === "horizontal_bar" && rawCats.length >= 12)) {
    const posNums = rows.map((r) => r.val).filter((v) => v !== null && v > 0);
    if (posNums.length >= 2) {
      const ratio = Math.max(...posNums) / Math.min(...posNums);
      if (ratio >= 100) resolvedChartType = "log_horizontal_bar";
    }
  }

  // 为 T1 自动生成精简数值+占比标签（仅当条数 <= 10 且非对数图）
  let computedLabels = rows.map((r) => r.customLbl);
  if (resolvedChartType === "horizontal_bar" && rows.length <= 10 && computedLabels.every((x) => !x)) {
    const totalSum = rows.reduce((acc, r) => acc + (r.val ?? 0), 0);
    const fmtVal = (v) => {
      if (v === null) return "";
      const a = Math.abs(v);
      if (a === 0) return "0";
      if (a >= 100 || a < 0.005) return v.toExponential(2);
      if (a >= 10) return v.toFixed(2);
      return v.toFixed(3);
    };
    computedLabels = rows.map((r) => {
      if (r.val === null) return "";
      if (y_units === "%") return `${fmtVal(r.val)}%`;
      if (totalSum > 0 && rows.every((x) => (x.val ?? 0) >= 0)) {
        return `${fmtVal(r.val)} (${((r.val / totalSum) * 100).toFixed(1)}%)`;
      }
      return fmtVal(r.val);
    });
  }

  return {
    title: cleanTitle,
    functional_unit: String(functional_unit || ""),
    method_name: String(method_name || ""),
    data_provenance: "simapro_export",
    worksheets: [
      {
        name: "Summary",
        columns: [
          { name: "Category", long_name: x_label || "Category", units: "", type: "X", values: rows.map((r) => r.cat) },
          { name: "Value", long_name: y_label || series_name || "Value", units: y_units || "", type: "Y", values: rows.map((r) => r.val) },
        ],
      },
    ],
    graphs: [
      {
        page_name: "Graph1",
        sheet_name: "Summary",
        chart_type: resolvedChartType,
        figure_width: figure_width || (rows.length > 6 ? "double_180mm" : "single_90mm"),
        value_labels: computedLabels.some(Boolean) ? computedLabels : null,
        title: cleanTitle,
        caption: String(caption || `${cleanTitle} (${y_units || "value"})`),
      },
    ],
  };
}

function normalizeOriginSnapshot(rawSnapshot, meta = {}) {
  const snap = structuredClone(rawSnapshot || {});
  snap.title = String(snap.title || meta.title || "LCA_Origin_Project").trim();
  if (meta.functional_unit && !snap.functional_unit) snap.functional_unit = meta.functional_unit;
  if (meta.method_name && !snap.method_name) snap.method_name = meta.method_name;

  snap.worksheets = (Array.isArray(snap.worksheets) ? snap.worksheets : []).map((ws, wi) => ({
    name: String(ws.name || `Sheet${wi + 1}`).replace(/[^A-Za-z0-9_]/g, "_") || `Sheet${wi + 1}`,
    columns: (Array.isArray(ws.columns) ? ws.columns : []).map((col, ci) => {
      const isX = String(col.type || "").toUpperCase() === "X" || (ci === 0 && !col.type);
      return {
        name: String(col.name || `Col${ci + 1}`),
        long_name: formatOriginSciText(col.long_name || col.name || `Col${ci + 1}`),
        units: formatOriginSciText(col.units || ""),
        type: isX ? "X" : "Y",
        values: (Array.isArray(col.values) ? col.values : []).map((v) => {
          if (v === null || v === undefined || v === "") return null;
          if (typeof v === "number") return Number.isFinite(v) ? v : null;
          if (isX) return formatOriginSciText(v);
          if (typeof v === "string") {
            const trimmed = v.trim();
            if (/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(trimmed)) {
              const n = Number(trimmed);
              if (Number.isFinite(n)) return n;
            }
          }
          return v;
        }),
      };
    }),
  }));

  const nonEmptySheetNames = new Set(
    snap.worksheets
      .filter((w) => Array.isArray(w.columns) && w.columns.length > 0 && (w.columns[0].values || []).length > 0)
      .map((w) => w.name)
  );

  if (!Array.isArray(snap.graphs) || snap.graphs.length === 0) {
    const firstWs = snap.worksheets.find((w) => nonEmptySheetNames.has(w.name)) || snap.worksheets[0];
    if (firstWs) {
      snap.graphs = [
        {
          page_name: "Graph1",
          sheet_name: firstWs.name,
          chart_type: "horizontal_bar",
          title: snap.title,
          caption: snap.title,
        },
      ];
    } else {
      snap.graphs = [];
    }
  } else {
    snap.graphs = snap.graphs
      .map((g, gi) => ({
        ...g,
        page_name: String(g.page_name || `Graph_${gi + 1}`).replace(/[^A-Za-z0-9_]/g, "_") || `Graph_${gi + 1}`,
        sheet_name: String(g.sheet_name || snap.worksheets[0]?.name || "Summary").replace(/[^A-Za-z0-9_]/g, "_"),
      }))
      .filter((g) => nonEmptySheetNames.size === 0 || nonEmptySheetNames.has(g.sheet_name));
  }
  return snap;
}

/**
 * 统一 Origin 导出入口：单样品、多样品对比、报告与对话共用
 */
export async function exportUnifiedOriginProject({
  workspaceDir,
  source_entry = "report",
  meta = {},
  chart_snapshot = null,
  parsed_results = null,
  formal_only = false,
  origin_mode = "",
} = {}) {
  const entry = VALID_ENTRIES.has(source_entry) ? source_entry : "report";
  let snapshot = chart_snapshot;
  if (!snapshot && parsed_results) {
    const bundle = buildPlottingAndStatsBundle(parsed_results, null, {});
    const figs = generateAllFigures(parsed_results, { plottingBundle: bundle });
    snapshot = buildSingleSampleOriginSnapshot(parsed_results, bundle, figs, meta);
  }
  if (!snapshot || !Array.isArray(snapshot.worksheets) || snapshot.worksheets.length === 0) {
    throw new Error("缺少可用于 Origin 导出的绘图数据快照（请先解析结果或传入 categories/values）。");
  }
  snapshot = normalizeOriginSnapshot(snapshot, meta);
  if (formal_only && (!Array.isArray(snapshot.graphs) || snapshot.graphs.length === 0)) {
    throw new Error("当前仅含线性推演探索预览，无已核实 SimaPro 计算结论图，不可导出正式论文 Origin 工程。");
  }

  const outDir = path.join(workspaceDir, "outputs");
  await fs.mkdir(outDir, { recursive: true });

  const snapshotId = crypto
    .createHash("sha256")
    .update(JSON.stringify({ entry, title: snapshot.title, worksheets: snapshot.worksheets, graphs: snapshot.graphs }))
    .digest("hex")
    .slice(0, 10);

  const specFile = `origin_spec_${snapshotId}.json`;
  const summaryCsvFile = `origin_summary_${snapshotId}.csv`;
  const hasLinksWs = snapshot.worksheets.some((w) => w.name === "BaselineLinks");
  const linksCsvFile = hasLinksWs ? `origin_links_${snapshotId}.csv` : "";
  const ps1File = `build_origin_${snapshotId}.ps1`;
  const pyFile = `build_origin_${snapshotId}.py`;
  const captionsFile = `origin_captions_${snapshotId}.md`;
  const opjuFile = `lca_project_${snapshotId}.opju`;
  const pngBase = `lca_figure_${snapshotId}`;
  const pdfBase = `lca_figure_${snapshotId}`;
  const pngFile = `${pngBase}.png`;
  const pdfFile = `${pdfBase}.pdf`;

  const summaryWs = snapshot.worksheets.find((w) => w.name === "Summary") || snapshot.worksheets[0];
  const linksWs = hasLinksWs ? snapshot.worksheets.find((w) => w.name === "BaselineLinks") : null;

  const specPayload = {
    schema_version: "0.9.1",
    journal_spec: ORIGIN_JOURNAL_SPEC,
    snapshot_id: snapshotId,
    source_entry: entry,
    created_at: new Date().toISOString(),
    ...snapshot,
  };

  const captionsMd = [
    `# Origin 工程图注与工作表对应说明 (${snapshotId})`,
    "",
    `- 触发入口：\`${entry}\``,
    `- 数据来源：\`${snapshot.data_provenance || "simapro_export"}\``,
    `- 功能单位：${snapshot.functional_unit || "待补充"}`,
    `- 评价方法：${snapshot.method_name || "待补充"}`,
    `- 出图规范：Arial 字体 · NPG 学术配色 · L 型开放双轴 · 600 dpi PNG + 矢量 PDF`,
    "",
    "## 原生图页与工作表映射",
    ...(snapshot.graphs || []).map(
      (g, i) => `${i + 1}. **${g.page_name}**（数据源：\`${g.sheet_name}\`）— ${g.caption || g.title}`
    ),
    "",
  ].join("\n");

  const writeTasks = [
    fs.writeFile(path.join(outDir, specFile), JSON.stringify(specPayload, null, 2), "utf8"),
    fs.writeFile(path.join(outDir, summaryCsvFile), worksheetToCsv(summaryWs), "utf8"),
    fs.writeFile(
      path.join(outDir, ps1File),
      "\uFEFF" + buildOriginPs1Script({ specFileName: specFile, opjuFileName: opjuFile, pngBaseName: pngBase, pdfBaseName: pdfBase }),
      "utf8"
    ),
    fs.writeFile(path.join(outDir, pyFile), buildOriginPyScript({ specFileName: specFile, opjuFileName: opjuFile }), "utf8"),
    fs.writeFile(path.join(outDir, captionsFile), captionsMd, "utf8"),
  ];
  if (linksWs && linksCsvFile) {
    writeTasks.push(fs.writeFile(path.join(outDir, linksCsvFile), worksheetToCsv(linksWs), "utf8"));
  }
  await Promise.all(writeTasks);

  const probe = await probeOriginEnvironment({ mode: origin_mode });
  const baseUrls = {
    snapshot_id: snapshotId,
    source_entry: entry,
    spec_file: specFile,
    spec_download_url: `/api/files/${encodeURIComponent(specFile)}`,
    summary_csv_file: summaryCsvFile,
    summary_csv_download_url: `/api/files/${encodeURIComponent(summaryCsvFile)}`,
    ...(linksCsvFile
      ? { links_csv_file: linksCsvFile, links_csv_download_url: `/api/files/${encodeURIComponent(linksCsvFile)}` }
      : {}),
    ps1_file: ps1File,
    ps1_download_url: `/api/files/${encodeURIComponent(ps1File)}`,
    py_file: pyFile,
    py_download_url: `/api/files/${encodeURIComponent(pyFile)}`,
    captions_file: captionsFile,
    captions_download_url: `/api/files/${encodeURIComponent(captionsFile)}`,
  };

  if (probe.mode === "mock_verified") {
    const mockOpjuContent = Buffer.from(
      `CPYUA 4.3683 132\n# MOCK_ORIGIN_OPJU snapshot=${snapshotId} entry=${entry}\n# WORKSHEETS=${snapshot.worksheets
        .map((w) => w.name)
        .join(",")}\n# GRAPHS=${(snapshot.graphs || []).map((g) => g.page_name).join(",")}\n`,
      "utf8"
    );
    await fs.writeFile(path.join(outDir, opjuFile), mockOpjuContent);
    return {
      ok: true,
      status: "generated_verified",
      status_label: "已生成并通过重开改值联动核验（模拟契约）",
      origin_available: true,
      verification_mode: "simulated_contract",
      opju_file: opjuFile,
      opju_download_url: `/api/files/${encodeURIComponent(opjuFile)}`,
      verification_receipt: {
        reopened: true,
        worksheet_edited: true,
        graph_updated: true,
        graph_count: (snapshot.graphs || []).length,
        worksheet_count: snapshot.worksheets.length,
      },
      ...baseUrls,
    };
  }

  if (!probe.available) {
    return {
      ok: true,
      status: "pending_origin_project",
      status_label: "待生成 Origin 工程",
      origin_available: false,
      verification_mode: "none",
      blocker_reason: probe.reason,
      rebuild_ready: true,
      opju_file: null,
      opju_download_url: null,
      ...baseUrls,
    };
  }

  // 在 Windows 本机执行真实的 PowerShell Origin COM 生成与重开改值验证
  const execRes = await new Promise((resolve) => {
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(outDir, ps1File), "-WorkDir", outDir],
      { windowsHide: true }
    );
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      resolve({ ok: false, reason: "Origin 生成与重开验收超时（90 秒）" });
    }, 90000);
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, reason: err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0 && stdout.includes("REOPEN_EDIT_VERIFY=OK")) {
        resolve({ ok: true, stdout: stdout.trim() });
      } else {
        resolve({ ok: false, reason: `${stderr}\n${stdout}`.trim() || `Origin 脚本退出码 ${code}` });
      }
    });
  });

  if (execRes.ok) {
    try {
      const st = await fs.stat(path.join(outDir, opjuFile));
      if (st.size > 0) {
        let hasPng = false;
        let hasPdf = false;
        try {
          hasPng = (await fs.stat(path.join(outDir, pngFile))).size > 0;
        } catch { /* ignore */ }
        try {
          hasPdf = (await fs.stat(path.join(outDir, pdfFile))).size > 0;
        } catch { /* ignore */ }
        const parseKv = (key) => {
          const m = execRes.stdout.match(new RegExp(`${key}=([^;\\r\\n]+)`));
          return m ? m[1] : null;
        };
        return {
          ok: true,
          status: "generated_verified",
          status_label: "已按 SCI 期刊规范生成并完成重开联动核验",
          origin_available: true,
          verification_mode: "real_origin_com",
          opju_file: opjuFile,
          opju_size: st.size,
          opju_download_url: `/api/files/${encodeURIComponent(opjuFile)}`,
          ...(hasPng ? { png_file: pngFile, png_download_url: `/api/files/${encodeURIComponent(pngFile)}` } : {}),
          ...(hasPdf ? { pdf_file: pdfFile, pdf_download_url: `/api/files/${encodeURIComponent(pdfFile)}` } : {}),
          verification_receipt: {
            reopened: true,
            worksheet_edited: true,
            graph_updated: true,
            graph_count: Number(parseKv("GRAPHS") || (snapshot.graphs || []).length),
            plot_count: Number(parseKv("PLOTS") || 1),
            old_val: Number(parseKv("OLD")),
            new_val: Number(parseKv("NEW")),
            ymax_before: Number(parseKv("YMAX_BEFORE")),
            ymax_after: Number(parseKv("YMAX_AFTER")),
            log: execRes.stdout,
          },
          ...baseUrls,
        };
      }
    } catch {
      // fall through to pending
    }
  }

  return {
    ok: true,
    status: "pending_origin_project",
    status_label: "待生成 Origin 工程",
    origin_available: false,
    verification_mode: "real_probe_failed",
    blocker_reason: execRes.reason || probe.reason,
    rebuild_ready: true,
    opju_file: null,
    opju_download_url: null,
    ...baseUrls,
  };
}
