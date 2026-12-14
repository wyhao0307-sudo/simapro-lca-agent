# SimaPro 导入映射核对单：Glass_Tile_3Scenarios_Verify_90

- **生成时间**：2026-12-10T14:21:16.565Z
- **CSV 输出文件**：`tile_3scenarios_verify_90.csv`
- **CSV 格式版本**：8.0.5（已于 9.0.0.48 实机验证）
- **主过程数量**：9
- **已核验/内部链接项**：15
- **过期映射（待重核）项**：0
- **未经本机库核验的外链项**：0
- **待手动链接占位项**：0（已自动附带 0 个占位 Process 块）

## 验收状态追踪（4 级状态）

- [x] **1. 离线通过**（Run `92f0b770`）：已由生成与校验脚本共同验证结构、编码、公式、分配与引用
- [ ] **2. 实机导入**：已在 SimaPro 测试项目中完成 `File -> Import` 预览与写入
- [ ] **3. 模型连接已核实**：所有 `TODO_LINK__` 占位项已替换为已核对版本/地理/单位的背景过程，且内部上游连接无断链
- [ ] **4. 结果已复核**：已完成评价方法计算，并用“主要投入量 × 对应背景因子”复算确认该项贡献无量级错误

---

## 1. 导入前必查：同名过程覆盖预警

SimaPro 导入遇到同名 Process 时会**直接覆盖而非合并**。导入前请在目标项目中搜索以下过程名称，确认无冲突：

| 中文名称 | SimaPro 过程名 (`Process name`) | 分类 | 地理 |
| :--- | :--- | :--- | :--- |
| 玻璃破碎阶段 | `Stage_Glass_Crushing_CN` | processing | CN |
| 原料运输阶段 | `Stage_Glass_Transport_CN` | transport | CN |
| 烧成常规电网电力 | `Stage_Firing_Electricity_Grid_CN` | energy | CN |
| 烧成低碳电力 | `Stage_Firing_Electricity_LowCarbon_CN` | energy | CN |
| 粘结剂制备 | `Stage_Binder_Production_CN` | material | CN |
| 再生替代原生骨料信用 | `Stage_Virgin_Material_Avoided_CN` | material | CN |
| 方案1_基准地砖 | `Tile_S1_Baseline_1m2` | processing | CN |
| 方案2_低碳电力地砖 | `Tile_S2_LowCarbonPower_1m2` | processing | CN |
| 方案3_低烧成能耗地砖 | `Tile_S3_LowFiringDemand_1m2` | processing | CN |

## 2. 待手动链接的占位符清单

无 `TODO_LINK__` 占位项，所有技术圈输入均已匹配（仍须实机导入核实）。

## 3. 已匹配背景过程与内部链接明细

