# 🚀 多语言CI/CD工具链

> **统一开发工作流，支持Python、TypeScript**

## 快速开始

### 一次性设置
```bash
make setup
```
安装所有语言工具，配置Git钩子，设置分支策略。

### 日常命令
```bash
make check     # 质量检查
make test      # 运行测试
make build     # 构建项目
make push      # 安全推送（带预检查）
make clean     # 清理构建产物
```

### 项目状态
```bash
make status    # 显示项目信息
make info      # 显示工具版本
```

## 本地开发配置

为了提高本地开发效率，可以在根目录创建 `.localci.toml` 文件来覆盖默认配置：

### 创建本地配置
```bash
# 复制默认配置
cp makefiles/localci.toml .localci.toml

# 编辑配置，只启用你正在开发的模块
# 设置 enabled = true 启用模块，false 禁用模块
```

### 本地配置示例
```toml
[meta]
version = 1

[[python.apps]]
name = "core-agent"
dir = "core/agent"
enabled = true    # 只启用你正在开发的模块

[[python.apps]]
name = "core-memory"
dir = "core/memory/database"
enabled = false   # 禁用其他模块以提高执行速度

# ... 其他模块设置为 enabled = false
```

### 优势
- **更快执行**: 只处理启用的模块
- **专注开发**: 在特定模块上工作，不受其他模块干扰
- **轻松切换**: 修改 `enabled` 值来切换不同模块

## 核心命令

### `make setup`
一次性环境搭建。安装工具，配置Git钩子，设置分支策略。

### `make check` (别名: `make lint`)
检查已启用模块的格式和代码质量。如需自动格式化，请在对应模块目录下运行：
- `console/backend`：`uv run ruff format astron_console manage.py`
- `console/frontend`：`npm run format`
- Python 核心服务：`isort --profile black .` 和 `black .`

### `make test`
运行已启用模块的测试：
- `console/backend`：运行 Django 测试并输出覆盖率报告
- Python 核心服务：`pytest`
- `console/frontend`：`npm run test:unit`

### `make build`
构建所有项目：
- Python: 安装依赖
- TypeScript: Vite `build`

### `make push`
安全推送（带预检查）：
- 自动运行 `check`
- 验证分支命名
- 推送到远程仓库

### `make clean`
清理所有语言的构建产物。

## 运行服务

```bash
# Tenant (see core/tenant/README.md for credentials and MySQL settings)
cd core/tenant && uv run --locked python -m tenant

# Python Console
cd console/backend && uv run python manage.py runserver 127.0.0.1:8080

# Python服务
cd core/memory/database && python main.py
cd core/agent && python main.py

# TypeScript前端
cd console/frontend && npm run dev
```

## 其他命令

### `make status`
显示项目信息和活跃项目。

### `make info`
显示工具版本和安装状态。

### `make ci`
完整CI流程：`check` + `test` + `build`。

### `make hooks`
Git钩子管理：
- `make hooks-install` - 安装完整钩子
- `make hooks-uninstall` - 卸载钩子

## 专用命令

### Python命令
```bash
make check-python        # Python质量检查
make test-python         # 运行Python测试
```

### TypeScript命令
```bash
make check-typescript    # TypeScript质量检查
make test-typescript     # 运行TypeScript测试
make build-typescript    # 构建TypeScript项目
```

## Git钩子

### 安装钩子
```bash
make hooks-install       # 安装 pre-commit、commit-msg 和 pre-push 检查钩子
```

### 分支命名
```bash
feature/user-auth        # 功能分支
bugfix/fix-login         # 错误修复
hotfix/security-patch    # 热修复
```

### 提交信息
```bash
feat: add user authentication
fix: resolve login timeout
docs: update API documentation
```

## 故障排除

### 常见问题
```bash
# 工具安装问题
make info                # 检查工具状态
make install-tools       # 重新安装工具

# 项目检测问题
make status              # 检查项目状态
make _debug              # 调试检测

# 钩子问题
make hooks-uninstall && make hooks-install

# 本地配置问题
rm .localci.toml         # 删除本地配置，使用默认配置
cp makefiles/localci.toml .localci.toml  # 重置本地配置
```
