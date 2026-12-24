// SIB1 and what is in it, from the ASN.1 of TS 38.331 v17.18.0 §6.2.2, §6.3.2. Fields that geniq never sends are there
// as `UNUSED`, because their presence bits count.

import {
  bitString, BOOLEAN, choice, extensible, extensibleOneOf, integer, listOf, NULL, oneOf, sequence, setupRelease, TRUE, UNUSED,
} from "./asn1";

const SubcarrierSpacing = oneOf("kHz15 kHz30 kHz60 kHz120 kHz240 kHz480-v1700 kHz960-v1700 spare1");

// ---- Bandwidth parts ----

const BWP = sequence({
  locationAndBandwidth: integer(0, 37949),
  subcarrierSpacing: SubcarrierSpacing,
  "cyclicPrefix?": oneOf("extended"),
});

const ControlResourceSetId = integer(0, 11);
const ControlResourceSet = extensible(
  {
    controlResourceSetId: ControlResourceSetId,
    frequencyDomainResources: bitString(45),
    duration: integer(1, 3),
    "cce-REG-MappingType": choice({
      interleaved: sequence({
        "reg-BundleSize": oneOf("n2 n3 n6"),
        interleaverSize: oneOf("n2 n3 n6"),
        "shiftIndex?": integer(0, 274),
      }),
      nonInterleaved: NULL,
    }),
    precoderGranularity: oneOf("sameAsREG-bundle allContiguousRBs"),
    "tci-StatesPDCCH-ToAddList?": UNUSED,
    "tci-StatesPDCCH-ToReleaseList?": UNUSED,
    "tci-PresentInDCI?": UNUSED,
    "pdcch-DMRS-ScramblingID?": integer(0, 65535),
  },
  { "rb-Offset-r16?": UNUSED, "tci-PresentDCI-1-2-r16?": UNUSED, "coresetPoolIndex-r16?": UNUSED, "controlResourceSetId-v1610?": UNUSED },
  { "followUnifiedTCI-State-r17?": UNUSED },
);

const SearchSpaceId = integer(0, 39);
const slots = (periods: number[]) => Object.fromEntries(periods.map((n) => [`sl${n}`, n === 1 ? NULL : integer(0, n - 1)]));
const Candidates = oneOf("n0 n1 n2 n3 n4 n5 n6 n8");
const SearchSpace = sequence({
  searchSpaceId: SearchSpaceId,
  "controlResourceSetId?": ControlResourceSetId,
  "monitoringSlotPeriodicityAndOffset?": choice(slots([1, 2, 4, 5, 8, 10, 16, 20, 40, 80, 160, 320, 640, 1280, 2560])),
  "duration?": integer(2, 2559),
  "monitoringSymbolsWithinSlot?": bitString(14),
  "nrofCandidates?": sequence({
    aggregationLevel1: Candidates, aggregationLevel2: Candidates, aggregationLevel4: Candidates, aggregationLevel8: Candidates, aggregationLevel16: Candidates,
  }),
  "searchSpaceType?": choice({
    common: sequence({
      "dci-Format0-0-AndFormat1-0?": extensible({}), "dci-Format2-0?": UNUSED, "dci-Format2-1?": UNUSED, "dci-Format2-2?": UNUSED, "dci-Format2-3?": UNUSED,
    }),
    "ue-Specific": UNUSED,
  }),
});
const SearchSpaceExtV1700 = sequence({
  "monitoringSlotPeriodicityAndOffset-v1710?": choice(slots([32, 64, 128, 5120, 10240, 20480])),
  "monitoringSlotsWithinSlotGroup-r17?": choice({ "slotGroupLength4-r17": bitString(4), "slotGroupLength8-r17": bitString(8) }),
  "duration-r17?": integer(4, 20476),
  "searchSpaceType-r17?": sequence({
    "common-r17": sequence({
      "dci-Format4-0-r17?": extensible({}),
      "dci-Format4-1-r17?": UNUSED,
      "dci-Format4-2-r17?": UNUSED,
      "dci-Format4-1-AndFormat4-2-r17?": UNUSED,
      "dci-Format2-7-r17?": extensible({
        "nrofCandidates-PEI-r17": sequence({
          "aggregationLevel4-r17?": oneOf("n0 n1 n2 n3 n4"),
          "aggregationLevel8-r17?": oneOf("n0 n1 n2"),
          "aggregationLevel16-r17?": oneOf("n0 n1"),
        }),
      }),
    }),
  }),
  "searchSpaceGroupIdList-r17?": UNUSED,
  "searchSpaceLinkingId-r17?": UNUSED,
});

