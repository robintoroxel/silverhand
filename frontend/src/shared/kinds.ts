// Countermeasure kinds the ETL library knows, with a line of help each.

export const KINDS = ["quarantine", "drop", "dedupe", "set_null", "clip", "impute", "scale", "map_values", "flag"] as const;

export const KIND_HELP: Record<string, string> = {
  quarantine: "Move matching rows to <table>__quarantine",
  drop: "Remove matching rows",
  dedupe: "Deduplicate matching rows on key columns",
  set_null: "Set columns to NULL in matching rows",
  clip: "Clip a column to [lo, hi]",
  impute: "Replace values with a constant (e.g. reference median); only_null limits it to NULLs",
  scale: "value · factor + offset (unit fixes, sign flips, °F → °C)",
  map_values: "Remap categorical values",
  flag: "Keep the row, add the flag to _sh_flags",
};

