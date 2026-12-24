"""Downlink PRS: a PDU of the ``fapi`` section to resource elements (TS 38.211 §7.4.1.7)."""

from __future__ import annotations

from typing import Any

from .sequences import db_to_amplitude, qpsk_sequence
from .slot import SlotContext

#: Table 7.4.1.7.3-1: k' by comb size and symbol of the resource.
K_PRIME = {
    2: (0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1),
    4: (0, 2, 1, 3, 0, 2, 1, 3, 0, 2, 1, 3),
    6: (0, 3, 1, 4, 2, 5, 0, 3, 1, 4, 2, 5),
    12: (0, 6, 3, 9, 1, 7, 4, 10, 2, 8, 5, 11),
}
#: The {L_PRS, K_comb} pairs of §7.4.1.7.3.
SIZES = {(2, 2), (4, 2), (6, 2), (12, 2), (4, 4), (12, 4), (6, 6), (12, 6), (12, 12)}


def map_prs(ctx: SlotContext, pdu: dict[str, Any]) -> None:
    """a_{k,l} = β r(m) at k = m K_comb + ((k_offset + k') mod K_comb), on port 5000."""
    comb, length, l_start = int(pdu["CombSize"]), int(pdu["NrOfSymbols"]), int(pdu["StartSymbolIndex"])
    if (length, comb) not in SIZES:
        raise ValueError(f"No PRS has {length} symbols and comb size {comb}.")
    n_id, beta = int(pdu["SequenceId"]), db_to_amplitude(float(pdu["powerControlOffsetSSDb"]))
    start = ctx.first_crb + int(pdu["StartRB"])
    end = start + int(pdu["NrOfRBs"])
    for l in range(l_start, l_start + length):
        if pdu["symbPos"][l] == "0":  # used by an SS/PBCH block of the cell
            continue
        c_init = (
            2**22 * (n_id // 1024)
            + 2**10 * (ctx.nof_symbols * ctx.slot + l + 1) * (2 * (n_id % 1024) + 1)
            + n_id % 1024
        ) % 2**31
        r = qpsk_sequence(c_init, 12 * end // comb)
        shift = (int(pdu["CombOffset"]) + K_PRIME[comb][l - l_start]) % comb
        # k = 0 is Point A, which the contract makes that of the carrier.
        for m in range(len(r)):
            block, k = divmod(m * comb + shift, 12)
            if start <= block < end:
                ctx.put(0, l, block, k, beta * r[m], "PRS")
