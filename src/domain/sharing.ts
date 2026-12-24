// Several devices on the same resource blocks (MU-MIMO).
//
// Two PDSCHs or two PUSCHs may use the same resource elements when the devices
// can be told apart: each is sent from transmit ports of its own, and has DM-RS
// ports of its own. What the two have to agree on is in TS 38.214 §5.1.6.2.

import { cdmGroupsOf, pdschDmrs } from "./dmrs";
import { puschAntennaPorts, puschDmrs, puschLowPaprDmrs } from "./pusch";
import { mbsService, rntiType } from "./mbs";
import { configured } from "./scrambling";
import type { ChannelAllocation } from "./types";

export interface SharedGrant {
  a: ChannelAllocation;
  /** Common resource blocks it has while both are on the air. */
  crbs: Set<number>;
  dmrsSymbols: number[];
  /** The DCI format it is scheduled by. After 1_0, 4_0 and 4_1 a device takes itself to be alone. */
  format?: string;
}

export interface SharingProblem {
  severity: "error" | "warning";
  field: string;
  message: string;
}

const isPusch = (a: ChannelAllocation) => a.type === "PUSCH";
const dmrsOf = (a: ChannelAllocation) => (isPusch(a) ? puschDmrs(a.params) : pdschDmrs(a.params));

/** Transmit ports, by number. */
export function txPorts(a: ChannelAllocation): number[] {
  const count = isPusch(a) ? puschAntennaPorts(a.params) : Number(a.params.numLayers ?? 1);
  return Array.from({ length: count }, (_, i) => Number(a.params.firstTxPort ?? 0) + i);
}

/**
 * Rows after which a device may take all other ports to be unused, for one codeword (TS 38.214 §5.1.6.2).
 * The values of -1 and -2 are the same as far as -1 goes, and those of -3 and -4 as well.
 */
const ALONE: Record<1 | 2, number[]> = { 1: [2, 9, 10, 11, 30], 2: [2, 10, 23] };

/** What the DM-RS sequence of a port follows from. */
function sequence(a: ChannelAllocation, port: number, pci: number): string {
  const p = a.params;
  const lowPapr = isPusch(a) ? puschLowPaprDmrs(p) : Boolean(p.lowPaprDmrs);
  if (p.transformPrecoding && !lowPapr) return `transformed ${configured(p.nPuschIdentity, pci)}`;
  // With low PAPR, CDM group 1 swaps n_SCID and group 2 has a seed of its own (TS 38.211 §7.4.1.1.1).
  const [group] = lowPapr && !p.transformPrecoding ? cdmGroupsOf(dmrsOf(a).type, [port]) : [0];
  const scid = group === 1 ? 1 - Number(p.nSCID ?? 0) : Number(p.nSCID ?? 0);
  const kind = p.transformPrecoding ? "type 2" : group === 2 ? "group 2" : "";
  return `${kind} ${configured(scid === 1 ? p.dmrsScramblingId1 : p.dmrsScramblingId0, pci)} ${scid}`;
}

