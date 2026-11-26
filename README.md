# dsh-memory-postgresql

给 DeepSeek Harness（dsh）用的**跨设备共享记忆**插件：在原版
[`@zzerx/dsh-plugin-memory`](https://github.com/0x7A7A6572/dsh-forge-studio/tree/main/packages/plugin-memory)
的基础上，把存储后端换成可配置的 **PostgreSQL**，让多台电脑、多个 dsh 实例读写同一份记忆。

> **署名**：本项目的业务逻辑、设置面板、记忆工具与提示词注入来自原作者
> **0x7A7A**（[@zzerx/dsh-plugin-memory](https://www.npmjs.com/package/@zzerx/dsh-plugin-memory)，MIT）。
> 本仓库只改存储层与数据库设置，按 MIT 协议保留原版权声明（见 [LICENSE](./LICENSE)）。

## 为什么需要它

原版把记忆存在本机 profile 目录里 —— 换一台电脑就是一份新的记忆。本版把五张表
（记忆 / 原文留档 / 审计 / 实体 / 边）落到同一个 PostgreSQL 库：

- **跨电脑共享**：家里和公司两台 dsh 连同一个库，偏好与项目决策是同一份。
- **多实例并发**：同一台机器开多个 dsh（不同 profile / 多个窗口）也不会写坏数据：
  - 同标题记忆、同名实体由数据库唯一索引兜底，冲突的一方自动退化成合并；
  - 写入带 `updated_at` 乐观锁，旧值覆盖新值会被拒绝并重试；
  - 删除写「墓碑」，别的实例能同步到删除，而不是无限复活。
- **设置面板可配置**：后端（本地 / PostgreSQL）、主机、端口、库名、用户、密码、SSL、
  schema、表前缀都在「设置 → 记忆 → 记忆存储」里改，带「测试连接」与连接状态。

## 安装

本包**尚未发布到 npm**，从本仓库安装：

1. 克隆并构建：

   ```bash
   git clone https://github.com/ziwenzhanging/dsh-memory-postgresql.git
   cd dsh-memory-postgresql
   pnpm install
   pnpm build
   ```

2. 在 dsh 里打开 **设置 → 插件 → 添加插件**，选择这个目录（也可以让 agent 用
   `plugin_manager install_bundle`，target 传该目录的绝对路径）。
3. 重载 dsh，在 **设置 → 记忆 → 记忆存储** 里配置后端。

发布到 npm 之后就可以用：

```bash
dsh plugin --profile <你的 profile 名> add dsh-memory-postgresql
```

## 配置 PostgreSQL

1. 准备一个 PostgreSQL（12+；云数据库也可以，如 RDS / Supabase / Neon）。
2. 打开 **dsh 设置 → 记忆 → 记忆存储**，后端切到 **PostgreSQL**，填写：
   - 主机 / 端口（默认 5432）
   - 数据库（默认 `dsh_memory`，需要提前建好）
   - 用户 / 密码
   - schema（默认 `public`）与表前缀（默认 `dsh_memory`）
3. 点「测试连接」确认能连通，再点「保存并重连」。插件会重启并自动建表。

### 用环境变量放密码（推荐）

密码写进 profile 的 yml 是明文。更稳妥的方式是设置环境变量，优先级高于面板：

```bash
export DSH_MEMORY_DATABASE_URL='postgres://dsh:secret@db.example.com:5432/dsh_memory?sslmode=require&schema=public&tablePrefix=dsh_memory'
```

启动 dsh 时带上这个变量即可；面板里对应字段可以留空。

### 首次建表

插件第一次连上时会在目标 schema 里自动建表（幂等 DDL，多实例同时启动也安全）：

| 表 | 用途 |
|---|---|
| `<前缀>_memories` | 记忆条目 |
| `<前缀>_raw_documents` | 原文留档 |
| `<前缀>_audits` | 后台模型调用审计 |
| `<前缀>_entities` | 实体 |
| `<前缀>_edges` | 关联边 |
| `<前缀>_tombstones` | 删除墓碑（跨实例同步删除用） |
| `<前缀>_meta` | schema 版本 |

另有一个共享序列 `<前缀>_seq`，所有表的 `seq` 列都从它取值，别的实例靠它做增量同步
（不依赖各电脑的时钟）。

需要给数据库用户 `CREATE` 权限（建表 / 建索引 / 建序列）。如果你的运维不允许应用建表，
可以让 DBA 先执行 `SELECT` 一下插件启动日志里打印的 DDL，或临时给权限建完再收回。

## 行为与边界

- **同步延迟**：读路径有 400ms 节流、后台每 5 秒轮询一次；面板操作与工具写入前会强制同步。
  因此别的电脑刚写入的记忆，通常一两秒内可见，而不是实时推送。
- **冲突策略**：同一条记录并发修改按 `updated_at` **后写胜出**（旧值写入被拒绝后重试一次，
  以最新内容重新合并）；同标题 / 同名实体的并发创建由唯一索引收敛为一条。
- **项目记忆的键是工作区目录路径**：不同电脑上路径不一样（`/Users/a/proj` vs `D:\proj`），
  跨电脑共享项目记忆时请用同一种目录布局，或改用全局记忆。
- **不替代会话日志**：只存「值得跨会话记住」的精炼知识。
- **不做向量检索**：检索仍是子串匹配，语义去重靠相似度阈值 + 一次模型判定。
- **自动提炼是一次额外模型调用**：失败只降级为「这次没记」，不影响对话。
- **本地与 PostgreSQL 不自动迁移**：想搬家请用面板「导出 / 导入」（bundle 或文本）。
- **降级保护**：PostgreSQL 连不上时插件会临时用本地存储并在面板顶部提示，保证你还能打开
  设置把配置改回去；修好后重启 dsh 自动切回。

## 与原版的关系

- 设置命名空间保留 `zzerx-memory`，因此原版已有的开关、模型选择等设置不会丢；
- 数据不共用：原版的本地记忆不会自动进 PostgreSQL，请用导出/导入迁移；
- 同一 profile 不要同时装原版与本版（工具名与设置命名空间会撞）。

## 开发

```bash
pnpm install
pnpm build        # esbuild → lib/index.js + lib/client.js；tsc → lib/types
pnpm typecheck
pnpm test         # PGlite（WASM 版真实 PostgreSQL）跑存储层集成测试
```

依赖说明：host 产物把 `pg` 驱动打进去（宿主不需要额外安装）；client 产物外部化
`react` / `@deepseek-ai/*`，由 dsh 的 Web 运行时提供。

## License

MIT。原作者 0x7A7A（`@zzerx/dsh-plugin-memory`）；PostgreSQL 后端改动由 ziwenzhanging
与贡献者维护。完整声明见 [LICENSE](./LICENSE)。
