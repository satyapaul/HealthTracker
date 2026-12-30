/**
 * SystemCardPoster backed by the chat domain (WP 5.2 — C-03). Delegates to
 * `postSystemCard`, which runs under the trusted admin context and the V24
 * `chat_post_system_card` SECURITY DEFINER function.
 *
 * The card carries the pp_date and the engagement hospital name (DoD) and NO
 * lab values, doses or free text. The caller treats failures as non-fatal.
 */
import type { Pool } from '@postopcare/common';
import { makeSystemCardChatDeps } from '../../chat/adapters/system-card-deps';
import { postSystemCard } from '../../chat/services/chat-service';
import type { SystemCardPoster } from '../ports/system-card';
export function makePgFollowupSystemCardPoster(pool: Pool): SystemCardPoster {
  const chat = makeSystemCardChatDeps(pool);
  return {
    async postFollowUpSubmitted(input) {
      await postSystemCard(chat, {
        patientId: input.patientId,
        text: `Follow-up for ${input.ppDate} submitted at ${input.engagementHospitalName}.`,
        linkedFollowUpRowId: input.followUpRowId,
      });
    },
  };
}
