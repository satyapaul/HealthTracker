/**
 * SystemCardPoster backed by the chat domain (WP 5.2 — C-03). Posts a generic
 * "doses updated" card linked to the follow-up row. Drug names, dose values and
 * notes are deliberately NOT included (no PHI in card bodies); the reader opens
 * the linked row for the values. Failures are non-fatal to the caller.
 */
import type { Pool } from '@postopcare/common';
import { makeSystemCardChatDeps } from '../../chat/adapters/system-card-deps';
import { postSystemCard } from '../../chat/services/chat-service';
import type { SystemCardPoster } from '../ports/system-card';
export function makePgDoseSystemCardPoster(pool: Pool): SystemCardPoster {
  const chat = makeSystemCardChatDeps(pool);
  return {
    async postDoseChanges(input) {
      await postSystemCard(chat, {
        patientId: input.patientId,
        text: 'Your doctor updated your prescribed doses. Open the follow-up to see the changes.',
        linkedFollowUpRowId: input.followUpRowId,
      });
    },
  };
}
