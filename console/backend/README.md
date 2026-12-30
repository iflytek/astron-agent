# Python Console

控制台使用 Django 5.2 与 ASGI。账号、空间、资源、Agent、工作流和发布按领域组织在 `astron_console`。Console 管理配置、权限、不可变版本和运行记录，独立 Agent 与工作流 Agent 节点统一调用 `core/agent`，图调度由 `core/workflow` 执行。

## 账号

打开 `/register` 注册用户名和密码，`/login` 登录，`/account` 管理资料、修改密码或退出。用户名按 Unicode NFKC 和大小写归一化，密码至少 12 位，使用 Django Argon2 哈希。浏览器采用同源 HttpOnly 会话 Cookie，写请求带 CSRF；无 Casdoor、SSO 或邮箱/短信依赖。

对外由同源网关把 `/console-api/` 转发到本服务；Vite 开发/预览也提供该代理。没有单独的认证服务或浏览器令牌刷新。内部服务鉴权不等同于账号登录，在所有业务域持续保留。

## 默认 Compose 启动

在仓库的 `docker/astronAgent` 目录直接执行 `docker compose up -d --build`，无需复制或编辑 `.env`，无需手填环境变量。启动后访问 `http://localhost/` 或 `http://<服务器IP>/`，默认端口 80；IP 访问支持 IPv4 与带方括号的 IPv6。可选修改 `EXPOSE_NGINX_PORT`，无需同步 origin。

签名密钥首次自动生成到 `console_signing_secrets` 卷，由 Console 从 `/app/secrets/console/secret-key` 只读加载；重启复用，升级保留此卷。已有 `CONSOLE_SECRET_KEY` 在首次升级时导入以保持会话，与持久文件冲突时拒绝启动，不静默更换密钥。多副本共享同一密钥。

## 可选配置与自定义部署

默认 Compose 已提供下列运行依赖。仅在自定义域名、HTTPS 代理、外部中间件或独立运行 Python 等场景按需覆盖。

| 变量 | 用途 |
|---|---|
| `CONSOLE_SECRET_KEY` 或 `_FILE` | Compose 自动生成并持久化；可选指定至少 50 字符的随机 Django 密钥；独立部署需提供，各实例共享 |
| `CONSOLE_ALLOWED_HOSTS` | 默认接受 IP 字面值、localhost 和内部 console-hub；自定义域名按需填写，逗号分隔，无协议和端口。显式允许列表仍严格限制公网 Host |
| `CONSOLE_PUBLIC_ORIGIN` | 默认空；API 地址按验证过的当前请求生成，图片链接为相对路径。可选固定公开 origin；公众号 OAuth 仍要求固定 HTTPS origin |
| `CONSOLE_CSRF_TRUSTED_ORIGINS` | 默认空，使用 Django 同源 CSRF 校验；确需跨源信任时填完整 origin，逗号分隔 |
| `CONSOLE_COOKIE_SECURE` | 默认 auto：HTTP Cookie 不加 Secure，HTTPS 加 Secure；可选显式覆盖 |
| `MYSQL_HOST/PORT/USER/PASSWORD` | Console 数据库连接，密码支持 `_FILE` |
| `CONSOLE_MYSQL_DB` | 默认 astron_console |
| `CONSOLE_REDIS_URL` 或 `_FILE` | Redis 缓存/限流 URL；也支持现有 REDIS_HOST/PORT/PASSWORD 配置 |
| `CONSOLE_TRUSTED_PROXIES` | 可信直接代理 IP/CIDR；仅这些来源允许使用代理覆写的 X-Real-IP 和请求协议头。网关须设置/覆盖协议头 |
| `CONSOLE_USERNAME_MAP` | 可选，容器内旧 UID→登录名 JSON 映射文件路径 |
| `CONSOLE_RUN_MIGRATIONS` | 默认 true，启动时迁移并导入；多副本部署由单个部署任务完成后设 false |

生产使用 MySQL（官方 mysqlclient 驱动）和 Redis。数据库会话在多个进程/实例间共享。Redis 使用独立 Python 键前缀，不消费 Java 序列化缓存。

## 已有用户启用

`legacy_sql/` 仅保留旧业务模板、配置种子和记忆配置修复的原始数据参考，供人工核对旧数据来源；不在镜像中执行，也不属于 Django 迁移链。旧建表、DROP 初始化、Java 源码和构建已移除。现有部署只运行 Django 迁移，不回放这些旧种子，以免覆盖现有配置、UID 或凭据。