/** What is wrong with two grants of one link that have resource elements in common. */
export function sharingProblems(x: SharedGrant, y: SharedGrant, pci: number): SharingProblem[] {
  const [type, uplink] = [x.a.type, isPusch(x.a)];
  const both = (n: string | number) => `Two ${type}s on the same resource blocks ${n}`;
  const same = txPorts(x.a).filter((port) => txPorts(y.a).includes(port));
  if (same.length) {
    return [{
      severity: "error",
      field: "firstTxPort",
      message:
        `${type} overlaps ${y.a.type} in this slot — both claim the same resource elements of transmit port ${same.join(", ")}. ` +
        "To serve two devices there (MU-MIMO), give one of them other transmit ports and other DMRS ports.",
    }];
  }

  const out: SharingProblem[] = [];
  const error = (field: string, message: string) => out.push({ severity: "error", field, message });
  const warning = (field: string, message: string) => out.push({ severity: "warning", field, message });
  if (Number(x.a.params.rnti ?? 1) === Number(y.a.params.rnti ?? 1)) {
    error("RNTI", `${both("have to be for different devices")}: one is not expected to ${uplink ? "send" : "receive"} two at a time (TS 38.214 §${uplink ? "6.1" : "5.1"}).`);
  }

  const [dx, dy] = [dmrsOf(x.a), dmrsOf(y.a)];
  if (!uplink) {
    for (const [one, dmrs] of [[x, dx], [y, dy]] as const) {
      const who = `The device with RNTI ${Number(one.a.params.rnti ?? 1)}`;
      const many = mbsService(one.a.params) !== null;
      const format = many || rntiType(one.a.params) === "C-RNTI" ? (one.format ?? "1_1") : "1_0";
      if (["1_0", "4_0", "4_1"].includes(format)) {
        const instead = format === "4_0" ? "" : ` Schedule it with format ${many ? "4_2" : "1_1"}.`;
        error("dmrsPorts", `${who} may take itself to be alone on these blocks, as its PDSCH comes from DCI format ${format} (TS 38.214 §5.1.6.2).${instead}`);
      } else if (dmrs.ports.length > 4 || (dmrs.row && ALONE[dmrs.type].includes(dmrs.row.value))) {
        error("dmrsPorts", `${who} may take all DMRS ports but its own to be unused (TS 38.214 §5.1.6.2: ${dmrs.ports.length > 4 ? "two codewords" : `antenna port row ${dmrs.row!.value}`}). Choose a row with other ports or more CDM groups without data.`);
      }
    }
  }

  const differs =
    dx.type !== dy.type ? "type" : dx.frontLoad !== dy.frontLoad ? "number of front-loaded symbols" : x.dmrsSymbols.join() !== y.dmrsSymbols.join() ? "symbols" : null;
  if (differs) {
    const message = `${both(`need the same DMRS ${differs}`)}`;
    if (uplink) warning("dmrsType", `${message}, or the DMRS of one meets data of the other.`);
    else error("dmrsType", `${message}: a device is not expected to handle anything else (TS 38.214 §5.1.6.2).`);
    return out;
  }

  const groups = (ports: number[]) => cdmGroupsOf(dx.type, ports);
  for (const [one, own, other] of [[x, dx, dy], [y, dy, dx]] as const) {
    const needed = Math.max(...groups(other.ports)) + 1;
    if (needed > own.cdmGroups) {
      error("dmrsCdmGroups", `The data for RNTI ${Number(one.a.params.rnti ?? 1)} is sent on the DMRS of the other device. It needs ${needed} CDM groups without data (TS 38.214 §${uplink ? "6.2.2" : "5.1.6.2"}).`);
    }
  }

  const shared = dx.ports.filter((port) => dy.ports.includes(port) && sequence(x.a, port, pci) === sequence(y.a, port, pci));
  if (shared.length) {
    warning("dmrsPorts", `${both(`have the same DMRS on port ${shared.join(", ")}`)}. A receiver can tell them apart only by where they come from: use other ports, or another n_SCID or scrambling identity.`);
  }

  const inOneGroup = groups(dx.ports).some((group) => groups(dy.ports).includes(group));
  if (!uplink && inOneGroup) {
    const beyond = [...dx.ports, ...dy.ports].some((port) => port >= (dx.type === 1 ? 4 : 6));
    if (beyond && (x.a.params.ptrsEnabled || y.a.params.ptrsEnabled)) {
      error("ptrsEnabled", `A device with PT-RS shares a CDM group with no DMRS port from ${dx.type === 1 ? "1004" : "1006"} up (TS 38.214 §5.1.6.2).`);
    }
    for (const [one, other] of [[x, y], [y, x]]) {
      const size = Number(one.a.params.prbBundlingSize ?? 2);
      const bundle = (crb: number) => Math.floor(crb / size);
      const met = new Set([...other.crbs].filter((crb) => one.crbs.has(crb)).map(bundle));
      if (size && [...one.crbs].some((crb) => met.has(bundle(crb)) && !other.crbs.has(crb))) {
        error("prbBundlingSize", `Devices in one CDM group share whole PRB bundles, here of ${size} blocks counted from common RB 0 (TS 38.214 §5.1.6.2). Align the edges, or use wideband bundling.`);
        break;
      }
    }
  }
  return out;
}
