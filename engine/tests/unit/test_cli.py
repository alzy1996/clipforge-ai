import pytest

from clipforge_engine.cli import parse_verdict_line
from clipforge_engine.errors import EngineError
from clipforge_engine.util import fmt_mmss


@pytest.mark.parametrize("line,expect", [
    ("KEEP 1 2 4 7 · DELETE 3 5 6 8 9 10",
     {1: "KEEP", 2: "KEEP", 4: "KEEP", 7: "KEEP", 3: "DELETE", 5: "DELETE", 6: "DELETE", 8: "DELETE",
      9: "DELETE", 10: "DELETE"}),
    ("keep: 1,2  delete: 3", {1: "KEEP", 2: "KEEP", 3: "DELETE"}),
    ("DELETE 10", {10: "DELETE"}),
])
def test_parse_verdict_line(line, expect):
    assert parse_verdict_line(line) == expect


def test_verdict_line_conflicts_and_empty():
    with pytest.raises(EngineError):
        parse_verdict_line("KEEP 1 2 · DELETE 2")
    with pytest.raises(EngineError):
        parse_verdict_line("looks good")


@pytest.mark.parametrize("t,s", [(626.1, "10m26s"), (5, "0m05s"), (3725, "1h02m05s"), (-3, "0m00s")])
def test_fmt_mmss(t, s):
    assert fmt_mmss(t) == s
