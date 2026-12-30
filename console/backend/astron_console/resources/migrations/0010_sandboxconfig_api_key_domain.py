from django.db import migrations, models


def bind_existing_keys(apps, schema_editor):
    """Bind keys saved before endpoints were configurable to the only endpoint they were used with.

    The current E2B_DOMAIN is ignored on purpose. A row that already has its own domain does not
    say which endpoint its key was entered for: it stays unbound and needs a fresh key.
    """
    rows = apps.get_model("resources", "SandboxConfig").objects.using(
        schema_editor.connection.alias
    )
    rows.filter(domain="", api_key__gt="").update(api_key_domain="e2b.app")


class Migration(migrations.Migration):
    dependencies = [
        ("resources", "0009_sandboxconfig_domain"),
    ]

    operations = [
        migrations.AddField(
            model_name="sandboxconfig",
            name="api_key_domain",
            field=models.CharField(blank=True, default="", max_length=255),
        ),
        migrations.RunPython(bind_existing_keys, migrations.RunPython.noop),
    ]
