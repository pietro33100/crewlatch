# Source from a spike's run script:  . "$(dirname "$0")/../_shared/env.sh" <spike-name>
# Builds a throwaway plugin + project under spikes/.work/<spike>/ and defines `cc`.
SPIKES="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")/.." && pwd)"
SPIKE="$1"
WORK="$SPIKES/.work/$SPIKE"
PLUGIN="$WORK/plugin"
PROJ="$WORK/proj"
LOGS="$PLUGIN/logs"
export SPIKE_LOG_DIR="$LOGS"

spike_setup() {
  rm -rf "$WORK" && mkdir -p "$WORK"
  cp -R "$SPIKES/$SPIKE/plugin" "$PLUGIN"
  mkdir -p "$PLUGIN/bin" "$LOGS"
  cp "$SPIKES"/_shared/*.mjs "$PLUGIN/bin/"
  mkdir -p "$PROJ/src" && (cd "$PROJ" && git init -q && printf 'one\n' > src/free.txt && printf 'two\n' > src/locked.txt \
    && git add -A && git -c user.email=spike@example.invalid -c user.name=spike commit -qm init)
  ctl '{}'
}
ctl() { printf '%s' "$1" > "$LOGS/control.json"; }
# Strip every CLAUDE* variable inherited from an outer Claude Code session, so the nested
# session looks like one started from a plain terminal.
clean_env() { local a=(); for v in $(env | sed -n 's/^\(CLAUDE[A-Z_]*\)=.*/\1/p'); do a+=(-u "$v"); done; env "${a[@]}" "$@"; }
# Run Claude Code in the spike project with the spike plugin. Extra args pass through.
cc() { (cd "$PROJ" && clean_env claude --plugin-dir "$PLUGIN" --model haiku "$@"); }

# Interactive sessions: start one in the background under a pty driver.
#   isession [claude args...]   then  say "text" / key enter / quit / screen
ISESS_CMDS="$WORK/cmds"
isession() {
  : > "$ISESS_CMDS"
  (cd "$PROJ" && clean_env python3 "$SPIKES/_shared/drive.py" "$ISESS_CMDS" "$LOGS/pty.log" \
    claude --plugin-dir "$PLUGIN" --model haiku --no-chrome "$@") &
  ISESS_PID=$!
}
say() { printf 'TEXT %s\n' "$1" >> "$ISESS_CMDS"; }
key() { printf 'KEY %s\n' "$1" >> "$ISESS_CMDS"; }
quit() { printf 'QUIT\n' >> "$ISESS_CMDS"; }
# Last screenful of the pty log as plain text.
screen() { perl -pe 's/\e\[[0-9;?<>=]*[ -\/]*[@-~]//g; s/\e[\]P^_][^\a\e]*(\a|\e\\)//g; s/\e[()][A-Z0-9]//g; s/\e.//g; s/\r/\n/g' "$LOGS/pty.log" | grep -v '^\s*$' | tail -${1:-25}; }
# Wait until a log file contains a line matching a pattern (default 60 s).
waitlog() { local f="$LOGS/$1" re="$2" t="${3:-60}"; for ((i=0;i<t*10;i++)); do grep -q -E "$re" "$f" 2>/dev/null && return 0; sleep 0.1; done; echo "timeout waiting for $re in $1" >&2; return 1; }
