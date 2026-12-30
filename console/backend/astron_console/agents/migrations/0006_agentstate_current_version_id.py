from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [("agents", "0005_agent_run_steering")]

    operations = [
        migrations.AddField(
            model_name="agentstate",
            name="current_version_id",
            field=models.BigIntegerField(null=True),
        ),
    ]
