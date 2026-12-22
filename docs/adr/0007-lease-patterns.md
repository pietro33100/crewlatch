# ADR 0007: Lease pattern rules

- Status: Accepted. Amendment A9 was approved on 2026-12-19, and A14 on 2026-12-20.
- Date: 2026-12-19

## Decision
- **Syntax:** a pattern is either an exact repo-relative file path (`src/api/routes.ts`) or a directory prefix written `dir/**` (`src/auth/**`). Everything else is **rejected** with `bad_request`, including:
  - the glob characters `* ? { } !` anywhere other than a trailing `/**`. Each refusal names its reason: wildcards point to `dir/**`, and braces ask for one pattern per path, since `src/{a,b}.ts` read literally would protect neither file.
  - `[ ]` and `( )` are **not** glob syntax here (A14): they are literal, so route files such as `app/[id]/page.tsx`, `app/[...slug]/` and `app/(group)/` can be leased. `src/[ab].ts` names only the file called `[ab].ts`.
  - absolute paths, `..` segments, empty segments and a trailing `/`;
  - a bare `**`, which would mean the whole repo. An admin uses `room pause` for that.
- **Normalization,** applied identically in core, the local process and the CLI:
  1. Convert `\` to `/`.
  2. Strip a leading `./` and collapse repeated `/`.
  3. Unicode NFC.
  4. Reject anything that still contains `..` or starts with `/`.
  5. The room setting `case_insensitive` is chosen at `room create` and defaults to **true** (A9).
     - When true, comparison uses NFC plus a locale-independent `toLowerCase()`, and the original case is stored and displayed.
     - When false, comparison is byte-exact, as spec §5 has it.
     - Folding can over-block (`Makefile` against `makefile`), but never under-blocks on macOS or Windows.
     - Property tests run every overlap invariant in both modes.
- **Overlap** (spec §5), with `P` the prefix written without `/**`:
  - exact `a` vs exact `b`: `a == b`;
  - prefix `P/**` vs exact `b`: `b` starts with `P + "/"`;
  - prefix `P/**` vs prefix `Q/**`: `P == Q`, or `P` starts with `Q + "/"`, or `Q` starts with `P + "/"`.
  - `P/**` does **not** cover the file `P` itself. It covers only descendants.
- **Conflicts:** only exclusive vs exclusive, held by different agents and unexpired at `now`, conflict. Shared leases never block anyone.
- `shared_paths` entries use the same syntax. They are never exclusively leased: such an acquire is accepted as a shared lease, with a note.
- In the edit gate, the hook's absolute `file_path` is made repo-relative against **the file's own nearest git root**, with links resolved, and that root must share the session's git common dir (changed in Phase 3, ADR 0011). Against the root of `cwd`, a file in a nested worktree would have been checked under a path nobody leases. Paths outside the repo are not policed.

## Consequences
The rules are simple enough to property-test exhaustively. Every pair over a generated path alphabet is checked against a reference implementation (Phase 1). Users can't write `**/*.ts`. The planner uses directory prefixes instead.
