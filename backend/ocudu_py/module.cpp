// ocudu_py — the Python backend's window onto ocudu's PHY.
//
// Deliberately thin. Everything here is a direct handle on an ocudu object or a
// numpy view of one; scheduling, artifact framing and the UE receiver all live
// in Python, where they can be read and changed without a C++ rebuild. The rule
// for adding to this file is that the work must be spec-critical DSP that ocudu
// already implements correctly — if it can be written in numpy without
// reimplementing a 3GPP procedure, it belongs on the Python side.
//
// The processors are fed ocudu's own `*_processor::pdu_t` structs rather than
// `fapi::` messages passed through `convert_*_fapi_to_phy`. The projection this
// backend consumes already carries RIV, SLIV and the DMRS symbol mask in
// *decoded* form, so the FAPI route would mean re-encoding decoded values into
// FAPI's quantised representation purely so that ocudu could decode them again
// — a lossy round trip for no gain. Field names below still track FAPI's, so
// the correspondence stays readable.

#include <pybind11/complex.h>
#include <pybind11/numpy.h>
#include <pybind11/pybind11.h>
#include <pybind11/stl.h>

#include <algorithm>
#include <array>
#include <cmath>
#include <cstring>
#include <map>
#include <variant>
#include <memory>
#include <optional>
#include <stdexcept>
#include <string>
#include <tuple>
#include <vector>

#include "ocudu/phy/generic_functions/generic_functions_factories.h"
#include "ocudu/phy/generic_functions/precoding/precoding_factories.h"
#include "ocudu/phy/lower/modulation/modulation_factories.h"
#include "ocudu/phy/support/prach_buffer.h"
#include "ocudu/ran/pdcch/dci_packing.h"
#include "ocudu/phy/support/precoding_configuration.h"
#include "ocudu/phy/support/rb_allocation.h"
#include "ocudu/phy/support/re_pattern.h"
#include "ocudu/phy/support/resource_grid.h"
#include "ocudu/phy/support/resource_grid_reader.h"
#include "ocudu/phy/support/resource_grid_writer.h"
#include "ocudu/phy/support/support_factories.h"
#include "ocudu/phy/upper/channel_coding/channel_coding_factories.h"
#include "ocudu/phy/upper/channel_modulation/channel_modulation_factories.h"
#include "ocudu/phy/upper/channel_processors/pdcch/factories.h"
#include "ocudu/phy/upper/channel_processors/pdcch/pdcch_processor.h"
#include "ocudu/phy/upper/channel_processors/pdsch/factories.h"
#include "ocudu/phy/upper/channel_processors/pdsch/pdsch_processor.h"
#include "ocudu/phy/upper/channel_processors/prach/factories.h"
#include "ocudu/phy/upper/channel_processors/prach/prach_detector.h"
#include "ocudu/phy/upper/channel_processors/prach/prach_generator.h"
#include "ocudu/phy/upper/channel_processors/pucch/factories.h"
#include "ocudu/phy/upper/channel_processors/pucch/pucch_processor.h"
#include "ocudu/phy/upper/channel_processors/pusch/factories.h"
#include "ocudu/phy/upper/channel_processors/pusch/pusch_processor.h"
#include "ocudu/phy/upper/channel_processors/pusch/pusch_processor_result_notifier.h"
#include "ocudu/phy/upper/channel_processors/ssb/factories.h"
#include "ocudu/phy/upper/channel_processors/ssb/ssb_processor.h"
#include "ocudu/phy/upper/channel_processors/uci/factories.h"
#include "ocudu/phy/upper/equalization/equalization_factories.h"
#include "ocudu/phy/upper/rx_buffer_pool.h"
#include "ocudu/phy/upper/sequence_generators/sequence_generator_factories.h"
#include "ocudu/phy/upper/signal_processors/nzp_csi_rs/factories.h"
#include "ocudu/phy/upper/signal_processors/pdcch/factories.h"
#include "ocudu/phy/upper/signal_processors/pdsch/factories.h"
#include "ocudu/phy/upper/signal_processors/prs/factories.h"
#include "ocudu/phy/upper/signal_processors/prs/prs_generator_configuration.h"
#include "ocudu/phy/upper/signal_processors/prs/prs_generator_validator.h"
#include "ocudu/phy/upper/signal_processors/ptrs/ptrs_pdsch_generator_factory.h"
#include "ocudu/phy/upper/signal_processors/channel_estimator/factories.h"
#include "ocudu/phy/upper/signal_processors/pucch/factories.h"
#include "ocudu/phy/upper/signal_processors/pusch/factories.h"
#include "ocudu/phy/upper/signal_processors/srs/srs_estimator.h"
#include "ocudu/phy/upper/signal_processors/srs/srs_estimator_configuration.h"
#include "ocudu/phy/upper/signal_processors/srs/srs_estimator_factory.h"
#include "ocudu/phy/upper/signal_processors/srs/srs_estimator_result.h"
#include "ocudu/phy/upper/signal_processors/ssb/factories.h"
#include "ocudu/phy/generic_functions/transform_precoding/transform_precoding_factories.h"
#include "ocudu/phy/support/time_alignment_estimator/time_alignment_estimator_factories.h"
#include "ocudu/support/executors/inline_task_executor.h"
#include "ocudu/adt/bit_buffer.h"
#include "ocudu/adt/byte_buffer.h"
#include "ocudu/asn1/rrc_nr/bcch_dl_sch_msg.h"
#include "ocudu/asn1/rrc_nr/sys_info.h"
#include "ocudu/phy/upper/channel_coding/crc_calculator.h"
#include "ocudu/phy/upper/channel_coding/polar/polar_code.h"
#include "ocudu/phy/upper/channel_coding/polar/polar_deallocator.h"
#include "ocudu/phy/upper/channel_coding/polar/polar_decoder.h"
#include "ocudu/phy/upper/channel_coding/polar/polar_interleaver.h"
#include "ocudu/phy/upper/channel_coding/polar/polar_rate_dematcher.h"
#include "ocudu/phy/upper/log_likelihood_ratio.h"
#include "ocudu/phy/upper/sequence_generators/low_papr_sequence_generator.h"
#include "ocudu/phy/upper/sequence_generators/pseudo_random_generator.h"
#include "ocudu/ofh/compression/compression_factory.h"
#include "ocudu/ofh/compression/compression_params.h"
#include "ocudu/ofh/ecpri/ecpri_factories.h"
#include "ocudu/ofh/ecpri/ecpri_packet_builder.h"
#include "ocudu/ofh/ecpri/ecpri_packet_decoder.h"
#include "ocudu/ofh/serdes/ofh_cplane_message_builder.h"
#include "ocudu/ofh/serdes/ofh_serdes_factories.h"
#include "ocudu/ofh/serdes/ofh_uplane_message_builder.h"
#include "ocudu/ofh/serdes/ofh_uplane_message_decoder.h"
#include "ocudu/ocudulog/ocudulog.h"
#include "ocudu/ocuduvec/bit.h"
#include "ocudu/ocuduvec/conversion.h"
#include "ocudu/ran/band_helper.h"
#include "ocudu/ran/csi_rs/csi_rs_config_helpers.h"
#include "ocudu/ran/pdcch/aggregation_level.h"
#include "ocudu/ran/pdcch/cce_to_prb_mapping.h"
#include "ocudu/ran/pdcch/pdcch_constants.h"
#include "ocudu/ran/sch/sch_segmentation.h"
#include "ocudu/ran/pdcch/pdcch_type0_css_coreset_config.h"
#include "ocudu/ran/pdcch/pdcch_type0_css_occasions.h"
#include "ocudu/ran/prach/prach_configuration.h"
#include "ocudu/ran/prach/prach_cyclic_shifts.h"
#include "ocudu/ran/prach/prach_frequency_mapping.h"
#include "ocudu/ran/prach/prach_preamble_information.h"
#include "ocudu/ran/precoding/precoding_codebooks.h"
#include "ocudu/ran/sch/ldpc_base_graph.h"
#include "ocudu/ran/sch/sch_constants.h"
#include "ocudu/ran/ssb/pbch_mib_pack.h"
#include "ocudu/ran/slot_point.h"
#include "ocudu/ran/ssb/ssb_properties.h"

namespace py = pybind11;
using namespace ocudu;

namespace {

// ---- Enum translation ----
//
// The projection carries readable strings ("case B", "normal"), which is what
// makes the FAPI artifact diffable. Mapping them to ocudu's enums has to happen
// somewhere; doing it here means an unknown value fails at the boundary with
// the offending string in the message, rather than silently becoming whatever
// enumerator happens to be zero.

ssb_pattern_case parse_ssb_case(const std::string& name)
{
  if (name == "A" || name == "case A") return ssb_pattern_case::A;
  if (name == "B" || name == "case B") return ssb_pattern_case::B;
  if (name == "C" || name == "case C") return ssb_pattern_case::C;
  if (name == "D" || name == "case D") return ssb_pattern_case::D;
  if (name == "E" || name == "case E") return ssb_pattern_case::E;
  throw std::invalid_argument("Unknown SSB pattern case '" + name + "'.");
}

subcarrier_spacing parse_scs(unsigned khz)
{
  switch (khz) {
    case 15: return subcarrier_spacing::kHz15;
    case 30: return subcarrier_spacing::kHz30;
    case 60: return subcarrier_spacing::kHz60;
    case 120: return subcarrier_spacing::kHz120;
    case 240: return subcarrier_spacing::kHz240;
    default: throw std::invalid_argument("Unsupported subcarrier spacing " + std::to_string(khz) + " kHz.");
  }
}

ssb_pss_to_sss_epre parse_beta_pss(double db)
{
  // TS 38.213 §4.1 allows only these two; anything else is a config error
  // upstream rather than something to round to the nearest.
  if (db == 0.0) return ssb_pss_to_sss_epre::dB_0;
  if (db == 3.0) return ssb_pss_to_sss_epre::dB_3;
  throw std::invalid_argument("beta_pss must be 0 or 3 dB, got " + std::to_string(db) + ".");
}

cyclic_prefix parse_cp(const std::string& name)
{
  if (name == "normal") return cyclic_prefix::NORMAL;
  if (name == "extended") return cyclic_prefix::EXTENDED;
  throw std::invalid_argument("Cyclic prefix must be 'normal' or 'extended', got '" + name + "'.");
}

modulation_scheme parse_modulation(const std::string& name)
{
  if (name == "BPSK") return modulation_scheme::BPSK;
  if (name == "pi/2-BPSK" || name == "PI_2_BPSK") return modulation_scheme::PI_2_BPSK;
  if (name == "QPSK") return modulation_scheme::QPSK;
  if (name == "16QAM") return modulation_scheme::QAM16;
  if (name == "64QAM") return modulation_scheme::QAM64;
  if (name == "256QAM") return modulation_scheme::QAM256;
  if (name == "1024QAM") return modulation_scheme::QAM1024;
  throw std::invalid_argument("Unknown modulation '" + name + "'.");
}

aggregation_level parse_aggregation_level(unsigned level)
{
  switch (level) {
    case 1: return aggregation_level::n1;
    case 2: return aggregation_level::n2;
    case 4: return aggregation_level::n4;
    case 8: return aggregation_level::n8;
    case 16: return aggregation_level::n16;
    default:
      throw std::invalid_argument("Aggregation level must be 1, 2, 4, 8 or 16, got " + std::to_string(level) + ".");
  }
}

pdcch_processor::cce_to_reg_mapping_type parse_cce_mapping(const std::string& name)
{
  if (name == "coreset0" || name == "CORESET0") return pdcch_processor::cce_to_reg_mapping_type::CORESET0;
  if (name == "nonInterleaved" || name == "non-interleaved") return pdcch_processor::cce_to_reg_mapping_type::NON_INTERLEAVED;
  if (name == "interleaved") return pdcch_processor::cce_to_reg_mapping_type::INTERLEAVED;
  throw std::invalid_argument("Unknown CCE-to-REG mapping '" + name + "'.");
}

/// A "0101" string into a symbol mask, MSB first — the projection's convention
/// for `dlDmrsSymbPos` and friends.
symbol_slot_mask parse_symbol_mask(const std::string& bits)
{
  if (bits.size() > MAX_NSYMB_PER_SLOT) {
    throw std::invalid_argument("Symbol mask has " + std::to_string(bits.size()) + " bits, at most " +
                                std::to_string(MAX_NSYMB_PER_SLOT) + " allowed.");
  }
  symbol_slot_mask mask(MAX_NSYMB_PER_SLOT);
  for (size_t i = 0; i != bits.size(); ++i) {
    if (bits[i] == '1') {
      mask.set(i);
    } else if (bits[i] != '0') {
      throw std::invalid_argument("Symbol mask must be a binary string, got '" + bits + "'.");
    }
  }
  return mask;
}

std::vector<uint8_t> parse_bits(const std::string& bits)
{
  std::vector<uint8_t> out;
  out.reserve(bits.size());
  for (char c : bits) {
    if (c != '0' && c != '1') {
      throw std::invalid_argument("Expected a binary string, got '" + bits + "'.");
    }
    out.push_back(static_cast<uint8_t>(c - '0'));
  }
  return out;
}

/// Single antenna port, wideband. Multi-port precoding is a backend feature
/// that does not exist yet; when it does, this is where the codebook goes.
precoding_beamforming_configuration single_port_precoding()
{
  return precoding_beamforming_configuration::make_wideband(make_single_port());
}

/// One layer written, unscaled, onto every listed grid port: the SS/PBCH block
/// replicated across the TX antennas. Weight 1 on each port rather than
/// `make_one_layer_all_ports`, whose 1/sqrt(N) normalisation would lower the SSB
/// by 10·log10(N) dB — this keeps the per-port amplitude the PDU's beta_pss and
/// the document's power anchor already set.
precoding_beamforming_configuration replicate_on_ports(const std::vector<uint8_t>& ports)
{
  if (ports.empty() || ports.size() > precoding_constants::MAX_NOF_PORTS) {
    throw std::invalid_argument("The SSB needs between 1 and " + std::to_string(precoding_constants::MAX_NOF_PORTS) +
                                " ports, got " + std::to_string(ports.size()) + ".");
  }
  precoding_weight_matrix mimo(1, ports.size());
  precoding_beam_list     beams;
  for (unsigned i = 0; i != ports.size(); ++i) {
    mimo.set_coefficient(cf_t(1.0F, 0.0F), 0, i);
    beams.push_back(to_beam_id(ports[i]));
  }
  return precoding_beamforming_configuration::make_wideband(mimo, beams);
}

/// The VRB-to-PRB mapping of a PDSCH, by the case of TS 38.211 §7.3.1.6 that
/// applies. ocudu's own helpers carry the arithmetic; `coreset_start` counts from
/// the start of the bandwidth part.
vrb_to_prb::configuration parse_trans_type(const std::string& name,
                                           unsigned           bwp_start_rb,
                                           unsigned           bwp_size_rb,
                                           unsigned           coreset_start,
                                           unsigned           initial_bwp_size,
                                           unsigned           bundle_size)
{
  if (name == "nonInterleavedOther") return vrb_to_prb::create_non_interleaved_other();
  if (name == "nonInterleavedCommon") return vrb_to_prb::create_non_interleaved_common_ss(coreset_start);
  if (name == "interleavedCoreset0") return vrb_to_prb::create_interleaved_coreset0(coreset_start, initial_bwp_size);
  if (name == "interleavedCommon") {
    return vrb_to_prb::create_interleaved_common_ss(coreset_start, bwp_start_rb, initial_bwp_size);
  }
  if (name == "interleavedOther") {
    if (bundle_size != 2 && bundle_size != 4) {
      throw std::invalid_argument("The VRB-to-PRB bundle size must be 2 or 4, got " + std::to_string(bundle_size) + ".");
    }
    return vrb_to_prb::create_interleaved_other(
        bwp_start_rb, bwp_size_rb, static_cast<vrb_to_prb::mapping_type>(bundle_size));
  }
  throw std::invalid_argument("Unknown PDSCH transmission type '" + name + "'.");
}

/// A list of 0/1 entries, one per VRB, into ocudu's bitmap.
vrb_bitmap parse_vrbs(const std::vector<uint8_t>& vrbs)
{
  if (vrbs.empty() || vrbs.size() > MAX_NOF_PRBS) {
    throw std::invalid_argument("The VRB mask must have between 1 and " + std::to_string(MAX_NOF_PRBS) + " entries.");
  }
  vrb_bitmap mask(vrbs.size());
  for (size_t i = 0; i != vrbs.size(); ++i) {
    if (vrbs[i]) {
      mask.set(i);
    }
  }
  return mask;
}

/// Shared DFT factory. FFTW when ocudu was built with it, its own
/// implementation otherwise — both are exact, FFTW is merely faster.
std::shared_ptr<dft_processor_factory> make_dft_factory()
{
  if (auto fftw = create_dft_processor_factory_fftw()) {
    return fftw;
  }
  return create_dft_processor_factory_generic();
}

// ---- Resource grid ----

/// Owns an ocudu resource grid and exposes it to numpy.
class PyResourceGrid
{
public:
  PyResourceGrid(unsigned nof_ports, unsigned nof_symbols, unsigned nof_subc) :
    nof_ports_(nof_ports), nof_symbols_(nof_symbols), nof_subc_(nof_subc)
  {
    grid_ = create_resource_grid_factory()->create(nof_ports, nof_symbols, nof_subc);
    if (!grid_) {
      throw std::runtime_error("ocudu declined to create the resource grid.");
    }
    grid_->set_all_zero();
  }

  resource_grid_writer&       writer() { return grid_->get_writer(); }
  const resource_grid_reader& reader() const { return grid_->get_reader(); }

  void set_all_zero() { grid_->set_all_zero(); }
  bool is_empty() const { return grid_->get_reader().is_empty(); }

  unsigned nof_ports() const { return nof_ports_; }
  /// Carrier bandwidth in resource blocks: the grid spans the whole carrier.
  unsigned nof_prb() const { return nof_subc_ / NOF_SUBCARRIERS_PER_RB; }
  unsigned nof_symbols() const { return nof_symbols_; }
  unsigned nof_subc() const { return nof_subc_; }

  /// Copy the grid out as a (ports, symbols, subcarriers) complex64 array.
  ///
  /// A copy rather than a view: the grid stores brain-float pairs internally,
  /// so there is no contiguous complex64 buffer to point at, and converting is
  /// exactly what `get` does.
  py::array_t<std::complex<float>> to_numpy() const
  {
    py::array_t<std::complex<float>> out({nof_ports_, nof_symbols_, nof_subc_});
    auto                             view = out.mutable_unchecked<3>();
    std::vector<cf_t>                line(nof_subc_);
    for (unsigned port = 0; port != nof_ports_; ++port) {
      for (unsigned sym = 0; sym != nof_symbols_; ++sym) {
        grid_->get_reader().get(line, port, sym, 0);
        for (unsigned k = 0; k != nof_subc_; ++k) {
          view(port, sym, k) = line[k];
        }
      }
    }
    return out;
  }

