import type { AgentRun } from './contracts.js';
import { checksSources } from './source-check.js';

/** On 2026-12-23 a routine asked for 3–5 items from the past 24 hours failed its review three times: its pages gave a date
 * without a time, so it counted none of them, and both revisions only reworded the text. The same kind of list had passed the
 * day before. Such a Run now has one rule for dates, room to search again, and may deliver fewer items once it has. */

const SEARCH = 'web-search';
/** Model calls one revision of a searching routine gets: a search or two, a few pages, and the answer. */
export const SEARCH_REVISION_CALLS = 8;

/** A routine's Run that can look for more when its review finds too little. */
export function canSearchAgain(run: AgentRun): boolean {
  return checksSources(run) && run.allowedTools.some(tool => tool === SEARCH || tool.startsWith(`${SEARCH}@`));
}
/** Whether a search came back after the review first sent the work back. */
export function searchedSinceReview(run: AgentRun): boolean {
  const first = run.events.findIndex(event => event.type === 'review.revision_requested');
  return first >= 0 && run.events.slice(first).some(event => event.type === 'tool.completed' && event.data.toolId === SEARCH);
}

const dateRule = 'When the goal limits items to a recent period such as the past 24 hours, a page or its publisher\'s own list that shows a publish date without a time is enough: the item counts when that day, in the publisher\'s time zone, overlaps the period. An item with no date, or with a date wholly outside the period, does not count.';
export const itemDateGuidance = `\n${dateRule} Give the date as shown and say once, for all items together, that times are missing. Never state a time the page does not give.`;
export const searchAgainGuidance = '\nIf an issue says that items are missing, too few or do not fit the goal, rewording, relabelling or moving the existing ones does not fix it. First run web-search with queries you have not used yet, open the best new results with web-fetch, and add the ones that fit; do not present as new what an earlier report of this routine already covered. If there are still too few, say plainly how many you found and what you searched. Never invent an item or stretch a date to reach the number. Other issues need no new search.';
const reviewDates = `\n${dateRule} A missing time or time zone is at most a warning.`;
const shortAfterSearch = ' The work was sent back once and has searched again since. If it still has fewer items than the goal asks for, that alone is not a reason for needs_revision: accept it when it says plainly how many it found, its items are supported and the rest of the goal is met, and report the shortage as an issue. Items that are invented, or presented as inside the period when they are not, are still a reason.';
export function reviewItemsGuidance(run: AgentRun): string {
  return !canSearchAgain(run) ? '' : reviewDates + (searchedSinceReview(run) ? shortAfterSearch : ' If the goal asks for a number of items and the work has fewer, say in the issue how many are missing.');
}
