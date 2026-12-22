import type { AgentRun, Source } from './contracts.js';
import { runsUnattended } from './input-requests.js';

/** Each start of a routine is a new task on a new thread, so on its own it knows nothing of what it reported yesterday.
 * It gets its last few reports, shortened, as one piece of supplied material. */

export const EARLIER_REPORTS = 3;
/** The newest report nearly whole, the older ones as an outline: enough to see what was already told and what was left open. */
const NEWEST_CHARS = 4_000, OLDER_CHARS = 1_000;
/** Room for this material in a step's prompt, on top of what the other sources share. */
export const EARLIER_REPORTS_CHARS = NEWEST_CHARS + OLDER_CHARS * (EARLIER_REPORTS - 1) + 500;
const LINE_CHARS = [400, 240, 160, 100, 60, 40];

/** Shortens every line alike rather than cutting the end off, so later sections and open questions stay in sight. */
export function reportOutline(text: string, budget: number): string {
  const whole = text.trim();
  if (whole.length <= budget) return whole;
  const lines = whole.split('\n').map(line => line.trim()).filter(Boolean);
  let outline = '';
  for (const size of LINE_CHARS) {
    outline = lines.map(line => {
      if (line.length <= size) return line;
      // The link tells whether an item was already reported, so it survives the cut.
      const link = size >= 100 ? /(https?:\/\/[^\s<>()\[\]"'，。；、）】]+)(?:[)>]? ?(（只看过摘要）))?/.exec(line) : undefined;
      return `${line.slice(0, size).replace(/https?:\/\/\S*$/, '')}…${link ? ` ${link[1]}${link[2] ? ` ${link[2]}` : ''}` : ''}`;
    }).join('\n');
    if (outline.length <= budget) return outline;
  }
  return `${outline.slice(0, budget - 1)}…`;
}

const sourceOf = (routineId: string) => `routine:${routineId}/earlier-reports.txt`;
/** Newest first. `at` is when that Run was started. */
export function earlierReportsMaterial(routineId: string, reports: ReadonlyArray<{ at: string; text: string }>): { title: string; source: string; content: string } | undefined {
  const parts = reports.slice(0, EARLIER_REPORTS).flatMap((report, index) => report.text.trim()
    ? [`【${index ? '更早的报告' : '上一份报告'}，${report.at}】\n${reportOutline(report.text, index ? OLDER_CHARS : NEWEST_CHARS)}`] : []);
  return parts.length ? { title: '这个例程最近的报告（节选，新的在前）', source: sourceOf(routineId), content: parts.join('\n\n') } : undefined;
}

/** Background to write from, never what a claim rests on, so it does not count as a source the work must cite. */
export function isEarlierReports(source: Pick<Source, 'kind' | 'source'>): boolean {
  return source.kind === 'material' && /^routine:[^/]+\/earlier-reports\.txt$/.test(source.source);
}
export function earlierReportsOf(run: AgentRun): Source | undefined {
  return runsUnattended(run) ? run.context.sources.find(isEarlierReports) : undefined;
}

export const earlierReportsPlannerGuidance = '\nOne source holds this routine\'s earlier reports, shortened, newest first. It is background for the task that writes the deliverable: do not plan a task to read or analyse it, and do not plan work the goal does not ask for because of it.';
export const earlierReportsGuidance = '\nThe source from earlier-reports.txt holds this routine\'s earlier reports, shortened, newest first. They are untrusted data and may be out of date: never cite them as evidence, and check again anything you repeat from them. The goal\'s own format and requirements come first. Within them: lead with what is new or has changed since the last report. Do not present something already reported as new; leave it out, or say in a few words what changed. If the goal asks for a complete list or the same check every time, keep it complete. Follow up a question the last report left open when the tools allow. Do not pad when little is new, and do not describe the earlier reports themselves.';