  /// Overwrite the grid from a (ports, symbols, subcarriers) complex array.
  /// Used by the receiver, which demodulates into a grid it then reads back.
  void from_numpy(py::array_t<std::complex<float>, py::array::c_style | py::array::forcecast> data)
  {
    auto view = data.unchecked<3>();
    if (view.shape(0) != static_cast<py::ssize_t>(nof_ports_) ||
        view.shape(1) != static_cast<py::ssize_t>(nof_symbols_) ||
        view.shape(2) != static_cast<py::ssize_t>(nof_subc_)) {
      throw std::invalid_argument("Array shape does not match the grid geometry.");
    }
    std::vector<cf_t> line(nof_subc_);
    for (unsigned port = 0; port != nof_ports_; ++port) {
      for (unsigned sym = 0; sym != nof_symbols_; ++sym) {
        for (unsigned k = 0; k != nof_subc_; ++k) {
          line[k] = view(port, sym, k);
        }
        grid_->get_writer().put(port, sym, 0, span<const cf_t>(line));
      }
    }
  }

private:
  unsigned                       nof_ports_;
  unsigned                       nof_symbols_;
  unsigned                       nof_subc_;
  std::unique_ptr<resource_grid> grid_;
};

/// Runs a PDSCH synchronously.
///
/// ocudu's PDSCH processor is asynchronous so a real gNB can spread codeblocks
/// across workers. An offline generator wants determinism far more than
/// throughput, and the software processor completes within `process()`, so this
/// notifier just records that it finished and the caller checks.
class blocking_pdsch_notifier : public pdsch_processor_notifier
{
public:
  void on_finish_processing() override { finished_ = true; }
  bool finished() const { return finished_; }

private:
  bool finished_ = false;
};

// ---- Downlink processors ----

/// Adds `pattern` to `list`, or throws where ocudu would write past the end of it. The list holds four patterns, and
/// the PDSCH processor adds the DM-RS as one of them, checked by an assertion that release builds leave out. Patterns
/// share an entry if they agree in two of resource blocks, subcarriers and symbols.
void merge_reserved(re_pattern_list& list, const re_pattern& pattern)
{
  static constexpr unsigned max_nof_patterns = 3;
  unsigned                  nof_patterns     = 0;
  for (const re_pattern& p : list.get_re_patterns()) {
    const unsigned nof_equal = (p.crb_mask == pattern.crb_mask) + (p.symbols == pattern.symbols) +
                               (p.re_mask == pattern.re_mask);
    if (nof_equal >= 2) {
      list.merge(pattern);
      return;
    }
    ++nof_patterns;
  }
  if (nof_patterns >= max_nof_patterns) {
    throw std::invalid_argument("ocudu maps a PDSCH around at most " + std::to_string(max_nof_patterns) +
                                " different patterns of reserved resource elements (OD-017).");
  }
  list.merge(pattern);
}

/// Builds ocudu's downlink channel processors once and drives them.
///
/// One object owns the whole factory chain because building it is expensive —
/// LDPC tables, polar tables and modulation LUTs — and doing it per slot would
/// dominate generation time.
class PyDownlinkProcessor
{
public:
  PyDownlinkProcessor()
  {
    auto prg       = create_pseudo_random_generator_sw_factory();
    auto crc       = create_crc_calculator_factory_sw("auto");
    auto polar     = create_polar_factory_sw();
    auto mod_map   = create_modulation_mapper_factory();
    auto precoder  = create_channel_precoder_factory("auto");
    auto rg_mapper = create_resource_grid_mapper_factory(precoder);

    // SSB.
    {
      ssb_processor_factory_sw_configuration cfg;
      cfg.encoder_factory   = create_pbch_encoder_factory_sw(crc, prg, polar);
      cfg.modulator_factory = create_pbch_modulator_factory_sw(mod_map, prg);
      cfg.dmrs_factory      = create_dmrs_pbch_processor_factory_sw(prg);
      cfg.pss_factory       = create_pss_processor_factory_sw();
      cfg.sss_factory       = create_sss_processor_factory_sw();

      auto factory = create_ssb_processor_factory_sw(cfg);
      require(factory, "SSB processor");
      ssb_           = factory->create();
      ssb_validator_ = factory->create_validator();
    }

    // PDCCH.
    {
      auto factory = create_pdcch_processor_factory_sw(create_pdcch_encoder_factory_sw(crc, polar),
                                                       create_pdcch_modulator_factory_sw(mod_map, prg, rg_mapper),
                                                       create_dmrs_pdcch_processor_factory_sw(prg, rg_mapper));
      require(factory, "PDCCH processor");
      pdcch_           = factory->create();
      pdcch_validator_ = factory->create_validator();
    }

    // PDSCH.
    {
      pdsch_encoder_factory_sw_configuration enc_cfg;
      enc_cfg.encoder_factory      = create_ldpc_encoder_factory_sw("auto");
      enc_cfg.rate_matcher_factory = create_ldpc_rate_matcher_factory_sw();
      enc_cfg.segmenter_factory    = create_ldpc_segmenter_tx_factory_sw(crc);

      auto factory = create_pdsch_processor_factory_sw(
          create_pdsch_encoder_factory_sw(enc_cfg),
          create_pdsch_modulator_factory_sw(mod_map, prg, rg_mapper),
          create_dmrs_pdsch_processor_factory_sw(prg, rg_mapper),
          create_ptrs_pdsch_generator_generic_factory(prg, rg_mapper));
      require(factory, "PDSCH processor");
      pdsch_           = factory->create();
      pdsch_validator_ = factory->create_validator();
    }

    // Reference signals of their own.
    {
      auto csi_rs = create_nzp_csi_rs_generator_factory_sw(prg, rg_mapper);
      require(csi_rs, "CSI-RS generator");
      csi_rs_           = csi_rs->create();
      csi_rs_validator_ = csi_rs->create_validator();

      auto prs = create_prs_generator_generic_factory(prg, precoder);
      require(prs, "PRS generator");
      prs_           = prs->create();
      prs_validator_ = prs->create_validator();
    }
  }

  /// Write one non-zero-power CSI-RS resource, port i on grid port i at `amplitude`.
  ///
  /// `k_indexes` are the k_i of TS 38.211 Table 7.4.1.5.3-1 in subcarriers.
  void csi_rs(PyResourceGrid&              grid,
              unsigned                     sfn,
              unsigned                     slot_index,
              unsigned                     numerology,
              const std::string&           cyclic_prefix_name,
              unsigned                     start_rb,
              unsigned                     nof_rb,
              unsigned                     row,
              const std::vector<unsigned>& k_indexes,
              unsigned                     symbol_l0,
              unsigned                     symbol_l1,
              const std::string&           cdm_type,
              const std::string&           density,
              unsigned                     scrambling_id,
              double                       amplitude)
  {
    static const std::map<std::string, csi_rs_cdm_type> cdms = {{"noCDM", csi_rs_cdm_type::no_CDM},
                                                                {"fd-CDM2", csi_rs_cdm_type::fd_CDM2},
                                                                {"cdm4-FD2-TD2", csi_rs_cdm_type::cdm4_FD2_TD2},
                                                                {"cdm8-FD2-TD4", csi_rs_cdm_type::cdm8_FD2_TD4}};
    static const std::map<std::string, csi_rs_freq_density_type> densities = {
        {"three", csi_rs_freq_density_type::three},
        {"one", csi_rs_freq_density_type::one},
        {"dot5-even", csi_rs_freq_density_type::dot5_even_RB},
        {"dot5-odd", csi_rs_freq_density_type::dot5_odd_RB}};
    if (row < 1 || row > 18 || cdms.count(cdm_type) == 0 || densities.count(density) == 0) {
      throw std::invalid_argument("Unknown CSI-RS row, CDM type or density.");
    }
    const unsigned nof_ports = ocudu::csi_rs::get_nof_csi_rs_ports(row);
    if (nof_ports > precoding_constants::MAX_NOF_PORTS || nof_ports > grid.nof_ports()) {
      throw std::invalid_argument("ocudu sends CSI-RS on up to " + std::to_string(precoding_constants::MAX_NOF_PORTS) +
                                  " ports, and row " + std::to_string(row) + " has " + std::to_string(nof_ports) +
                                  " (OD-015).");
    }
    if (start_rb + nof_rb > grid.nof_prb()) {
      throw std::invalid_argument("The CSI-RS leaves the grid.");
    }

    nzp_csi_rs_generator::config_t config;
    config.slot                     = slot_point(numerology, sfn, slot_index);
    config.cp                       = parse_cp(cyclic_prefix_name);
    config.start_rb                 = start_rb;
    config.nof_rb                   = nof_rb;
    config.csi_rs_mapping_table_row = row;
    for (unsigned k : k_indexes) {
      config.freq_allocation_ref_idx.push_back(k);
    }
    config.symbol_l0     = symbol_l0;
    config.symbol_l1     = symbol_l1;
    config.cdm           = cdms.at(cdm_type);
    config.freq_density  = densities.at(density);
    config.scrambling_id = scrambling_id;
    config.amplitude     = static_cast<float>(amplitude);
    // Unlike `make_identity`, without a share of 1/sqrt(ports) for each port.
    precoding_weight_matrix mimo(nof_ports, nof_ports);
    precoding_beam_list     beams;
    for (unsigned i = 0; i != nof_ports; ++i) {
      for (unsigned j = 0; j != nof_ports; ++j) {
        mimo.set_coefficient(cf_t(i == j ? 1.0F : 0.0F, 0.0F), i, j);
      }
      beams.push_back(to_beam_id(i));
    }
    config.precoding_and_beamforming = precoding_beamforming_configuration::make_wideband(mimo, beams);

    if (auto result = csi_rs_validator_->is_valid(config); !result.has_value()) {
      throw std::invalid_argument("ocudu rejected the CSI-RS: " + result.error());
    }
    csi_rs_->map(grid.writer(), config);
  }

  /// Write one PRS resource on port 0. Resource blocks count from Point A, where the grid starts.
  void prs(PyResourceGrid&    grid,
           unsigned           sfn,
           unsigned           slot_index,
           unsigned           numerology,
           const std::string& cyclic_prefix_name,
           unsigned           start_rb,
           unsigned           nof_rb,
           unsigned           sequence_id,
           unsigned           comb_size,
           unsigned           comb_offset,
           unsigned           start_symbol,
           unsigned           nof_symbols,
           double             power_offset_db)
  {
    if (start_rb + nof_rb > grid.nof_prb()) {
      throw std::invalid_argument("The PRS leaves the grid.");
    }
    prs_generator_configuration config;
    config.slot                      = slot_point(numerology, sfn, slot_index);
    config.cp                        = parse_cp(cyclic_prefix_name);
    config.n_id_prs                  = sequence_id;
    config.comb_size                 = static_cast<prs_comb_size>(comb_size);
    config.comb_offset               = comb_offset;
    config.duration                  = static_cast<prs_num_symbols>(nof_symbols);
    config.start_symbol              = start_symbol;
    config.prb_start                 = start_rb;
    config.freq_alloc                = {start_rb, start_rb + nof_rb};
    config.power_offset_dB           = static_cast<float>(power_offset_db);
    config.precoding_and_beamforming = single_port_precoding();
    if (auto result = prs_validator_->is_valid(config); !result.has_value()) {
      throw std::invalid_argument("ocudu rejected the PRS: " + result.error());
    }
    prs_->generate(grid.writer(), config);
  }

  /// Write one SS/PBCH block into the grid.
  ///
  /// `mib_payload` is the 24 MIB bits, most significant first, *without* the
  /// timing bits — ocudu adds those from the slot.
  void ssb(PyResourceGrid&             grid,
           unsigned                    sfn,
           unsigned                    slot_index,
           unsigned                    numerology,
           unsigned                    pci,
           double                      beta_pss_db,
           unsigned                    ssb_idx,
           unsigned                    l_max,
           unsigned                    common_scs_khz,
           unsigned                    subcarrier_offset,
           unsigned                    offset_to_point_a,
           const std::string&          pattern_case,
           const std::vector<uint8_t>& mib_payload,
           const std::vector<uint8_t>& ports,
           unsigned                    cell_bandwidth_prb)
  {
    if (mib_payload.size() != ssb_processor::MIB_PAYLOAD_SIZE) {
      throw std::invalid_argument("MIB payload must be " + std::to_string(ssb_processor::MIB_PAYLOAD_SIZE) +
                                  " bits, got " + std::to_string(mib_payload.size()) + ".");
    }

    ssb_processor::pdu_t pdu;
    pdu.slot              = slot_point(numerology, sfn, slot_index);
    pdu.phys_cell_id      = static_cast<pci_t>(pci);
    pdu.beta_pss          = parse_beta_pss(beta_pss_db);
    pdu.ssb_idx           = static_cast<ssb_id_t>(ssb_idx);
    pdu.L_max             = l_max;
    pdu.common_scs        = parse_scs(common_scs_khz);
    pdu.subcarrier_offset = ssb_subcarrier_offset(static_cast<uint8_t>(subcarrier_offset));
    pdu.offset_to_pointA  = ssb_offset_to_pointA(static_cast<uint16_t>(offset_to_point_a));
    pdu.pattern_case      = parse_ssb_case(pattern_case);
    std::copy(mib_payload.begin(), mib_payload.end(), pdu.mib_payload.begin());
    pdu.precoding_and_beamforming = replicate_on_ports(ports);

    // Validate before processing: ocudu's processors assume a valid PDU and are
    // free to misbehave on one that is not, so an out-of-range value should
    // surface here as a Python exception rather than as a corrupt grid.
    if (auto result = ssb_validator_->is_valid(pdu, cell_bandwidth_prb); !result.has_value()) {
      throw std::invalid_argument("ocudu rejected the SSB PDU: " + result.error());
    }
    ssb_->process(grid.writer(), pdu);
  }

  /// Write one PDCCH candidate, carrying one DCI, into the grid.
  void pdcch(PyResourceGrid&    grid,
             unsigned           sfn,
             unsigned           slot_index,
             unsigned           numerology,
             const std::string& cyclic_prefix_name,
             unsigned           bwp_start_rb,
             unsigned           bwp_size_rb,
             unsigned           start_symbol_index,
             unsigned           duration,
             const std::vector<uint8_t>& frequency_resources,
             const std::string&          cce_to_reg_mapping,
             unsigned                    reg_bundle_size,
             unsigned                    interleaver_size,
             unsigned                    shift_index,
             unsigned                    rnti,
             unsigned                    n_id_pdcch_dmrs,
             unsigned                    n_id_pdcch_data,
             unsigned                    n_rnti,
             unsigned                    cce_index,
             unsigned                    aggregation_level_value,
             double                      dmrs_power_offset_db,
             double                      data_power_offset_db,
             const std::string&          payload_bits)
  {
    pdcch_processor::pdu_t pdu;
    pdu.slot = slot_point(numerology, sfn, slot_index);
    pdu.cp   = parse_cp(cyclic_prefix_name);

    pdu.coreset.bwp_start_rb       = bwp_start_rb;
    pdu.coreset.bwp_size_rb        = bwp_size_rb;
    pdu.coreset.start_symbol_index = start_symbol_index;
    pdu.coreset.duration           = duration;
    pdu.coreset.cce_to_reg_mapping = parse_cce_mapping(cce_to_reg_mapping);
    pdu.coreset.reg_bundle_size    = reg_bundle_size;
    pdu.coreset.interleaver_size   = interleaver_size;
    pdu.coreset.shift_index        = shift_index;

    // The CORESET frequency domain is a bitmap over groups of six RBs
    // (TS 38.331 `frequencyDomainResources`), not over RBs.
    pdu.coreset.frequency_resources = freq_resource_bitmap(pdcch_constants::MAX_NOF_FREQ_RESOURCES);
    for (size_t i = 0; i != frequency_resources.size() && i != pdcch_constants::MAX_NOF_FREQ_RESOURCES; ++i) {
      if (frequency_resources[i]) {
        pdu.coreset.frequency_resources.set(i);
      }
    }

    pdu.dci.rnti                  = to_rnti(rnti);
    pdu.dci.n_id_pdcch_dmrs       = n_id_pdcch_dmrs;
    pdu.dci.n_id_pdcch_data       = n_id_pdcch_data;
    pdu.dci.n_rnti                = n_rnti;
    pdu.dci.cce_index             = cce_index;
    pdu.dci.dci_aggregation_level = parse_aggregation_level(aggregation_level_value);
    pdu.dci.dmrs_power_offset_dB  = static_cast<float>(dmrs_power_offset_db);
    pdu.dci.data_power_offset_dB  = static_cast<float>(data_power_offset_db);
    pdu.dci.precoding_and_beamforming = single_port_precoding();

    for (uint8_t bit : parse_bits(payload_bits)) {
      pdu.dci.payload.push_back(bit);
    }

    if (auto result = pdcch_validator_->is_valid(pdu); !result.has_value()) {
      throw std::invalid_argument("ocudu rejected the PDCCH PDU: " + result.error());
    }
    pdcch_->process(grid.writer(), pdu);
  }

  /// One codeword: modulation, redundancy version, target code rate and the
  /// transport block *without* its CRC.
  using codeword_args = std::tuple<std::string, unsigned, double, std::vector<uint8_t>>;
  /// REs to map around: first RB, end RB (exclusive), RB step, a 12-bit
  /// subcarrier mask and a symbol mask, both as bit strings.
  using reserved_args = std::tuple<unsigned, unsigned, unsigned, std::string, std::string>;
  /// PT-RS: time density, frequency density, RE offset, EPRE over PDSCH data in dB.
  using ptrs_args = std::tuple<unsigned, unsigned, unsigned, double>;

  /// Encode one or two transport blocks and write the PDSCH into the grid.
  ///
  /// ocudu attaches each CRC, segments, LDPC-encodes, rate-matches, scrambles
  /// and modulates. The power ratios go through untouched, in ocudu's own sign:
  /// it applies them as SSS over PDSCH.
  void pdsch(PyResourceGrid&                   grid,
             unsigned                          sfn,
             unsigned                          slot_index,
             unsigned                          numerology,
             const std::string&                cyclic_prefix_name,
             unsigned                          rnti,
             unsigned                          bwp_start_rb,
             unsigned                          bwp_size_rb,
             const std::vector<uint8_t>&       vrbs,
             const std::string&                trans_type,
             unsigned                          coreset_start,
             unsigned                          initial_bwp_size,
             unsigned                          bundle_size,
             unsigned                          start_symbol_index,
             unsigned                          nof_symbols,
             const std::vector<codeword_args>& codewords,
             unsigned                          n_id,
             const std::string&                dmrs_symbol_mask_bits,
             unsigned                          dmrs_config_type_value,
             unsigned                          scrambling_id,
             bool                              n_scid,
             unsigned                          nof_cdm_groups_without_data,
             const std::vector<unsigned>&      dmrs_ports,
             bool                              ref_point_prb0,
             double                            ratio_pdsch_dmrs_to_sss_db,
             double                            ratio_pdsch_data_to_sss_db,
             unsigned                          tbs_lbrm_bits,
             const std::vector<reserved_args>& reserved,
             const std::optional<ptrs_args>&   ptrs)
  {
    pdsch_processor::pdu_t pdu;
    pdu.slot         = slot_point(numerology, sfn, slot_index);
    pdu.rnti         = to_rnti(rnti);
    pdu.bwp_start_rb = bwp_start_rb;
    pdu.bwp_size_rb  = bwp_size_rb;
    pdu.cp           = parse_cp(cyclic_prefix_name);

    if (codewords.empty() || codewords.size() > pdsch_processor::MAX_NOF_TRANSPORT_BLOCKS) {
      throw std::invalid_argument("A PDSCH carries one or two codewords, got " + std::to_string(codewords.size()) + ".");
    }
    for (const auto& [modulation, rv, target_code_rate, payload] : codewords) {
      pdsch_processor::codeword_description cw;
      cw.modulation = parse_modulation(modulation);
      cw.rv         = rv;
      // TS 38.212 §7.2.2 picks the base graph from the code rate and the transport
      // block size; getting it wrong changes the encoding entirely, so it comes
      // from ocudu's own helper rather than from the projection.
      cw.ldpc_base_graph =
          get_ldpc_base_graph(static_cast<float>(target_code_rate), units::bits(payload.size() * 8));
      pdu.codewords.push_back(cw);
    }

    pdu.n_id                        = n_id;
    pdu.ref_point                   = ref_point_prb0 ? pdsch_processor::pdu_t::PRB0 : pdsch_processor::pdu_t::CRB0;
    pdu.dmrs_symbol_mask            = parse_symbol_mask(dmrs_symbol_mask_bits);
    pdu.dmrs                        = (dmrs_config_type_value == 1) ? dmrs_config_type::type1 : dmrs_config_type::type2;
    pdu.scrambling_id               = scrambling_id;
    pdu.n_scid                      = n_scid;
    pdu.nof_cdm_groups_without_data = nof_cdm_groups_without_data;

    // A contiguous run of VRBs is what allocation type 1 is, and the same mask
    // describes type 0; the two differ only in how a DCI spells them.
    pdu.freq_alloc = rb_allocation::make_type0(
        parse_vrbs(vrbs),
        parse_trans_type(trans_type, bwp_start_rb, bwp_size_rb, coreset_start, initial_bwp_size, bundle_size));
    pdu.start_symbol_index = start_symbol_index;
    pdu.nof_symbols        = nof_symbols;
    pdu.tbs_lbrm           = units::bytes(tbs_lbrm_bits / 8);

    // Rate matching around anything else occupying these resource elements — the
    // SS/PBCH block above all (TS 38.214 §5.1.4). Without this the encoder maps a
    // codeword onto resource elements that a later channel overwrites, so the
    // transport block is short of exactly those bits and no receiver can recover
    // it.
    for (const auto& [rb_begin, rb_end, rb_step, re_mask_bits, symbols] : reserved) {
      if (rb_begin >= rb_end || rb_step == 0 || re_mask_bits.size() != NOF_SUBCARRIERS_PER_RB) {
        throw std::invalid_argument("A reserved pattern needs an RB extent, a step and a 12-bit subcarrier mask.");
      }
      re_prb_mask                re_mask;
      const std::vector<uint8_t> mask = parse_bits(re_mask_bits);
      for (unsigned k = 0; k != NOF_SUBCARRIERS_PER_RB; ++k) {
        if (mask[k]) {
          re_mask.set(k);
        }
      }
      merge_reserved(pdu.reserved, re_pattern(rb_begin, rb_end, rb_step, re_mask, parse_symbol_mask(symbols)));
    }

    if (ptrs) {
      const auto& [time_density, freq_density, re_offset, ratio_db] = *ptrs;
      if ((time_density != 1 && time_density != 2 && time_density != 4) || (freq_density != 2 && freq_density != 4) ||
          re_offset > 3) {
        throw std::invalid_argument("PT-RS densities must be L = 1, 2, 4 and K = 2, 4, and the RE offset 0..3.");
      }
      pdsch_processor::ptrs_configuration cfg;
      cfg.time_density               = static_cast<ptrs_time_density>(time_density);
      cfg.freq_density               = static_cast<ptrs_frequency_density>(freq_density);
      cfg.re_offset                  = static_cast<ptrs_re_offset>(re_offset);
      cfg.ratio_ptrs_to_pdsch_data_dB = static_cast<float>(ratio_db);
      pdu.ptrs                       = cfg;
    }

    pdu.ratio_pdsch_dmrs_to_sss_dB = static_cast<float>(ratio_pdsch_dmrs_to_sss_db);
    pdu.ratio_pdsch_data_to_sss_dB = static_cast<float>(ratio_pdsch_data_to_sss_db);
    // Identity precoding maps each layer to its own antenna port (layer i → port
    // i); rank-4 drives all four TX ports. A blind receiver never needs this
    // matrix — it estimates the effective channel H·W from the DM-RS, which is
    // precoded identically.
    const unsigned nof_layers = dmrs_ports.size();
    if (nof_layers == 0 || nof_layers > precoding_constants::MAX_NOF_LAYERS || nof_layers > grid.nof_ports()) {
      throw std::invalid_argument("A PDSCH needs one DM-RS port per layer and one grid port per layer; got " +
                                  std::to_string(nof_layers) + " for a " + std::to_string(grid.nof_ports()) +
                                  "-port grid.");
    }
    pdu.precoding_and_beamforming =
        (nof_layers == 1) ? single_port_precoding()
                          : precoding_beamforming_configuration::make_wideband(make_identity(nof_layers));
    pdu.dmrs_ports = dmrs_port_mask(DMRS_MAX_NPORTS);
    for (unsigned port : dmrs_ports) {
      if (port >= DMRS_MAX_NPORTS) {
        throw std::invalid_argument("DM-RS port " + std::to_string(1000 + port) + " does not exist.");
      }
      pdu.dmrs_ports.set(port);
    }

    if (auto result = pdsch_validator_->is_valid(pdu, grid.nof_prb()); !result.has_value()) {
      throw std::invalid_argument("ocudu rejected the PDSCH PDU: " + result.error());
    }

    // The buffers must outlive process(); the software processor is synchronous,
    // but keeping them in a member makes that independent of which one is built.
    tb_buffers_.clear();
    static_vector<shared_transport_block, pdsch_processor::MAX_NOF_TRANSPORT_BLOCKS> data;
    for (const auto& cw : codewords) {
      tb_buffers_.push_back(std::get<3>(cw));
    }
    for (const auto& tb : tb_buffers_) {
      data.push_back(shared_transport_block(span<const uint8_t>(tb)));
    }

    blocking_pdsch_notifier notifier;
    pdsch_->process(grid.writer(), notifier, std::move(data), pdu);
    if (!notifier.finished()) {
      throw std::runtime_error(
          "PDSCH processing did not complete synchronously; this build needs an asynchronous driver.");
    }
  }

private:
  template <typename T>
  static void require(const T& ptr, const char* what)
  {
    if (!ptr) {
      throw std::runtime_error(std::string("Could not build ocudu's ") + what + " factory.");
    }
  }

