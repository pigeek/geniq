"""geniq backend — turns an authored waveform document into signal artifacts.

Three artifacts, each with a matching verifier that reads it back and checks it
reproduces its source:

``fapi``
    The per-slot projection in a binary encoding. Verified by decoding and
    comparing field for field.
``pcap``
    O-RAN 7.2x eCPRI C-plane and U-plane frames, replayable to a radio. Verified
    by decoding the capture with ocudu's own OFH decoders and comparing the
    reconstructed resource grid against the generated one.
``iq``
    Baseband time-domain samples. Verified by pushing them through a blind
    UE-side receiver — acquisition, MIB, SIB1 — over an impaired channel.

The spec-critical DSP is ocudu's (``third_party/ocudu``), reached through the
``ocudu_py`` extension; orchestration and the receiver live here.
"""

from .document import DocumentError, WaveformDocument, load_document
from .validate import Finding, ProjectionError, validate_projection

__version__ = "0.1.0"

__all__ = [
    "DocumentError",
    "Finding",
    "ProjectionError",
    "WaveformDocument",
    "load_document",
    "validate_projection",
    "__version__",
]
