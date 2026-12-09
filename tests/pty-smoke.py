"""Isolated Pi CLI smoke. Injected PTY input is NOT a human/Herdr mouse test."""
import fcntl
import json
import os
import pty
import re
import select
import shutil
import signal
import struct
import subprocess
import tempfile
import termios
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def main():
    with tempfile.TemporaryDirectory(prefix="pi-diff-m2-") as temp:
        master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 120, 0, 0))
        env = {k: v for k, v in os.environ.items() if not k.startswith("HERDR_")}
        env.update(PI_CODING_AGENT_DIR=temp, PI_OFFLINE="1", PI_TELEMETRY="0", TERM="xterm-256color")
        env.pop("TERM_PROGRAM", None)
        pi_bin = shutil.which("pi") or "pi"

        # Verify native package installation and settings registration without -e
        install_res = subprocess.run([pi_bin, "install", str(ROOT)], env=env, capture_output=True, text=True)
        assert install_res.returncode == 0, f"pi install failed: {install_res.stderr}"

        command = [pi_bin, "--offline", "--no-session",
                   "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-context-files",
                   "--tui-mode", "fullscreen"]
        child = subprocess.Popen(command, cwd=temp, env=env, stdin=slave, stdout=slave,
                                 stderr=slave, start_new_session=True)
        os.close(slave)
        output = bytearray()
        f7 = b"\x1b[18~"

        def resize(columns, rows=30):
            fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))
            child.send_signal(signal.SIGWINCH)
            pump()

        def pump(seconds=1):
            until = time.monotonic() + seconds
            while time.monotonic() < until:
                if select.select([master], [], [], 0.05)[0]:
                    try:
                        data = os.read(master, 65536)
                    except OSError:
                        break
                    if not data:
                        break
                    output.extend(data)

        def send(data):
            os.write(master, data)
            pump()

        def text_since(start):
            return re.sub(rb"\x1b\[[0-?]*[ -/]*[@-~]", b"", output[start:])

        try:
            pump(4)
            assert child.poll() is None, "Pi exited during startup"
            assert b"DIFF:" not in output, "panel auto-opened"
            send(b"/diff\r")
            assert b"DIFF" in output, "sidebar did not render"
            send(b"\x1b")  # /diff now focuses the dock; return to editor for the next command
            start = len(output)
            send(b"/diff-settings\r")
            assert b"Auto-open after iteration" in output[start:], "settings UI did not render"
            assert ("─" * 120).encode() in text_since(start), "settings did not span the viewport"
            resize(72, 10)
            start = len(output)
            send(b"\x1b[A")  # wrap to Keybindings in a short pane
            assert "→ Keybindings".encode() in text_since(start), "settings selected row was clipped"
            send(b"\r")
            assert b"Diff Settings / Keybindings" in output[start:], "keybindings did not open in a short pane"
            send(b"\x1b")
            send(b"\x1b")
            resize(120)
            send(b"DRAFT-M2")
            send(b"\x1b[17~")  # F6
            send(b"\x1b")
            assert b"DRAFT-M2" in output, "native draft did not render"
            send(b"\x03")  # native clear, not send
            send(b"/diff\r")
            send(b"\x1b[17~")  # F6 opens the closed dock
            send(b"\x1b")
            send(b"/reload\r")

            send(b"F7-DRAFT\x1b[D\x1b[D")
            start = len(output)
            send(f7)
            assert b"DIFF" in output[start:], "F7 did not open the dock"
            start = len(output)
            send(f7)  # close with panel focused
            send(b"X")
            assert b"F7-DRAXFT" in text_since(start), "F7 did not restore editor focus and cursor"
            start = len(output)
            send(f7)
            assert b"DIFF" in output[start:], "F7 did not reopen the dock"
            send(b"\t")  # leave dock open and focus editor
            start = len(output)
            send(f7)
            send(b"Y")
            assert b"F7-DRAXYFT" in text_since(start), "F7 from the editor did not preserve the draft and cursor"
            assert b"DIFF" not in output[start:], "F7 from the editor did not close the dock"

            resize(72)
            start = len(output)
            send(f7)
            assert b"DIFF" in output[start:] and b"Esc: close" in output[start:], "F7 did not open the narrow modal"
            start = len(output)
            send(f7)
            send(b"Z")
            assert b"F7-DRAXYZFT" in text_since(start), "F7 did not close the modal and restore the draft cursor"
            resize(120)
            send(b"\x03")

            keyfile = Path(temp) / "iteration-diff-keys.json"
            keyfile.write_text(json.dumps({"version": 2, "keybindings": {
                "panel.close": ["x"], "global.open": ["f9"], "global.toggle": ["f8"],
            }}), encoding="utf-8")
            send(b"/reload\r")
            start = len(output)
            send(b"\x1b[17~" + f7)
            assert b"DIFF" not in output[start:], "reloaded global mappings left the old keys active"
            send(b"\x1b[20~")  # F9
            assert b"DIFF" in output[start:], "JSON global.open remap did not open the dock"
            send(b"\t")
            send(b"/diff-settings\r")
            start = len(output)
            send(b"\x1b[A\r\x1b[B\x1b[B\r")
            assert b"Keybindings" in output[start:] and b"Press a key" in output[start:]
            start = len(output)
            send(b"a")
            assert b"panel.close and panel.append" in text_since(start), "capture did not report the conflicting append key"
            send(b"y")
            assert json.loads(keyfile.read_text(encoding="utf-8"))["keybindings"]["panel.close"] == ["y"]
            send(b"\x1b")
            send(b"\x1b")
            send(b"\x1b[20~")  # F9 focuses the dock already open behind settings
            start = len(output)
            send(b"xy")  # x is inert, y dismisses without waiting for reload
            send(b"KEYMAP-DRAFT")
            assert b"KEYMAP-DRAFT" in text_since(start) and b"yKEYMAP-DRAFT" not in text_since(start)
            send(b"\x03")
            start = len(output)
            send(b"\x1b[19~")  # F8
            assert b"DIFF" in output[start:], "JSON global.toggle remap did not open the dock"
            send(b"\x1b[19~")
            send(b"/diff\r")
            assert b"Failed to load extension" not in output
            assert b"Layout desconocido" not in output
            send(b"\x1b")  # leave the focused dock before native clear/exit
            send(b"\x03")
            send(b"\x04")
            pump(2)
            assert child.poll() == 0, "Pi did not exit cleanly"
            assert b"\x1b[?1006l" in output, "mouse reset missing"
            print("PASS: isolated Pi PTY /diff, F6, reload, F7 from both focuses, narrow modal, draft/cursor, JSON remaps, settings capture, clean exit/mouse reset")
            print("LIMIT: ANSI stream assertions outside Git; no visual/manual Herdr validation or lifecycle model run")
        except Exception:
            # Only synthetic isolated content is printed, never a real session transcript.
            print(output[-6000:].decode(errors="replace"))
            raise
        finally:
            if child.poll() is None:
                child.send_signal(signal.SIGTERM)
                try:
                    child.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait()
            os.close(master)


if __name__ == "__main__":
    main()
