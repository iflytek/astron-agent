import json
import logging
from urllib.parse import urlsplit

from django.core.exceptions import ValidationError
from django.db import connection, transaction
from django.http import Http404
from django.utils import timezone
from django.views.decorators.cache import never_cache

from astron_console.http import api_endpoint

from . import clients
from .common import (
    http_url,
    listing,
    number,
    owned,
    page,
    parsed,
    scope_for,
    serialize,
    text,
    upstream_errors,
)
from .model_trials import capabilities
from .models import (
    CustomCategory,
    CustomCategoryRelation,
    Model,
    ModelCategory,
    ModelCategoryRelation,
    OfficialModel,
)

logger = logging.getLogger(__name__)
WRITE = "ModelController_validateModel_POST"
READ = "ModelController_list_POST"


def model_data(row):
    data = serialize(row, exclude=("api_key", "capability_evidence"))
    data.update(
        apiKey="********" if row.api_key else "",
        apiKeyMasked=bool(row.api_key),
        capabilities=capabilities(row),
        icon=row.image_url or "",
        llmSource=0,
        modelId=row.id,
        enabled=bool(row.enable),
        tag=parsed(row.tag, []),
        categoryTree=category_tree(row.id),
        userName=row.uid,
    )
    return data


def official_data(row):
    data = serialize(row)
    data.update(
        llmSource=1,
        modelId=row.id,
        enabled=row.shelf_status == 0,
        apiKey="",
        icon=row.user_avatar or "",
        tag=[],
        categoryTree=category_tree(row.id),
        status=1,
        operation="chat",
        capabilities=capabilities(row),
    )
    return data


def category_tree(model_id=None):
    query = ModelCategory.objects.filter(is_delete=0).order_by("sort_order", "id")
    selected = (
        set(
            ModelCategoryRelation.objects.filter(model_id=model_id).values_list(
                "category_id", flat=True
            )
        )
        if model_id
        else None
    )
    rows = list(query)
    if selected is not None:
        parents = {r.id: r.pid for r in rows}
        for pk in list(selected):
            seen = set()
            while pk in parents and pk not in seen:
                seen.add(pk)
                pk = parents[pk]
                selected.add(pk)
        rows = [r for r in rows if r.id in selected]
    nodes = {
        r.id: {
            "id": r.id,
            "key": r.key,
            "name": r.name,
            "sortOrder": r.sort_order,
            "source": "SYSTEM",
            "children": [],
        }
        for r in rows
    }
    roots = []
    for row in rows:
        (nodes[row.pid]["children"] if row.pid in nodes else roots).append(nodes[row.id])
    if model_id:
        customs = CustomCategory.objects.filter(
            id__in=CustomCategoryRelation.objects.filter(model_id=model_id).values("custom_id"),
            is_delete=0,
        )
        for row in customs:
            node = {
                "id": row.id,
                "key": row.key,
                "name": row.name,
                "source": "USER",
                "children": [],
            }
            (nodes[row.pid]["children"] if row.pid in nodes else roots).append(node)
    return roots


def bind_categories(model, payload):
    if "modelCategoryReq" not in payload:
        return
    config = payload["modelCategoryReq"]
    if not isinstance(config, dict):
        raise ValidationError("分类格式无效")
    ids = []
    for key in ("categorySystemIds", "sceneSystemIds"):
        items = config.get(key, []) or []
        if not isinstance(items, list):
            raise ValidationError("分类格式无效")
        ids.extend(number(item) for item in items)
    for key in ("languageSystemId", "contextLengthSystemId"):
        if config.get(key):
            ids.append(number(config[key]))
    if ModelCategory.objects.filter(pk__in=set(ids), is_delete=0).count() != len(set(ids)):
        raise ValidationError("分类不存在")
    ModelCategoryRelation.objects.filter(model_id=model.id).delete()
    ModelCategoryRelation.objects.bulk_create(
        [ModelCategoryRelation(model_id=model.id, category_id=pk) for pk in set(ids)]
    )
    CustomCategoryRelation.objects.filter(model_id=model.id).delete()
    for key, category in [("categoryCustom", "modelCategory"), ("sceneCustom", "modelScenario")]:
        item = config.get(key)
        if not item:
            continue
        name = text(item, "customName", required=True, limit=255)
        custom = CustomCategory.objects.filter(
            owner_uid=model.uid, key=category, name=name, is_delete=0
        ).first()
        if custom is None:
            custom = CustomCategory.objects.create(
                owner_uid=model.uid, key=category, name=name, pid=item.get("pid")
            )
        CustomCategoryRelation.objects.create(model_id=model.id, custom_id=custom.id)


@api_endpoint(["GET"])
def categories(request):
    scope_for(request, READ)
    return category_tree()


