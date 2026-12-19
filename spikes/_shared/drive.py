#!/usr/bin/env python3
"""Drive an interactive Claude Code session in a pty for the spikes (stdlib only).

Usage: drive.py <cmdfile> <ptylog> <program> [args...]

The orchestrating script appends lines to <cmdfile>:
  TEXT <text>   type the text, pause, then press Enter
  KEY enter|esc|down|up|ctrl-c|tab
  QUIT          send ctrl-c twice and exit
Raw pty output is appended to <ptylog> (gitignored; it holds screen text).
"""
import fcntl, os, pty, select, struct, sys, termios, time

cmdfile, ptylog, prog = sys.argv[1], sys.argv[2], sys.argv[3:]
KEYS = {"enter": b"\r", "esc": b"\x1b", "down": b"\x1b[B", "up": b"\x1b[A", "ctrl-c": b"\x03", "tab": b"\t"}

pid, fd = pty.fork()
if pid == 0:
    os.environ["TERM"] = "xterm-256color"
    os.environ.pop("TERM_PROGRAM", None)
    os.execvp(prog[0], prog)

fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 50, 160, 0, 0))
log = open(ptylog, "ab", buffering=0)
offset = 0
pending = []  # (time_to_send, bytes)


def poll_cmds():
    global offset
    if not os.path.exists(cmdfile):
        return
    with open(cmdfile, "r") as f:
        f.seek(offset)
        data = f.read()
        offset = f.tell()
    t = time.time()
    for line in data.splitlines():
        if line.startswith("TEXT "):
            pending.append((t, line[5:].encode()))
            t += 0.5
            pending.append((t, b"\r"))
            t += 0.2
        elif line.startswith("KEY "):
            pending.append((t, KEYS[line[4:].strip()]))
            t += 0.2
        elif line.strip() == "QUIT":
            pending.extend([(t, b"\x03"), (t + 0.3, b"\x03"), (t + 2.5, None)])


while True:
    r, _, _ = select.select([fd], [], [], 0.05)
    if r:
        try:
            out = os.read(fd, 65536)
        except OSError:
            break
        if not out:
            break
        log.write(out)
    poll_cmds()
    now = time.time()
    while pending and pending[0][0] <= now:
        _, b = pending.pop(0)
        if b is None:
            os.kill(pid, 15)
            sys.exit(0)
        os.write(fd, b)
    done, _ = os.waitpid(pid, os.WNOHANG)
    if done:
        break
