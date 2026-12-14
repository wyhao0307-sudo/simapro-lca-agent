# SimaPro 导入映射核对单：市政污水处理厂提标改造 LCA 案例

- **生成时间**：2026-12-09T05:00:53.975Z
- **CSV 输出文件**：`03_wwtp_placeholder_demo.csv`
- **CSV 格式版本**：8.0.5（已于 9.0.0.48 实机验证）
- **主过程数量**：1
- **已核验/内部链接项**：0
- **过期映射（待重核）项**：0
- **未经本机库核验的外链项**：0
- **待手动链接占位项**：4（已自动附带 4 个占位 Process 块）

## 验收状态追踪（4 级状态）

- [ ] **1. 离线通过（待校验脚本确认）**：已由脚本生成，需通过 `validate_simapro_csv.mjs` 结构、编码、公式、分配与引用校验
- [ ] **2. 实机导入**：已在 SimaPro 测试项目中完成 `File -> Import` 预览与写入
- [ ] **3. 模型连接已核实**：所有 `TODO_LINK__` 占位项已替换为已核对版本/地理/单位的背景过程，且内部上游连接无断链
- [ ] **4. 结果已复核**：已完成评价方法计算，并用“主要投入量 × 对应背景因子”复算确认该项贡献无量级错误

---

## 1. 导入前必查：同名过程覆盖预警

SimaPro 导入遇到同名 Process 时会**直接覆盖而非合并**。导入前请在目标项目中搜索以下过程名称，确认无冲突：

| 中文名称 | SimaPro 过程名 (`Process name`) | 分类 | 地理 |
| :--- | :--- | :--- | :--- |
| 市政污水处理（1 m3 出水） | `Municipal_Wastewater_Treatment_1m3_CN` | processing | CN |

## 2. 待手动链接的占位符清单

导入 SimaPro 后，请在对应过程的 `Materials/fuels`、`Electricity/heat` 或 `Waste to treatment` 表中，将下列 `TODO_LINK__...` 占位项替换为实际背景库过程：

| 所属过程 | 中文物质/能源 | CSV 占位符 | 数量 | 单位 | 数据来源 | 建议检索关键词 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 市政污水处理（1 m3 出水） | 聚合氯化铝 | `TODO_LINK__pac_coagulant` | pac_dose_kg | kg | 未标注 | Polyaluminium chloride {GLO}| market for |
| 市政污水处理（1 m3 出水） | 次氯酸钠 | `TODO_LINK__sodium_hypochlorite_10pct` | 0.015 | kg | 未标注 | Sodium hypochlorite, without water, in 15% solution state |
| 市政污水处理（1 m3 出水） | 电力 | `TODO_LINK__electricity_grid_cn` | elec_total_kwh | kWh | 未标注 | Electricity, medium voltage {CN-CSG}| market for |
| 市政污水处理（1 m3 出水） | 脱水污泥焚烧处置 | `TODO_LINK__dewatered_sludge_incineration` | 0.28 | kg | 未标注 | Sewage sludge, 75% water {RoW}| treatment of, municipal incineration |

## 3. 已匹配背景过程与内部链接明细

无自动匹配项（当前为纯占位符模式）。

## 4. 参数汇总

| 所属过程 | 类型 | 参数名 | 数值 / 表达式 | 中文说明 |
| :--- | :--- | :--- | :--- | :--- |
| 市政污水处理（1 m3 出水） | 输入参数 | `elec_kwh_per_m3` | `0.35` | 污水处理吨水直接电耗 (kWh/m3) |
| 市政污水处理（1 m3 出水） | 输入参数 | `pac_dose_kg` | `0.025` | 聚合氯化铝投加量 (kg/m3) |
| 市政污水处理（1 m3 出水） | 计算参数 | `elec_total_kwh` | `elec_kwh_per_m3 * 1.05` | 计入 5% 厂内变配电损耗后的总电耗 |

## 5. 直接排放与资源流清单（导入后须核对 SimaPro 物质库及所选 LCIA 方法覆盖）

| 所属过程 | 分类 | 英文物质名 | 子室 | 单位 | 数据来源 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 市政污水处理（1 m3 出水） | Emissions to air | `Dinitrogen monoxide` | (未指定) | kg | 未标注 |
| 市政污水处理（1 m3 出水） | Emissions to air | `Methane, biogenic` | (未指定) | kg | 未标注 |
| 市政污水处理（1 m3 出水） | Emissions to water | `COD, Chemical Oxygen Demand` | river | kg | 未标注 |
| 市政污水处理（1 m3 出水） | Emissions to water | `Nitrogen, total` | river | kg | 未标注 |
| 市政污水处理（1 m3 出水） | Emissions to water | `Phosphorus, total` | river | kg | 未标注 |
