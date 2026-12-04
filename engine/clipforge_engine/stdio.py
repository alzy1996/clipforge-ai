"""The protocol's two pipes, kept away from everything else in the engine process (docs/02 §3).

- stdout: the engine writes the protocol to a private copy of fd 1 and points fd 1 at stderr, so a
  stray print from any library lands in the log, never in the protocol.
- stdin: the engine reads the protocol from a private copy of fd 0 and points fd 0 (and, on Windows,
  the process's standard input handle) at NUL. On Windows a synchronous read that is waiting on a pipe
  holds that pipe: every other call on it waits until the read returns, and the start-up code of a
  DLL's C runtime asks for the type of the standard input handle. So the first `import numpy` on a
  command thread waited for the app's next command (Windows CI run 4: `system.hardware` no reply in
  300 s, `vod.add` no reply in 20 s). Child processes now inherit NUL, never the protocol pipe.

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