/** firstPDCCH-MonitoringOccasionOfPO and …OfPEI-O: by how many slots there are from one paging frame to the next, 10 · 2^i. */
export const FIRST_OCCASION = [
  "sCS15KHZoneT",
  "sCS30KHZoneT-SCS15KHZhalfT",
  "sCS60KHZoneT-SCS30KHZhalfT-SCS15KHZquarterT",
  "sCS120KHZoneT-SCS60KHZhalfT-SCS30KHZquarterT-SCS15KHZoneEighthT",
  "sCS120KHZhalfT-SCS60KHZquarterT-SCS30KHZoneEighthT-SCS15KHZoneSixteenthT",
  "sCS480KHZoneT-SCS120KHZquarterT-SCS60KHZoneEighthT-SCS30KHZoneSixteenthT",
  "sCS480KHZhalfT-SCS120KHZoneEighthT-SCS60KHZoneSixteenthT",
  "sCS480KHZquarterT-SCS120KHZoneSixteenthT",
  "sCS480KHZoneEighthT",
  "sCS480KHZoneSixteenthT",
];

const firstOccasions = (names: string[], first = 0) => choice(Object.fromEntries(names.map((name, i) => [name, listOf(integer(0, 140 * 2 ** (first + i) - 1), 1, 4)])));
/** Those of Release 17 are in a field of their own, but for PEI-O. */
export const FIRST_OCCASIONS_R17 = 8;
/** What PDCCH-ConfigCommon calls some of them. It has no 480 kHz in the names, and means it all the same. */
export const inPdcchConfig = (name: string) => name.replace(/^sCS480KHZ\w+-SCS120/, "sCS120");

const PdcchConfigCommon = extensible(
  {
    "controlResourceSetZero?": UNUSED,
    "commonControlResourceSet?": ControlResourceSet,
    "searchSpaceZero?": UNUSED,
    "commonSearchSpaceList?": listOf(SearchSpace, 1, 4),
    "searchSpaceSIB1?": SearchSpaceId,
    "searchSpaceOtherSystemInformation?": SearchSpaceId,
    "pagingSearchSpace?": SearchSpaceId,
    "ra-SearchSpace?": SearchSpaceId,
  },
  { "firstPDCCH-MonitoringOccasionOfPO?": firstOccasions(FIRST_OCCASION.slice(0, FIRST_OCCASIONS_R17).map(inPdcchConfig)) },
  { "commonSearchSpaceListExt-r16?": UNUSED },
  {
    "sdt-SearchSpace-r17?": UNUSED,
    "searchSpaceMCCH-r17?": SearchSpaceId,
    "searchSpaceMTCH-r17?": SearchSpaceId,
    "commonSearchSpaceListExt2-r17?": listOf(SearchSpaceExtV1700, 1, 4),
    "firstPDCCH-MonitoringOccasionOfPO-v1710?": firstOccasions(FIRST_OCCASION.slice(FIRST_OCCASIONS_R17), FIRST_OCCASIONS_R17),
    "pei-ConfigBWP-r17?": sequence({
      "pei-SearchSpace-r17": SearchSpaceId,
      "firstPDCCH-MonitoringOccasionOfPEI-O-r17": firstOccasions(FIRST_OCCASION),
    }),
  },
  { "followUnifiedTCI-State-v1720?": UNUSED },
);

const timeAllocations = (k: "k0" | "k2") =>
  listOf(sequence({ [`${k}?`]: integer(0, 32), mappingType: oneOf("typeA typeB"), startSymbolAndLength: integer(0, 127) }), 1, 16);

const BwpDownlinkCommon = extensible({
  genericParameters: BWP,
  "pdcch-ConfigCommon?": setupRelease(PdcchConfigCommon),
  "pdsch-ConfigCommon?": setupRelease(extensible({ "pdsch-TimeDomainAllocationList?": timeAllocations("k0") })),
});