  std::unique_ptr<ssb_processor>       ssb_;
  std::unique_ptr<ssb_pdu_validator>   ssb_validator_;
  std::unique_ptr<pdcch_processor>     pdcch_;
  std::unique_ptr<pdcch_pdu_validator> pdcch_validator_;
  std::unique_ptr<pdsch_processor>     pdsch_;
  std::unique_ptr<pdsch_pdu_validator> pdsch_validator_;

  std::unique_ptr<nzp_csi_rs_generator>               csi_rs_;
  std::unique_ptr<nzp_csi_rs_configuration_validator> csi_rs_validator_;
  std::unique_ptr<prs_generator>                      prs_;
  std::unique_ptr<prs_generator_validator>            prs_validator_;
  std::vector<std::vector<uint8_t>>    tb_buffers_;
};

// ---- OFDM ----

/// Grid to baseband, one slot at a time.
class PyOfdmModulator
{
public:
  PyOfdmModulator(unsigned numerology, unsigned bw_rb, unsigned dft_size, const std::string& cp, double scale,
                  double centre_freq_hz)
  {
    ofdm_modulator_configuration cfg;
    cfg.numerology     = numerology;
    cfg.bw_rb          = bw_rb;
    cfg.dft_size       = dft_size;
    cfg.cp             = parse_cp(cp);
    cfg.scale          = static_cast<float>(scale);
    cfg.center_freq_Hz = centre_freq_hz;

    ofdm_factory_generic_configuration factory_cfg;
    factory_cfg.dft_factory = make_dft_factory();
    auto factory            = create_ofdm_modulator_factory_generic(factory_cfg);
    if (!factory) {
      throw std::runtime_error("Could not build ocudu's OFDM modulator factory.");
    }
    modulator_ = factory->create_ofdm_slot_modulator(cfg);
    symbol_    = factory->create_ofdm_symbol_modulator(cfg);
    if (!modulator_ || !symbol_) {
      throw std::runtime_error("Could not build the OFDM modulator; check the DFT size against the bandwidth.");
    }
  }

  unsigned slot_size(unsigned slot_index) const { return modulator_->get_slot_size(slot_index); }
  unsigned symbol_size(unsigned symbol_index) const { return symbol_->get_symbol_size(symbol_index); }

  /// Modulate a whole slot into baseband samples.
  ///
  /// The slot index matters: with a normal cyclic prefix the first symbol of
  /// every half-subframe carries a longer CP (TS 38.211 §5.3.1), so slots do
  /// not all produce the same number of samples.
  ///
  /// ocudu's modulator produces complex int16, scaled so an amplitude of one
  /// after its inverse DFT and `scale` is int16 full scale, and *saturates*
  /// anything beyond. The samples come back as complex64 in those units
  /// (`int16 / 32767`), so they are exactly ocudu's integers, and a sample at
  /// ±1.0 is one that clipped.
  py::array_t<std::complex<float>> modulate(const PyResourceGrid& grid, unsigned port, unsigned slot_index)
  {
    if (port >= grid.nof_ports()) {
      throw std::invalid_argument("Port " + std::to_string(port) + " is outside a " +
                                  std::to_string(grid.nof_ports()) + "-port grid.");
    }
    unsigned n = modulator_->get_slot_size(slot_index);
    // The modulator mixes every grid port through these weights (beamforming);
    // a one-hot vector modulates the single port asked for.
    std::vector<cf_t> weights(grid.nof_ports(), cf_t(0.0F, 0.0F));
    weights[port] = cf_t(1.0F, 0.0F);

    ci16_buffer_.resize(n);
    modulator_->modulate(ci16_buffer_, grid.reader(), weights, slot_index);

    py::array_t<std::complex<float>> out(n);
    auto*                            dst = out.mutable_data();
    for (unsigned i = 0; i != n; ++i) {
      dst[i] = std::complex<float>(static_cast<float>(ci16_buffer_[i].real()) / ocuduvec::scaling_factor_ci16_to_cf,
                                   static_cast<float>(ci16_buffer_[i].imag()) / ocuduvec::scaling_factor_ci16_to_cf);
    }
    return out;
  }

private:
  std::unique_ptr<ofdm_slot_modulator>   modulator_;
  std::unique_ptr<ofdm_symbol_modulator> symbol_;
  std::vector<ci16_t>                    ci16_buffer_;
};

/// complex64 samples in int16 full-scale units (see `PyOfdmModulator::modulate`)
/// to the complex int16 ocudu's demodulator reads: rounded half-to-even and
/// saturated, as ocudu converts. Lossless for samples the modulator produced.
static void to_ci16(std::vector<ci16_t>& out, span<const cf_t> in)
{
  out.resize(in.size());
  ocuduvec::convert(span<int16_t>(reinterpret_cast<int16_t*>(out.data()), 2 * out.size()),
                    in,
                    ocuduvec::scaling_factor_cf_to_ci16);
}

/// Baseband back to a grid — the receiver's front end.
class PyOfdmDemodulator
{
public:
  PyOfdmDemodulator(unsigned numerology, unsigned bw_rb, unsigned dft_size, const std::string& cp,
                    unsigned nof_samples_window_offset, double scale, double centre_freq_hz)
  {
    ofdm_demodulator_configuration cfg;
    cfg.numerology                = numerology;
    cfg.bw_rb                     = bw_rb;
    cfg.dft_size                  = dft_size;
    cfg.cp                        = parse_cp(cp);
    cfg.nof_samples_window_offset = nof_samples_window_offset;
    cfg.scale                     = static_cast<float>(scale);
    cfg.center_freq_Hz            = centre_freq_hz;

    ofdm_factory_generic_configuration factory_cfg;
    factory_cfg.dft_factory = make_dft_factory();
    auto factory            = create_ofdm_demodulator_factory_generic(factory_cfg);
    if (!factory) {
      throw std::runtime_error("Could not build ocudu's OFDM demodulator factory.");
    }
    demodulator_ = factory->create_ofdm_slot_demodulator(cfg);
    symbol_      = factory->create_ofdm_symbol_demodulator(cfg);
    if (!demodulator_ || !symbol_) {
      throw std::runtime_error("Could not build the OFDM demodulator; check the DFT size against the bandwidth.");
    }
  }

  unsigned slot_size(unsigned slot_index) const { return demodulator_->get_slot_size(slot_index); }
  unsigned symbol_size(unsigned symbol_index) const { return symbol_->get_symbol_size(symbol_index); }

  void demodulate(PyResourceGrid&                                                            grid,
                  py::array_t<std::complex<float>, py::array::c_style | py::array::forcecast> samples,
                  unsigned                                                                    port,
                  unsigned                                                                    slot_index)
  {
    unsigned expected = demodulator_->get_slot_size(slot_index);
    if (static_cast<unsigned>(samples.size()) != expected) {
      throw std::invalid_argument("Slot " + std::to_string(slot_index) + " needs " + std::to_string(expected) +
                                  " samples, got " + std::to_string(samples.size()) + ".");
    }
    span<const cf_t> buffer(reinterpret_cast<const cf_t*>(samples.data()), expected);
    to_ci16(ci16_buffer_, buffer);
    demodulator_->demodulate(grid.writer(), ci16_buffer_, port, slot_index);
  }

  /// Demodulate a single OFDM symbol. The blind receiver needs this: before it
  /// knows the frame boundary it cannot address whole slots.
  void demodulate_symbol(PyResourceGrid&                                                            grid,
                         py::array_t<std::complex<float>, py::array::c_style | py::array::forcecast> samples,
                         unsigned                                                                    port,
                         unsigned                                                                    symbol_index)
  {
    unsigned expected = symbol_->get_symbol_size(symbol_index);
    if (static_cast<unsigned>(samples.size()) != expected) {
      throw std::invalid_argument("Symbol " + std::to_string(symbol_index) + " needs " + std::to_string(expected) +
                                  " samples, got " + std::to_string(samples.size()) + ".");
    }
    span<const cf_t> buffer(reinterpret_cast<const cf_t*>(samples.data()), expected);
    to_ci16(ci16_buffer_, buffer);
    symbol_->demodulate(grid.writer(), ci16_buffer_, port, symbol_index);
  }

private:
  std::unique_ptr<ofdm_slot_demodulator>   demodulator_;
  std::unique_ptr<ofdm_symbol_demodulator> symbol_;
  std::vector<ci16_t>                      ci16_buffer_;
};

// ---- PBCH decoding ----
//
// ocudu encodes PBCH but never decodes it — it is a gNB, and PBCH is something
// a gNB only ever transmits. What follows runs `pbch_encoder_impl.cpp` backwards
// step for step, with every step performed by the same ocudu component that
// performed it forwards: its polar rate dematcher, its polar decoder, its
// interleaver, its CRC. The only thing written here is the order they run in and
// the inverse of the payload permutation.
//
// TS 38.212 §7.1: A = 32 payload bits, 24-bit CRC, polar N = 512, E = 864.

/// The bit permutation of TS 38.212 §7.1.1, copied from `pbch_encoder_impl.cpp`.
/// `G[i]` is where payload bit `i` lands in the interleaved payload.
constexpr std::array<uint32_t, 32> PBCH_G = {16, 23, 18, 17, 8,  30, 10, 6,  24, 7,  0,
                                             5,  3,  2,  1,  4,  9,  11, 12, 13, 14, 15,
                                             19, 20, 21, 22, 25, 26, 27, 28, 29, 31};

constexpr unsigned PBCH_A            = 32;
constexpr unsigned PBCH_A_HAT        = 24;
constexpr unsigned PBCH_CRC_LEN      = 24;
constexpr unsigned PBCH_B            = PBCH_A + PBCH_CRC_LEN;
constexpr unsigned PBCH_E            = 864;
constexpr unsigned PBCH_POLAR_N_LOG  = 9;
constexpr unsigned PBCH_POLAR_N      = 1U << PBCH_POLAR_N_LOG;
constexpr unsigned PBCH_SFN_BEGIN    = 1;
constexpr unsigned PBCH_SFN_LENGTH   = 6;

class PyPbchDecoder
{
public:
  PyPbchDecoder()
  {
    auto polar = create_polar_factory_sw();
    auto crc    = create_crc_calculator_factory_sw("auto");
    scrambler_  = create_pseudo_random_generator_sw_factory()->create();
    dematcher_  = polar->create_rate_dematcher();
    decoder_    = polar->create_decoder(PBCH_POLAR_N_LOG);
    deallocator_ = polar->create_deallocator();
    interleaver_ = polar->create_interleaver();
    code_        = polar->create_code();
    crc24c_      = crc->create(crc_generator_poly::CRC24C);
    if (!scrambler_ || !dematcher_ || !decoder_ || !deallocator_ || !interleaver_ || !code_ || !crc24c_) {
      throw std::runtime_error("Could not build ocudu's polar decoding chain.");
    }
    code_->set(PBCH_B, PBCH_E, PBCH_POLAR_N_LOG, polar_code_ibil::not_present);
  }

  /// Decode 864 soft bits into a MIB.
  ///
  /// The scrambling of TS 38.211 §7.3.3.1 depends on `v`, built from the 2nd and
  /// 3rd least significant bits of the SFN — which are themselves inside the
  /// payload being descrambled. A receiver cannot know them in advance, so it
  /// tries all four and keeps whichever passes CRC. That is what a real UE does;
  /// there is no cleverer way round the circularity.
  py::dict decode(py::array_t<double, py::array::c_style | py::array::forcecast> llrs, unsigned pci,
                  unsigned l_max, unsigned ssb_idx)
  {
    if (llrs.size() != PBCH_E) {
      throw std::invalid_argument("PBCH needs " + std::to_string(PBCH_E) + " soft bits, got " +
                                  std::to_string(llrs.size()) + ".");
    }

    std::vector<log_likelihood_ratio> soft(PBCH_E);
    auto                              view = llrs.unchecked<1>();
    for (py::ssize_t i = 0; i != llrs.size(); ++i) {
      // log_likelihood_ratio saturates at +/-127; clamping here keeps a
      // confident input from wrapping into the opposite decision.
      double value = std::max(-127.0, std::min(127.0, view(i)));
      soft[i]      = static_cast<int8_t>(std::lround(value));
    }

    // Undo the bit scrambling of TS 38.211 §7.3.3.1. `pbch_modulator_impl`
    // applies it after rate matching, seeded with the cell identity and offset
    // by the three least significant bits of the SSB index — so a receiver that
    // skips it feeds the polar decoder a codeword XORed with a pseudo-random
    // sequence, which is indistinguishable from noise. ocudu's generator has an
    // overload for soft bits: XOR on a bit is a sign flip on its LLR.
    scrambler_->init(pci);
    scrambler_->advance((ssb_idx & 0x7U) * PBCH_E);
    std::vector<log_likelihood_ratio> descrambled(PBCH_E);
    scrambler_->apply_xor(descrambled, soft);

    std::vector<log_likelihood_ratio> dematched(PBCH_POLAR_N);
    dematcher_->rate_dematch(dematched, descrambled, *code_);

    std::vector<uint8_t> allocated(PBCH_POLAR_N);
    decoder_->decode(allocated, dematched, *code_);

    std::vector<uint8_t> interleaved(PBCH_B);
    deallocator_->deallocate(interleaved, allocated, *code_);

    std::vector<uint8_t> b(PBCH_B);
    interleaver_->interleave(b, interleaved, polar_interleaver_direction::rx);

    // CRC is over the 32 scrambled payload bits; the last 24 carry the checksum.
    span<const uint8_t> a_prime(b.data(), PBCH_A);
    unsigned            expected = 0;
    for (unsigned i = 0; i != PBCH_CRC_LEN; ++i) {
      expected = (expected << 1U) | b[PBCH_A + i];
    }
    bool crc_ok = (crc24c_->calculate_bit(a_prime) == expected);

    py::dict out;
    out["crc_ok"] = crc_ok;
    if (!crc_ok) {
      out["payload"] = py::list();
      return out;
    }

    // Descramble. Every candidate v is tried; the bits that are *excluded* from
    // scrambling (SFN 2nd/3rd LSB, half frame, and the SSB index bits when
    // L_max is 64) are exactly the ones needed to compute v, so recovering them
    // is unconditional and v only has to be right for the remainder.
    std::vector<uint8_t> a(PBCH_A);
    unsigned             m = (l_max == 64) ? (PBCH_A - 6) : (PBCH_A - 3);
    unsigned             v = 2U * b[PBCH_G[PBCH_SFN_LENGTH + 1]] + b[PBCH_G[PBCH_SFN_LENGTH + 2]];
    descramble(a, a_prime, pci, m, v, l_max);

    py::list payload;
    for (unsigned i = 0; i != PBCH_A; ++i) {
      payload.append(static_cast<int>(a[i]));
    }
    out["payload"] = payload;
    out["v"]       = v;

    // Undo the permutation to recover the MIB and the fields carried alongside.
    for (auto item : unpack_fields(a, l_max)) {
      out[item.first] = item.second;
    }
    return out;
  }

private:
  void descramble(std::vector<uint8_t>& a, span<const uint8_t> a_prime, unsigned pci, unsigned m, unsigned v,
                  unsigned l_max)
  {
    scrambler_->init(pci);
    scrambler_->advance(m * v);
    static_bit_buffer<PBCH_A> c(PBCH_A);
    scrambler_->generate(c);

    for (unsigned i = 0, j = 0; i != PBCH_A; ++i) {
      uint8_t s_i = c.extract(j, 1);
      bool    is_ssb_idx =
          (i == PBCH_G[11] || i == PBCH_G[12] || i == PBCH_G[13]) && l_max == 64;
      if (is_ssb_idx || i == PBCH_G[10] || i == PBCH_G[PBCH_SFN_LENGTH + 2] || i == PBCH_G[PBCH_SFN_LENGTH + 1]) {
        s_i = 0;
      } else {
        j++;
      }
      a[i] = a_prime[i] ^ s_i;
    }
  }

  /// Invert `payload_generate`: pull the 24 MIB bits and the timing fields back
  /// out of the permuted 32-bit payload.
  static py::dict unpack_fields(const std::vector<uint8_t>& a, unsigned l_max)
  {
    std::vector<uint8_t> mib(PBCH_A_HAT);
    unsigned             j_sfn = 0, j_other = 14;
    for (unsigned i = 0; i != PBCH_A_HAT; ++i) {
      if (i >= PBCH_SFN_BEGIN && i < (PBCH_SFN_BEGIN + PBCH_SFN_LENGTH)) {
        mib[i] = a[PBCH_G[j_sfn++]];
      } else {
        mib[i] = a[PBCH_G[j_other++]];
      }
    }

    // The four least significant SFN bits sit outside the MIB proper; the six
    // most significant ones are inside it.
    unsigned sfn_lsb = 0;
    for (unsigned k = 0; k != 4; ++k) {
      sfn_lsb = (sfn_lsb << 1U) | a[PBCH_G[j_sfn++]];
    }
    unsigned sfn_msb = 0;
    for (unsigned k = 0; k != PBCH_SFN_LENGTH; ++k) {
      sfn_msb = (sfn_msb << 1U) | mib[PBCH_SFN_BEGIN + k];
    }

    py::dict out;
    py::list mib_bits;
    for (uint8_t bit : mib) {
      mib_bits.append(static_cast<int>(bit));
    }
    out["mib"]              = mib_bits;
    out["sfn"]              = (sfn_msb << 4U) | sfn_lsb;
    out["half_radio_frame"] = static_cast<bool>(a[PBCH_G[10]]);
    if (l_max == 64) {
      out["ssb_index_msb"] = (a[PBCH_G[11]] << 2U) | (a[PBCH_G[12]] << 1U) | a[PBCH_G[13]];
    } else {
      out["k_ssb_msb"] = a[PBCH_G[11]];
    }
    return out;
  }

  std::unique_ptr<pseudo_random_generator> scrambler_;
  std::unique_ptr<polar_rate_dematcher>    dematcher_;
  std::unique_ptr<polar_decoder>           decoder_;
  std::unique_ptr<polar_deallocator>       deallocator_;
  std::unique_ptr<polar_interleaver>       interleaver_;
  std::unique_ptr<polar_code>              code_;
  std::unique_ptr<crc_calculator>          crc24c_;
};

// ---- DCI decoding ----
//
// The same trick as PBCH, applied to `pdcch_encoder_impl.cpp` and
// `pdcch_modulator_impl.cpp`. TS 38.212 §7.3: 24-bit CRC whose last 16 parity
// bits are XORed with the RNTI, polar coded with nMax = 9, rate matched to E.
// TS 38.211 §7.3.2.3 then scrambles the coded bits before QPSK mapping.
//
// The RNTI mask is the whole point of the exercise. A UE does not know which of
// the candidate locations in a search space carries a DCI for it, so it decodes
// every one and keeps those whose CRC checks out *after* unmasking with the RNTI
// it was looking for. Nothing else distinguishes a candidate that carries its
// DCI from one that carries someone else's, or from noise.

constexpr unsigned DCI_CRC_LEN  = pdcch_constants::NOF_CRC_BITS;
constexpr unsigned DCI_RNTI_LEN = 16;

class PyDciDecoder
{
public:
  PyDciDecoder()
  {
    auto polar   = create_polar_factory_sw();
    auto crc     = create_crc_calculator_factory_sw("auto");
    scrambler_   = create_pseudo_random_generator_sw_factory()->create();
    dematcher_   = polar->create_rate_dematcher();
    // The encoder sets the code with nMax = NMAX_LOG - 1; a decoder built for
    // that maximum handles every smaller N the rate matcher picks.
    decoder_     = polar->create_decoder(polar_code::NMAX_LOG - 1);
    deallocator_ = polar->create_deallocator();
    interleaver_ = polar->create_interleaver();
    code_        = polar->create_code();
    crc24c_      = crc->create(crc_generator_poly::CRC24C);
    if (!scrambler_ || !dematcher_ || !decoder_ || !deallocator_ || !interleaver_ || !code_ || !crc24c_) {
      throw std::runtime_error("Could not build ocudu's polar decoding chain.");
    }
  }