停止旧 Console 写入，并保留所有业务表。**不要运行旧 Flyway 初始化 SQL**。迁移接管已存在的业务表，并增加认证、会话、不可变版本、发布和运行记录；Casdoor 数据库不再需要在线，但无需删除旧数据卷。

```sh
uv sync --locked --extra mysql
uv run python manage.py migrate --noinput
uv run python manage.py import_legacy_users
```

导入保持 UID、用户资料和所有业务资源引用，初始密码不可用。重复执行不覆盖已设置密码。如果旧名重复或不合法，导入会整体失败；使用 JSON 文件显式指定冲突账号的新登录名，再执行 `import_legacy_users --username-map /path/to/names.json`。映射键是旧 UID，值是新登录名。不会静默合并用户；所有旧身份导入前公开注册返回初始化未完成。

运维核实账号所有者后，通过受信任终端生成重设链接：

```sh
uv run python manage.py issue_password_reset --username '原用户名'
```

命令会显示迁移后的登录用户名和重设链接。默认链接为 `/reset-password#...`，追加到当前控制台地址即可；也可在命令中加 `--origin http://<服务器IP>`（非默认端口一并填写）输出完整链接，无需修改环境变量。打开链接设置一次新密码后，即可继续使用原账号及其资源；不读取或迁移 Casdoor 旧密码。Docker 部署可在 `docker/astronAgent` 目录执行：

```sh
docker compose exec console-hub python manage.py issue_password_reset --username '原用户名'
```

若历史用户名有重名或账号名映射冲突，使用 `--uid '原用户UID'` 明确选择，避免选错账号。

链接有效期一小时，成功设置密码后不可复用；冻结和删除账号不能借此登录。token 放在 URL fragment，避免进入 HTTP 访问日志；只通过可信渠道交给本人，不放入工单/公共日志。后续忘记密码也使用同一命令。系统不会通过公开接口仅凭用户名发出可用重设凭据。

## 开发与检查

```sh
uv sync --locked
uv run python manage.py test --settings=astron_console.settings_test
uv run python manage.py makemigrations --check --dry-run --settings=astron_console.settings_test
uv run ruff check astron_console manage.py
uv run ruff format --check astron_console manage.py
```

测试使用隔离 SQLite 和测试缓存；生产 MySQL/Redis 与浏览器验证需单独执行，不以 SQLite 测试替代。开发可设置 `CONSOLE_DATABASE_ENGINE=sqlite`、`CONSOLE_SQLITE_PATH` 指向临时数据库，配置独立 Redis 后运行 `uv run python manage.py runserver 127.0.0.1:8080`。前端 `npm run dev` 默认代理到本机 8080，可用 `CONSOLE_DEV_BACKEND` 指定其他地址。

Compose 使用主 `docker/astronAgent/docker-compose.yaml`。RPA 资源管理和节点执行使用外部平台现有 API Key。外部 RPA 独立部署与登录；本仓库不再提供联合登录或联合部署配置，不修改外部 RPA 源码、镜像和数据。默认 Compose 自动准备签名密钥并适配当前访问地址与 Cookie 协议，直接构建启动即可。Helm 使用 `consoleHub.auth.existingSecret` 指向已有 Secret，键默认为 `secret-key`；多副本迁移先单独完成。移除 Casdoor 定义不执行数据库删除。

`CONSOLE_ALLOWED_HOSTS` 留空时默认接受合法 IP 字面值、localhost 与内部 console-hub，不接受任意域名，也不以 `*` 放开 Host 校验。显式配置（Helm 为 `consoleHub.auth.allowedHosts`）后，公网访问严格遵循该列表；Compose 保留内部 console-hub，Helm 追加实际 Service 名。使用自定义域名时按需填写允许列表。默认 CSRF 同源保护保持启用；额外 HTTPS 反向代理必须覆盖协议头，并将其直接来源配置为可信代理。


## 空间与资源

首页与品牌入口指向 `/store/agent`。侧栏保留 Agent、工作流、发布和资源分组；知识库入口为 `/resource/knowledge`，导航可选择默认个人资源或已有成员关系的空间。空间管理包含企业、成员、角色、邀请、申请与通知；授权按原权限表执行。默认个人资源的 `space_id` 为空且归当前 UID。切换空间会重新载入 Agent 列表，避免将旧表单写到新空间。