// ---- Random access and the uplink ----

const RachConfigGeneric = extensible(
  {
    "prach-ConfigurationIndex": integer(0, 255),
    "msg1-FDM": oneOf("one two four eight"),
    "msg1-FrequencyStart": integer(0, 274),
    zeroCorrelationZoneConfig: integer(0, 15),
    preambleReceivedTargetPower: integer(-202, -60),
    preambleTransMax: oneOf("n3 n4 n5 n6 n7 n8 n10 n20 n50 n100 n200"),
    powerRampingStep: oneOf("dB0 dB2 dB4 dB6"),
    "ra-ResponseWindow": oneOf("sl1 sl2 sl4 sl8 sl10 sl20 sl40 sl80"),
  },
  {
    "prach-ConfigurationPeriodScaling-IAB-r16?": UNUSED,
    "prach-ConfigurationFrameOffset-IAB-r16?": UNUSED,
    "prach-ConfigurationSOffset-IAB-r16?": UNUSED,
    "ra-ResponseWindow-v1610?": UNUSED,
    "prach-ConfigurationIndex-v1610?": integer(256, 262),
  },
  { "ra-ResponseWindow-v1700?": oneOf("sl240 sl320 sl640 sl960 sl1280 sl1920 sl2560") },
);

const fours = (most: number) => oneOf(Array.from({ length: most / 4 }, (_, i) => `n${4 * (i + 1)}`).join(" "));
const FeatureCombination = sequence({
  "redCap-r17?": TRUE, "smallData-r17?": UNUSED, "nsag-r17?": UNUSED, "msg3-Repetitions-r17?": UNUSED,
  "spare4?": UNUSED, "spare3?": UNUSED, "spare2?": UNUSED, "spare1?": UNUSED,
});
const FeatureCombinationPreambles = extensible({
  "featureCombination-r17": FeatureCombination,
  "startPreambleForThisPartition-r17": integer(0, 63),
  "numberOfPreamblesPerSSB-ForThisPartition-r17": integer(1, 64),
  "ssb-SharedRO-MaskIndex-r17?": UNUSED,
  "groupBconfigured-r17?": UNUSED,
  "separateMsgA-PUSCH-Config-r17?": UNUSED,
  "msgA-RSRP-Threshold-r17?": UNUSED,
  "rsrp-ThresholdSSB-r17?": UNUSED,
  "deltaPreamble-r17?": UNUSED,
});

const RachConfigCommon = extensible(
  {
    "rach-ConfigGeneric": RachConfigGeneric,
    "totalNumberOfRA-Preambles?": UNUSED,
    "ssb-perRACH-OccasionAndCB-PreamblesPerSSB?": choice({
      oneEighth: fours(64), oneFourth: fours(64), oneHalf: fours(64), one: fours(64), two: fours(32),
      four: integer(1, 16), eight: integer(1, 8), sixteen: integer(1, 4),
    }),
    "groupBconfigured?": UNUSED,
    "ra-ContentionResolutionTimer": oneOf("sf8 sf16 sf24 sf32 sf40 sf48 sf56 sf64"),
    "rsrp-ThresholdSSB?": UNUSED,
    "rsrp-ThresholdSSB-SUL?": UNUSED,
    "prach-RootSequenceIndex": choice({ l839: integer(0, 837), l139: integer(0, 137) }),
    "msg1-SubcarrierSpacing?": SubcarrierSpacing,
    restrictedSetConfig: oneOf("unrestrictedSet restrictedSetTypeA restrictedSetTypeB"),
    "msg3-transformPrecoder?": oneOf("enabled"),
  },
  {
    "ra-PrioritizationForAccessIdentity-r16?": UNUSED,
    "prach-RootSequenceIndex-r16?": choice({ l571: integer(0, 569), l1151: integer(0, 1149) }),
  },
  {
    "ra-PrioritizationForSlicing-r17?": UNUSED,
    "featureCombinationPreamblesList-r17?": listOf(FeatureCombinationPreambles, 1, 256),
  },
);

const PuschConfigCommon = extensible({
  "groupHoppingEnabledTransformPrecoding?": oneOf("enabled"),
  "pusch-TimeDomainAllocationList?": timeAllocations("k2"),
  "msg3-DeltaPreamble?": UNUSED,
  "p0-NominalWithGrant?": integer(-202, 24),
});

