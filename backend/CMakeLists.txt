# Builds the `ocudu_py` extension: the Python backend's window onto ocudu's PHY.
#
# ocudu is built as its own CMake project in its own build tree rather than
# pulled in with add_subdirectory(). Its top-level CMakeLists reaches for
# ${CMAKE_SOURCE_DIR} in around 300 places — in apps/ and tests/ especially —
# and every one of those would silently resolve to *our* source root if it were
# a subdirectory of this project. A separate build tree keeps upstream's
# assumptions true, and nothing here requires a change inside it.

cmake_minimum_required(VERSION 3.22)
project(geniq_ocudu_py LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

set(OCUDU_SOURCE_DIR "${CMAKE_CURRENT_LIST_DIR}/../third_party/ocudu" CACHE PATH
    "The ocudu source tree")
set(OCUDU_BUILD_DIR "${CMAKE_CURRENT_BINARY_DIR}/ocudu" CACHE PATH
    "Where to build ocudu; override to share one build across rebuilds")

if(NOT EXISTS "${OCUDU_SOURCE_DIR}/CMakeLists.txt")
    message(FATAL_ERROR
        "No ocudu source at ${OCUDU_SOURCE_DIR}. It is a git submodule: "
        "run `git submodule update --init` from the repository root.")
endif()

# Only what the backend actually links. The full build also produces the gNB,
# CU and DU applications and most of the ASN.1 codecs behind them, which is the
# bulk of the compile time and none of the use.
set(OCUDU_TARGETS
    ocudu_exported_libs             # upper PHY: processors, coding, modulation, DMRS, DFT
    ocudu_lower_phy_modulation      # OFDM modulator and demodulator
    ocudu_ofh_compression           # block floating point
    ocudu_ofh_ecpri
    ocudu_ofh_ethernet
    ocudu_ofh_message_serdes        # O-RAN C-plane and U-plane builders and decoders
    ocudu_fapi_to_phy_p7_fastpath_translator  # FAPI PDU -> PHY PDU, upstream's own mapping
    rrc_nr_asn1)                    # decodes the SIB1 that the editor writes

# Archives land in one directory so the non-exported targets can be located by
# name below; CMake would otherwise scatter them across the build tree.
set(OCUDU_LIB_DIR "${OCUDU_BUILD_DIR}/lib")

if(NOT EXISTS "${OCUDU_BUILD_DIR}/ocudu.cmake")
    message(STATUS "Configuring ocudu (one-off; this takes a few minutes)")
    execute_process(
        COMMAND ${CMAKE_COMMAND}
            -S "${OCUDU_SOURCE_DIR}" -B "${OCUDU_BUILD_DIR}"
            -DCMAKE_BUILD_TYPE=Release
            -DCMAKE_ARCHIVE_OUTPUT_DIRECTORY=${OCUDU_LIB_DIR}
            # PIC, and the export file that gives us namespaced imported targets.
            -DENABLE_EXPORT=ON
            -DBUILD_TESTING=OFF
            -DENABLE_PLUGINS=OFF
            # Radio and fronthaul transports the offline generator never opens.
            -DENABLE_UHD=OFF
            -DENABLE_ZEROMQ=OFF
            -DENABLE_SIDEKIQ=OFF
            -DENABLE_DPDK=OFF
            -DENABLE_TRX_DRIVER=OFF
            -DENABLE_BACKWARD=OFF
            # Upstream builds with -Werror; a newer compiler than upstream's CI
            # uses should not stop us dead on a warning in ocudu's code.
            -DENABLE_WERROR=OFF
        RESULT_VARIABLE ocudu_configure_result)
    if(NOT ocudu_configure_result EQUAL 0)
        message(FATAL_ERROR
            "Configuring ocudu failed. It needs: cmake make gcc g++ pkg-config "
            "libfftw3-dev libmbedtls-dev libsctp-dev libyaml-cpp-dev libgtest-dev. "
            "See third_party/ocudu/docker/scripts/install_dependencies.sh.")
    endif()
endif()

message(STATUS "Building ocudu libraries: ${OCUDU_TARGETS}")
execute_process(
    COMMAND ${CMAKE_COMMAND} --build "${OCUDU_BUILD_DIR}"
            --parallel --target ${OCUDU_TARGETS}
    RESULT_VARIABLE ocudu_build_result)
if(NOT ocudu_build_result EQUAL 0)
    message(FATAL_ERROR "Building ocudu failed; see the output above.")
endif()

# Imported ocudu:: targets for everything upstream tags as exportable.
include("${OCUDU_BUILD_DIR}/ocudu.cmake")

# The rest are ordinary static libraries in ocudu's build tree. They carry no
# usage requirements, so include directories are supplied by us below.
#
# Searched recursively rather than with find_library: where an archive lands
# depends on how ocudu was configured, and OCUDU_BUILD_DIR may well point at a
# build someone made themselves rather than the one configured above.
function(ocudu_internal_lib out name)
    file(GLOB_RECURSE found "${OCUDU_BUILD_DIR}/lib${name}.a" "${OCUDU_BUILD_DIR}/*/lib${name}.a")
    if(NOT found)
        message(FATAL_ERROR
            "ocudu built without ${name} (searched ${OCUDU_BUILD_DIR}). An upstream "
            "bump may have renamed or removed the target; check OCUDU_TARGETS "
            "against third_party/ocudu.")
    endif()
    list(GET found 0 first)
    set(${out} ${first} PARENT_SCOPE)
endfunction()

# Order matters: a static archive only resolves symbols for archives listed
# after it, so dependents come before their dependencies.
set(OCUDU_INTERNAL_LIBS "")
foreach(lib
        ocudu_fapi_to_phy_p7_fastpath_translator
        ocudu_fapi_phy_message_adaptors      # the per-PDU FAPI -> PHY translators
        ocudu_fapi_precoding_codebook_tools
        ocudu_fapi_uci_part2_tools
        ocudu_instrumentation
        ocudu_ofh_message_serdes
        ocudu_ofh_ecpri
        ocudu_ofh_ethernet
        ocudu_ofh_compression
        ocudu_lower_phy_modulation
        rrc_nr_asn1
        asn1_utils)
    ocudu_internal_lib(path ${lib})
    list(APPEND OCUDU_INTERNAL_LIBS ${path})
endforeach()

find_package(pybind11 CONFIG REQUIRED)

pybind11_add_module(ocudu_py MODULE
    ocudu_py/module.cpp)

target_include_directories(ocudu_py PRIVATE
    "${OCUDU_SOURCE_DIR}/include"
    # Some implementation headers we bind against live beside their sources
    # rather than under include/ — the OFH serdes builders in particular.
    "${OCUDU_SOURCE_DIR}"
    # ocudu's public headers reach into its vendored third-party libraries
    # unqualified ("fmt/base.h", "TartanLlama/expected.hpp"). These two lines
    # mirror what upstream's own CMakeLists puts on the global include path.
    "${OCUDU_SOURCE_DIR}/external/fmt/include"
    "${OCUDU_SOURCE_DIR}/external")

target_link_libraries(ocudu_py PRIVATE
    ${OCUDU_INTERNAL_LIBS}
    ocudu::ocudu_channel_processors
    ocudu::ocudu_channel_coding
    ocudu::ocudu_channel_modulation
    ocudu::ocudu_signal_processors
    ocudu::ocudu_sequence_generators
    ocudu::ocudu_channel_equalizer
    ocudu::ocudu_channel_precoder
    ocudu::ocudu_transform_precoding
    ocudu::ocudu_dft
    ocudu::ocudu_upper_phy_support
    ocudu::ocudu_phy_support
    ocudu::ocudu_ran
    ocudu::ocudu_support
    ocudu::ocudu_support_math
    ocudu::ocudulog
    ocudu::ocuduvec
    ocudu::log_likelihood_ratio
    ocudu::fmt)