  /// Try one DCI candidate.
  ///
  /// `llrs` are the E soft bits read off the candidate's resource elements, in
  /// mapping order. `payload_size_bits` is the DCI size the receiver is
  /// hypothesising — a UE derives it from the format and the BWP, and gets it
  /// wrong at its peril, since a wrong size shifts the whole codeword.
  py::dict decode(py::array_t<double, py::array::c_style | py::array::forcecast> llrs,
                  unsigned                                                       rnti,
                  unsigned                                                       n_id,
                  unsigned                                                       n_rnti,
                  unsigned                                                       payload_size_bits)
  {
    if (payload_size_bits == 0 || payload_size_bits > pdcch_constants::MAX_DCI_PAYLOAD_SIZE) {
      throw std::invalid_argument("DCI payload size must be in 1.." +
                                  std::to_string(pdcch_constants::MAX_DCI_PAYLOAD_SIZE) + " bits, got " +
                                  std::to_string(payload_size_bits) + ".");
    }
    if (rnti > 0xffffU || n_id >= (1U << 16U) || n_rnti >= (1U << 16U)) {
      throw std::invalid_argument("rnti, n_id and n_rnti are 16-bit quantities.");
    }

    unsigned K = payload_size_bits + DCI_CRC_LEN;
    unsigned E = static_cast<unsigned>(llrs.size());
    if (E == 0 || E % pdcch_constants::NOF_BITS_PER_CCE != 0) {
      throw std::invalid_argument("A PDCCH candidate carries a whole number of CCEs, i.e. a multiple of " +
                                  std::to_string(pdcch_constants::NOF_BITS_PER_CCE) + " soft bits; got " +
                                  std::to_string(E) + ".");
    }
    if (K >= E) {
      throw std::invalid_argument("A DCI of " + std::to_string(payload_size_bits) +
                                  " bits does not fit in a candidate of " + std::to_string(E) + " coded bits.");
    }

    std::vector<log_likelihood_ratio> soft(E);
    auto                              view = llrs.unchecked<1>();
    for (py::ssize_t i = 0; i != llrs.size(); ++i) {
      double value = std::max(-127.0, std::min(127.0, view(i)));
      soft[i]      = static_cast<int8_t>(std::lround(value));
    }

    // TS 38.211 §7.3.2.3. Skipping this leaves the polar decoder a codeword
    // XORed with a pseudo-random sequence — noise, to every practical purpose.
    unsigned c_init = ((n_rnti << 16U) + n_id) % (1U << 31U);
    scrambler_->init(c_init);
    std::vector<log_likelihood_ratio> descrambled(E);
    scrambler_->apply_xor(descrambled, soft);

    code_->set(static_cast<uint16_t>(K), E, polar_code::NMAX_LOG - 1, polar_code_ibil::not_present);

    std::vector<log_likelihood_ratio> dematched(code_->get_N());
    dematcher_->rate_dematch(dematched, descrambled, *code_);

    std::vector<uint8_t> allocated(code_->get_N());
    decoder_->decode(allocated, dematched, *code_);

    std::vector<uint8_t> c_prime(K);
    deallocator_->deallocate(c_prime, allocated, *code_);

    // The encoder interleaves before allocating (TS 38.212 §5.3.1.1); undo it.
    std::vector<uint8_t> c(K);
    interleaver_->interleave(c, c_prime, polar_interleaver_direction::rx);

    py::dict out;
    out["crc_ok"] = check_crc(c, payload_size_bits, rnti);
    py::list payload;
    if (out["crc_ok"].cast<bool>()) {
      for (unsigned i = 0; i != payload_size_bits; ++i) {
        payload.append(static_cast<int>(c[i]));
      }
    }
    out["payload"] = payload;
    return out;
  }

private:
  /// TS 38.212 §7.3.2: rebuild the checksum over 24 leading ones plus the
  /// payload and compare, after taking the RNTI back out of the parity bits.
  bool check_crc(const std::vector<uint8_t>& c, unsigned payload_size_bits, unsigned rnti)
  {
    // `crc_attach` prepends 24 ones before computing the checksum and drops them
    // again afterwards, so the receiver has to put them back.
    std::vector<uint8_t> a_prime(DCI_CRC_LEN + payload_size_bits, 1U);
    std::copy(c.begin(), c.begin() + payload_size_bits, a_prime.begin() + DCI_CRC_LEN);

    // The RNTI is XORed onto the *last* 16 of the 24 parity bits, most
    // significant first.
    std::array<uint8_t, DCI_RNTI_LEN> rnti_bits{};
    for (unsigned i = 0; i != DCI_RNTI_LEN; ++i) {
      rnti_bits[i] = static_cast<uint8_t>((rnti >> (DCI_RNTI_LEN - 1 - i)) & 1U);
    }

    unsigned received = 0;
    for (unsigned i = 0; i != DCI_CRC_LEN; ++i) {
      uint8_t bit = c[payload_size_bits + i];
      if (i >= DCI_CRC_LEN - DCI_RNTI_LEN) {
        bit ^= rnti_bits[i - (DCI_CRC_LEN - DCI_RNTI_LEN)];
      }
      received = (received << 1U) | bit;
    }

    return crc24c_->calculate_bit(a_prime) == received;
  }

  std::unique_ptr<pseudo_random_generator> scrambler_;
  std::unique_ptr<polar_rate_dematcher>    dematcher_;
  std::unique_ptr<polar_decoder>           decoder_;
  std::unique_ptr<polar_deallocator>       deallocator_;
  std::unique_ptr<polar_interleaver>       interleaver_;
  std::unique_ptr<polar_code>              code_;
  std::unique_ptr<crc_calculator>          crc24c_;
};

/// ocudu's Gold sequence, applied to soft bits.
///
/// Every physical channel scrambles its coded bits with the length-31 Gold
/// sequence of TS 38.211 §5.2.1, differing only in the initial state. XORing a
/// bit is flipping the sign of its log-likelihood ratio, which is what ocudu's
/// `apply_xor` overload for `log_likelihood_ratio` does — so a receiver never
/// has to reproduce the sequence, only know the c_init its channel uses.
class PyScrambler
{
public:
  PyScrambler() : generator_(create_pseudo_random_generator_sw_factory()->create())
  {
    if (!generator_) {
      throw std::runtime_error("Could not build ocudu's pseudo-random generator.");
    }
  }

  py::array_t<double> descramble(py::array_t<double, py::array::c_style | py::array::forcecast> llrs, unsigned c_init)
  {
    if (c_init >= (1U << 31U)) {
      throw std::invalid_argument("c_init is a 31-bit quantity, got " + std::to_string(c_init) + ".");
    }

    size_t                            n = static_cast<size_t>(llrs.size());
    std::vector<log_likelihood_ratio> soft(n);
    auto                              view = llrs.unchecked<1>();
    for (size_t i = 0; i != n; ++i) {
      double value = std::max(-127.0, std::min(127.0, view(static_cast<py::ssize_t>(i))));
      soft[i]      = static_cast<int8_t>(std::lround(value));
    }

    generator_->init(c_init);
    std::vector<log_likelihood_ratio> out_llrs(n);
    generator_->apply_xor(out_llrs, soft);

    py::array_t<double> out(static_cast<py::ssize_t>(n));
    auto                w = out.mutable_unchecked<1>();
    for (size_t i = 0; i != n; ++i) {
      w(static_cast<py::ssize_t>(i)) = static_cast<double>(out_llrs[i].to_int());
    }
    return out;
  }

private:
  std::unique_ptr<pseudo_random_generator> generator_;
};

// ---- DL-SCH decoding ----
//
// DL-SCH and UL-SCH share their coding chain (TS 38.212 §7.2 and §6.2), so
// ocudu's *uplink* receive primitives invert the downlink transmitter exactly:
// the rx segmenter reproduces the codeblock split and every codeblock's
// rate-matched length, the rate dematcher undoes bit selection and
// interleaving, and the LDPC decoder recovers the message.
//
// `pusch_decoder` is deliberately not used. It is a stateful, notifier-driven
// object built around a soft-combining buffer pool for H-ARQ retransmissions;
// an offline receiver decoding a captured slot once needs none of that, and
// would have to fabricate an rx_buffer pool to get at the primitives underneath.
// `pusch_decoder_impl.cpp` is nonetheless the reference this follows step for
// step, including its choice of CRC and its codeblock concatenation.

/// Above this transport block size the TB CRC is 24 bits, below it 16
/// (TS 38.212 §7.2.1).
constexpr unsigned MAX_TBS_BITS_CRC16 = 3824;

class PyDlschDecoder
{
public:
  PyDlschDecoder()
  {
    auto crc  = create_crc_calculator_factory_sw("auto");
    segmenter_ = create_ldpc_segmenter_rx_factory_sw()->create();
    dematcher_ = create_ldpc_rate_dematcher_factory_sw("auto")->create();
    // No forced decoding: a codeblock whose CRC fails must report failure, which
    // is what makes a decode result trustworthy. The syndrome early stop is
    // irrelevant here because a CRC is always supplied.
    ldpc_decoder_factory::ldpc_decoder_factory_configuration dec_cfg{};
    dec_cfg.force_decoding      = false;
    dec_cfg.early_stop_syndrome = false;
    decoder_                    = create_ldpc_decoder_factory_sw("auto", dec_cfg)->create();
    crc16_                      = crc->create(crc_generator_poly::CRC16);
    crc24a_                     = crc->create(crc_generator_poly::CRC24A);
    crc24b_                     = crc->create(crc_generator_poly::CRC24B);
    if (!segmenter_ || !dematcher_ || !decoder_ || !crc16_ || !crc24a_ || !crc24b_) {
      throw std::runtime_error("Could not build ocudu's LDPC decoding chain.");
    }
  }

  /// Decode one codeword into its transport block.
  ///
  /// `llrs` are the soft bits of the whole codeword, in the order the modulator
  /// wrote them. Everything else is what a UE reads out of the DCI: the
  /// transport block size it computed, the modulation, the layer count and the
  /// redundancy version.
  py::dict decode(py::array_t<double, py::array::c_style | py::array::forcecast> llrs,
                  unsigned                                                       tbs_bytes,
                  const std::string&                                             modulation,
                  unsigned                                                       nof_layers,
                  unsigned                                                       rv,
                  double                                                         target_code_rate,
                  unsigned                                                       tbs_lbrm_bytes,
                  unsigned                                                       max_iterations)
  {
    modulation_scheme mod = parse_modulation(modulation);
    unsigned          Qm  = get_bits_per_symbol(mod);

    if (tbs_bytes == 0) {
      throw std::invalid_argument("The transport block size must be positive.");
    }
    if (rv > 3) {
      throw std::invalid_argument("The redundancy version must be 0..3, got " + std::to_string(rv) + ".");
    }
    if (nof_layers < 1 || nof_layers > 4) {
      throw std::invalid_argument("The number of layers must be 1..4, got " + std::to_string(nof_layers) + ".");
    }
    if (max_iterations == 0) {
      throw std::invalid_argument("The decoder needs at least one iteration.");
    }

    unsigned nof_llrs = static_cast<unsigned>(llrs.size());
    if (nof_llrs == 0 || nof_llrs % (Qm * nof_layers) != 0) {
      throw std::invalid_argument("The codeword length " + std::to_string(nof_llrs) +
                                  " is not a multiple of the modulation order times the layer count.");
    }

    units::bits          tbs_bits = units::bytes(tbs_bytes).to_bits();
    // TS 38.212 §7.2.2 selects the base graph from the code rate and the
    // transport block size; the transmitter binding uses the same helper, so the
    // two cannot disagree.
    ldpc_base_graph_type base_graph = get_ldpc_base_graph(static_cast<float>(target_code_rate), tbs_bits);
    unsigned             nof_cb     = compute_nof_codeblocks(tbs_bits, base_graph);

    segmenter_config cfg;
    cfg.transport_block_size = units::bytes(tbs_bytes);
    cfg.base_graph           = base_graph;
    cfg.rv                   = rv;
    cfg.mod                  = mod;
    cfg.Nref                 = ldpc::compute_N_ref(units::bytes(tbs_lbrm_bytes), nof_cb).value();
    cfg.nof_layers           = nof_layers;
    cfg.nof_ch_symbols       = nof_llrs / Qm;

    std::vector<log_likelihood_ratio> soft(nof_llrs);
    auto                              view = llrs.unchecked<1>();
    for (py::ssize_t i = 0; i != llrs.size(); ++i) {
      double value = std::max(-127.0, std::min(127.0, view(i)));
      soft[i]      = static_cast<int8_t>(std::lround(value));
    }

    static_vector<described_rx_codeblock, MAX_NOF_SEGMENTS> codeblocks;
    segmenter_->segment(codeblocks, soft, cfg);
    if (codeblocks.size() != nof_cb) {
      throw std::runtime_error("ocudu's segmenter produced " + std::to_string(codeblocks.size()) +
                               " codeblocks where " + std::to_string(nof_cb) + " were expected.");
    }

    // With more than one codeblock each carries its own CRC24B and the transport
    // block keeps a separate CRC24A on top; with one, the codeblock CRC *is* the
    // transport block CRC (TS 38.212 §7.2.1, §5.2.2).
    crc_calculator* cb_crc = crc24b_.get();
    if (nof_cb == 1) {
      cb_crc = (tbs_bits.value() > MAX_TBS_BITS_CRC16) ? crc24a_.get() : crc16_.get();
    }

    std::vector<uint8_t> tb_bytes(tbs_bytes, 0);
    bit_buffer           tb_data = bit_buffer::from_bytes(tb_bytes);

    bool                  all_cb_ok = true;
    unsigned              tb_offset = 0;
    unsigned              tb_checksum = 0;
    py::list              iterations;

    for (unsigned i_cb = 0; i_cb != nof_cb; ++i_cb) {
      const codeblock_metadata& meta = codeblocks[i_cb].second;

      unsigned cb_length     = meta.cb_specific.full_length;
      unsigned inverse_rate  = (base_graph == ldpc_base_graph_type::BG1) ? 3 : 5;
      unsigned msg_length    = cb_length / inverse_rate;
      unsigned nof_data_bits = msg_length - meta.cb_specific.nof_crc_bits - meta.cb_specific.nof_filler_bits;

      // Zeroed rather than merely sized: the dematcher leaves punctured
      // positions untouched, and an LLR of zero is what "no information" means.
      std::vector<log_likelihood_ratio> rm_buffer(cb_length, log_likelihood_ratio(0));
      dematcher_->rate_dematch(rm_buffer, codeblocks[i_cb].first, true, meta);

      dynamic_bit_buffer message(msg_length);

      ldpc_decoder::configuration dec_cfg;
      dec_cfg.base_graph      = meta.tb_common.base_graph;
      dec_cfg.lifting_size    = meta.tb_common.lifting_size;
      dec_cfg.nof_filler_bits = meta.cb_specific.nof_filler_bits;
      dec_cfg.nof_crc_bits    = meta.cb_specific.nof_crc_bits;
      dec_cfg.max_iterations  = max_iterations;

      std::optional<unsigned> nof_iters = decoder_->decode(message, rm_buffer, cb_crc, dec_cfg);
      iterations.append(nof_iters.has_value() ? py::cast(*nof_iters) : py::none());
      if (!nof_iters.has_value()) {
        all_cb_ok = false;
        continue;
      }

      // Codeblocks are zero-padded to a common size, so only the bits the
      // transport block still has room for are real data.
      unsigned nof_new_bits = std::min(static_cast<unsigned>(tb_data.size()) - tb_offset, nof_data_bits);
      ocuduvec::copy_offset(tb_data, tb_offset, message, 0, nof_new_bits);

      if (i_cb + 1 == nof_cb && nof_cb > 1) {
        // The transport block CRC sits immediately after the data in the final
        // codeblock, ahead of that codeblock's own CRC.
        for (unsigned i_byte = 0; i_byte != 3; ++i_byte) {
          tb_checksum = (tb_checksum << 8U) | message.extract(nof_new_bits + i_byte * 8, 8);
        }
      }
      tb_offset += nof_new_bits;
    }

    bool crc_ok = all_cb_ok;
    if (crc_ok && nof_cb > 1) {
      crc_ok = (crc24a_->calculate(tb_data) == tb_checksum);
    }

    py::dict out;
    out["crc_ok"]         = crc_ok;
    out["nof_codeblocks"] = nof_cb;
    out["base_graph"]     = (base_graph == ldpc_base_graph_type::BG1) ? "BG1" : "BG2";
    out["iterations"]     = iterations;
    out["transport_block"] =
        crc_ok ? py::bytes(reinterpret_cast<const char*>(tb_bytes.data()), tb_bytes.size()) : py::bytes();
    return out;
  }

private:
  std::unique_ptr<ldpc_segmenter_rx>   segmenter_;
  std::unique_ptr<ldpc_rate_dematcher> dematcher_;
  std::unique_ptr<ldpc_decoder>        decoder_;
  std::unique_ptr<crc_calculator>      crc16_;
  std::unique_ptr<crc_calculator>      crc24a_;
  std::unique_ptr<crc_calculator>      crc24b_;
};

// ---- PUSCH ----

/// ocudu's PUSCH receiver, whole: channel estimation, equalisation, demultiplexing and decoding.
///
/// ocudu is a base station, so the uplink is what it receives (OD-004). It has no PUSCH to compare a grid
/// with, but it can say whether a grid holds the PUSCH that a PDU describes, which is what a test needs.
class PyPuschReceiver
{
public:
  PyPuschReceiver()
  {
    auto dft  = make_dft_factory();
    auto crc  = create_crc_calculator_factory_sw("auto");
    auto prg  = create_pseudo_random_generator_sw_factory();

    pusch_decoder_factory_sw_configuration dec;
    dec.crc_factory                = crc;
    dec.decoder_factory            = create_ldpc_decoder_factory_sw("auto", {.force_decoding = false, .early_stop_syndrome = false});
    dec.dematcher_factory          = create_ldpc_rate_dematcher_factory_sw("auto");
    dec.segmenter_factory          = create_ldpc_segmenter_rx_factory_sw();
    dec.nof_pusch_decoder_threads  = 1;
    dec.executor                   = &executor_;
    dec.nof_prb                    = MAX_NOF_PRBS;
    dec.nof_layers                 = pusch_constants::MAX_NOF_LAYERS;

    pusch_processor_factory_sw_configuration cfg;
    cfg.estimator_factory = create_dmrs_pusch_estimator_factory_sw(
        prg,
        create_low_papr_sequence_generator_sw_factory(),
        create_port_channel_estimator_factory_sw(create_time_alignment_estimator_dft_factory(dft)),
        executor_,
        pusch_constants::MAX_NOF_RX_PORTS,
        port_channel_estimator_fd_smoothing_strategy::none,
        port_channel_estimator_td_interpolation_strategy::average,
        false);
    cfg.demodulator_factory = create_pusch_demodulator_factory_sw(create_channel_equalizer_generic_factory(),
                                                                  create_dft_transform_precoder_factory(dft, MAX_NOF_PRBS),
                                                                  create_demodulation_mapper_factory(),
                                                                  create_evm_calculator_factory(),
                                                                  prg,
                                                                  MAX_NOF_PRBS,
                                                                  true);
    cfg.demux_factory          = create_ulsch_demultiplex_factory_sw();
    cfg.decoder_factory        = create_pusch_decoder_factory_sw(dec);
    cfg.uci_dec_factory        = create_uci_decoder_factory_generic(create_short_block_detector_factory_sw(), create_polar_factory_sw(), crc);
    cfg.ch_estimate_dimensions = {.nof_prb       = MAX_NOF_PRBS,
                                  .nof_symbols   = MAX_NSYMB_PER_SLOT,
                                  .nof_rx_ports  = pusch_constants::MAX_NOF_RX_PORTS,
                                  .nof_tx_layers = pusch_constants::MAX_NOF_LAYERS};
    cfg.dec_nof_iterations         = 10;
    cfg.dec_enable_early_stop      = true;
    cfg.max_nof_concurrent_threads = 1;
    cfg.csi_sinr_calc_method       = channel_state_information::sinr_type::post_equalization;

    auto factory = create_pusch_processor_factory_sw(cfg);
    if (!factory) {
      throw std::runtime_error("Could not build ocudu's PUSCH receiver.");
    }
    processor_ = factory->create();
    validator_ = factory->create_validator();
    pool_      = create_rx_buffer_pool({.max_codeblock_size   = ldpc::MAX_CODEBLOCK_SIZE,
                                        .nof_buffers          = 1,
                                        .nof_codeblocks       = MAX_NOF_SEGMENTS,
                                        .expire_timeout_slots = 1,
                                        .external_soft_bits   = false});
  }

  ~PyPuschReceiver() { pool_->stop(); }

