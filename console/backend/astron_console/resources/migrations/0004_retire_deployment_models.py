"""Remove only the retired deployment records and their unambiguous associations."""

import logging

from django.db import migrations
from django.db.models import Count

logger = logging.getLogger(__name__)


def retire_deployments(apps, schema_editor):
    alias = schema_editor.connection.alias
    models = apps.get_model("resources", "Model").objects.using(alias)
    official = apps.get_model("resources", "OfficialModel").objects.using(alias)
    retired = models.filter(type=2)
    counts = list(retired.values("space_id").annotate(count=Count("id")))
    # Category links have no model source. Retain ambiguous links even if the
    # matching official row is currently hidden or soft-deleted.
    exclusive_ids = retired.exclude(pk__in=official.values("pk")).values("pk")
    for name in ("ModelCategoryRelation", "CustomCategoryRelation"):
        relation = apps.get_model("resources", name)
        relation.objects.using(alias).filter(model_id__in=exclusive_ids).delete()
    retired.delete()
    for group in counts:
        logger.info("Retired model records space=%s count=%s", group["space_id"], group["count"])
    for name in ("SpacePermission", "EnterprisePermission"):
        permission = apps.get_model("spaces", name)
        permission.objects.using(alias).filter(
            permission_key__in=(
                "ModelController_localModelList_GET",
                "ModelController_localModel_POST",
            )
        ).delete()


class Migration(migrations.Migration):
    dependencies = [
        ("resources", "0003_resource_configuration"),
        ("spaces", "0002_groupvisibility"),
    ]
    operations = [migrations.RunPython(retire_deployments)]
