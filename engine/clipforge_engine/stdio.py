"""The protocol's two pipes, kept away from everything else in the engine process (docs/02 §3).

- stdout: the engine writes the protocol to a private copy of fd 1 and points fd 1 at stderr, so a
  stray print from any library lands in the log, never in the protocol.
- stdin: the engine reads the protocol from a private copy of fd 0 and points fd 0 (and, on Windows,
  the process's standard input handle) at NUL. Windows CI run 4: while the main thread waited in a
  read of the stdin pipe, the first commands to load numpy on their thread never answered
  (`system.hardware` no reply in 300 s, `vod.add` none in 20 s); with this module they do (run 7).
  Measured in run 11 (stdio_probe.py): while a read of the pipe is pending, `PeekNamedPipe` and the
  C runtime's `fstat(0)` on it wait until the read returns, and so does numpy's first import;
  `GetFileType` does not. With fd 0 on NUL none of them waits.
  Child processes now inherit NUL, never the protocol pipe.

Call `protect_protocol()` first, before any thread starts or any library loads.
"""

from __future__ import annotations

import os
import sys

#: GetStdHandle / SetStdHandle id of standard input: (DWORD)-10.
STD_INPUT_HANDLE = 0xFFFFFFF6


def protect_protocol() -> tuple[int, int]:
    """Returns (protocol input fd, protocol output fd)."""
    out_fd = os.dup(1)
    os.dup2(2, 1)
    sys.stdout = sys.stderr
    if sys.platform == "win32":
        import msvcrt
        msvcrt.setmode(out_fd, os.O_BINARY)
    return detach_stdin(), out_fd


def detach_stdin() -> int:
    """A private copy of fd 0 for the protocol; fd 0 and the standard input handle now point at NUL."""
    try:
        in_fd = os.dup(0)
    except OSError:  # started without stdin: the protocol reads EOF and the engine stops
        return os.open(os.devnull, os.O_RDONLY)
    nul = os.open(os.devnull, os.O_RDONLY)
    os.dup2(nul, 0)
    os.close(nul)
    if sys.platform == "win32":
        import ctypes
        import msvcrt
        from ctypes import wintypes
        msvcrt.setmode(in_fd, os.O_BINARY)
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.SetStdHandle.argtypes = [wintypes.DWORD, wintypes.HANDLE]
        kernel32.SetStdHandle.restype = wintypes.BOOL
        # dup2 on fd 0 already does this in a console program; done explicitly so it never depends on that.
        if not kernel32.SetStdHandle(STD_INPUT_HANDLE, msvcrt.get_osfhandle(0)):
            raise ctypes.WinError(ctypes.get_last_error())
    return in_fd