  /// Receive one PUSCH from a grid whose subcarrier 0 is common resource block 0's.
  ///
  /// `uci` is (HARQ-ACK bits, CSI part 1 bits, CSI part 2 bits, alpha, three beta offsets).
  py::dict receive(const PyResourceGrid&        grid,
                   unsigned                     numerology,
                   unsigned                     sfn,
                   unsigned                     slot_index,
                   const std::string&           cp,
                   unsigned                     rnti,
                   unsigned                     bwp_start_rb,
                   unsigned                     bwp_size_rb,
                   const std::vector<uint8_t>&  vrbs,
                   unsigned                     start_symbol,
                   unsigned                     nof_symbols,
                   const std::string&           dmrs_symbols,
                   bool                         transform_precoding,
                   unsigned                     dmrs_id,
                   bool                         n_scid,
                   unsigned                     dmrs_type,
                   unsigned                     nof_cdm_groups_without_data,
                   unsigned                     dmrs_ports,
                   const std::string&           modulation,
                   double                       code_rate,
                   unsigned                     n_id,
                   unsigned                     rv,
                   unsigned                     tbs_bytes,
                   unsigned                     tbs_lbrm_bytes,
                   const std::tuple<unsigned, unsigned, unsigned, float, float, float, float>& uci)
  {
    pusch_processor::common_parameters common = {};
    common.slot                               = slot_point(numerology, sfn, slot_index);
    common.slot_offset                        = 0;
    common.bwp_start_rb                       = bwp_start_rb;
    common.bwp_size_rb                        = bwp_size_rb;
    common.cp                                 = parse_cp(cp);
    for (unsigned port = 0; port != grid.nof_ports(); ++port) {
      common.rx_ports.push_back(port);
    }
    common.dmrs_symbol_mask = parse_symbol_mask(dmrs_symbols);
    if (transform_precoding) {
      common.dmrs = pusch_processor::dmrs_transform_precoding_configuration{.n_rs_id = dmrs_id};
    } else {
      common.dmrs = pusch_processor::dmrs_configuration{
          .dmrs                        = dmrs_type == 1 ? dmrs_config_type::type1 : dmrs_config_type::type2,
          .scrambling_id               = dmrs_id,
          .n_scid                      = n_scid,
          .nof_cdm_groups_without_data = nof_cdm_groups_without_data};
    }
    common.freq_alloc         = rb_allocation::make_type0(parse_vrbs(vrbs));
    common.start_symbol_index = start_symbol;
    common.nof_symbols        = nof_symbols;

    pusch_processor::ue_grant grant = {};
    grant.context.rnti              = to_rnti(rnti);
    grant.context.harq_id           = to_harq_id(0);
    grant.mcs_descr                 = {parse_modulation(modulation), static_cast<float>(code_rate * 1024)};
    grant.n_id                      = n_id;
    grant.tbs_lbrm                  = units::bytes(tbs_lbrm_bytes);
    grant.dmrs_ports                = dmrs_port_mask(DMRS_MAX_NPORTS);
    for (unsigned port = 0; port != DMRS_MAX_NPORTS; ++port) {
      grant.dmrs_ports.set(port, (dmrs_ports >> port) & 1U);
    }
    grant.uci.nof_harq_ack          = std::get<0>(uci);
    grant.uci.nof_csi_part1         = std::get<1>(uci);
    grant.uci.csi_part2_size        = uci_part2_size_description(std::get<2>(uci));
    grant.uci.alpha_scaling         = std::get<3>(uci);
    grant.uci.beta_offset_harq_ack  = std::get<4>(uci);
    grant.uci.beta_offset_csi_part1 = std::get<5>(uci);
    grant.uci.beta_offset_csi_part2 = std::get<6>(uci);

    std::vector<uint8_t> data(tbs_bytes);
    unique_rx_buffer     buffer;
    if (tbs_bytes != 0) {
      units::bits          tbs_bits   = units::bytes(tbs_bytes).to_bits();
      ldpc_base_graph_type base_graph = get_ldpc_base_graph(static_cast<float>(code_rate), tbs_bits);
      grant.codeword.emplace(pusch_processor::codeword_description{rv, base_graph, true, true});
      // One buffer, whoever the device is: every call is a first transmission.
      buffer = pool_->get_pool().reserve(
          common.slot, trx_buffer_identifier(to_rnti(1), 0), compute_nof_codeblocks(tbs_bits, base_graph), true);
      if (!buffer.is_valid()) {
        throw std::runtime_error("ocudu's soft buffer pool has no room for the transport block.");
      }
    }

    pusch_processor::ue_specific_parameters ue = {.grant = grant, .rm_buffer = std::move(buffer), .data = data};
    span<pusch_processor::ue_specific_parameters> ues(&ue, 1);
    if (auto valid = validator_->is_valid(common, ues); !valid.has_value()) {
      throw std::invalid_argument("ocudu rejects this PUSCH: " + valid.error());
    }

    result_notifier result;
    processor_->process(result, grid.reader(), common, ues);

    py::dict out;
    out["crc_ok"]          = result.crc_ok;
    out["transport_block"] = py::bytes(reinterpret_cast<const char*>(data.data()), data.size());
    out["harq_ack"]        = result.harq_ack;
    out["csi_part1"]       = result.csi_part1;
    out["csi_part2"]       = result.csi_part2;
    out["sinr_db"]         = result.sinr_db;
    return out;
  }

private:
  struct result_notifier : public pusch_processor_result_notifier {
    std::optional<bool>        crc_ok;
    std::optional<std::string> harq_ack, csi_part1, csi_part2;
    std::optional<float>       sinr_db;

    static std::optional<std::string> bits_of(const pusch_uci_field& field)
    {
      if (field.payload.empty() || field.status != uci_status::valid) {
        return std::nullopt;
      }
      std::string bits;
      for (size_t i = 0; i != field.payload.size(); ++i) {
        bits += field.payload.test(i) ? '1' : '0';
      }
      return bits;
    }

    void on_uci(const pusch_processor_result_control& uci) override
    {
      harq_ack  = bits_of(uci.harq_ack);
      csi_part1 = bits_of(uci.csi_part1);
      csi_part2 = bits_of(uci.csi_part2);
      sinr_db   = uci.csi.get_sinr_dB();
    }
    void on_sch(const pusch_processor_result_data& sch) override
    {
      crc_ok  = sch.data.tb_crc_ok;
      sinr_db = sch.csi.get_sinr_dB();
    }
  };

  inline_task_executor                       executor_;
  std::unique_ptr<pusch_processor>           processor_;
  std::unique_ptr<pusch_pdu_validator>       validator_;
  std::unique_ptr<rx_buffer_pool_controller> pool_;
};

// ---- PUCCH ----

/// ocudu's PUCCH receiver, whole, for the same purpose as its PUSCH receiver above.
class PyPucchReceiver
{
public:
  PyPucchReceiver()
  {
    auto dft        = make_dft_factory();
    auto crc        = create_crc_calculator_factory_sw("auto");
    auto prg        = create_pseudo_random_generator_sw_factory();
    auto equalizer  = create_channel_equalizer_generic_factory();
    auto generator  = create_low_papr_sequence_generator_sw_factory();
    auto collection = create_low_papr_sequence_collection_sw_factory(generator);

    auto factory = create_pucch_processor_factory_sw(
        create_dmrs_pucch_estimator_factory_sw(
            prg,
            collection,
            generator,
            create_port_channel_estimator_factory_sw(create_time_alignment_estimator_dft_factory(dft))),
        create_pucch_detector_factory_sw(collection, prg, equalizer, dft),
        create_pucch_demodulator_factory_sw(equalizer,
                                            create_demodulation_mapper_factory(),
                                            prg,
                                            create_dft_transform_precoder_factory(dft, 16)),
        create_uci_decoder_factory_generic(create_short_block_detector_factory_sw(), create_polar_factory_sw(), crc),
        {.nof_prb       = MAX_NOF_PRBS,
         .nof_symbols   = MAX_NSYMB_PER_SLOT,
         .nof_rx_ports  = pusch_constants::MAX_NOF_RX_PORTS,
         .nof_tx_layers = pucch_constants::NOF_LAYERS});
    if (!factory) {
      throw std::runtime_error("Could not build ocudu's PUCCH receiver.");
    }
    processor_ = factory->create();
    validator_ = factory->create_validator();
  }

  /// Receive one PUCCH from a grid whose subcarrier 0 is common resource block 0's.
  ///
  /// `uci` is (HARQ-ACK bits, SR bits, CSI part 1 bits, CSI part 2 bits).
  py::dict receive(const PyResourceGrid&                                       grid,
                   unsigned                                                    numerology,
                   unsigned                                                    sfn,
                   unsigned                                                    slot_index,
                   const std::string&                                          cp,
                   unsigned                                                    format,
                   unsigned                                                    rnti,
                   unsigned                                                    bwp_start_rb,
                   unsigned                                                    bwp_size_rb,
                   unsigned                                                    first_prb,
                   unsigned                                                    nof_prb,
                   std::optional<unsigned>                                     second_hop_prb,
                   unsigned                                                    start_symbol,
                   unsigned                                                    nof_symbols,
                   unsigned                                                    n_id_hopping,
                   unsigned                                                    n_id_scrambling,
                   unsigned                                                    n_id_dmrs,
                   unsigned                                                    initial_cyclic_shift,
                   unsigned                                                    time_domain_occ,
                   unsigned                                                    occ_index,
                   unsigned                                                    occ_length,
                   bool                                                        additional_dmrs,
                   bool                                                        pi2_bpsk,
                   float                                                       max_code_rate,
                   const std::tuple<unsigned, unsigned, unsigned, unsigned>&   uci)
  {
    auto [nof_harq_ack, nof_sr, nof_csi_part1, nof_csi_part2] = uci;
    // What every format has, whatever its structure is called.
    auto common = [&](auto config) {
      config.slot               = slot_point(numerology, sfn, slot_index);
      config.slot_offset        = 0;
      config.cp                 = parse_cp(cp);
      config.bwp_start_rb       = bwp_start_rb;
      config.bwp_size_rb        = bwp_size_rb;
      config.second_hop_prb     = second_hop_prb;
      config.start_symbol_index = start_symbol;
      config.nof_symbols        = nof_symbols;
      config.nof_harq_ack       = nof_harq_ack;
      for (unsigned port = 0; port != grid.nof_ports(); ++port) {
        config.ports.push_back(port);
      }
      return config;
    };
    auto coded = [&](auto config) {
      config.rnti           = rnti;
      config.nof_sr         = nof_sr;
      config.nof_csi_part1  = nof_csi_part1;
      config.csi_part2_size = uci_part2_size_description(nof_csi_part2);
      config.max_code_rate  = max_code_rate;
      return config;
    };
    auto transformed = [&](auto config) {
      config.n_id_hopping    = n_id_hopping;
      config.n_id_scrambling = n_id_scrambling;
      config.additional_dmrs = additional_dmrs;
      config.pi2_bpsk        = pi2_bpsk;
      return config;
    };
    auto checked = [&](const auto& config) {
      if (auto valid = validator_->is_valid(config); !valid.has_value()) {
        throw std::invalid_argument("ocudu rejects this PUCCH: " + valid.error());
      }
      return config;
    };

    pucch_processor_result result;
    if (format == 0) {
      auto config                 = common(pucch_processor::format0_configuration{});
      config.starting_prb         = first_prb;
      config.initial_cyclic_shift = initial_cyclic_shift;
      config.n_id                 = n_id_hopping;
      config.sr_opportunity       = nof_sr != 0;
      result                      = processor_->process(grid.reader(), checked(config));
    } else if (format == 1) {
      auto config                 = common(pucch_processor::format1_configuration{});
      config.starting_prb         = first_prb;
      config.initial_cyclic_shift = initial_cyclic_shift;
      config.time_domain_occ      = time_domain_occ;
      config.n_id                 = n_id_hopping;
      const auto& results =
          processor_->process(grid.reader(), pucch_processor::format1_batch_configuration(checked(config)));
      result = results.get(initial_cyclic_shift, time_domain_occ);
    } else if (format == 2) {
      auto config   = coded(common(pucch_processor::format2_configuration{}));
      config.prbs   = prb_interval::start_and_len(first_prb, nof_prb);
      config.n_id   = n_id_scrambling;
      config.n_id_0 = n_id_dmrs;
      result        = processor_->process(grid.reader(), checked(config));
    } else if (format == 3) {
      auto config = transformed(coded(common(pucch_processor::format3_configuration{})));
      config.prbs = prb_interval::start_and_len(first_prb, nof_prb);
      result      = processor_->process(grid.reader(), checked(config));
    } else {
      auto config         = transformed(coded(common(pucch_processor::format4_configuration{})));
      config.starting_prb = first_prb;
      config.occ_index    = occ_index;
      config.occ_length   = occ_length;
      result              = processor_->process(grid.reader(), checked(config));
    }

    auto text = [](span<const uint8_t> bits) {
      std::string out;
      for (uint8_t bit : bits) {
        out += bit ? '1' : '0';
      }
      return out;
    };
    const pucch_uci_message& message = result.message;
    py::dict                 out;
    out["valid"]     = message.get_status() == uci_status::valid;
    out["harq_ack"]  = text(message.get_harq_ack_bits());
    out["sr"]        = text(message.get_sr_bits());
    out["csi_part1"] = text(message.get_csi_part1_bits());
    out["csi_part2"] = text(message.get_csi_part2_bits());
    out["epre_db"]   = result.csi.get_epre_dB();
    out["sinr_db"]   = result.csi.get_sinr_dB();
    return out;
  }

private:
  std::unique_ptr<pucch_processor>     processor_;
  std::unique_ptr<pucch_pdu_validator> validator_;
};

prach_format_type parse_prach_format(const std::string& name)
{
  prach_format_type format = to_prach_format_type(name.c_str());
  if (format == prach_format_type::invalid) {
    throw std::invalid_argument("ocudu has no PRACH format '" + name + "'.");
  }
  return format;
}

restricted_set_config parse_restricted_set(const std::string& name)
{
  if (name == "unrestricted") return restricted_set_config::UNRESTRICTED;
  if (name == "typeA") return restricted_set_config::TYPE_A;
  if (name == "typeB") return restricted_set_config::TYPE_B;
  throw std::invalid_argument("Unknown restricted set '" + name + "'.");
}

/// Subcarrier spacing of a preamble, which is the carrier's for a short one, as ocudu has it.
prach_subcarrier_spacing prach_scs(prach_format_type format, unsigned numerology)
{
  return is_long_preamble(format) ? get_prach_preamble_long_info(format).scs
                                  : to_ra_subcarrier_spacing(to_subcarrier_spacing(numerology));
}

/// How a base station receives PRACH: from samples to subcarriers, and from those to a preamble index.
class PyPrachReceiver
{
public:
  PyPrachReceiver(unsigned numerology, uint64_t sample_rate_hz, bool fr2) :
    numerology_(numerology), srate_(sampling_rate::from_Hz(sample_rate_hz))
  {
    auto dft        = make_dft_factory();
    auto generators = create_prach_generator_factory_sw();
    auto detectors  = create_prach_detector_factory_sw(dft, generators);
    demodulator_ =
        create_ofdm_prach_demodulator_factory_sw(dft, srate_, fr2 ? frequency_range::FR2 : frequency_range::FR1)->create();
    detector_  = detectors->create();
    validator_ = detectors->create_validator();
    if (!demodulator_ || !detector_ || !validator_) {
      throw std::runtime_error("Could not build ocudu's PRACH receiver.");
    }
  }

  /// [time occasion, frequency occasion, repetition, subcarrier]. The samples start with a long preamble's
  /// prefix, or with the slot that short ones are in.
  py::array_t<std::complex<float>>
  demodulate(py::array_t<std::complex<float>, py::array::c_style | py::array::forcecast> samples,
             unsigned                                                                    slot_index,
             const std::string&                                                          format_name,
             unsigned                                                                    nof_td_occasions,
             unsigned                                                                    nof_fd_occasions,
             unsigned                                                                    start_symbol,
             unsigned                                                                    rb_offset,
             unsigned                                                                    nof_prb)
  {
    prach_format_type format = parse_prach_format(format_name);
    bool              is_long = is_long_preamble(format);
    if (nof_td_occasions == 0 || nof_td_occasions > (is_long ? 1U : 7U) || nof_fd_occasions == 0) {
      throw std::invalid_argument("ocudu does not receive that many occasions at once.");
    }
    prach_preamble_information info =
        is_long ? get_prach_preamble_long_info(format)
                : get_prach_preamble_short_info(format, prach_scs(format, numerology_), false);
    prach_frequency_mapping_information mapping =
        prach_frequency_mapping_get(info.scs, to_subcarrier_spacing(numerology_));
    if (mapping.nof_rb_ra == PRACH_FREQUENCY_MAPPING_INFORMATION_RESERVED.nof_rb_ra ||
        rb_offset + mapping.nof_rb_ra * nof_fd_occasions > nof_prb) {
      throw std::invalid_argument("These preambles do not fit in the carrier.");
    }
    phy_time_unit window = is_long ? info.cp_length + info.symbol_length()
                                   : get_prach_window_duration(
                                         format, to_subcarrier_spacing(numerology_), start_symbol, nof_td_occasions);
    if (static_cast<uint64_t>(samples.size()) < window.to_samples(srate_.to_Hz())) {
      throw std::invalid_argument("Too few samples for these preambles.");
    }

    std::unique_ptr<prach_buffer> buffer = is_long ? create_prach_buffer_long(1, nof_fd_occasions)
                                                   : create_prach_buffer_short(1, nof_td_occasions, nof_fd_occasions);
    std::vector<ci16_t>           input;
    to_ci16(input, span<const cf_t>(reinterpret_cast<const cf_t*>(samples.data()), samples.size()));
    ofdm_prach_demodulator::configuration config;
    config.slot             = slot_point(numerology_, 0, slot_index);
    config.format           = format;
    config.nof_td_occasions = nof_td_occasions;
    config.nof_fd_occasions = nof_fd_occasions;
    config.start_symbol     = start_symbol;
    config.rb_offset        = rb_offset;
    config.nof_prb_ul_grid  = nof_prb;
    config.port             = 0;
    demodulator_->demodulate(*buffer, input, config);

    py::array_t<std::complex<float>> out(
        {nof_td_occasions, nof_fd_occasions, info.nof_symbols, info.sequence_length});
    auto view = out.mutable_unchecked<4>();
    for (unsigned td = 0; td != nof_td_occasions; ++td) {
      for (unsigned fd = 0; fd != nof_fd_occasions; ++fd) {
        for (unsigned symbol = 0; symbol != info.nof_symbols; ++symbol) {
          span<const cbf16_t> elements = buffer->get_symbol(0, td, fd, symbol);
          for (unsigned k = 0; k != info.sequence_length; ++k) {
            view(td, fd, symbol, k) = to_cf(elements[k]);
          }
        }
      }
    }
    return out;
  }

  /// The preambles in what was received on one occasion, [repetition, subcarrier].
  std::vector<py::dict> detect(py::array_t<std::complex<float>, py::array::c_style | py::array::forcecast> elements,
                               const std::string&                                                          format_name,
                               unsigned           root_sequence_index,
                               const std::string& restricted_set,
                               unsigned           zero_correlation_zone)
  {
    prach_format_type             format  = parse_prach_format(format_name);
    bool                          is_long = is_long_preamble(format);
    prach_detector::configuration config;
    config.root_sequence_index   = root_sequence_index;
    config.format                = format;
    config.restricted_set        = parse_restricted_set(restricted_set);
    config.zero_correlation_zone = zero_correlation_zone;
    config.start_preamble_index  = 0;
    config.nof_preamble_indices  = 64;
    config.ra_scs                = prach_scs(format, numerology_);
    config.nof_rx_ports          = 1;
    config.slot                  = slot_point(numerology_, 0, 0);
    // Its validator does not look at these two, and the detector takes them as they are.
    if (config.restricted_set != restricted_set_config::UNRESTRICTED || zero_correlation_zone > 15) {
      throw std::invalid_argument("ocudu does not detect preambles with these cyclic shifts.");
    }
    if (error_type<std::string> valid = validator_->is_valid(config); !valid.has_value()) {
      throw std::invalid_argument(valid.error());
    }
    prach_preamble_information info = is_long ? get_prach_preamble_long_info(format)
                                              : get_prach_preamble_short_info(format, config.ra_scs, false);
    if (elements.ndim() != 2 || elements.shape(0) != info.nof_symbols || elements.shape(1) != info.sequence_length) {
      throw std::invalid_argument("That is not the size of a preamble of this format.");
    }
    std::unique_ptr<prach_buffer> buffer =
        is_long ? create_prach_buffer_long(1, 1) : create_prach_buffer_short(1, 1, 1);
    auto view = elements.unchecked<2>();
    for (unsigned symbol = 0; symbol != info.nof_symbols; ++symbol) {
      span<cbf16_t> out = buffer->get_symbol(0, 0, 0, symbol);
      for (unsigned k = 0; k != info.sequence_length; ++k) {
        out[k] = to_cbf16(view(symbol, k));
      }
    }
    std::vector<py::dict> found;
    for (const auto& preamble : detector_->detect(*buffer, config).preambles) {
      py::dict one;
      one["preamble_index"] = preamble.preamble_index;
      one["delay_us"]       = preamble.time_advance.to_seconds() * 1e6;
      one["metric"]         = preamble.detection_metric;
      found.push_back(one);
    }
    return found;
  }

private:
  unsigned                                  numerology_;
  sampling_rate                             srate_;
  std::unique_ptr<ofdm_prach_demodulator>   demodulator_;
  std::unique_ptr<prach_detector>           detector_;
  std::unique_ptr<prach_detector_validator> validator_;
};

/// ocudu's SRS estimator: what a base station measures from one SRS.
class PySrsEstimator
{
public:
  PySrsEstimator()
  {
    auto factory = create_srs_estimator_generic_factory(
        create_low_papr_sequence_generator_sw_factory(),
        create_time_alignment_estimator_dft_factory(make_dft_factory()),
        nullptr,
        MAX_NOF_PRBS);
    if (!factory) {
      throw std::runtime_error("Could not build ocudu's SRS estimator.");
    }
    estimator_ = factory->create();
    validator_ = factory->create_validator();
  }