const PucchConfigCommon = extensible(
  {
    "pucch-ResourceCommon?": integer(0, 15),
    "pucch-GroupHopping": oneOf("neither enable disable"),
    "hoppingId?": integer(0, 1023),
    "p0-nominal?": integer(-202, 24),
  },
  {
    "nrofPRBs?": UNUSED,
    "intra-SlotFH-r17?": UNUSED,
    "pucch-ResourceCommonRedCap-r17?": integer(0, 15),
    "additionalPRBOffset-r17?": UNUSED,
  },
);

const BwpUplinkCommon = extensible(
  {
    genericParameters: BWP,
    "rach-ConfigCommon?": setupRelease(RachConfigCommon),
    "pusch-ConfigCommon?": setupRelease(PuschConfigCommon),
    "pucch-ConfigCommon?": setupRelease(PucchConfigCommon),
  },
  { "rach-ConfigCommonIAB-r16?": UNUSED, "useInterlacePUCCH-PUSCH-r16?": oneOf("enabled"), "msgA-ConfigCommon-r16?": UNUSED },
  {
    "enableRA-PrioritizationForSlicing-r17?": BOOLEAN,
    "additionalRACH-ConfigList-r17?": UNUSED,
    "rsrp-ThresholdMsg3-r17?": UNUSED,
    "numberOfMsg3-RepetitionsList-r17?": UNUSED,
    "mcs-Msg3-Repetitions-r17?": UNUSED,
  },
);

// ---- The cell ----

const BandList = listOf(sequence({ "freqBandIndicatorNR?": integer(1, 1024), "nr-NS-PmaxList?": UNUSED }), 1, 8);
const CarrierList = listOf(
  extensible({ offsetToCarrier: integer(0, 2199), subcarrierSpacing: SubcarrierSpacing, carrierBandwidth: integer(1, 275) }, { "txDirectCurrentLocation?": UNUSED }),
  1, 5,
);

const DownlinkConfigCommonSib = extensible(
  {
    frequencyInfoDL: sequence({ frequencyBandList: BandList, offsetToPointA: integer(0, 2199), "scs-SpecificCarrierList": CarrierList }),
    initialDownlinkBWP: BwpDownlinkCommon,
    "bcch-Config": extensible({ modificationPeriodCoeff: oneOf("n2 n4 n8 n16") }),
    "pcch-Config": extensible(
      {
        defaultPagingCycle: oneOf("rf32 rf64 rf128 rf256"),
        nAndPagingFrameOffset: choice({
          oneT: NULL, halfT: integer(0, 1), quarterT: integer(0, 3), oneEighthT: integer(0, 7), oneSixteenthT: integer(0, 15),
        }),
        ns: oneOf("four two one"),
        "firstPDCCH-MonitoringOccasionOfPO?": firstOccasions(FIRST_OCCASION.slice(0, FIRST_OCCASIONS_R17)),
      },
      { "nrofPDCCH-MonitoringOccasionPerSSB-InPO-r16?": UNUSED },
      { "ranPagingInIdlePO-r17?": UNUSED, "firstPDCCH-MonitoringOccasionOfPO-v1710?": firstOccasions(FIRST_OCCASION.slice(FIRST_OCCASIONS_R17), FIRST_OCCASIONS_R17) },
    ),
  },
  {
    "pei-Config-r17?": extensible({
      "po-NumPerPEI-r17": oneOf("po1 po2 po4 po8"),
      "payloadSizeDCI-2-7-r17": integer(1, 43),
      "pei-FrameOffset-r17": integer(0, 16),
      "subgroupConfig-r17": extensible({ "subgroupsNumPerPO-r17": integer(1, 8), "subgroupsNumForUEID-r17?": integer(1, 8) }),
      "lastUsedCellOnly-r17?": TRUE,
    }),
    "initialDownlinkBWP-RedCap-r17?": BwpDownlinkCommon,
  },
);

