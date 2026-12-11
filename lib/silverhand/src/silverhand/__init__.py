"""silverhand: apply deployed anomaly countermeasures inside silver ETL jobs.

    import silverhand as sh

    ctx = sh.connect("data/control.sqlite")
    df_clean, report = ctx.apply(df, table="orders")
"""

from .apply import KINDS, Countermeasure, Report, apply_countermeasures
from .control import STATUSES, TRANSITIONS, Context, Control, TransitionError, connect
from .predicate import describe, mask, to_sql

__all__ = [
    "KINDS",
    "STATUSES",
    "TRANSITIONS",
    "Context",
    "Control",
    "Countermeasure",
    "Report",
    "TransitionError",
    "apply_countermeasures",
    "connect",
    "describe",
    "mask",
    "to_sql",
]