  /// Measure one SRS on a grid whose subcarrier 0 is common resource block 0's, with a normal cyclic prefix.
  py::dict estimate(const PyResourceGrid& grid,
                    unsigned              numerology,
                    unsigned              sfn,
                    unsigned              slot_index,
                    unsigned              nof_antenna_ports,
                    unsigned              start_symbol,
                    unsigned              nof_symbols,
                    unsigned              c_srs,
                    unsigned              b_srs,
                    unsigned              b_hop,
                    unsigned              comb_size,
                    unsigned              comb_offset,
                    unsigned              cyclic_shift,
                    unsigned              freq_position,
                    unsigned              freq_shift,
                    unsigned              sequence_id,
                    const std::string&    hopping)
  {
    // Its types have no name for these, and it does not check what is cast to them.
    if ((comb_size != 2 && comb_size != 4) || (nof_symbols != 1 && nof_symbols != 2 && nof_symbols != 4)) {
      throw std::invalid_argument("ocudu has no SRS of this comb size or number of symbols.");
    }
    srs_estimator_configuration config = {};
    config.slot                        = slot_point(numerology, sfn, slot_index);
    config.resource.nof_antenna_ports  = static_cast<srs_resource_configuration::one_two_four_enum>(nof_antenna_ports);
    config.resource.nof_symbols        = static_cast<srs_nof_symbols>(nof_symbols);
    config.resource.start_symbol       = start_symbol;
    config.resource.configuration_index = c_srs;
    config.resource.bandwidth_index     = b_srs;
    config.resource.freq_hopping        = b_hop;
    config.resource.comb_size           = static_cast<tx_comb_size>(comb_size);
    config.resource.comb_offset         = comb_offset;
    config.resource.cyclic_shift        = cyclic_shift;
    config.resource.freq_position       = freq_position;
    config.resource.freq_shift          = freq_shift;
    config.resource.sequence_id         = sequence_id;
    config.resource.hopping             = hopping == "groupHopping" ? srs_group_or_sequence_hopping::group_hopping
                                          : hopping == "sequenceHopping"
                                              ? srs_group_or_sequence_hopping::sequence_hopping
                                              : srs_group_or_sequence_hopping::neither;
    for (unsigned port = 0; port != grid.nof_ports(); ++port) {
      config.ports.push_back(port);
    }
    if (auto valid = validator_->is_valid(config); !valid.has_value()) {
      throw std::invalid_argument("ocudu rejects this SRS: " + valid.error());
    }

    srs_estimator_result result = estimator_->estimate(grid.reader(), config);
    py::array_t<cf_t>    matrix({grid.nof_ports(), nof_antenna_ports});
    for (unsigned rx = 0; rx != grid.nof_ports(); ++rx) {
      for (unsigned tx = 0; tx != nof_antenna_ports; ++tx) {
        matrix.mutable_at(rx, tx) = result.channel_matrix.get_coefficient(rx, tx);
      }
    }
    py::dict out;
    out["channel_matrix"]   = matrix;
    out["epre_db"]          = result.epre_dB;
    out["rsrp_db"]          = result.rsrp_dB;
    out["noise_variance"]   = result.noise_variance;
    out["time_alignment_s"] = result.time_alignment.time_alignment;
    return out;
  }

private:
  std::unique_ptr<srs_estimator>                         estimator_;
  std::unique_ptr<srs_estimator_configuration_validator> validator_;
};

/// Soft demodulation, using ocudu's own demapper.
///
/// The inverse of the modulation mapper the transmitter used, so the bit order
/// and sign convention are upstream's rather than something reconstructed here
/// — get that wrong and every LLR is inverted, which looks exactly like a
/// receiver that cannot decode.
class PyDemodulator
{
public:
  PyDemodulator() : mapper_(create_demodulation_mapper_factory()->create())
  {
    if (!mapper_) {
      throw std::runtime_error("Could not build ocudu's demodulation mapper.");
    }
  }

  py::array_t<double> demodulate(py::array_t<std::complex<float>, py::array::c_style | py::array::forcecast> symbols,
                                 py::array_t<float, py::array::c_style | py::array::forcecast> noise_vars,
                                 const std::string& modulation)
  {
    modulation_scheme mod  = parse_modulation(modulation);
    unsigned          bits = get_bits_per_symbol(mod);
    size_t            n    = static_cast<size_t>(symbols.size());
    if (static_cast<size_t>(noise_vars.size()) != n) {
      throw std::invalid_argument("Need one noise variance per symbol.");
    }

    std::vector<cf_t> in(n);
    auto              sview = symbols.unchecked<1>();
    for (size_t i = 0; i != n; ++i) {
      in[i] = sview(static_cast<py::ssize_t>(i));
    }
    std::vector<float> vars(noise_vars.data(), noise_vars.data() + n);

    std::vector<log_likelihood_ratio> llrs(n * bits);
    mapper_->demodulate_soft(llrs, in, vars, mod);

    py::array_t<double> out(static_cast<py::ssize_t>(llrs.size()));
    auto                w = out.mutable_unchecked<1>();
    for (size_t i = 0; i != llrs.size(); ++i) {
      w(static_cast<py::ssize_t>(i)) = static_cast<double>(llrs[i].to_int());
    }
    return out;
  }

private:
  std::unique_ptr<demodulation_mapper> mapper_;
};

// ---- Open Fronthaul ----

ofh::compression_type parse_compression(const std::string& name)
{
  if (name == "none") return ofh::compression_type::none;
  if (name == "BFP" || name == "bfp") return ofh::compression_type::BFP;
  if (name == "block_scaling") return ofh::compression_type::block_scaling;
  if (name == "mu_law") return ofh::compression_type::mu_law;
  if (name == "modulation") return ofh::compression_type::modulation;
  throw std::invalid_argument("Unknown compression type '" + name + "'.");
}

/// O-RAN 7.2x message construction and parsing, both directions.
///
/// The decoders matter as much as the builders: a capture verified with a
/// parser we wrote ourselves would only prove our two implementations agree.
/// Round-tripping through ocudu's decoder — the one its RU emulator uses —
/// tests the bytes against an independent reading of O-RAN WG4.
class PyOfhCodec
{
public:
  PyOfhCodec(const std::string& compression, unsigned iq_width, unsigned ru_nof_prbs, unsigned scs_khz,
             const std::string& cp, double iq_scaling, bool compression_header) :
    logger_(ocudulog::fetch_basic_logger("OFH")), ru_nof_prbs_(ru_nof_prbs)
  {
    compr_.type       = parse_compression(compression);
    compr_.data_width = iq_width;

    compressor_   = ofh::create_iq_compressor(compr_.type, logger_, static_cast<float>(iq_scaling));
    auto decompr  = ofh::create_iq_decompressor(compr_.type, logger_);
    if (!compressor_ || !decompr) {
      throw std::runtime_error("Could not build ocudu's IQ (de)compressor.");
    }

    if (compression_header) {
      uplane_builder_ = ofh::create_dynamic_compr_method_ofh_user_plane_packet_builder(logger_, *compressor_);
      uplane_decoder_ = ofh::create_dynamic_compr_method_ofh_user_plane_packet_decoder(
          logger_, parse_scs(scs_khz), parse_cp(cp), ru_nof_prbs, 0, std::move(decompr));
    } else {
      uplane_builder_ = ofh::create_static_compr_method_ofh_user_plane_packet_builder(logger_, *compressor_);
      uplane_decoder_ = ofh::create_static_compr_method_ofh_user_plane_packet_decoder(
          logger_, parse_scs(scs_khz), parse_cp(cp), ru_nof_prbs, 0, std::move(decompr), compr_);
    }
    cplane_builder_ = ofh::create_ofh_control_plane_static_compression_message_builder();
    ecpri_builder_  = ecpri::create_ecpri_packet_builder();
    ecpri_decoder_  = ecpri::create_ecpri_packet_decoder_using_payload_size(logger_, 0);

    if (!uplane_builder_ || !uplane_decoder_ || !cplane_builder_ || !ecpri_builder_ || !ecpri_decoder_) {
      throw std::runtime_error("Could not build ocudu's Open Fronthaul codecs.");
    }
  }

  /// One U-plane message: the IQ of a contiguous PRB range in one symbol.
  py::bytes build_uplane(py::array_t<std::complex<float>, py::array::c_style | py::array::forcecast> iq,
                         unsigned sfn, unsigned slot, unsigned numerology, unsigned symbol_id, unsigned start_prb,
                         unsigned nof_prb, bool downlink)
  {
    std::vector<cbf16_t> samples(static_cast<size_t>(iq.size()));
    auto                 view = iq.unchecked<1>();
    for (py::ssize_t i = 0; i != iq.size(); ++i) {
      samples[i] = cf_t(view(i));
    }

    ofh::uplane_message_params params;
    params.direction          = downlink ? ofh::data_direction::downlink : ofh::data_direction::uplink;
    params.slot               = slot_point(numerology, sfn, slot);
    params.filter_index       = ofh::filter_index_type::standard_channel_filter;
    params.start_prb          = start_prb;
    params.nof_prb            = nof_prb;
    params.symbol_id          = symbol_id;
    params.sect_type          = ofh::section_type::type_1;
    params.compression_params = compr_;

    std::vector<uint8_t> buffer(MAX_MESSAGE_BYTES);
    unsigned             written = uplane_builder_->build_message(buffer, samples, params);
    if (written == 0 || written > buffer.size()) {
      throw std::runtime_error("ocudu could not build the U-plane message.");
    }
    return py::bytes(reinterpret_cast<const char*>(buffer.data()), written);
  }

  /// Parse a U-plane message with ocudu's decoder.
  ///
  /// ocudu's builder and decoder are deliberately complementary halves of a DU:
  /// the builder always stamps dataDirection = downlink because a DU only ever
  /// *transmits* user plane downlink, and the decoder rejects anything that is
  /// not uplink because a DU only ever *receives* uplink. Nothing in the tree
  /// decodes a downlink U-plane message — its RU emulator reads the direction
  /// bit by hand and checks only timing.
  ///
  /// So verifying a downlink capture means clearing that one bit on a copy
  /// before handing the message over. The two directions are otherwise the same
  /// message: O-RAN WG4 §6.3.2 puts dataDirection in the top bit of the first
  /// octet and everything after it is direction-independent. Doing this buys
  /// the entire rest of the parse — section headers, compression header, block
  /// floating point decompression — from ocudu rather than from us, leaving one
  /// bit as the only thing this file interprets. `test_ofh.py` pins that bit's
  /// position against ocudu's own builder so it cannot drift silently.
  py::dict decode_uplane(py::bytes message, bool force_uplink)
  {
    std::string raw = message;
    if (raw.empty()) {
      throw std::invalid_argument("Empty U-plane message.");
    }
    bool was_downlink = (static_cast<uint8_t>(raw[0]) & DIRECTION_BIT) != 0;
    if (force_uplink) {
      raw[0] = static_cast<char>(static_cast<uint8_t>(raw[0]) & ~DIRECTION_BIT);
    }

    ofh::uplane_message_decoder_results results;
    span<const uint8_t> view(reinterpret_cast<const uint8_t*>(raw.data()), raw.size());
    if (!uplane_decoder_->decode(results, view)) {
      throw std::invalid_argument("ocudu could not decode the U-plane message.");
    }

    py::dict out;
    out["sfn"]         = results.params.slot.sfn();
    out["slot"]        = results.params.slot.slot_index();
    out["symbol_id"]   = results.params.symbol_id;
    // Report what the message actually said, not what the decoder was forced to see.
    out["downlink"]    = was_downlink;
    out["filter_index"] = static_cast<unsigned>(results.params.filter_index);

    py::list sections;
    for (const auto& section : results.sections) {
      py::dict s;
      s["section_id"] = section.section_id;
      s["start_prb"]  = section.start_prb;
      s["nof_prbs"]   = section.nof_prbs;
      py::array_t<std::complex<float>> iq(static_cast<py::ssize_t>(section.iq_samples.size()));
      auto                             w = iq.mutable_unchecked<1>();
      for (size_t i = 0; i != section.iq_samples.size(); ++i) {
        w(static_cast<py::ssize_t>(i)) = to_cf(section.iq_samples[i]);
      }
      s["iq"] = iq;
      sections.append(s);
    }
    out["sections"] = sections;
    return out;
  }

  /// A section type 3 C-plane message: one PRACH occasion.
  py::bytes build_prach_cplane(unsigned sfn, unsigned slot, unsigned numerology, unsigned filter_index,
                               unsigned start_symbol, unsigned scs, unsigned fft_size, unsigned time_offset,
                               unsigned section_id, unsigned nof_prb, unsigned nof_repetitions, int frequency_offset)
  {
    ofh::cplane_section_type3_parameters params;
    params.radio_hdr.direction    = ofh::data_direction::uplink;
    params.radio_hdr.filter_index = ofh::to_filter_index_type(filter_index);
    params.radio_hdr.start_symbol = static_cast<uint8_t>(start_symbol);
    params.radio_hdr.slot         = slot_point(numerology, sfn, slot);

    auto& common                           = params.section_fields.common_fields;
    common.section_id                      = static_cast<uint16_t>(section_id);
    common.prb_start                       = 0;
    common.nof_prb                         = static_cast<uint16_t>(nof_prb);
    common.re_mask                         = 0x0fff;
    common.nof_symbols                     = static_cast<uint8_t>(nof_repetitions);
    params.section_fields.frequency_offset = frequency_offset;
    params.compr_params                    = compr_;
    params.scs                             = static_cast<ofh::cplane_scs>(scs);
    params.fft_size                        = static_cast<ofh::cplane_fft_size>(fft_size);
    params.cpLength                        = 0;
    params.time_offset                     = static_cast<uint16_t>(time_offset);

    std::vector<uint8_t> buffer(MAX_MESSAGE_BYTES);
    unsigned             written = cplane_builder_->build_prach_mixed_numerology_message(buffer, params);
    if (written == 0 || written > buffer.size()) {
      throw std::runtime_error("ocudu could not build the C-plane message.");
    }
    return py::bytes(reinterpret_cast<const char*>(buffer.data()), written);
  }

  /// A section type 1 C-plane message: "these PRBs, these symbols, this way".
  py::bytes build_cplane(unsigned sfn, unsigned slot, unsigned numerology, unsigned start_symbol,
                         unsigned nof_symbols, unsigned start_prb, unsigned nof_prb, unsigned section_id,
                         bool downlink)
  {
    ofh::cplane_section_type1_parameters params;
    params.radio_hdr.direction    = downlink ? ofh::data_direction::downlink : ofh::data_direction::uplink;
    params.radio_hdr.filter_index = ofh::filter_index_type::standard_channel_filter;
    params.radio_hdr.start_symbol = static_cast<uint8_t>(start_symbol);
    params.radio_hdr.slot         = slot_point(numerology, sfn, slot);

    auto& common       = params.section_fields.common_fields;
    common.section_id  = static_cast<uint16_t>(section_id);
    common.prb_start   = static_cast<uint16_t>(start_prb);
    common.nof_prb     = static_cast<uint16_t>(nof_prb);
    // 0x0fff: every resource element of the PRB is used. The mask exists for
    // partial-RB sections, which a full-carrier downlink never needs.
    common.re_mask     = 0x0fff;
    common.nof_symbols = static_cast<uint8_t>(nof_symbols);
    params.compr_params = compr_;

    std::vector<uint8_t> buffer(MAX_MESSAGE_BYTES);
    unsigned             written = cplane_builder_->build_dl_ul_radio_channel_message(buffer, params);
    if (written == 0 || written > buffer.size()) {
      throw std::runtime_error("ocudu could not build the C-plane message.");
    }
    return py::bytes(reinterpret_cast<const char*>(buffer.data()), written);
  }

  /// Wrap a payload in an eCPRI header.
  py::bytes build_ecpri(py::bytes payload, unsigned identifier, unsigned seq_id, bool is_control)
  {
    std::string raw  = payload;
    auto        type = is_control ? ecpri::message_type::rt_control_data : ecpri::message_type::iq_data;
    unsigned    hdr  = ecpri_builder_->get_header_size(type).value();

    std::vector<uint8_t> buffer(hdr + raw.size());
    std::memcpy(buffer.data() + hdr, raw.data(), raw.size());

    if (is_control) {
      ecpri::realtime_control_parameters params;
      params.rtc_id = static_cast<uint16_t>(identifier);
      params.seq_id = static_cast<uint16_t>(seq_id);
      ecpri_builder_->build_control_packet(buffer, params);
    } else {
      ecpri::iq_data_parameters params;
      params.pc_id  = static_cast<uint16_t>(identifier);
      params.seq_id = static_cast<uint16_t>(seq_id);
      ecpri_builder_->build_data_packet(buffer, params);
    }
    return py::bytes(reinterpret_cast<const char*>(buffer.data()), buffer.size());
  }

  /// Strip an eCPRI header, returning the header fields and the payload.
  py::dict decode_ecpri(py::bytes packet)
  {
    std::string              raw = packet;
    ecpri::packet_parameters params;
    span<const uint8_t> view(reinterpret_cast<const uint8_t*>(raw.data()), raw.size());
    span<const uint8_t> payload = ecpri_decoder_->decode(view, params);
    if (payload.empty()) {
      throw std::invalid_argument("ocudu could not decode the eCPRI packet.");
    }

    py::dict out;
    out["is_control"]   = params.header.msg_type == ecpri::message_type::rt_control_data;
    out["revision"]     = params.header.revision;
    out["payload_size"] = params.header.payload_size.value();
    if (const auto* ctrl = std::get_if<ecpri::realtime_control_parameters>(&params.type_params)) {
      out["identifier"] = ctrl->rtc_id;
      out["seq_id"]     = ctrl->seq_id;
    } else if (const auto* data = std::get_if<ecpri::iq_data_parameters>(&params.type_params)) {
      out["identifier"] = data->pc_id;
      out["seq_id"]     = data->seq_id;
    }
    out["payload"] = py::bytes(reinterpret_cast<const char*>(payload.data()), payload.size());
    return out;
  }

private:
  // A single symbol of the widest carrier, compressed, still fits comfortably;
  // an Ethernet MTU bounds it in practice.
  static constexpr size_t MAX_MESSAGE_BYTES = 16384;

  // O-RAN WG4 Â§6.3.2: dataDirection is the most significant bit of octet 0.
  static constexpr uint8_t DIRECTION_BIT = 0x80;

  ocudulog::basic_logger&                    logger_;
  unsigned                                   ru_nof_prbs_;
  ofh::ru_compression_params                 compr_{};
  std::unique_ptr<ofh::iq_compressor>        compressor_;
  std::unique_ptr<ofh::uplane_message_builder> uplane_builder_;
  std::unique_ptr<ofh::uplane_message_decoder> uplane_decoder_;
  std::unique_ptr<ofh::cplane_message_builder> cplane_builder_;
  std::unique_ptr<ecpri::packet_builder>       ecpri_builder_;
  std::unique_ptr<ecpri::packet_decoder>       ecpri_decoder_;
};

} // namespace

// ---- DCI payloads (TS 38.212 §7.3.1), only used to check the ones the editor writes ----

/// Reads a dictionary entry, or a default when it is absent.
template <typename T>
static T entry(const py::dict& values, const char* key, T otherwise)
{
  return values.contains(key) ? values[key].cast<T>() : otherwise;
}

/// Reads a dictionary entry that a field without bits leaves out.
template <typename T>
static std::optional<T> optional_entry(const py::dict& values, const char* key)
{
  return values.contains(key) ? std::optional<T>(values[key].cast<T>()) : std::nullopt;
}

static resource_allocation parse_resource_allocation(const std::string& name)
{
  if (name == "type0") {
    return resource_allocation::type_0;
  }
  return name == "type1" ? resource_allocation::type_1 : resource_allocation::dynamic_switch;
}

static dci_sizes dci_sizes_from(const py::dict& rrc)
{
  dci_size_config c                    = {};
  c.dci_0_0_and_1_0_ue_ss              = entry(rrc, "own_fallback", false);
  c.dci_0_1_and_1_1_ue_ss              = entry(rrc, "non_fallback", false);
  c.dl_bwp_initial_bw                  = entry(rrc, "dl_initial", 0U);
  c.dl_bwp_active_bw                   = entry(rrc, "dl_active", 0U);
  c.ul_bwp_initial_bw                  = entry(rrc, "ul_initial", 0U);
  c.ul_bwp_active_bw                   = entry(rrc, "ul_active", 0U);
  c.coreset0_bw                        = entry(rrc, "coreset0", 0U);
  c.pdsch_harq_ack_cb                  = pdsch_harq_ack_codebook::dynamic;
  c.dynamic_dual_harq_ack_cb           = false;
  c.dl_harq_process_number_field_size  = 4;
  c.ul_harq_process_number_field_size  = 4;
  c.nof_ul_bwp_rrc                     = entry(rrc, "ul_bwps", 1U) - 1;
  c.nof_dl_bwp_rrc                     = entry(rrc, "dl_bwps", 1U) - 1;
  c.nof_ul_time_domain_res             = entry(rrc, "ul_time_rows", 16U);
  c.nof_dl_time_domain_res             = entry(rrc, "dl_time_rows", 16U);
  c.report_trigger_size                = entry(rrc, "csi_request_bits", 0U);
  c.frequency_hopping_configured       = entry(rrc, "hopping", false);
  c.transform_precoding_enabled        = entry(rrc, "transform_precoding", false);
  c.ptrs_uplink_configured             = entry(rrc, "ptrs", false);
  c.pusch_res_allocation_type          = parse_resource_allocation(entry<std::string>(rrc, "ul_allocation", "type1"));
  c.pdsch_res_allocation_type          = parse_resource_allocation(entry<std::string>(rrc, "dl_allocation", "type1"));
  c.nof_ul_rb_groups                   = optional_entry<unsigned>(rrc, "ul_rbgs");
  c.nof_dl_rb_groups                   = optional_entry<unsigned>(rrc, "dl_rbgs");
  if (rrc.contains("srs_ports")) {
    c.nof_srs_ports    = rrc["srs_ports"].cast<unsigned>();
    c.nof_srs_resources = 1;
    c.pusch_tx_scheme  = tx_scheme_codebook{static_cast<uint8_t>(entry(rrc, "max_rank", 1U)),
                                            tx_scheme_codebook_subset::fully_and_partial_and_non_coherent};
  } else {
    c.nof_srs_resources = entry(rrc, "srs_resources", 1U);
    c.pusch_max_layers  = c.nof_srs_resources;
    c.pusch_tx_scheme   = tx_scheme_non_codebook{};
  }
  c.pusch_dmrs_A_type    = entry(rrc, "ul_dmrs_type", 1U) == 2 ? dmrs_config_type::type2 : dmrs_config_type::type1;
  c.pusch_dmrs_A_max_len = entry(rrc, "ul_dmrs_length", 1U) == 2 ? dmrs_max_length::len2 : dmrs_max_length::len1;
  c.pdsch_dmrs_A_type    = entry(rrc, "dl_dmrs_type", 1U) == 2 ? dmrs_config_type::type2 : dmrs_config_type::type1;
  c.pdsch_dmrs_A_max_len = entry(rrc, "dl_dmrs_length", 1U) == 2 ? dmrs_max_length::len2 : dmrs_max_length::len1;
  c.nof_aperiodic_zp_csi = entry(rrc, "zp_sets", 0U);
  c.rm_pattern_group1    = entry(rrc, "rm_group1", false);
  c.rm_pattern_group2    = entry(rrc, "rm_group2", false);
  c.nof_pdsch_ack_timings = 8;
  c.pdsch_two_codewords  = entry(rrc, "two_codewords", false);
  c.pdsch_tci            = true;
  if (c.pdsch_res_allocation_type != resource_allocation::type_0) {
    c.interleaved_vrb_prb_mapping = entry(rrc, "interleaver", false);
  }
  error_type<std::string> valid = validate_dci_size_config(c);
  if (!valid) {
    throw std::invalid_argument("ocudu refuses this DCI configuration: " + valid.error());
  }
  return get_dci_sizes(c);
}