迁移接管原空间/资源表和主键，不重新编号，不修改原 UID、不重建已有表或清理对象桶。原数据库中的 Agent、工作流、发布定义与资源归属保持不变。空间删除不级联删除这些定义。数据库操作须继续指向原 `db_info.db_id` 对应的 core 数据库；MinIO 对象保持原 key/bucket。

升级会永久删除旧部署管理入口创建的本地模型（个人模型表 `type=2`）。仍引用这些模型的 Agent 或工作流需选择新的模型并重新发布。已有 HTTP 推理服务可在模型管理中按协议添加。

资源服务沿用 `KNOWLEDGE_URL`、`TOOL_URL`、`SPARK_DB_URL`、`SPARK_DB_TYPE`、`RPA_URL`、`MAAS_APP_ID`/`TENANT_ID` 配置。MinIO 沿用 `OSS_ENDPOINT`、`OSS_REMOTE_ENDPOINT`、`OSS_ACCESS_KEY_ID`、`OSS_ACCESS_KEY_SECRET`、`OSS_BUCKET_CONSOLE`；凭据支持 `_FILE`。MCP 外部目录、授权及短链服务分别由 `RESOURCE_MCP_CATALOG_URL`、`RESOURCE_MCP_AUTH_URL`、`RESOURCE_MCP_SHORT_URL` 明确指定，未配置时相关调用返回不可用，不返回模拟结果。

工具页的内置目录经 Link 读取 AI Tools 当前注册的 OpenAPI 能力，不回放历史 SQL 种子。`GET /resources/tools/catalog` 返回目录；`POST /resources/tools/catalog/{id}/install` 将该能力接入当前授权空间，生成普通 HTTP 工具及版本。接入后可从 Agent 和工作流选择；草稿不进入执行目录。Link 默认使用 `http://core-aitools:18668`，独立部署可设置其 `AITOOLS_BASE_URL`。目录的 `configured` 仅表示平台账号凭据已配置，`health: unknown` 表示尚未通过真实调用验证；厂商授权和服务状态以测试调用结果为准。已废弃且未注册的 API 不进入目录。

Compose 为 Link 注入随 `CORE_AITOOLS_PORT` 变化的 `AITOOLS_BASE_URL`，显式覆盖请使用不带结尾斜杠的服务地址；Helm 的 `coreLink.env.aitoolsBaseUrl` 留空时自动使用本次 release 的 AI Tools Service 名和端口。部署同时生成该地址下 `smarttts`、`image_generate`、`image_understanding`、`ocr` 四条 `/aitools/v1/` 精确路径的私网许可，不开放整个主机或网段。已有自定义私网调用可显式配置 `PRIVATE_ENDPOINT_ALLOW_LIST`（Helm：`coreLink.env.privateEndpointAllowList`），该配置会整体替代自动列表；仍需保留所用内置工具的精确地址。

MCP 连接在 Console 保持稳定资源身份，按授权后的服务地址调用 Link 官方 MCP SDK；编辑不另建无消费者的上游注册。普通服务 URL 可安全回显，地址中的凭据及非标准短链路径使用掩码；原样提交掩码保留真实连接，参数凭据不回传客户端。详情及工作流目录返回每个连接的发现状态，一个连接失败不会隐藏其他资源。HTTP 工具的显式版本引用保留原版本；HTTP 与 MCP 删除都会检查 Agent、工作流当前配置和发布版本，存在引用时拒绝删除。

工作流直接 MCP 节点由 Core Workflow 经 `MCP_BASE_URL` 调用 Link。Compose 默认使用 `http://core-link:${CORE_LINK_PORT:-18888}`，可用进程环境的 `MCP_BASE_URL` 覆盖；Helm 的 `coreWorkflow.env.mcpBaseUrl` 留空时自动采用本次 release 的 Core Link Service 名和端口，显式值优先。这些部署环境变量优先于挂载的旧 `config.env`；独立本机开发仍可使用配置文件中的 localhost 地址。

