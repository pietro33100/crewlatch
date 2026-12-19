// SPDX-License-Identifier: Apache-2.0
// Deterministic adjective-noun agent names (spec §5), unique within a room.

const ADJECTIVES = [
  "amber",
  "azure",
  "bold",
  "brave",
  "brisk",
  "calm",
  "clever",
  "coral",
  "crisp",
  "dapper",
  "eager",
  "early",
  "fancy",
  "fleet",
  "gentle",
  "golden",
  "happy",
  "hazel",
  "ivory",
  "jolly",
  "keen",
  "lively",
  "lucky",
  "lunar",
  "merry",
  "misty",
  "noble",
  "olive",
  "plucky",
  "polar",
  "proud",
  "quick",
  "quiet",
  "rapid",
  "rosy",
  "ruby",
  "rustic",
  "sage",
  "silver",
  "snowy",
  "solar",
  "steady",
  "sunny",
  "swift",
  "tidy",
  "topaz",
  "vivid",
  "witty",
  "zesty",
  "mellow",
] as const;

const NOUNS = [
  "falcon",
  "otter",
  "badger",
  "heron",
  "lynx",
  "marten",
  "osprey",
  "panda",
  "raven",
  "robin",
  "salmon",
  "seal",
  "sparrow",
  "tiger",
  "walrus",
  "wren",
  "yak",
  "zebra",
  "beaver",
  "bison",
  "cobra",
  "crane",
  "dingo",
  "eagle",
  "egret",
  "ferret",
  "finch",
  "gecko",
  "gibbon",
  "hare",
  "ibis",
  "jackal",
  "koala",
  "lemur",
  "llama",
  "magpie",
  "moose",
  "newt",
  "ocelot",
  "owl",
  "puffin",
  "quail",
  "rhino",
  "shrew",
  "stoat",
  "tapir",
  "toucan",
  "viper",
  "whale",
  "wombat",
] as const;

const PAIRS = ADJECTIVES.length * NOUNS.length;

/** FNV-1a, 32 bit. Deterministic, no crypto needed. */
const fnv1a = (s: string): number => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
};

const PAIR_NAMES: readonly string[] = ADJECTIVES.flatMap((a) => NOUNS.map((n) => `${a}-${n}`));
const pair = (i: number): string => PAIR_NAMES[i % PAIRS] as string;

/** Picks a name for `agentId` that isn't in `taken`, probing from a hash of the id. */
export const agentName = (agentId: string, taken: ReadonlySet<string>): string => {
  const start = fnv1a(agentId) % PAIRS;
  for (let k = 0; k < PAIRS; k++) {
    const name = pair((start + k) % PAIRS);
    if (!taken.has(name)) return name;
  }
  const base = pair(start);
  for (let n = 2; ; n++) {
    const name = `${base}-${n}`;
    if (!taken.has(name)) return name;
  }
};