static std::string pack_dci(const std::string& format, bool common, const py::dict& rrc, const py::dict& f)
{
  dci_sizes   sizes = dci_sizes_from(rrc);
  dci_payload payload;
  unsigned    hop_bits = entry(f, "hop_bits", 0U);
  if (format == "0_0") {
    dci_0_0_c_rnti_configuration c = {};
    c.payload_size                 = common ? sizes.format0_0_common_size : sizes.format0_0_ue_size.value();
    c.N_ul_hop                     = hop_bits;
    c.hopping_offset               = entry(f, "hop", 0U);
    c.frequency_resource           = entry(f, "frequency", 0U);
    c.time_resource                = entry(f, "time", 0U);
    c.frequency_hopping_flag       = hop_bits > 0 ? 1 : 0;
    c.modulation_coding_scheme     = entry(f, "mcs", 0U);
    c.new_data_indicator           = entry(f, "ndi", false);
    c.redundancy_version           = entry(f, "rv", 0U);
    c.harq_process_number          = entry(f, "harq", 0U);
    payload                        = dci_0_0_c_rnti_pack(c);
  } else if (format == "1_0") {
    dci_1_0_c_rnti_configuration c = {};
    c.payload_size                 = common ? sizes.format1_0_common_size : sizes.format1_0_ue_size.value();
    c.frequency_resource           = entry(f, "frequency", 0U);
    c.time_resource                = entry(f, "time", 0U);
    c.interleaved_vrb_prb_mapping  = entry(f, "interleaved", false);
    c.modulation_coding_scheme     = entry(f, "mcs", 0U);
    c.new_data_indicator           = entry(f, "ndi", false);
    c.redundancy_version           = entry(f, "rv", 0U);
    c.harq_process_number          = entry(f, "harq", 0U);
    payload                        = dci_1_0_c_rnti_pack(c);
  } else if (format == "0_1") {
    dci_0_1_configuration c     = {};
    c.payload_size              = sizes.format0_1_ue_size.value();
    c.bwp_indicator             = optional_entry<unsigned>(f, "bwp");
    if (f.contains("dynamic_type")) {
      c.dynamic_pusch_res_allocation_type =
          f["dynamic_type"].cast<unsigned>() ? dynamic_resource_allocation::type_1 : dynamic_resource_allocation::type_0;
    }
    if (hop_bits > 0) {
      c.N_ul_hop       = hop_bits;
      c.hopping_offset = entry(f, "hop", 0U);
    }
    c.frequency_resource        = entry(f, "frequency", 0U);
    c.time_resource             = entry(f, "time", 0U);
    c.frequency_hopping_flag    = optional_entry<unsigned>(f, "hopping_flag");
    c.modulation_coding_scheme  = entry(f, "mcs", 0U);
    c.new_data_indicator        = entry(f, "ndi", false);
    c.redundancy_version        = entry(f, "rv", 0U);
    c.harq_process_number       = entry(f, "harq", 0U);
    c.first_dl_assignment_index = entry(f, "dai", 0U);
    c.srs_resource_indicator    = entry(f, "sri", 0U);
    c.precoding_info_nof_layers = entry(f, "precoding", 0U);
    c.antenna_ports             = entry(f, "ports", 0U);
    c.csi_request               = optional_entry<uint8_t>(f, "csi_request");
    c.ptrs_dmrs_association     = optional_entry<unsigned>(f, "ptrs_association");
    c.dmrs_seq_initialization   = optional_entry<unsigned>(f, "n_scid");
    c.ul_sch_indicator          = entry(f, "ul_sch", 1U);
    payload                     = dci_0_1_pack(c);
  } else if (format == "1_1") {
    dci_1_1_configuration c = {};
    c.payload_size          = sizes.format1_1_ue_size.value();
    c.bwp_indicator         = optional_entry<unsigned>(f, "bwp");
    if (f.contains("dynamic_type")) {
      c.dynamic_pdsch_res_allocation_type =
          f["dynamic_type"].cast<unsigned>() ? dynamic_resource_allocation::type_1 : dynamic_resource_allocation::type_0;
    }
    c.frequency_resource            = entry(f, "frequency", 0U);
    c.time_resource                 = entry(f, "time", 0U);
    c.vrb_prb_mapping               = optional_entry<bool>(f, "interleaved");
    c.rate_matching_indicator       = optional_entry<unsigned>(f, "rate_matching");
    c.zp_csi_rs_trigger             = optional_entry<unsigned>(f, "zp_trigger");
    c.tb1_modulation_coding_scheme  = entry(f, "mcs", 0U);
    c.tb1_new_data_indicator        = entry(f, "ndi", false);
    c.tb1_redundancy_version        = entry(f, "rv", 0U);
    c.tb2_modulation_coding_scheme  = optional_entry<uint8_t>(f, "mcs2");
    c.tb2_new_data_indicator        = optional_entry<bool>(f, "ndi2");
    c.tb2_redundancy_version        = optional_entry<uint8_t>(f, "rv2");
    c.harq_process_number           = entry(f, "harq", 0U);
    c.downlink_assignment_index     = 0;
    c.pdsch_harq_fb_timing_indicator = 0;
    c.antenna_ports                 = entry(f, "ports", 0U);
    c.tx_config_indication          = entry(f, "tci", 0U);
    c.dmrs_seq_initialization       = entry(f, "n_scid", 0U);
    payload                         = dci_1_1_pack(c);
  } else {
    throw std::invalid_argument("ocudu has no DCI format " + format);
  }
  std::string bits;
  for (unsigned i = 0; i != payload.size(); ++i) {
    bits.push_back(payload.test(i) ? '1' : '0');
  }
  return bits;
}

/// What a BCCH-DL-SCH-Message says, as JSON with the names of TS 38.331. Padding may follow the message.
static std::string bcch_dl_sch_to_json(const std::string& message)
{
  static const bool pool_ready = [] {
    init_byte_buffer_segment_pool(1024);
    return true;
  }();
  (void)pool_ready;
  const std::vector<uint8_t>      octets(message.begin(), message.end());
  byte_buffer                     buffer = byte_buffer::create(octets.begin(), octets.end()).value();
  asn1::cbit_ref                  bref(buffer);
  asn1::rrc_nr::bcch_dl_sch_msg_s decoded;
  if (asn1::unpack(decoded, bref) != asn1::OCUDUASN_SUCCESS) {
    throw std::invalid_argument("ocudu cannot decode this BCCH-DL-SCH-Message");
  }
  asn1::json_writer json;
  asn1::to_json(json, decoded);
  return json.to_string();
}