const UplinkConfigCommonSib = sequence({
  frequencyInfoUL: extensible({
    "frequencyBandList?": BandList,
    "absoluteFrequencyPointA?": integer(0, 3279165),
    "scs-SpecificCarrierList": CarrierList,
    "p-Max?": UNUSED,
    "frequencyShift7p5khz?": UNUSED,
  }),
  initialUplinkBWP: BwpUplinkCommon,
  timeAlignmentTimerCommon: oneOf("ms500 ms750 ms1280 ms1920 ms2560 ms5120 ms10240 infinity"),
});

const TddPattern = extensible(
  {
    "dl-UL-TransmissionPeriodicity": oneOf("ms0p5 ms0p625 ms1 ms1p25 ms2 ms2p5 ms5 ms10"),
    nrofDownlinkSlots: integer(0, 320),
    nrofDownlinkSymbols: integer(0, 13),
    nrofUplinkSlots: integer(0, 320),
    nrofUplinkSymbols: integer(0, 13),
  },
  { "dl-UL-TransmissionPeriodicity-v1530?": oneOf("ms3 ms4") },
);

const ServingCellConfigCommonSib = extensible(
  {
    downlinkConfigCommon: DownlinkConfigCommonSib,
    "uplinkConfigCommon?": UplinkConfigCommonSib,
    "supplementaryUplink?": UNUSED,
    "n-TimingAdvanceOffset?": UNUSED,
    "ssb-PositionsInBurst": sequence({ inOneGroup: bitString(8), "groupPresence?": bitString(8) }),
    "ssb-PeriodicityServingCell": oneOf("ms5 ms10 ms20 ms40 ms80 ms160"),
    "tdd-UL-DL-ConfigurationCommon?": extensible({ referenceSubcarrierSpacing: SubcarrierSpacing, pattern1: TddPattern, "pattern2?": TddPattern }),
    "ss-PBCH-BlockPower": integer(-60, 50),
  },
  {
    "channelAccessMode-r16?": choice({ dynamic: NULL, semiStatic: sequence({ "period-r16": oneOf("ms1 ms2 ms2dot5 ms4 ms5 ms10") }) }),
    "discoveryBurstWindowLength-r16?": oneOf("ms0dot5 ms1 ms2 ms3 ms4 ms5"),
    "highSpeedConfig-r16?": UNUSED,
  },
  {
    "channelAccessMode2-r17?": oneOf("enabled"),
    "discoveryBurstWindowLength-v1700?": oneOf("ms0dot125 ms0dot25 ms0dot5 ms0dot75 ms1 ms1dot25"),
    "highSpeedConfigFR2-r17?": UNUSED,
    "uplinkConfigCommon-v1700?": sequence({ "initialUplinkBWP-RedCap-r17?": BwpUplinkCommon }),
  },
  { "enhancedMeasurementNGSO-r17?": UNUSED },
  { "ra-ChannelAccess-r17?": UNUSED },
  { "downlinkConfigCommon-v1760?": UNUSED, "uplinkConfigCommon-v1760?": UNUSED },
);

// ---- SIB1 ----

const digits = (min: number, max: number) => listOf(integer(0, 9), min, max);
const CellAccessRelatedInfo = extensible(
  {
    "plmn-IdentityInfoList": listOf(
      extensible(
        {
          "plmn-IdentityList": listOf(sequence({ "mcc?": digits(3, 3), mnc: digits(2, 3) }), 1, 12),
          "trackingAreaCode?": bitString(24),
          "ranac?": UNUSED,
          cellIdentity: bitString(36),
          cellReservedForOperatorUse: oneOf("reserved notReserved"),
        },
        { "iab-Support-r16?": UNUSED },
        { "trackingAreaList-r17?": UNUSED, "gNB-ID-Length-r17?": UNUSED },
      ),
      1, 12,
    ),
    "cellReservedForOtherUse?": UNUSED,
  },
  { "cellReservedForFutureUse-r16?": UNUSED, "npn-IdentityInfoList-r16?": UNUSED },
  { "snpn-AccessInfoList-r17?": UNUSED },
);