@api_endpoint(["POST"])
def model_list(request):
    scope = scope_for(request, READ)
    payload = request.payload
    if payload.get("type") == 1:
        query = OfficialModel.objects.filter(is_delete=0)
        if payload.get("name"):
            query = query.filter(name__icontains=text(payload, "name"))
        return page(query.order_by("-id"), payload, official_data)
    model_filter = payload.get("filter", 0)
    if type(model_filter) is not int or model_filter not in (0, 1):
        raise ValidationError("模型筛选类型无效")
    query = listing(Model.objects.filter(is_deleted=False), scope, payload)
    if payload.get("operation"):
        query = query.filter(operation=payload["operation"])
    if model_filter == 1:
        query = query.filter(type=1)
    return page(query, payload, model_data)


@api_endpoint(["GET"])
def detail(request):
    if request.GET.get("llmSource") == "1":
        scope_for(request, READ)
        row = OfficialModel.objects.filter(
            id=number(request.GET.get("modelId")), is_delete=0
        ).first()
        if not row:
            raise Http404
        return official_data(row)
    row, _ = owned(request, Model, request.GET.get("modelId"), READ)
    return model_data(row)


@never_cache
@api_endpoint(["POST"])
def reveal_credential(request, pk):
    row, scope = owned(request, Model, pk, WRITE)
    if row.type != 1 or not row.api_key:
        raise Http404
    logger.info("Model credential viewed id=%s uid=%s space=%s", row.pk, scope.uid, scope.space_id)
    return {"value": row.api_key}


def populate(row, payload):
    row.domain = text(payload, "domain", required=True, limit=100)
    row.name = text(payload, "modelName", limit=255) or row.domain
    row.desc = text(payload, "description", limit=1024)
    row.image_url = text(payload, "icon", limit=255)
    row.color = text(payload, "color", limit=100)
    row.tag = json.dumps(payload.get("tag", []), ensure_ascii=False)
    row.config = json.dumps(payload.get("config", []), ensure_ascii=False)
    for field, key in [("is_think", "isThink"), ("multi_mode", "multiMode")]:
        if key not in payload:
            continue
        value = payload[key]
        if not isinstance(value, bool):
            raise ValidationError(f"{key}必须是布尔值")
        setattr(row, field, value)
    row.update_time = timezone.now()
    row.full_clean(exclude=["api_key"], validate_unique=False)


def endpoint_origin(url):
    try:
        parts = urlsplit(http_url(url))
        port = parts.port
    except ValueError as exc:
        raise ValidationError("模型地址或端口无效") from exc
    if parts.query:
        raise ValidationError("模型接口地址不能包含查询参数")
    if port is None:
        port = 443 if parts.scheme == "https" else 80
    return parts.scheme, parts.hostname, port


def model_credential(row, payload, provider, endpoint):
    mode = payload.get("authMode", row.auth_mode)
    if mode == "none":
        if provider != "openai":
            raise ValidationError("无需鉴权仅适用于 OpenAI 兼容协议")
        if payload.get("apiKey") not in (None, ""):
            raise ValidationError("无需鉴权时请移除 API Key")
        return mode, ""
    if mode != "api_key":
        raise ValidationError("模型鉴权方式无效")
    if row.pk and payload.get("apiKeyMasked") is False:
        if (
            not row.api_key
            or not row.url
            or clients.normalize_provider(row.provider) != provider
            or endpoint_origin(row.url) != endpoint_origin(endpoint)
        ):
            raise ValidationError("请为当前服务填写 API Key")
        return mode, row.api_key
    key = text(payload, "apiKey", required=True)
    if key == "********":
        raise ValidationError("请填写有效的 API Key")
    return mode, key


@api_endpoint(["POST"])
@upstream_errors
def save_model(request):
    payload = request.payload
    if payload.get("id"):
        row, scope = owned(request, Model, payload["id"], WRITE)
    else:
        scope = scope_for(request, WRITE)
        row = Model(uid=scope.uid, space_id=scope.space_id, type=1, enable=True, status=1)
    previous = (row.url, row.domain, row.api_key, row.auth_mode, row.provider)
    populate(row, payload)
    provider = clients.normalize_provider(payload.get("provider"))
    endpoint = text(payload, "endpoint", required=True)
    endpoint_origin(endpoint)
    row.auth_mode, row.api_key = model_credential(row, payload, provider, endpoint)
    operation = payload.get("operation", row.operation)
    if operation not in ("chat", "image", "speech"):
        raise ValidationError("请选择有效的模型用途")
    if row.pk and row.operation != operation:
        raise ValidationError("模型用途不可更改，请新增模型")
    row.operation = operation
    if operation == "chat":
        row.url = clients.chat_endpoint(provider, endpoint, row.domain)
    else:
        from .generation import generation_base

        if provider != "openai":
            raise ValidationError("图像生成和语音合成需要 OpenAI 兼容协议")
        row.url = generation_base(endpoint, operation)
    row.provider = provider
    if previous != (row.url, row.domain, row.api_key, row.auth_mode, provider):
        row.verified_at = None
        row.capability_evidence = {}
    with transaction.atomic():
        row.save()
        bind_categories(row, payload)
    logger.info("Saved model id=%s uid=%s space=%s", row.pk, scope.uid, scope.space_id)
    return model_data(row)


