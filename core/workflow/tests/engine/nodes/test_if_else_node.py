import asyncio
from unittest.mock import Mock

import pytest

from workflow.engine.entities.variable_pool import VariablePool
from workflow.engine.nodes.if_else.if_else_node import IFElseNode
from workflow.extensions.otlp.trace.span import Span


@pytest.mark.parametrize(
    "operator, actual, threshold, matches",
    [
        ("eq", 2, 2.5, False),
        ("ne", 2, 2.5, True),
        ("lt", 2, 2.5, True),
        ("ge", 2, 2.5, False),
        ("gt", -2, -2.5, True),
        ("le", -2, -2.5, False),
        ("lt", 2, "2.5", True),
        ("ge", 2, "2", True),
        ("lt", 9007199254740992, "9007199254740993", True),
        ("le", 2.5, 2.5, True),
    ],
)
def test_numeric_branch_selection(
    operator: str, actual: int | float, threshold: int | float | str, matches: bool
) -> None:
    node = IFElseNode(
        node_id="if-else::test",
        input_identifier=[{"0": "value", "1": "threshold"}],
        output_identifier=[],
        cases=[
            {
                "id": "branch_one_of::match",
                "level": 1,
                "logicalOperator": "and",
                "conditions": [
                    {
                        "leftVarIndex": "0",
                        "rightVarIndex": "1",
                        "compareOperator": operator,
                    }
                ],
            },
            {
                "id": "branch_one_of::default",
                "level": 999,
                "logicalOperator": "and",
                "conditions": [],
            },
        ],
    )
    pool = Mock(spec=VariablePool)
    pool.get_variable_first.side_effect = [actual, threshold]

    result = asyncio.run(node.async_execute(variable_pool=pool, span=Span()))

    assert result.edge_source_handle == node.cases[0 if matches else 1].id
