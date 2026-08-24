# @dsh-local/dsh-archon-infra

> **Archon 约束强制工具链** —— 一个 DeepSeek Harness（DSH）插件：把「产物归置 / 归档 / 记忆 / 清理 / 写入归位」
> 这类**写在文档里的工作约定**，升级为 **agent 受控执行**——约束内嵌在工具校验与工具层闸门里，**不满足即拒绝执行**。
>
> EN: A DSH plugin that turns written conventions into *enforced* behavior — validation-embedded tools plus a
> path-whitelist write gate. Rules are rejected at execution time with human-readable reasons, not merely suggested.

## 它解决什么问题

依赖模型自律的约定（"产物要放进项目目录""日志只能追加不能覆盖""删除前先备份"）天然存在执行缝隙：
可遗忘、可绕过、可漏做。本插件把这些条款**代码化**为三类强制点：

1. **受控落地工具**——知识层变更只能走带校验的工具，校验不过直接报错；
2. **写入口硬闸**——白名单外的写入物理上不可能发生；
3. **记忆自动流**——记日志即自动同步项目级进展，归档即自动更新索引。

设计哲学：**文档仍是规则的事实源**，插件只负责编码执行；拒绝时必须附带可读原因与规则出处，模型可自纠后重试。

## 适用布局（默认约定，均可配置）

插件假设你的工作区根下有如下知识层结构（类似 PARA/档案库的个人知识管理布局）：

```
<workspace-root>\            ← Config.root，默认 D:\harness，可改为任意根
├── Space\<主题>\            ← 进行中项目：README.md + MEMORY.md + outputs\ + memory\
├── _Archive\<项目名>\       ← 已归档项目（含索引表 _Archive\README.md）
├── 00_中转站\               ← 待归类 / 跨项目传递（inbox）
├── .archon\                 ← 全局规则与记忆（对应你自己的规则目录）
└── tools\                   ← 工具域（不参与知识约束之外的管理）
```

若你的布局不同：改 `Config.root` / `allowDirs` / `allowRootFiles` 即可，五个工具的路径全部基于 `root` 拼装。

## 能力清单

### 工具（5 个）

| 工具 | 动作 | 内置强制约束 |
|---|---|---|
| `classify_project` | 给定主题句 → 归属判定（新主题 / 接旧项目 / 进中转站） | 纯函数，无副作用 |
| `create_project` | 建进行中项目骨架（README/MEMORY/outputs/memory） | 项目名禁时间戳式命名、禁非法字符与路径片段、与现有项目禁重名、路径不出根 |
| `archive_project` | 复制归档到 `_Archive\<项目>\` 并更新两处索引 | 归档=复制、源保留；骨架完整才允许（README+outputs+memory）；索引幂等不双写 |
| `append_memory` | append-only 追加每日日志；**同步MEMORY 缺省开启**——同时把进展摘要 append-only 同步到项目 MEMORY.md | 只追加不覆盖；优先写进行中项目，否则写归档副本；项目不存在即拒绝 |
| `cleanup_space` | 清理进行中项目原件 | 归档副本完整才删；归档满 7 天才删；先向归档副本日志追加清理记录再删 |

### 写闸（`tools.guard`）

拦截 agent 的 `write` / `edit` 工具调用：目标路径位于工作区根内但不在白名单 → **硬拒绝并返回可读原因**。

- 白名单目录（一级，可配）：`Space`、`_Archive`、`00_中转站`、`.archon`、`tools`
- 白名单根级文件（可配）：`README.md`、`INFRA.md`
- 效果：「根目录不散落无主文件」成为**物理上不可能违反**的约束。

### 为什么不用 `fs/write-intent`？（踩坑结论）

DSH 的 `fs/write-intent` 是 single-slot waterfall，默认由 `dsh-fs-observation-policy` 独占，
承担「已观测→带版本替换 / 未观测→createIfAbsent」的**陈旧覆盖保护**；第三方抢占会破坏该保护。
且平台文档明确「分层权限/审计/沙箱拦截属于 tools 层」。因此写闸实现为 `tools.guard`
（拒绝带原因、不改写文件系统语义）。此选型结论对想在 DSH 上做同类闸门的人有直接参考价值。

## 安装

要求：Node ≥ 20，一个可用的 DSH 环境（web 或 desktop profile）。

```powershell
# 1) 克隆本仓库
git clone https://github.com/<YOU>/dsh-archon-infra.git

# 2) 官方 CLI 以本地目录安装进 profile（link 协议，改源码即时生效）
dsh plugin --profile web add <克隆路径>\dsh-archon-infra

# 3) 重启对应宿主（web 需重启服务进程，host bundle 不热加载）
#    之后开新对话即可看到 5 个工具
```

> 若启动报 `Cannot find package '@deepseek-ai/dsh-tools'`：进入插件目录执行 `pnpm install` 后重试。

## 配置

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `root` | `D:\harness` | 工作区根；所有校验与白名单限定在该根内 |
| `enforceWrites` | `true` | 写闸总开关；置 false 只保留 Phase 1 工具校验 |
| `allowDirs` | `["Space","_Archive","00_中转站",".archon","tools"]` | 允许写入的一级目录 |
| `allowRootFiles` | `["README.md","INFRA.md"]` | 允许写入的根级文件 |

## 验证清单

正向：`classify_project` → `create_project` → 产出写入项目 `outputs\` → `append_memory`（观察 MEMORY.md 自动多一行进展）→ `archive_project`（观察两处索引自动新增行）。

反向（应被拒绝并给出原因）：时间戳名建项目 / 重名建项目 / 缺 README 归档 / 未满 7 天清理 / `write` 到工作区根散件。

## 说明 / 边界

- **文档仍是事实源**：插件编码的是一套示例约定；改规则 = 改你的文档 + 同步插件校验。
- **强制 ≠ 禁止一切**：白名单内读写不受影响；越出工作区根的路径（DSH_HOME、临时目录等）不拦截。
- **写闸边界**：只拦 write/edit 两个文件工具；shell 类工具的直接写盘不在拦截范围（可用提示层约束 + 沙箱兜底）。

## 路线图

- [x] Phase 1 · 受控工具链（5 工具，校验内嵌）
- [x] Phase 2 · write/edit 写入口硬闸
- [x] v0.4.0 · append_memory 同步项目 MEMORY.md（修复项目级记忆盲区）
- [ ] Phase 3 · 删除类动作 guard（先备份再删）、关键条款每步注入、回合收尾沉淀检查

## License

[MIT](LICENSE)
