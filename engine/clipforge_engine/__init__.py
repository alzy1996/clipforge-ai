"""ClipForge (codename) engine.

Runs as a child process of the desktop app and talks JSON lines over stdin/stdout
(docs/02 §7). Phase 2 also exposes the same pipeline as a command line (`clipforge run`).
"""

__version__ = "0.1.0"

#: Protocol version sent in every message as "v" (docs/02 §7).
PROTOCOL_VERSION = 1
