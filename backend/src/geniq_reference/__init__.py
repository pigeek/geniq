"""geniq's own reference: a slot of 5G NR, written from the specifications.

Plain and slow on purpose. Every function sits next to the clause it implements,
so it can be checked by reading the two side by side. It exists to answer what
ocudu cannot: whether a signal ocudu does not support is right, and whether ocudu
is where it does.

It shares no code with ocudu, the backend or the Rust crates, and is not derived
from them (principle 3 of ``docs/development.md``);
``tests/test_reference.py`` enforces the first part. Its input is the ``fapi``
section as ``docs/design/fapi-projection.md`` defines it.
"""

from .slot import SlotContext, UnsupportedPdu, generate_slot, generate_uplink_slot

__all__ = ["SlotContext", "UnsupportedPdu", "generate_slot", "generate_uplink_slot"]
