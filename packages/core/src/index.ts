// SPDX-License-Identifier: Apache-2.0
// @crewlatch/core: the pure room engine. No I/O, no clock, no randomness.
export { type ApplyResult, apply, type Command, type Context, type Outcome } from "./apply.js";
export { type Actor, type Audience, resolveCaller } from "./authz.js";
export { canonicalJson } from "./canon.js";
export { CoreError, type CoreErrorInfo, ERROR_CODES, type ErrorCode } from "./errors.js";
export {
  beginDraft,
  type EventPayloads,
  type EventType,
  foldEvent,
  type RoomEvent,
  reduceEvent,
} from "./events.js";
export {
  checkRetry,
  type ExecuteResult,
  emptyIdem,
  execute,
  type IdemEntry,
  type IdemStore,
  idemCanon,
  idemKey,
  isFresh,
  type RetryCheck,
  validCommandId,
} from "./idempotency.js";
export { exclusiveConflict, overlappingLeases, splitShared } from "./leasing.js";
export { LIMITS, MINUTE_MS } from "./limits.js";
export { agentName } from "./names.js";
export {
  covers,
  isParseReason,
  type MatchOptions,
  normalizePath,
  overlaps,
  PARSE_REASONS,
  type ParseReason,
  type ParseResult,
  parsePattern,
  within,
} from "./patterns.js";
export {
  CLOSE,
  type ClientFrame,
  type CmdFrame,
  CmdFrameSchema,
  CreateRoomRequestSchema,
  CreateRoomSchema,
  chunkFrame,
  encodeFrame,
  FRAME_LIMITS,
  type FrameParse,
  fitsFrame,
  type HelloFrame,
  HelloFrameSchema,
  JoinRequestSchema,
  PartAssembler,
  type PartFrame,
  PING,
  PONG,
  PROTOCOL_VERSION,
  parseClientFrame,
  parseServerFrame,
  RelayCommandSchemas,
  type RelayCommandType,
  type ServerFrame,
  ServerFrameSchema,
  settingsHash,
  utf8Length,
} from "./protocol.js";
export { checkEdit, type EditCheck, leasesOf, nextDeadline } from "./queries.js";
export { replay } from "./replay.js";
export { pickTask, rankTasks } from "./scheduler.js";
export {
  BranchSchema,
  CommandSchemas,
  type CommandType,
  type CrewlatchJson,
  CrewlatchJsonSchema,
  IdSchema,
  NameSchema,
  PatternSchema,
  type Payload,
  PEER_MESSAGE_TYPES,
  PRIORITIES,
  type RoomSettings,
  type RoomSettingsInput,
  RoomSettingsSchema,
  type TaskSpec,
  type TaskSpecInput,
  TaskSpecSchema,
  unknownSettings,
} from "./schemas.js";
export {
  addressed,
  followersOf,
  follows,
  holdersOf,
  reaches,
  type SendQuery,
  sendRefusal,
  threadWith,
} from "./sending.js";
export { SCHEMA, SCHEMA_VERSION, SNAPSHOT_PART_UNITS, SQL, splitText } from "./sql.js";
export {
  type Agent,
  type AgentStatus,
  abandonDeadline,
  type Contract,
  effectiveNow,
  emptyState,
  type Lease,
  type LeaseMode,
  type Member,
  type Message,
  type MessageType,
  own,
  type RoomState,
  type Slot,
  type Task,
  type TaskStatus,
} from "./state.js";
