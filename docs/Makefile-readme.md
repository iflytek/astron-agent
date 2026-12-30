# 🚀 Multi-Language CI/CD Toolchain

> **Unified development workflow for Python and TypeScript**

## Quick Start

### One-time Setup
```bash
make setup
```
Installs all language tools, configures Git hooks, and sets up branch strategy.

### Daily Commands
```bash
make check     # Quality checks
make test      # Run tests
make build     # Build projects
make push      # Safe push with pre-checks
make clean     # Clean build artifacts
```

### Project Status
```bash
make status    # Show project information
make info      # Show tool versions
```

## Local Development Configuration

For efficient local development, you can create a `.localci.toml` file in the root directory to override the default configuration:

### Create Local Configuration
```bash
# Copy the default configuration
cp makefiles/localci.toml .localci.toml

# Edit to enable only the modules you're working on
# Set enabled = true for active modules, false for others
```

### Example Local Configuration
```toml
[meta]
version = 1

[[python.apps]]
name = "core-agent"
dir = "core/agent"
enabled = true    # Only enable the module you're working on

[[python.apps]]
name = "core-memory"
dir = "core/memory/database"
enabled = false   # Disable other modules for faster execution

# ... other modules set to enabled = false
```

### Benefits
- **Faster execution**: Only processes enabled modules
- **Focused development**: Work on specific modules without interference
- **Easy switching**: Change `enabled` values to switch between modules

## Core Commands

### `make setup`
One-time environment setup. Installs tools, configures Git hooks, sets branch strategy.

### `make check` (alias: `make lint`)
Checks formatting and code quality for enabled modules. To apply formatting, run the formatter in the relevant module:
- `console/backend`: `uv run ruff format astron_console manage.py`
- `console/frontend`: `npm run format`
- Python core services: `isort --profile black .` and `black .`

### `make test`
Runs tests for enabled modules:
- `console/backend`: Django tests with a coverage report
- Python core services: `pytest`
- `console/frontend`: `npm run test:unit`

### `make build`
Builds all projects:
- Python: Install dependencies
- TypeScript: Vite `build`

### `make push`
Safe push with pre-checks:
- Runs `check` automatically
- Validates branch naming
- Pushes to remote repository

### `make clean`
Cleans build artifacts for all languages.

## Running Services

```bash
# Tenant (see core/tenant/README.md for credentials and MySQL settings)
cd core/tenant && uv run --locked python -m tenant

# Python Console
cd console/backend && uv run python manage.py runserver 127.0.0.1:8080

# Python services
cd core/memory/database && python main.py
cd core/agent && python main.py

# TypeScript frontend
cd console/frontend && npm run dev
```

## Additional Commands

### `make status`
Shows project information and active projects.

### `make info`
Displays tool versions and installation status.

### `make ci`
Complete CI pipeline: `check` + `test` + `build`.

### `make hooks`
Git hook management:
- `make hooks-install` - Install complete hooks
- `make hooks-uninstall` - Uninstall hooks

## Specialized Commands

### Python Commands
```bash
make check-python        # Python quality check
make test-python         # Run Python tests
```

### TypeScript Commands
```bash
make check-typescript    # TypeScript quality check
make test-typescript     # Run TypeScript tests
make build-typescript    # Build TypeScript project
```

## Git Hooks

### Install Hooks
```bash
make hooks-install       # Pre-commit, commit-msg and pre-push checks
```

### Branch Naming
```bash
feature/user-auth        # Feature branch
bugfix/fix-login         # Bug fix
hotfix/security-patch    # Hotfix
```

### Commit Messages
```bash
feat: add user authentication
fix: resolve login timeout
docs: update API documentation
```

## Troubleshooting

### Common Issues
```bash
# Tool installation problems
make info                # Check tool status
make install-tools       # Reinstall tools

# Project detection issues
make status              # Check project status
make _debug              # Debug detection

# Hook problems
make hooks-uninstall && make hooks-install

# Local configuration issues
rm .localci.toml         # Remove local config to use defaults
cp makefiles/localci.toml .localci.toml  # Reset local config
```