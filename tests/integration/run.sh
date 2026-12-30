#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

group=quick
if [[ $# -gt 0 && $1 != -* ]]; then
    group=$1
    shift
fi

projects=(console/backend core/workflow)
modules=()
add_group() {
    case "$1" in
        quick) modules+=(test_console_workflow_plugin) ;;
        agent|knowledge) projects+=("core/$1"); modules+=("test_$1") ;;
        link|rpa) projects+=("core/plugin/$1"); modules+=("test_$1") ;;
        database)
            for program in mysqld mysql; do
                command -v "$program" >/dev/null || {
                    printf 'Missing %s; the database suite requires MySQL 8 on PATH.\n' "$program" >&2
                    exit 1
                }
            done
            projects+=(core/memory/database)
            modules+=(test_database)
            ;;
        *) printf 'Usage: bash tests/integration/run.sh [quick|agent|knowledge|link|rpa|database|all] [Django test options]\n' >&2; exit 2 ;;
    esac
}
if [[ $group == all ]]; then
    for suite in quick agent knowledge link rpa database; do add_group "$suite"; done
else
    add_group "$group"
fi

# Services pin incompatible SDKs and HTTP clients. Never merge or edit their locks.
venvs="$PWD/tests/integration/.venv"
for project in "${projects[@]}"; do
    name=${project##*/}
    if [[ $name == backend ]]; then name=console; fi
    UV_PROJECT_ENVIRONMENT="$venvs/$name" uv sync --project "$project" --locked --python 3.11
done

# Do not inherit deployment settings, credentials or proxies from the developer's shell.
exec env -i PATH="$PATH" PYTHONPATH=tests/integration \
    "$venvs/console/bin/python" console/backend/manage.py test \
    "${modules[@]}" --settings=astron_console.settings_test --noinput "$@"
