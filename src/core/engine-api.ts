// The one seam between the core (WP3b implements it) and the router (WP5 calls
// it), design v2 section 5.3.

import type { OpName, OpRequestOf, OpResult, RouterToAssistant, RouterToListener } from '../ipc/protocol.ts'
import type { NormalizedEvent } from './types.ts'

export type DetachReason = 'stream_closed' | 'heartbeat' | 'taken_over' | 'released'

export interface Engine {
  /** Recovers stored state (posting → unknown, timers, 7.4) and starts the adapters. */
  start(): Promise<void>
  stop(): Promise<void>
  /** Adapters' `emit` lands here. Synchronous: the engine queues, it never blocks an adapter's read loop (6.1). */
  onEvent(ev: NormalizedEvent): void
  /** Runs one op. Never throws for a refusal: failures come back as `{ok:false}`. */
  op<K extends OpName>(req: OpRequestOf<K>): Promise<OpResult<K>>
  /** Connects the assistant's attach stream. Returns the function that detaches it as `stream_closed`. */
  attach(sessionId: string, sink: (e: RouterToAssistant) => void): () => void
  detach(sessionId: string, why: DetachReason): void
  /**
   * Connects a session's listener stream (U21, 4.3): the replies it waits for
   * arrive on it. Gives no role. A newer stream of the same session replaces
   * the older. Throws `front_desk` for the session that holds the assistant
   * role. Returns the function that ends this stream.
   */
  listen(sessionId: string, sink: (e: RouterToListener) => void): () => void
}