def _java_llm_id(pk):
    # Preserve the identifier already persisted by java.util.Random(seed).nextLong().
    state = (pk ^ 0x5DEECE66D) & ((1 << 48) - 1)
    values = []
    for _ in range(2):
        state = (state * 0x5DEECE66D + 0xB) & ((1 << 48) - 1)
        value = state >> 16
        values.append(value if value < (1 << 31) else value - (1 << 32))
    value = (values[0] << 32) + values[1]
    return 100000000 + abs(value) % 900000000


def ensure_unreferenced(row):
    from astron_console.agents.models import Agent, AgentState, AgentVersion
    from astron_console.workflows.models import Workflow, WorkflowVersion

    tables = connection.introspection.table_names()
    if "chat_bot_base" in tables:
        agents = Agent.objects.filter(is_delete=0, version=1)
        if agents.filter(model_id=row.pk).exists():
            raise ValidationError("模型仍被 Agent 引用，无法删除")
        if (
            "console_agent_version" in tables
            and AgentVersion.objects.filter(
                agent_id__in=agents.values("pk"), definition__modelId__in=[row.pk, str(row.pk)]
            ).exists()
        ):
            raise ValidationError("模型仍被 Agent 版本引用，无法删除")
        for table, entity, field in [
            ("console_agent_state", AgentState, "config"),
            ("console_agent_version", AgentVersion, "definition"),
        ]:
            if table in tables and row.operation in ("speech", "image"):
                lookup = f"{field}__generationModels__{row.operation}__in"
                if entity.objects.filter(
                    agent_id__in=Agent.objects.filter(is_delete=0).values("pk"),
                    **{lookup: [row.pk, str(row.pk)]},
                ).exists():
                    raise ValidationError("模型仍被 Agent 的生成能力引用，无法删除")
    if "workflow" in tables:
        refs = {str(value) for value in (row.id, _java_llm_id(row.id), (row.id + 123456) ^ 654321)}

        def references(value):
            if isinstance(value, dict):
                return any(
                    (key in {"modelId", "llmId"} and str(item) in refs) or references(item)
                    for key, item in value.items()
                )
            if isinstance(value, list):
                return any(references(item) for item in value)
            return False

        for item in (
            Workflow.objects.filter(deleted=False)
            .only("flow_id", "data", "published_data")
            .iterator()
        ):
            if references(parsed(item.data)) or references(parsed(item.published_data)):
                raise ValidationError("模型仍被工作流引用，无法删除")
            # Versions remain executable after the editable draft changes. Match each
            # retained flow ID as a value, avoiding cross-table collation assumptions.
            if "workflow_version" in tables and item.flow_id:
                versions = (
                    WorkflowVersion.objects.filter(flow_id=item.flow_id, is_deleted=0)
                    .exclude(deleted=2)
                    .values_list("data", flat=True)
                    .iterator()
                )
                if any(references(parsed(data)) for data in versions):
                    raise ValidationError("模型仍被工作流版本引用，无法删除")
    if "bot_model_bind" in tables:
        with connection.cursor() as cursor:
            cursor.execute("SELECT 1 FROM bot_model_bind WHERE domain = %s LIMIT 1", [row.domain])
            if cursor.fetchone():
                raise ValidationError("模型仍被 Agent 引用，无法删除")
    if "bot_model_config" in tables:
        with connection.cursor() as cursor:
            cursor.execute("SELECT model_config FROM bot_model_config")
            configs = cursor.fetchall()

        def contains_domain(value):
            if isinstance(value, dict):
                return value.get("domain") == row.domain or any(
                    contains_domain(v) for v in value.values()
                )
            if isinstance(value, list):
                return any(contains_domain(v) for v in value)
            return False

        if any(contains_domain(parsed(config[0])) for config in configs):
            raise ValidationError("模型仍被 Agent 引用，无法删除")


@api_endpoint(["DELETE"])
def delete(request):
    row, _ = owned(request, Model, request.GET.get("modelId"), "ModelController_validateModel_GET")
    ensure_unreferenced(row)
    row.is_deleted = True
    row.update_time = timezone.now()
    row.save(update_fields=["is_deleted", "update_time"])
    return True


@api_endpoint(["PUT"])
def toggle(request, option):
    row, _ = owned(request, Model, request.GET.get("modelId"), "ModelController_switchModel_GET")
    row.enable = option == "enable"
    row.update_time = timezone.now()
    row.save(update_fields=["enable", "update_time"])
    return True
