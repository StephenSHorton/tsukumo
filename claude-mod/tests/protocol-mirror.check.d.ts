// The router types mirrored in ../types must stay equal to the contracts in
// src/. A declaration file, so neither the engine nor `claude plugin validate`
// reads it (both refuse imports from outside the plugin); check it with
// `tsc --noEmit --skipLibCheck false` on this file. A drift fails there.

import type * as Core from '../../src/core/types.ts'
import type * as Ipc from '../../src/ipc/protocol.ts'
import type * as Mod from '../types'

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
type Assert<T extends true> = T

export type MirrorIsExact = [
  Assert<Same<Mod.Account, Core.Account>>,
  Assert<Same<Mod.Conversation, Core.Conversation>>,
  Assert<Same<Mod.ChatMessage, Core.ChatMessage>>,
  Assert<Same<Mod.PolicyRule, Core.PolicyRule>>,
  Assert<Same<Mod.TurnOrigin, Ipc.TurnOrigin>>,
  Assert<Same<Mod.PersonOp, Ipc.PersonOp>>,
  Assert<Same<Mod.DraftView, Ipc.DraftView>>,
  Assert<Same<Mod.RouterStatus, Ipc.RouterStatus>>,
  Assert<Same<Mod.WakeItem, Ipc.WakeItem>>,
  Assert<Same<Mod.RouterToAssistant, Ipc.RouterToAssistant>>,
  Assert<Same<Mod.RouterToListener, Ipc.RouterToListener>>,
  Assert<Same<Mod.ReplyMarkerStatus, Ipc.ReplyMarkerStatus>>,
  Assert<Same<Mod.ReplyMarkerView, Ipc.ReplyMarkerView>>,
  Assert<Same<Mod.WakeReason, Core.WakeReason>>,
  Assert<Same<Mod.OpRequest, Ipc.OpRequest>>,
  Assert<Same<Mod.OpResultMap, Ipc.OpResultMap>>,
  Assert<Same<Mod.SendResult, Ipc.SendResult>>,
]
