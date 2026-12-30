from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [("workflows", "0009_sandbox_directory")]

    operations = [
        migrations.AddField(
            model_name="workflow",
            name="current_version_id",
            field=models.BigIntegerField(null=True),
        ),
    ]
