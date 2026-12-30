import json

from django.db import migrations


def install(apps, schema_editor):
    rows = apps.get_model("resources", "ConfigInfo").objects.using(schema_editor.connection.alias)
    for kind, title, input_name, file_type in (
        ("image-generation", "图像生成", "prompt", "image"),
        ("speech-generation", "语音合成", "text", "audio"),
    ):
        template = {
            "idType": kind,
            "nodeType": "基础",
            "aliasName": title,
            "description": "使用已绑定的模型" + title,
            "data": {
                "nodeMeta": {"nodeType": "基础", "aliasName": title},
                "nodeParam": {"modelId": None},
                "inputs": [
                    {
                        "id": "",
                        "name": input_name,
                        "required": True,
                        "schema": {"type": "string", "value": {"type": "ref", "content": {}}},
                    }
                ],
                "outputs": [
                    {"id": "", "name": "file", "fileType": file_type, "schema": {"type": "object"}}
                ],
                "references": [],
                "allowInputReference": True,
                "allowOutputReference": True,
            },
        }
        rows.get_or_create(
            category="WORKFLOW_NODE_TEMPLATE",
            code=kind,
            defaults={
                "name": "基础节点",
                "is_valid": 1,
                "value": json.dumps(template, ensure_ascii=False),
            },
        )


def remove(apps, schema_editor):
    apps.get_model("resources", "ConfigInfo").objects.using(schema_editor.connection.alias).filter(
        category="WORKFLOW_NODE_TEMPLATE", code__in=["image-generation", "speech-generation"]
    ).delete()


class Migration(migrations.Migration):
    dependencies = [("workflows", "0011_workflow_authoring")]
    operations = [migrations.RunPython(install, remove)]