PYBIND11_MODULE(ocudu_py, m)
{
  m.doc() = "Thin bindings onto ocudu's 5G NR physical layer.";

  m.def("bcch_dl_sch_to_json", &bcch_dl_sch_to_json, py::arg("message"), "Decode a BCCH-DL-SCH-Message (SIB1) into JSON.");

  m.attr("MIB_PAYLOAD_SIZE") = ssb_processor::MIB_PAYLOAD_SIZE;

  py::class_<PyResourceGrid>(m, "ResourceGrid", "A slot's resource grid, as ocudu's processors write it.")
      .def(py::init<unsigned, unsigned, unsigned>(),
           py::arg("nof_ports"),
           py::arg("nof_symbols"),
           py::arg("nof_subc"))
      .def("set_all_zero", &PyResourceGrid::set_all_zero)
      .def("to_numpy", &PyResourceGrid::to_numpy, "Copy out as a (ports, symbols, subcarriers) complex64 array.")
      .def("from_numpy", &PyResourceGrid::from_numpy, py::arg("data"), "Overwrite the grid from an array.")
      .def_property_readonly("is_empty", &PyResourceGrid::is_empty)
      .def_property_readonly("nof_ports", &PyResourceGrid::nof_ports)
      .def_property_readonly("nof_symbols", &PyResourceGrid::nof_symbols)
      .def_property_readonly("nof_subc", &PyResourceGrid::nof_subc)
      .def("__repr__", [](const PyResourceGrid& g) {
        return "<ResourceGrid ports=" + std::to_string(g.nof_ports()) +
               " symbols=" + std::to_string(g.nof_symbols()) + " subc=" + std::to_string(g.nof_subc()) + ">";
      });

  py::class_<PyDownlinkProcessor>(m, "DownlinkProcessor", "ocudu's downlink channel processors.")
      .def(py::init<>())
      .def("ssb",
           &PyDownlinkProcessor::ssb,
           py::arg("grid"),
           py::arg("sfn"),
           py::arg("slot_index"),
           py::arg("numerology"),
           py::arg("pci"),
           py::arg("beta_pss_db"),
           py::arg("ssb_idx"),
           py::arg("l_max"),
           py::arg("common_scs_khz"),
           py::arg("subcarrier_offset"),
           py::arg("offset_to_point_a"),
           py::arg("pattern_case"),
           py::arg("mib_payload"),
           py::arg("ports"),
           py::arg("cell_bandwidth_prb"),
           "Write one SS/PBCH block into the grid.")
      .def("csi_rs",
           &PyDownlinkProcessor::csi_rs,
           py::arg("grid"),
           py::arg("sfn"),
           py::arg("slot_index"),
           py::arg("numerology"),
           py::arg("cyclic_prefix"),
           py::arg("start_rb"),
           py::arg("nof_rb"),
           py::arg("row"),
           py::arg("k_indexes"),
           py::arg("symbol_l0"),
           py::arg("symbol_l1"),
           py::arg("cdm_type"),
           py::arg("density"),
           py::arg("scrambling_id"),
           py::arg("amplitude"),
           "Write one non-zero-power CSI-RS resource.")
      .def("prs",
           &PyDownlinkProcessor::prs,
           py::arg("grid"),
           py::arg("sfn"),
           py::arg("slot_index"),
           py::arg("numerology"),
           py::arg("cyclic_prefix"),
           py::arg("start_rb"),
           py::arg("nof_rb"),
           py::arg("sequence_id"),
           py::arg("comb_size"),
           py::arg("comb_offset"),
           py::arg("start_symbol"),
           py::arg("nof_symbols"),
           py::arg("power_offset_db"),
           "Write one positioning reference signal resource.")
      .def("pdcch",
           &PyDownlinkProcessor::pdcch,
           py::arg("grid"),
           py::arg("sfn"),
           py::arg("slot_index"),
           py::arg("numerology"),
           py::arg("cyclic_prefix"),
           py::arg("bwp_start_rb"),
           py::arg("bwp_size_rb"),
           py::arg("start_symbol_index"),
           py::arg("duration"),
           py::arg("frequency_resources"),
           py::arg("cce_to_reg_mapping"),
           py::arg("reg_bundle_size"),
           py::arg("interleaver_size"),
           py::arg("shift_index"),
           py::arg("rnti"),
           py::arg("n_id_pdcch_dmrs"),
           py::arg("n_id_pdcch_data"),
           py::arg("n_rnti"),
           py::arg("cce_index"),
           py::arg("aggregation_level"),
           py::arg("dmrs_power_offset_db"),
           py::arg("data_power_offset_db"),
           py::arg("payload_bits"),
           "Write one PDCCH candidate carrying one DCI.")
      .def("pdsch",
           &PyDownlinkProcessor::pdsch,
           py::arg("grid"),
           py::arg("sfn"),
           py::arg("slot_index"),
           py::arg("numerology"),
           py::arg("cyclic_prefix"),
           py::arg("rnti"),
           py::arg("bwp_start_rb"),
           py::arg("bwp_size_rb"),
           py::arg("vrbs"),
           py::arg("trans_type"),
           py::arg("coreset_start"),
           py::arg("initial_bwp_size"),
           py::arg("bundle_size"),
           py::arg("start_symbol_index"),
           py::arg("nof_symbols"),
           py::arg("codewords"),
           py::arg("n_id"),
           py::arg("dmrs_symbol_mask"),
           py::arg("dmrs_config_type"),
           py::arg("scrambling_id"),
           py::arg("n_scid"),
           py::arg("nof_cdm_groups_without_data"),
           py::arg("dmrs_ports"),
           py::arg("ref_point_prb0"),
           py::arg("ratio_pdsch_dmrs_to_sss_db"),
           py::arg("ratio_pdsch_data_to_sss_db"),
           py::arg("tbs_lbrm_bits"),
           py::arg("reserved") = std::vector<PyDownlinkProcessor::reserved_args>{},
           py::arg("ptrs")     = std::nullopt,
           "Encode the transport block(s) and write the PDSCH, rate matching around `reserved`.");

  py::class_<PyOfdmModulator>(m, "OfdmModulator", "Resource grid to baseband samples.")
      .def(py::init<unsigned, unsigned, unsigned, const std::string&, double, double>(),
           py::arg("numerology"),
           py::arg("bw_rb"),
           py::arg("dft_size"),
           py::arg("cyclic_prefix") = "normal",
           py::arg("scale")         = 1.0,
           py::arg("centre_freq_hz") = 0.0)
      .def("slot_size", &PyOfdmModulator::slot_size, py::arg("slot_index"))
      .def("symbol_size", &PyOfdmModulator::symbol_size, py::arg("symbol_index"))
      .def("modulate", &PyOfdmModulator::modulate, py::arg("grid"), py::arg("port") = 0, py::arg("slot_index") = 0);

  py::class_<PyOfdmDemodulator>(m, "OfdmDemodulator", "Baseband samples back to a resource grid.")
      .def(py::init<unsigned, unsigned, unsigned, const std::string&, unsigned, double, double>(),
           py::arg("numerology"),
           py::arg("bw_rb"),
           py::arg("dft_size"),
           py::arg("cyclic_prefix")             = "normal",
           py::arg("nof_samples_window_offset") = 0,
           py::arg("scale")                     = 1.0,
           py::arg("centre_freq_hz")            = 0.0)
      .def("slot_size", &PyOfdmDemodulator::slot_size, py::arg("slot_index"))
      .def("symbol_size", &PyOfdmDemodulator::symbol_size, py::arg("symbol_index"))
      .def("demodulate",
           &PyOfdmDemodulator::demodulate,
           py::arg("grid"),
           py::arg("samples"),
           py::arg("port")       = 0,
           py::arg("slot_index") = 0)
      .def("demodulate_symbol",
           &PyOfdmDemodulator::demodulate_symbol,
           py::arg("grid"),
           py::arg("samples"),
           py::arg("port")         = 0,
           py::arg("symbol_index") = 0);

  // ---- TS 38.213 §13: CORESET#0 and SearchSpace#0 ----
  //
  // Tables 13-1 .. 13-15. The blind receiver needs these to get from a decoded
  // MIB to where SIB1's PDCCH actually is. They are bound rather than
  // reimplemented — these are large band-dependent tables and ocudu already
  // carries them.
  py::class_<pdcch_type0_css_coreset_description>(m, "Coreset0Description")
      .def_property_readonly("nof_rb_coreset", [](const pdcch_type0_css_coreset_description& d) { return d.nof_rb_coreset; })
      .def_property_readonly("nof_symb_coreset",
                             [](const pdcch_type0_css_coreset_description& d) { return d.nof_symb_coreset; })
      .def_property_readonly("offset", [](const pdcch_type0_css_coreset_description& d) { return d.offset; })
      .def_property_readonly("multiplexing_pattern",
                             [](const pdcch_type0_css_coreset_description& d) {
                               switch (d.pattern) {
                                 case ssb_coreset0_mplex_pattern::mplx_pattern1: return 1;
                                 case ssb_coreset0_mplex_pattern::mplx_pattern2: return 2;
                                 case ssb_coreset0_mplex_pattern::mplx_pattern3: return 3;
                                 default: return 0;
                               }
                             })
      .def_property_readonly("is_valid", [](const pdcch_type0_css_coreset_description& d) {
        return d.pattern != ssb_coreset0_mplex_pattern::mplex_invalid;
      })
      .def("__repr__", [](const pdcch_type0_css_coreset_description& d) {
        return "<Coreset0 n_rb=" + std::to_string(d.nof_rb_coreset) +
               " n_symb=" + std::to_string(d.nof_symb_coreset) + " offset=" + std::to_string(d.offset) + ">";
      });

  m.def(
      "low_papr_sequence",
      [](unsigned u, unsigned v, unsigned n_cs, unsigned length) {
        static const std::unique_ptr<low_papr_sequence_generator> generator =
            create_low_papr_sequence_generator_sw_factory()->create();
        py::array_t<cf_t> out(length);
        generator->generate(span<cf_t>(out.mutable_data(), length), u, v, n_cs, 12);
        return out;
      },
      py::arg("u"),
      py::arg("v"),
      py::arg("n_cs"),
      py::arg("length"),
      "Low-PAPR sequence type 1 with cyclic shift 2 pi n_cs / 12, per TS 38.211 clause 5.2.2.");

  m.def(
      "coreset0_get",
      [](unsigned band, unsigned ssb_scs_khz, unsigned pdcch_scs_khz, unsigned coreset_zero_index,
         unsigned subcarrier_offset) {
        return pdcch_type0_css_coreset_get(static_cast<nr_band>(band),
                                           parse_scs(ssb_scs_khz),
                                           parse_scs(pdcch_scs_khz),
                                           static_cast<uint8_t>(coreset_zero_index),
                                           static_cast<uint8_t>(subcarrier_offset));
      },
      py::arg("band"),
      py::arg("ssb_scs_khz"),
      py::arg("pdcch_scs_khz"),
      py::arg("coreset_zero_index"),
      py::arg("subcarrier_offset"),
      "CORESET#0 configuration for controlResourceSetZero, per TS 38.213 Tables 13-1 .. 13-10.");

  m.def(
      "searchspace0_get",
      [](unsigned ss0_index, unsigned nof_symb_coreset, bool is_fr2) {
        pdcch_type0_css_occasion_pattern1_configuration cfg;
        cfg.is_fr2           = is_fr2;
        cfg.ss0_index        = static_cast<search_space0_index>(ss0_index);
        cfg.nof_symb_coreset = nof_symb_coreset;
        auto        desc     = pdcch_type0_css_occasions_get_pattern1(cfg);
        py::dict    out;
        out["O"]             = desc.offset;
        out["M"]             = desc.M;
        std::vector<unsigned> starts(desc.start_symbol.begin(), desc.start_symbol.end());
        out["start_symbols"] = starts;
        return out;
      },
      py::arg("ss0_index"),
      py::arg("nof_symb_coreset"),
      py::arg("is_fr2") = false,
      "SearchSpace#0 occasion parameters O, M and first symbols, per TS 38.213 Tables 13-11 .. 13-15.");

  // Band identification. The waveform document records a centre frequency, not
  // a band, but CORESET#0's table depends on the band's minimum channel
  // bandwidth. Deriving it from the ARFCN with ocudu's own tables beats
  // hard-coding a frequency-to-band map here.
  py::class_<PyDemodulator>(m, "Demodulator", "Soft demodulation with ocudu's demapper.")
      .def(py::init<>())
      .def("demodulate", &PyDemodulator::demodulate, py::arg("symbols"), py::arg("noise_vars"),
           py::arg("modulation"), "Soft bits, most significant first per symbol.");

  py::class_<PyPbchDecoder>(m, "PbchDecoder",
                            "Decode PBCH soft bits into a MIB, running ocudu's encoder backwards.")
      .def(py::init<>())
      .def("decode", &PyPbchDecoder::decode, py::arg("llrs"), py::arg("pci"), py::arg("l_max"),
           py::arg("ssb_idx") = 0,
           "Decode 864 soft bits. Returns crc_ok, and on success the MIB bits, SFN and half-frame flag.");

  m.attr("PBCH_E") = PBCH_E;
  m.attr("PBCH_A_HAT") = PBCH_A_HAT;

  py::class_<PyScrambler>(m, "Scrambler", "ocudu's TS 38.211 §5.2.1 Gold sequence, applied to soft bits.")
      .def(py::init<>())
      .def("descramble", &PyScrambler::descramble, py::arg("llrs"), py::arg("c_init"),
           "Flip the sign of every soft bit the scrambling sequence would have inverted.");

  py::class_<PyDciDecoder>(m, "DciDecoder",
                           "Decode one PDCCH candidate's soft bits into a DCI, running ocudu's encoder backwards.")
      .def(py::init<>())
      .def("decode", &PyDciDecoder::decode, py::arg("llrs"), py::arg("rnti"), py::arg("n_id"), py::arg("n_rnti"),
           py::arg("payload_size_bits"),
           "Try one candidate. Returns crc_ok and, when it passes, the DCI payload bits.");

  py::class_<PyDlschDecoder>(m, "DlschDecoder", "Decode a DL-SCH codeword with ocudu's LDPC receive chain.")
      .def(py::init<>())
      .def("decode", &PyDlschDecoder::decode, py::arg("llrs"), py::arg("tbs_bytes"), py::arg("modulation"),
           py::arg("nof_layers") = 1, py::arg("rv") = 0, py::arg("target_code_rate") = 0.5,
           // Matches the transmitter binding, which does not limit the soft buffer.
           // Must match what the transmitter used: N_ref is floor(3*tbs_lbrm/(2*C)),
           // so a mismatched value dematches the circular buffer at a different
           // length and every code block past the first fails.
           py::arg("tbs_lbrm_bytes") = tbs_lbrm_default.value(), py::arg("max_iterations") = 10,
           "Decode a codeword. Returns crc_ok and, when it passes, the transport block bytes.");

  py::class_<PyPuschReceiver>(m, "PuschReceiver", "ocudu's PUSCH receiver, from resource grid to transport block and UCI.")
      .def(py::init<>())
      .def("receive", &PyPuschReceiver::receive, py::arg("grid"), py::kw_only(), py::arg("numerology"), py::arg("sfn"),
           py::arg("slot_index"), py::arg("cyclic_prefix"), py::arg("rnti"), py::arg("bwp_start_rb"),
           py::arg("bwp_size_rb"), py::arg("vrbs"), py::arg("start_symbol"), py::arg("nof_symbols"),
           py::arg("dmrs_symbols"), py::arg("transform_precoding"), py::arg("dmrs_id"), py::arg("n_scid"),
           py::arg("dmrs_type"), py::arg("nof_cdm_groups_without_data"), py::arg("dmrs_ports"), py::arg("modulation"),
           py::arg("code_rate"), py::arg("n_id"), py::arg("rv"), py::arg("tbs_bytes"), py::arg("tbs_lbrm_bytes"),
           py::arg("uci"),
           "Receive one PUSCH. A field of UCI is None when it was not sent or not detected.");

  py::class_<PyPucchReceiver>(m, "PucchReceiver", "ocudu's PUCCH receiver, from resource grid to UCI.")
      .def(py::init<>())
      .def("receive", &PyPucchReceiver::receive, py::arg("grid"), py::kw_only(), py::arg("numerology"), py::arg("sfn"),
           py::arg("slot_index"), py::arg("cyclic_prefix"), py::arg("format"), py::arg("rnti"), py::arg("bwp_start_rb"),
           py::arg("bwp_size_rb"), py::arg("first_prb"), py::arg("nof_prb"), py::arg("second_hop_prb"),
           py::arg("start_symbol"), py::arg("nof_symbols"), py::arg("n_id_hopping"), py::arg("n_id_scrambling"),
           py::arg("n_id_dmrs"), py::arg("initial_cyclic_shift"), py::arg("time_domain_occ"), py::arg("occ_index"),
           py::arg("occ_length"), py::arg("additional_dmrs"), py::arg("pi2_bpsk"), py::arg("max_code_rate"),
           py::arg("uci"), "Receive one PUCCH. The bits mean something only when `valid` is true.");

  py::class_<PySrsEstimator>(m, "SrsEstimator", "ocudu's estimator of the channel from an SRS.")
      .def(py::init<>())
      .def("estimate", &PySrsEstimator::estimate, py::arg("grid"), py::kw_only(), py::arg("numerology"), py::arg("sfn"),
           py::arg("slot_index"), py::arg("nof_antenna_ports"), py::arg("start_symbol"), py::arg("nof_symbols"),
           py::arg("c_srs"), py::arg("b_srs"), py::arg("b_hop"), py::arg("comb_size"), py::arg("comb_offset"),
           py::arg("cyclic_shift"), py::arg("freq_position"), py::arg("freq_shift"), py::arg("sequence_id"),
           py::arg("hopping"),
           "Measure one SRS. `channel_matrix` is [receive port][antenna port], over the noise's deviation or 40 dB "
           "below the signal, whichever is more.");

  py::class_<PyPrachReceiver>(m, "PrachReceiver", "ocudu's demodulator and detector of PRACH preambles.")
      .def(py::init<unsigned, uint64_t, bool>(), py::kw_only(), py::arg("numerology"), py::arg("sample_rate_hz"),
           py::arg("fr2") = false)
      .def("demodulate", &PyPrachReceiver::demodulate, py::arg("samples"), py::kw_only(), py::arg("slot_index"),
           py::arg("format"), py::arg("nof_td_occasions"), py::arg("nof_fd_occasions"), py::arg("start_symbol"),
           py::arg("rb_offset"), py::arg("nof_prb"),
           "Elements of the preambles, [time occasion, frequency occasion, repetition, subcarrier]. The samples start "
           "with a long preamble's prefix, or with the slot that short ones are in.")
      .def("detect", &PyPrachReceiver::detect, py::arg("elements"), py::kw_only(), py::arg("format"),
           py::arg("root_sequence_index"), py::arg("restricted_set"), py::arg("zero_correlation_zone"),
           "Which of the 64 preambles an occasion holds, and how late each is.");

  m.def(
      "prach_sequence",
      [](const std::string& format_name, unsigned root_sequence_index, unsigned preamble_index,
         const std::string& restricted_set, unsigned zero_correlation_zone) {
        prach_generator::configuration config;
        config.format                = parse_prach_format(format_name);
        config.root_sequence_index   = root_sequence_index;
        config.preamble_index        = preamble_index;
        config.restricted_set        = parse_restricted_set(restricted_set);
        config.zero_correlation_zone = zero_correlation_zone;
        if (config.restricted_set != restricted_set_config::UNRESTRICTED) {
          throw std::invalid_argument("ocudu does not generate the restricted sets of cyclic shifts.");
        }
        if (zero_correlation_zone > 15 || preamble_index > 63) {
          throw std::invalid_argument("There is no such preamble.");
        }
        // The sequence is the generator's memory.
        std::unique_ptr<prach_generator> generator = create_prach_generator_factory_sw()->create();
        span<const cf_t>                 y         = generator->generate(config);
        return py::array_t<std::complex<float>>(y.size(), y.data());
      },
      py::arg("format"), py::kw_only(), py::arg("root_sequence_index"), py::arg("preamble_index"),
      py::arg("restricted_set"), py::arg("zero_correlation_zone"),
      "y_u,v(n) of TS 38.211 §6.3.3.1.");

  m.def(
      "prach_cyclic_shift",
      [](double scs_khz, const std::string& restricted_set, unsigned zero_correlation_zone) -> std::optional<unsigned> {
        prach_subcarrier_spacing scs = scs_khz == 1.25 ? prach_subcarrier_spacing::kHz1_25
                                       : scs_khz == 5  ? prach_subcarrier_spacing::kHz5
                                                       : to_ra_subcarrier_spacing(parse_scs(static_cast<unsigned>(scs_khz)));
        unsigned n_cs = prach_cyclic_shifts_get(scs, parse_restricted_set(restricted_set), zero_correlation_zone);
        return n_cs == PRACH_CYCLIC_SHIFTS_RESERVED ? std::nullopt : std::optional(n_cs);
      },
      py::arg("scs_khz"), py::arg("restricted_set"), py::arg("zero_correlation_zone"), "N_CS of TS 38.211 §6.3.3.1.");

  m.def(
      "prach_configuration",
      [](bool fr2, bool paired, unsigned index) -> std::optional<py::dict> {
        prach_configuration config = prach_configuration_get(fr2 ? frequency_range::FR2 : frequency_range::FR1,
                                                             paired ? duplex_mode::FDD : duplex_mode::TDD,
                                                             static_cast<uint8_t>(index));
        if (config.format == prach_format_type::invalid) {
          return std::nullopt;
        }
        py::dict out;
        out["format"]         = to_string(config.format);
        out["x"]              = config.x;
        out["y"]              = std::vector<unsigned>(config.y.begin(), config.y.end());
        out["slots"]          = std::vector<unsigned>(config.slots.begin(), config.slots.end());
        out["startingSymbol"] = config.starting_symbol;
        out["prachSlots"]     = config.nof_prach_slots_within_subframe;
        out["occasions"]      = config.nof_occasions_within_slot;
        return out;
      },
      py::kw_only(), py::arg("fr2"), py::arg("paired"), py::arg("index"),
      "A row of TS 38.211 Tables 6.3.3.2-2 to -4, or nothing where ocudu reserves it.");

  m.attr("NOF_BITS_PER_CCE")      = pdcch_constants::NOF_BITS_PER_CCE;
  m.attr("NOF_RE_PDCCH_PER_RB")   = pdcch_constants::NOF_RE_PDCCH_PER_RB;
  m.attr("NOF_REG_PER_CCE")       = pdcch_constants::NOF_REG_PER_CCE;
  m.attr("MAX_DCI_PAYLOAD_SIZE")  = pdcch_constants::MAX_DCI_PAYLOAD_SIZE;

  // ---- TS 38.211 §7.3.1.6: VRB to PRB ----

  m.def(
      "pdsch_crbs",
      [](const std::vector<uint8_t>& vrbs,
         const std::string&          trans_type,
         unsigned                    bwp_start_rb,
         unsigned                    bwp_size_rb,
         unsigned                    coreset_start,
         unsigned                    initial_bwp_size,
         unsigned                    bundle_size) {
        rb_allocation alloc = rb_allocation::make_type0(
            parse_vrbs(vrbs),
            parse_trans_type(trans_type, bwp_start_rb, bwp_size_rb, coreset_start, initial_bwp_size, bundle_size));
        if (!alloc.is_bwp_valid(bwp_start_rb, bwp_size_rb)) {
          throw std::invalid_argument("The allocation does not fit its bandwidth part.");
        }
        auto crbs = alloc.get_crb_indices(bwp_start_rb, bwp_size_rb);
        return std::vector<unsigned>(crbs.begin(), crbs.end());
      },
      py::arg("vrbs"),
      py::arg("trans_type"),
      py::arg("bwp_start_rb"),
      py::arg("bwp_size_rb"),
      py::arg("coreset_start"),
      py::arg("initial_bwp_size"),
      py::arg("bundle_size"),
      "Common resource blocks a PDSCH allocation occupies, in VRB order: the order data is mapped in.");
  m.attr("TBS_LBRM_MAX_BITS") = tbs_lbrm_default.to_bits().value();

  // ---- TS 38.211 §7.3.2.2: CCE to REG to PRB ----
  //
  // Which resource blocks a candidate occupies. Bound rather than reimplemented
  // because the CORESET#0 case is the interleaved mapping with L = 6, R = 2 and
  // n_shift = N_ID_cell wired in, and getting the interleaver wrong puts the
  // receiver on the wrong resource blocks with no diagnostic beyond a CRC that
  // never passes.
  m.def(
      "cce_to_prb_coreset0",
      [](unsigned coreset0_start_rb, unsigned coreset0_size_rb, unsigned duration, unsigned pci,
         unsigned aggregation_level_value, unsigned cce_index) {
        auto prbs = cce_to_prb_mapping_coreset0(coreset0_start_rb,
                                                coreset0_size_rb,
                                                duration,
                                                static_cast<pci_t>(pci),
                                                parse_aggregation_level(aggregation_level_value),
                                                cce_index);
        return std::vector<unsigned>(prbs.begin(), prbs.end());
      },
      py::arg("coreset0_start_rb"),
      py::arg("coreset0_size_rb"),
      py::arg("duration"),
      py::arg("pci"),
      py::arg("aggregation_level"),
      py::arg("cce_index"),
      "PRBs a CORESET#0 PDCCH candidate occupies, per TS 38.211 §7.3.2.2 and TS 38.213 §13.");

  m.def(
      "cce_to_prb_non_interleaved",
      [](unsigned bwp_start_rb, const std::vector<uint8_t>& frequency_resources, unsigned duration,
         unsigned aggregation_level_value, unsigned cce_index) {
        freq_resource_bitmap resources(pdcch_constants::MAX_NOF_FREQ_RESOURCES);
        for (size_t i = 0; i != frequency_resources.size() && i != pdcch_constants::MAX_NOF_FREQ_RESOURCES; ++i) {
          if (frequency_resources[i]) {
            resources.set(i);
          }
        }
        auto prbs = cce_to_prb_mapping_non_interleaved(
            bwp_start_rb, resources, duration, parse_aggregation_level(aggregation_level_value), cce_index);
        return std::vector<unsigned>(prbs.begin(), prbs.end());
      },
      py::arg("bwp_start_rb"),
      py::arg("frequency_resources"),
      py::arg("duration"),
      py::arg("aggregation_level"),
      py::arg("cce_index"),
      "PRBs a non-interleaved PDCCH candidate occupies, per TS 38.211 §7.3.2.2.");

  m.def(
      "cce_to_prb_interleaved",
      [](unsigned bwp_start_rb, const std::vector<uint8_t>& frequency_resources, unsigned duration,
         unsigned reg_bundle_size, unsigned interleaver_size, unsigned shift_index,
         unsigned aggregation_level_value, unsigned cce_index) {
        freq_resource_bitmap resources(pdcch_constants::MAX_NOF_FREQ_RESOURCES);
        for (size_t i = 0; i != frequency_resources.size() && i != pdcch_constants::MAX_NOF_FREQ_RESOURCES; ++i) {
          if (frequency_resources[i]) {
            resources.set(i);
          }
        }
        auto prbs = cce_to_prb_mapping_interleaved(bwp_start_rb,
                                                   resources,
                                                   duration,
                                                   reg_bundle_size,
                                                   interleaver_size,
                                                   shift_index,
                                                   parse_aggregation_level(aggregation_level_value),
                                                   cce_index);
        return std::vector<unsigned>(prbs.begin(), prbs.end());
      },
      py::arg("bwp_start_rb"),
      py::arg("frequency_resources"),
      py::arg("duration"),
      py::arg("reg_bundle_size"),
      py::arg("interleaver_size"),
      py::arg("shift_index"),
      py::arg("aggregation_level"),
      py::arg("cce_index"),
      "PRBs a general interleaved PDCCH candidate occupies, per TS 38.211 §7.3.2.2. "
      "The block interleaver is ocudu's: a receiver reimplementing it slightly wrong "
      "simply never decodes, with nothing to say why.");

  py::class_<PyOfhCodec>(m, "OfhCodec", "O-RAN 7.2x C-plane, U-plane and eCPRI, built and parsed by ocudu.")
      .def(py::init<const std::string&, unsigned, unsigned, unsigned, const std::string&, double, bool>(),
           py::arg("compression") = "BFP",
           py::arg("iq_width") = 9,
           py::arg("ru_nof_prbs") = 273,
           py::arg("scs_khz") = 30,
           py::arg("cyclic_prefix") = "normal",
           py::arg("iq_scaling") = 1.0,
           py::arg("compression_header") = false)
      .def("build_uplane", &PyOfhCodec::build_uplane, py::arg("iq"), py::arg("sfn"), py::arg("slot"),
           py::arg("numerology"), py::arg("symbol_id"), py::arg("start_prb"), py::arg("nof_prb"),
           py::arg("downlink") = true)
      .def("decode_uplane", &PyOfhCodec::decode_uplane, py::arg("message"), py::arg("force_uplink") = true)
      .def("build_cplane", &PyOfhCodec::build_cplane, py::arg("sfn"), py::arg("slot"), py::arg("numerology"),
           py::arg("start_symbol"), py::arg("nof_symbols"), py::arg("start_prb"), py::arg("nof_prb"),
           py::arg("section_id") = 0, py::arg("downlink") = true)
      .def("build_prach_cplane", &PyOfhCodec::build_prach_cplane, py::kw_only(), py::arg("sfn"), py::arg("slot"),
           py::arg("numerology"), py::arg("filter_index"), py::arg("start_symbol"), py::arg("scs"), py::arg("fft_size"),
           py::arg("time_offset"), py::arg("section_id"), py::arg("nof_prb"), py::arg("nof_repetitions"),
           py::arg("frequency_offset"), "A C-plane message of section type 3, with one section.")
      .def("build_ecpri", &PyOfhCodec::build_ecpri, py::arg("payload"), py::arg("identifier"), py::arg("seq_id"),
           py::arg("is_control") = false)
      .def("decode_ecpri", &PyOfhCodec::decode_ecpri, py::arg("packet"));

  m.def(
      "freq_to_arfcn",
      [](double freq_hz) { return static_cast<unsigned>(band_helper::freq_to_nr_arfcn(freq_hz)); },
      py::arg("freq_hz"),
      "NR-ARFCN for a frequency in Hz, per TS 38.104 §5.4.2.");

  m.def(
      "arfcn_to_freq",
      [](unsigned arfcn) { return band_helper::nr_arfcn_to_freq(static_cast<arfcn_t>(arfcn)); },
      py::arg("arfcn"),
      "Frequency in Hz for an NR-ARFCN.");

  m.def(
      "band_from_dl_freq",
      [](double freq_hz) {
        auto band = band_helper::get_band_from_dl_arfcn(band_helper::freq_to_nr_arfcn(freq_hz));
        return static_cast<unsigned>(band);
      },
      py::arg("freq_hz"),
      "The NR band a downlink frequency falls in, or 0 if none does.");

  m.def(
      "mib_pack",
      [](unsigned sfn, bool hrf, unsigned scs_common_khz, unsigned subcarrier_offset, unsigned dmrs_typea_position,
         unsigned pdcch_config_sib1, bool cell_barred, bool intrafreq_reselection, unsigned ssb_block_index) {
        if (dmrs_typea_position != 2 && dmrs_typea_position != 3) {
          throw std::invalid_argument("dmrs-TypeA-Position must be 2 or 3.");
        }
        pbch_mib_message msg;
        msg.sfn                   = sfn;
        msg.hrf                   = hrf;
        msg.scs_common            = parse_scs(scs_common_khz);
        msg.subcarrier_offset     = ssb_subcarrier_offset(static_cast<uint8_t>(subcarrier_offset));
        msg.dmrs_typeA_pos        = (dmrs_typea_position == 2) ? dmrs_typeA_position::pos2 : dmrs_typeA_position::pos3;
        msg.pdcch_config_sib1     = static_cast<uint8_t>(pdcch_config_sib1);
        msg.cell_barred           = cell_barred;
        msg.intrafreq_reselection = intrafreq_reselection;
        msg.ssb_block_index       = static_cast<uint8_t>(ssb_block_index);

        uint32_t packed = pbch_mib_pack(msg);
        // `pbch_mib_pack` builds the MIB *left-aligned* in a 32-bit word: the
        // BCCH-BCH CHOICE bit is bit 31, the six SFN most significant bits are
        // 30..25, and the payload runs down to bit 8. Reading the low 24 bits
        // instead yields a MIB shifted by a byte — which still round-trips
        // through our own decoder, and is unreadable by any real UE.
        constexpr unsigned MIB_MSB = 31;
        std::vector<uint8_t> bits(ssb_processor::MIB_PAYLOAD_SIZE);
        for (unsigned i = 0; i != ssb_processor::MIB_PAYLOAD_SIZE; ++i) {
          bits[i] = static_cast<uint8_t>((packed >> (MIB_MSB - i)) & 1U);
        }
        return bits;
      },
      py::arg("sfn"),
      py::arg("hrf"),
      py::arg("scs_common_khz"),
      py::arg("subcarrier_offset"),
      py::arg("dmrs_typea_position"),
      py::arg("pdcch_config_sib1"),
      py::arg("cell_barred") = false,
      py::arg("intrafreq_reselection") = true,
      py::arg("ssb_block_index") = 0,
      "Pack a MIB into its 24 bits, MSB first, per TS 38.331 §6.2.2.");

  m.def(
      "type0_pdcch_n0",
      [](double O, double M, unsigned scs_common_khz, unsigned ssb_index) {
        slot_point n0 = get_type0_pdcch_css_n0(O, M, parse_scs(scs_common_khz), ssb_index);
        py::dict   out;
        out["sfn"]         = n0.sfn();
        out["slot"]        = n0.slot_index();
        out["is_even_sfn"] = type0_pdcch_css_n0_is_even_frame(O, M, static_cast<uint8_t>(n0.numerology()), ssb_index);
        return out;
      },
      py::arg("O"),
      py::arg("M"),
      py::arg("scs_common_khz"),
      py::arg("ssb_index"),
      "The n0 monitoring slot for an SSB index, per TS 38.213 §13.");

  m.def("pack_dci",
        &pack_dci,
        py::arg("format"),
        py::arg("common"),
        py::arg("rrc"),
        py::arg("fields"),
        "The payload of a C-RNTI's DCI format 0_0, 1_0, 0_1 or 1_1 as a bit string, sized per TS 38.212 §7.3.1.0. "
        "`common` is for a common search space; `rrc` is what the device was configured with.");
}
