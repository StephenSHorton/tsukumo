// Drafts just placed (design v2, U15, 15.5 Notices): what is drawn and which
// links may be opened. Names are chat text and never part of a URL.

import type { DraftNotice, RouterStatus } from '../types'
import { oneLine } from './look'

const CHANNEL_LINK = /^slack:\/\/channel\?team=[A-Z0-9]{2,20}&id=[A-Z0-9]{2,20}$/
const THREAD_LINK = /^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.slack\.com\/archives\/[A-Z0-9]{2,20}\/p\d{16}$/

/** The only two forms the router builds; anything else is never opened. */
export function isSlackLink(url: string | undefined): url is string {
  return url !== undefined && url.length <= 300 && (CHANNEL_LINK.test(url) || THREAD_LINK.test(url))
}

/** None from a router older than notices. */
export function noticesOf(status: RouterStatus | null): readonly DraftNotice[] {
  return (status as Partial<RouterStatus> | null)?.draftNotices ?? []
}

/** Opens it, on macOS: an argument list, so no shell reads the URL. */
export function openArgv(url: string): string[] {
  return ['/usr/bin/open', url]
}

/** Who the draft is for: who it answers, else the conversation. */
export function noticeName(n: DraftNotice): string {
  return oneLine(n.person || n.conversation.replace(/^DM with /, ''), 28) || 'someone'
}
