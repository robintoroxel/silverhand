"""python -m silverhand check <rules repo | rules folder | rule file> ..."""

import sys

from .rules import main

sys.exit(main())
