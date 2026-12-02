import json

from django.db import migrations


def populate_current_versions(apps, schema_editor):
    using = schema_editor.connection.alias
    Agent = apps.get_model("agents", "Agent")
    AgentState = apps.get_model("agents", "AgentState")
    AgentVersion = apps.get_model("agents", "AgentVersion")
    Workflow = apps.get_model("workflows", "Workflow")
    WorkflowVersion = apps.get_model("workflows", "WorkflowVersion")
    Publication = apps.get_model("publishing", "Publication")
    PublicationCandidate = apps.get_model("publishing", "PublicationCandidate")

    for agent in Agent.objects.using(using).filter(version=1, is_delete=0).iterator():
        state, _ = AgentState.objects.using(using).get_or_create(agent_id=agent.pk)
        versions = AgentVersion.objects.using(using).filter(agent_id=agent.pk)
        version_id = state.published_version_id
        if version_id is None or not versions.filter(pk=version_id).exists():
            version_id = versions.order_by("-id").values_list("id", flat=True).first()
        if version_id is not None:
            AgentState.objects.using(using).filter(pk=state.pk).update(
                current_version_id=version_id
            )

    for workflow in Workflow.objects.using(using).filter(deleted=False).iterator():
        version_id = (
            WorkflowVersion.objects.using(using)
            .filter(flow_id=workflow.flow_id, deleted=1, is_deleted=0)
            .order_by("-id")
            .values_list("id", flat=True)
            .first()
        )
        if version_id is not None:
            Workflow.objects.using(using).filter(pk=workflow.pk).update(
                current_version_id=version_id
            )

    # Keep publication IDs and historic run grants. The newest live release wins.
    active = list(
        Publication.objects.using(using)
        .filter(active=True)
        .select_related("candidate")
        .order_by("-update_time", "-id")
    )
    current = {}
    aliases = {}
    for publication in active:
        candidate = publication.candidate
        key = (candidate.resource_kind, candidate.resource_id)
        if key not in current:
            current[key] = candidate
            if candidate.resource_kind == "workflow":
                Workflow.objects.using(using).filter(flow_id=candidate.resource_id).update(
                    current_version_id=candidate.version_id,
                    published_data=json.dumps(candidate.definition["graph"], ensure_ascii=False),
                    status=1,
                )
            else:
                AgentState.objects.using(using).update_or_create(
                    agent_id=candidate.bot_id,
                    defaults={
                        "current_version_id": candidate.version_id,
                        "published_version_id": candidate.version_id,
                    },
                )
        selected = current[key]
        if selected.bot_id != publication.bot_id:
            # Existing candidate validation and suspended runs still need their original bot ID.
            alias_key = (key, publication.bot_id)
            if alias_key not in aliases:
                aliases[alias_key] = PublicationCandidate.objects.using(using).create(
                    bot_id=publication.bot_id,
                    resource_kind=selected.resource_kind,
                    resource_id=selected.resource_id,
                    version_id=selected.version_id,
                    definition=selected.definition,
                    owner_uid=selected.owner_uid,
                    space_id=selected.space_id,
                    created_by=selected.created_by,
                    create_time=selected.create_time,
                )
            selected = aliases[alias_key]
        if selected.pk != candidate.pk:
            Publication.objects.using(using).filter(pk=publication.pk).update(
                candidate_id=selected.pk
            )
        if publication.channel == "API" and publication.target_id:
            Publication.objects.using(using).get_or_create(
                bot_id=publication.bot_id,
                channel="API",
                target_id="",
                defaults={
                    "candidate_id": selected.pk,
                    "active": True,
                    "update_time": publication.update_time,
                },
            )


class Migration(migrations.Migration):
    dependencies = [
        ("agents", "0006_agentstate_current_version_id"),
        ("workflows", "0010_workflow_current_version_id"),
        ("publishing", "0005_widen_retained_columns"),
    ]

    operations = [migrations.RunPython(populate_current_versions, migrations.RunPython.noop)]