const SiSchedulingInfo = extensible({
  schedulingInfoList: listOf(
    sequence({
      "si-BroadcastStatus": oneOf("broadcasting notBroadcasting"),
      "si-Periodicity": oneOf("rf8 rf16 rf32 rf64 rf128 rf256 rf512"),
      "sib-MappingInfo": listOf(
        sequence({
          type: extensibleOneOf(
            "sibType2 sibType3 sibType4 sibType5 sibType6 sibType7 sibType8 sibType9 sibType10-v1610 sibType11-v1610 " +
              "sibType12-v1610 sibType13-v1610 sibType14-v1610 spare3 spare2 spare1",
          ),
          "valueTag?": integer(0, 31),
          "areaScope?": UNUSED,
        }),
        1, 32,
      ),
    }),
    1, 32,
  ),
  "si-WindowLength": oneOf("s5 s10 s20 s40 s80 s160 s320 s640 s1280 s2560-v1710 s5120-v1710"),
  "si-RequestConfig?": UNUSED,
  "si-RequestConfigSUL?": UNUSED,
  "systemInformationAreaID?": UNUSED,
});

const T300 = oneOf("ms100 ms200 ms300 ms400 ms600 ms1000 ms1500 ms2000");
const UeTimersAndConstants = extensible({
  t300: T300,
  t301: T300,
  t310: oneOf("ms0 ms50 ms100 ms200 ms500 ms1000 ms2000"),
  n310: oneOf("n1 n2 n3 n4 n6 n8 n10 n20"),
  t311: oneOf("ms1000 ms3000 ms5000 ms10000 ms15000 ms20000 ms30000"),
  n311: oneOf("n1 n2 n3 n4 n5 n6 n8 n10"),
  t319: T300,
});

const Barred = oneOf("barred notBarred");
const Sib1V1700 = sequence({
  "hsdn-Cell-r17?": UNUSED,
  "uac-BarringInfo-v1700?": UNUSED,
  "sdt-ConfigCommon-r17?": UNUSED,
  "redCap-ConfigCommon-r17?": extensible({
    "halfDuplexRedCapAllowed-r17?": TRUE,
    "cellBarredRedCap-r17?": sequence({ "cellBarredRedCap1Rx-r17": Barred, "cellBarredRedCap2Rx-r17": Barred }),
  }),
  "featurePriorities-r17?": UNUSED,
  "si-SchedulingInfo-v1700?": UNUSED,
  "hyperSFN-r17?": UNUSED,
  "eDRX-AllowedIdle-r17?": UNUSED,
  "eDRX-AllowedInactive-r17?": UNUSED,
  "intraFreqReselectionRedCap-r17?": oneOf("allowed notAllowed"),
  "cellBarredNTN-r17?": UNUSED,
  "nonCriticalExtension?": UNUSED,
});
const Sib1V1630 = sequence({ "uac-BarringInfo-v1630?": UNUSED, "nonCriticalExtension?": Sib1V1700 });
const Sib1V1610 = sequence({
  "idleModeMeasurementsEUTRA-r16?": UNUSED, "idleModeMeasurementsNR-r16?": UNUSED, "posSI-SchedulingInfo-r16?": UNUSED, "nonCriticalExtension?": Sib1V1630,
});

const Sib1 = sequence({
  "cellSelectionInfo?": sequence({
    "q-RxLevMin": integer(-70, -22), "q-RxLevMinOffset?": UNUSED, "q-RxLevMinSUL?": UNUSED, "q-QualMin?": UNUSED, "q-QualMinOffset?": UNUSED,
  }),
  cellAccessRelatedInfo: CellAccessRelatedInfo,
  "connEstFailureControl?": UNUSED,
  "si-SchedulingInfo?": SiSchedulingInfo,
  "servingCellConfigCommon?": ServingCellConfigCommonSib,
  "ims-EmergencySupport?": UNUSED,
  "eCallOverIMS-Support?": UNUSED,
  "ue-TimersAndConstants?": UeTimersAndConstants,
  "uac-BarringInfo?": UNUSED,
  "useFullResumeID?": UNUSED,
  "lateNonCriticalExtension?": UNUSED,
  "nonCriticalExtension?": Sib1V1610,
});

/** BCCH-DL-SCH-Message, which SIB1 is sent as. */
export const BcchDlSchMessage = sequence({
  message: choice({
    c1: choice({ systemInformation: UNUSED, systemInformationBlockType1: Sib1 }),
    messageClassExtension: UNUSED,
  }),
});