内部模型配置使用 `WORKFLOW_INTERNAL_API_KEY`，沙箱配置使用 `SKILL_SANDBOX_RUNTIME_CREDENTIAL_TOKEN`，产物上传使用 `SKILL_SANDBOX_ARTIFACT_UPLOAD_TOKEN`，均支持 `_FILE`，并继续匹配调用方现有 header。这些凭据不是浏览器登录凭据，不能写入 Agent/工作流定义。`uv run python manage.py init_resource_storage` 仅创建缺失的 Console 和产物桶，保留现有对象和桶策略。容器在启用迁移且配置 OSS_ENDPOINT 时执行该初始化；多副本关闭迁移时应在部署任务中显式执行一次。新产物使用 `SKILL_SANDBOX_ARTIFACT_BUCKET` 私有桶；历史 bucket_name 为空的产物仍指向原 Console 桶。

Compose 的 Console 与 core 调用方通过 `WORKFLOW_INTERNAL_API_KEY_FILE=/app/secrets/workflow/workflow-internal-api-key` 读取同一个既有只读凭据卷，挂载卷本身不会自动设置 Python 配置。Helm 则通过同一个 workflow Secret 的 `secretKeyRef` 注入 `WORKFLOW_INTERNAL_API_KEY`。Python Console 的租户上下文使用 `TENANT_ID`/`MAAS_APP_ID`，不读取旧 Java 的租户 key/secret；core 服务的租户认证仍沿用现有文件或 Secret 绑定。

Compose 的 `internal-credentials-init` 在 Console 启动前初始化两个沙箱凭据卷。空卷使用已配置的环境变量或生成独立凭据；旧卷保留文件内容，仅将目录设为 `root:10001 / 0750`、文件设为 `root:10001 / 0440`。Console 以 `10001:10001` 运行，Console、core-agent、core-workflow 通过共享只读组及只读卷读取；应用不创建或修改凭据。已有文件与显式环境变量冲突时初始化失败，不自动轮换；升级须使用 Compose 正常启动依赖，不能跳过初始化任务。Helm 沿用已有 Secret 或受管 Secret 的 `lookup` 复用，通过 `secretKeyRef` 注入，不依赖这些文件权限。运行 `python3 docker/astronAgent/scripts/verify_security_contract.py --exercise-credential-lifecycle` 可在独立临时 Compose 项目验证空卷、旧卷内容保留和非 root 读取，需要可用 Docker daemon。

平台账号管理仅向管理员开放：沿用 `ADMIN_UID` 指定的原 UID，也接受 Django 超级用户；不会将首个注册用户自动设为管理员。平台账号保留 `config_info` 内原 JSON 配置以及 core 服务的读取契约；更新时定向失效共享文本缓存。Python 不依赖 Java 序列化缓存。空间配额可通过 `SPACE_LIMIT_{FREE|PRO|TEAM|ENTERPRISE}_{SPACE_COUNT|USER_COUNT}` 覆盖，默认值与旧 Console 相同。


## 当前版本与发布渠道

Agent 和工作流保存版本后，可在版本历史选择当前版本。工作流引用、Super Agent 成员、自动化和已启用渠道的新运行都读取当前版本。团队普通成员保存或选择会影响公开调用的版本时，审批通过后才切换。调试可使用草稿，已开始的运行及恢复使用运行快照。

市场、API 和微信公众号可独立启用。发布会从已保存编辑配置创建新版本，待发布审批或公众号授权成功后生效。微信公众号从发布菜单直接绑定，无需先上架市场。工作流须提供一个文本输入才能绑定公众号。各已启用渠道共享当前版本，下架关闭对应入口。

升级时，已发布资源以最近生效的发布作为初始当前版本。迁移保留既有 API 应用授权、历史版本和运行记录。

## 公开 API 运行控制

应用凭据通过网关进入 Django Console。Console 在验证凭据、资源授权和 API 渠道后，按资源的当前版本调用 core。应用可使用同一组凭据调用多个已授权资源。Agent 使用 `/agent/v1/chat/completions`，工作流使用 `/workflow/v1/chat/completions`。

两类 API 运行均可用相同 `Authorization: Bearer API_KEY:API_SECRET` 向 `POST /workflow/v1/stop` 发送 `{"runId":"运行标识"}`。响应 `data.cancelRequested` 表示取消请求已接收；以 `data.status` 和原 SSE 终态确认执行结果。暂停工作流可向 `POST /workflow/v1/resume` 发送 `{"runId":"运行标识","content":"用户回复"}`，恢复始终返回 SSE，延续原运行和原发布版本。两个控制接口都会重新验证应用、运行归属及当前发布权限，不接受其他应用或 Console 浏览器会话的运行。完整示例见[集成指南](../../docs/zh/guide/integration.md)。