| 所属过程 | 中文名称 | 匹配的 SimaPro 精确名称 | 数量 | 单位 | 数据来源 | 来源库 / 内部过程 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 方案1_基准地砖 | 玻璃破碎 | `Glass_Crushing_Service` | 10 | kg | 未标注 | 内部上游过程 (Stage_Glass_Crushing_CN) |
| 方案1_基准地砖 | 原料运输 | `Glass_Transport_Service` | 10 | tkm | 未标注 | 内部上游过程 (Stage_Glass_Transport_CN) |
| 方案1_基准地砖 | 粘结剂 | `Tile_Binder_Material` | 4 | kg | 未标注 | 内部上游过程 (Stage_Binder_Production_CN) |
| 方案1_基准地砖 | 回收骨料抵扣 | `Avoided_virgin_aggregate` | -10 | kg | 未标注 | 内部上游过程 (Stage_Virgin_Material_Avoided_CN) |
| 方案1_基准地砖 | 烧成电网电 | `Firing_Electricity_Grid` | 10 | kWh | 未标注 | 内部上游过程 (Stage_Firing_Electricity_Grid_CN) |
| 方案2_低碳电力地砖 | 玻璃破碎 | `Glass_Crushing_Service` | 10 | kg | 未标注 | 内部上游过程 (Stage_Glass_Crushing_CN) |
| 方案2_低碳电力地砖 | 原料运输 | `Glass_Transport_Service` | 10 | tkm | 未标注 | 内部上游过程 (Stage_Glass_Transport_CN) |
| 方案2_低碳电力地砖 | 粘结剂 | `Tile_Binder_Material` | 4 | kg | 未标注 | 内部上游过程 (Stage_Binder_Production_CN) |
| 方案2_低碳电力地砖 | 回收骨料抵扣 | `Avoided_virgin_aggregate` | -10 | kg | 未标注 | 内部上游过程 (Stage_Virgin_Material_Avoided_CN) |
| 方案2_低碳电力地砖 | 烧成低碳电 | `Firing_Electricity_LowCarbon` | 10 | kWh | 未标注 | 内部上游过程 (Stage_Firing_Electricity_LowCarbon_CN) |
| 方案3_低烧成能耗地砖 | 玻璃破碎 | `Glass_Crushing_Service` | 10 | kg | 未标注 | 内部上游过程 (Stage_Glass_Crushing_CN) |
| 方案3_低烧成能耗地砖 | 原料运输 | `Glass_Transport_Service` | 10 | tkm | 未标注 | 内部上游过程 (Stage_Glass_Transport_CN) |
| 方案3_低烧成能耗地砖 | 粘结剂 | `Tile_Binder_Material` | 3.7 | kg | 未标注 | 内部上游过程 (Stage_Binder_Production_CN) |
| 方案3_低烧成能耗地砖 | 回收骨料抵扣 | `Avoided_virgin_aggregate` | -10 | kg | 未标注 | 内部上游过程 (Stage_Virgin_Material_Avoided_CN) |
| 方案3_低烧成能耗地砖 | 烧成电网电 | `Firing_Electricity_Grid` | 7.4 | kWh | 未标注 | 内部上游过程 (Stage_Firing_Electricity_Grid_CN) |

## 4. 直接排放与资源流清单（导入后须核对 SimaPro 物质库及所选 LCIA 方法覆盖）

| 所属过程 | 分类 | 英文物质名 | 子室 | 单位 | 数据来源 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 玻璃破碎阶段 | Emissions to air | `Carbon dioxide, fossil` | (未指定) | kg | 未标注 |
| 玻璃破碎阶段 | Emissions to air | `Sulfur dioxide` | (未指定) | kg | 未标注 |
| 玻璃破碎阶段 | Emissions to water | `Phosphate` | river | kg | 未标注 |
| 原料运输阶段 | Emissions to air | `Carbon dioxide, fossil` | (未指定) | kg | 未标注 |
| 原料运输阶段 | Emissions to air | `Sulfur dioxide` | (未指定) | kg | 未标注 |
| 原料运输阶段 | Emissions to water | `Phosphate` | river | kg | 未标注 |
| 烧成常规电网电力 | Emissions to air | `Carbon dioxide, fossil` | (未指定) | kg | 未标注 |
| 烧成常规电网电力 | Emissions to air | `Sulfur dioxide` | (未指定) | kg | 未标注 |
| 烧成常规电网电力 | Emissions to water | `Phosphate` | river | kg | 未标注 |
| 烧成低碳电力 | Emissions to air | `Carbon dioxide, fossil` | (未指定) | kg | 未标注 |
| 烧成低碳电力 | Emissions to air | `Sulfur dioxide` | (未指定) | kg | 未标注 |
| 烧成低碳电力 | Emissions to water | `Phosphate` | river | kg | 未标注 |
| 粘结剂制备 | Emissions to air | `Carbon dioxide, fossil` | (未指定) | kg | 未标注 |
| 粘结剂制备 | Emissions to air | `Sulfur dioxide` | (未指定) | kg | 未标注 |
| 粘结剂制备 | Emissions to water | `Phosphate` | river | kg | 未标注 |
| 再生替代原生骨料信用 | Emissions to air | `Carbon dioxide, fossil` | (未指定) | kg | 未标注 |
| 再生替代原生骨料信用 | Emissions to air | `Sulfur dioxide` | (未指定) | kg | 未标注 |
| 再生替代原生骨料信用 | Emissions to water | `Phosphate` | river | kg | 未标注 |
