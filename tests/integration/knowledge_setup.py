"""Keep Workflow platform-account lookup local to the test process."""

from workflow.engine.nodes.knowledge import platform_account_config


def setup():
    # A cached empty account prevents a MySQL fallback. Knowledge uses its own env.
    platform_account_config._REDIS_CLIENT = {
        platform_account_config.KNOWLEDGE_PLATFORM_CACHE_KEY: "{}"
    }
