"""silverhand: apply deployed anomaly countermeasures inside silver ETL jobs.

    import silverhand as sh

    rules = sh.load_rules("path/to/rules-repo", dataset="warehouse")   # rule files, reviewed as pull requests
    df_clean, report = rules.apply(df, table="orders")

    ctx = sh.connect("data/control.sqlite")                            # the older control schema
    df_clean, report = ctx.apply(df, table="orders")
"""

from .apply import KINDS, Countermeasure, Report, apply_countermeasures
from .control import STATUSES, TRANSITIONS, Context, Control, TransitionError, connect
from .predicate import describe, mask, to_sql
from .rules import Rule, RuleError, RuleSet, load_rules

__all__ = [
    "KINDS",
    "STATUSES",
    "TRANSITIONS",
    "Context",
    "Control",
    "Countermeasure",
    "Report",
    "Rule",
    "RuleError",
    "RuleSet",
    "TransitionError",
    "apply_countermeasures",
    "connect",
    "describe",
    "load_rules",
    "mask",
    "to_sql",
]
